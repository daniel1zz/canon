import { closeSync, openSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Subprocess } from "bun";
import type { Say, Workspace } from "../workspace.ts";
import { childEnded, type Proc } from "../claims/liveness.ts";
import type { LanderBinding } from "../claims/claims.ts";
import { canonBuild } from "../../kernel/build.ts";
import { err, ok, type Result } from "../../kernel/result.ts";
import { takeFromEnv } from "../verify/heavy-step.ts";
import { landCommand, RUN_ENV, writeRunProcess } from "./detach.ts";
import { beatWaiting, entryHolder, moveEntry, waitPollMs } from "./queue/queue.ts";
import { closeCommitOf } from "./queue/interrupted.ts";
import type { CloseCommit } from "./finish/finish.ts";
import type { Running } from "./outcome.ts";

/**
 * A background landing still waiting in the queue hands itself over to a newly installed canon (BR-2704): it notices
 * that the file it was started from was replaced, starts the new canon on the same run directory with a handover file,
 * and exits once that process holds its queue entry. The new process takes the entry over in one transaction; until it
 * does, the old one still holds it, so the entry is never left without a live lander.
 */

/** Names the handover file a background landing started by another one reads (BR-2704). */
export const HANDOVER_ENV = "CANON_LAND_HANDOVER";

/** How long the old landing waits for the new canon to take its entry over before it gives up and keeps waiting itself. */
export const HANDOVER_WAIT_MS = 60_000;

/** What identifies the installed file: replacing it (a new inode) or rewriting it (size, mtime) changes it. */
export interface Installed {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
}

/** The file at `path` as it is now; undefined while there is none (being replaced) or it is not a file. One stat, no process. */
export function installedAt(path: string): Installed | undefined {
  try {
    const s = statSync(path);
    return s.isFile() ? { path, dev: s.dev, ino: s.ino, size: s.size, mtimeMs: s.mtimeMs } : undefined;
  } catch {
    return undefined;
  }
}

const same = (a: Installed, b: Installed) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;

/**
 * Watches the file this canon was started from (BR-2704). `due` answers a replaced file once it has looked the same at two
 * checks in a row, so a file still being written is not started; one the new canon failed with is not tried again.
 */
export class InstallWatch {
  private pending: Installed | undefined;
  private tried: Installed | undefined;

  constructor(readonly started: Installed) {}

  due(): Installed | undefined {
    const now = installedAt(this.started.path);
    if (!now || same(now, this.started) || (this.tried !== undefined && same(now, this.tried))) {
      this.pending = undefined;
      return undefined;
    }
    if (this.pending === undefined || !same(now, this.pending)) {
      this.pending = now;
      return undefined;
    }
    return now;
  }

  failed(file: Installed): void {
    this.tried = file;
    this.pending = undefined;
  }
}

/** What the old landing tells the new canon: the entry it holds, who holds it, and what it decided before the queue. */
export interface Handover {
  readonly v: 1;
  readonly entry: number;
  readonly from: Proc;
  readonly actor: string;
  readonly worktree: string;
  readonly subject: string | null;
  readonly branch: string;
  /** The landing made its close commit before it queued (BR-2106); the new canon reads it back from the branch. */
  readonly close: boolean;
  /** The session process the claim named before the landing bound it (BR-2142), or null when it bound nothing. */
  readonly prior: { readonly pid: number; readonly pid_start: string } | null;
  /** Until when the landing waits in the queue, and when it queued, in ms since the epoch (BR-2048, BR-2122). */
  readonly deadline: number;
  readonly queued: number;
  /** The canon build the old landing runs (BR-2475). */
  readonly build: string;
  readonly installed: string;
  /** Set in a parked landing's `park.json`: what the landing dispatcher needs to start it again (D-197, BR-2707). */
  readonly park?: ParkInfo;
}

/** What a parked landing leaves the dispatcher besides the handover: how to start it again, and the settings it waits by (BR-2707). */
export interface ParkInfo {
  readonly run: string;
  /** The landing's own options (BR-2390). */
  readonly argv: readonly string[];
  /** The whole environment the landing was started with, so what it runs gets the session's environment (BR-2709). */
  readonly env: Readonly<Record<string, string>>;
  readonly main: string;
  readonly staleMs: number;
  readonly keepMs: number;
  readonly leaseMs: number;
  /** When it parked, in ms since the epoch. */
  readonly at: number;
}

const parkInfo = (p: unknown): p is ParkInfo => {
  const q = p as Partial<ParkInfo> | null;
  return typeof q === "object" && q !== null && typeof q.run === "string" && Array.isArray(q.argv) && q.argv.every((a) => typeof a === "string") && typeof q.env === "object" && q.env !== null && Object.values(q.env).every((v) => typeof v === "string") && typeof q.main === "string" && typeof q.staleMs === "number" && typeof q.keepMs === "number" && typeof q.leaseMs === "number" && typeof q.at === "number";
};

/** The handover file this process was started with, taken out of the environment so nothing it starts sees it. */
export function handoverFile(): string | undefined {
  const value = takeFromEnv(HANDOVER_ENV);
  return value ? value : undefined;
}

/** Reads and checks a handover file; an error names what is wrong, and the new canon then takes nothing over. */
export function readHandover(path: string): Result<Handover> {
  let h: Partial<Handover>;
  try {
    h = JSON.parse(readFileSync(path, "utf8")) as Partial<Handover>;
  } catch (e) {
    return err("io", `the handover file ${path} cannot be read: ${(e as Error).message}`);
  }
  const proc = (p: unknown): p is Proc => typeof p === "object" && p !== null && typeof (p as Proc).pid === "number" && typeof (p as Proc).start === "string";
  const prior = h.prior === null || (typeof h.prior === "object" && typeof h.prior?.pid === "number" && typeof h.prior.pid_start === "string");
  if (h.v !== 1 || typeof h.entry !== "number" || !proc(h.from) || typeof h.actor !== "string" || typeof h.worktree !== "string" || !(h.subject === null || typeof h.subject === "string") || typeof h.branch !== "string" || typeof h.close !== "boolean" || !prior || typeof h.deadline !== "number" || typeof h.queued !== "number" || typeof h.build !== "string" || typeof h.installed !== "string" || (h.park !== undefined && !parkInfo(h.park))) {
    return err("io", `the handover file ${path} is not one this canon reads (version ${JSON.stringify(h.v)})`);
  }
  return ok(h as Handover);
}

/** The old landing's side: what it needs to start the new canon on its run. */
export interface Reexec {
  readonly watch: InstallWatch;
  readonly run: string;
  /** The landing's own options, given again to the new canon (BR-2390). */
  readonly argv: readonly string[];
  readonly lander: Proc;
  /** The claim binding this landing holds, read when it hands over. */
  readonly binding: () => LanderBinding | undefined;
}

/** Where the waiting landing stands when it hands over. */
export interface Standing {
  readonly entry: number;
  readonly subject: string | null;
  readonly branch: string;
  readonly close: boolean;
  readonly deadline: number;
  readonly queued: number;
}

const exitedOf = (p: Subprocess) => p.exitCode !== null || p.signalCode !== null;
const howEnded = (p: Subprocess) => (p.signalCode !== null ? `was killed by ${p.signalCode}` : `exited ${p.exitCode}`);

/**
 * Hands the waiting landing over to the canon now installed at `file` (BR-2704). True once the new process holds the
 * queue entry: the run's pid file names it and the caller ends without an exit code (handedOff). False, said and
 * recorded, when it does not take over: it exits first, or does not take the entry within HANDOVER_WAIT_MS (it is then
 * killed); an entry it took and then left by exiting is taken back. This landing keeps waiting then, and `file` is not
 * tried again. While it hands over it does not try for the turn, so its turn can only come once it is waiting again.
 */
export async function handOver(ws: Workspace, r: Reexec, file: Installed, s: Standing, running: Running, say: Say): Promise<boolean> {
  say(`canon: the installed canon changed (${file.path}); handing this landing over to it at its place in the queue (entry ${s.entry})`);
  const binding = r.binding();
  const handover: Handover = { v: 1, entry: s.entry, from: r.lander, actor: ws.actor, worktree: ws.root, subject: s.subject, branch: s.branch, close: s.close, prior: binding?.prior ?? null, deadline: s.deadline, queued: s.queued, build: canonBuild(), installed: file.path };
  const path = join(r.run, "handover.json");
  const fail = (reason: string): false => {
    r.watch.failed(file);
    ws.db.event(ws.actor, "land.reexec", s.subject, { entry: s.entry, installed: file.path, failed: reason });
    say(`canon: the newly installed canon did not take this landing over: ${reason}; it keeps waiting at its place with the canon it started with (${canonBuild()})`);
    return false;
  };
  let child: Subprocess;
  try {
    writeFileSync(`${path}.tmp`, JSON.stringify(handover));
    renameSync(`${path}.tmp`, path);
    const out = openSync(join(r.run, "out"), "a");
    const errs = openSync(join(r.run, "err"), "a");
    try {
      // reason: started like the landing itself (its own process group, no standard input, the run's output files), with the
      // follower variable naming this process, its parent (BR-2390)
      child = Bun.spawn([...landCommand(), "work", "land", ...r.argv], { cwd: process.cwd(), stdout: out, stderr: errs, stdin: "ignore", detached: true, env: { ...(process.env as Record<string, string>), [RUN_ENV]: `${process.pid}:${r.run}`, [HANDOVER_ENV]: path } });
    } finally {
      closeSync(out);
      closeSync(errs);
    }
  } catch (e) {
    return fail(`it could not be started: ${(e as Error).message}`);
  }
  // reason: a signal to this landing while it hands over stops the new process too (BR-2099); it is its own process group
  running.groups?.add(child.pid);
  try {
    const until = Date.now() + HANDOVER_WAIT_MS;
    const beat = waitPollMs(ws.config.landerStaleMs);
    let beaten = Date.now();
    let late = false;
    for (;;) {
      // reason: whether it ended is read before who holds the entry, so an entry it took just before it ended is seen as taken
      const ended = exitedOf(child);
      const held = entryHolder(ws.db, s.entry);
      if (held?.pid === child.pid && held.pidStart !== null) {
        const taker = { pid: child.pid, start: held.pidStart };
        if (!ended) {
          writeRunProcess(r.run, taker);
          say(`canon: handed over to process ${child.pid}, which keeps waiting with the newly installed canon`);
          return true;
        }
        // reason: it took the entry and ended before this landing left; taking it back keeps the entry from a dead lander (BR-2098)
        const back = moveEntry(ws.db, s.entry, taker, r.lander, { worktree: ws.root, actor: ws.actor }, () => {
          ws.db.event(ws.actor, "land.start", s.subject, { pid: r.lander.pid, pid_start: r.lander.start, run: r.run, took_back: s.entry });
        });
        return fail(`it took the queue entry and then ${howEnded(child)}${back.moved ? "; this landing took the entry back" : `; the entry could not be taken back (${held.state})`}`);
      }
      if (ended) return fail(`it ${howEnded(child)} before taking the queue entry${late ? ` (killed after ${HANDOVER_WAIT_MS / 1000} s)` : ""}; what it said is in this landing's standard error`);
      if (!late && Date.now() > until) {
        late = true;
        child.kill("SIGKILL");
        await child.exited;
        continue;
      }
      // reason: tryTurn is this entry's heartbeat and is paused while handing over, so it is beaten here, only while still its own (BR-2044)
      if (Date.now() - beaten >= beat) {
        beatWaiting(ws.db, s.entry, r.lander);
        beaten = Date.now();
      }
      await Bun.sleep(50);
    }
  } finally {
    running.groups?.delete(child.pid);
  }
}

/** What the new canon took over: the entry and, as the old landing held them, its close commit and claim binding. */
export interface TakenOver {
  readonly entry: number;
  readonly close: CloseCommit | undefined;
  readonly binding: LanderBinding | undefined;
  readonly deadline: number;
  readonly queued: number;
}

/**
 * The new canon's side (BR-2704): checks the handover is this landing's and takes the queue entry and the claim binding
 * over from the old process in one transaction, recording `land.start` (this process, the same run) and `land.reexec`.
 * Synchronous: nothing else of the landing runs before it, and an error leaves everything the old landing's.
 */
export function takeOver(ws: Workspace, h: Handover, at: { readonly subject: string | null; readonly branch: string; readonly lander: Proc | undefined; readonly run: string }): Result<TakenOver> {
  const lander = at.lander;
  if (!lander) return err("io", "this process's start time cannot be read, so it cannot hold the queue entry (D-11)");
  if (h.worktree !== ws.root) return err("io", `the handover is for ${h.worktree}, not ${ws.root}`);
  if (h.actor !== ws.actor) return err("io", `the handover is for ${h.actor}, but this process acts as ${ws.actor}`);
  if (h.subject !== at.subject) return err("io", `the handover is for ${h.subject ?? "no claim"}, but this worktree holds ${at.subject ?? "none"}`);
  if (h.branch !== at.branch) return err("io", `the handover is for branch ${h.branch}, but ${at.branch} is checked out`);
  const close = h.close ? closeCommitOf(ws.root, h.subject) : undefined;
  if (h.close && !close) return err("io", `the handover says the close commit was made, but it is not the top commit of ${h.branch}`);
  const moved = moveEntry(ws.db, h.entry, h.from, lander, { worktree: ws.root, actor: ws.actor }, () => {
    // reason: the latest land.start names this process and the run, so status, --stop and a follower find it, and the old
    // process's land.start, now superseded, is never read as a killed landing (BR-2307, BR-2392)
    ws.db.event(ws.actor, "land.start", h.subject, { pid: lander.pid, pid_start: lander.start, run: at.run, reexec_of: h.entry });
    ws.db.event(ws.actor, "land.reexec", h.subject, { entry: h.entry, from_pid: h.from.pid, from_pid_start: h.from.start, from_build: h.build, installed: h.installed });
  });
  if (!moved.moved) {
    const now = entryHolder(ws.db, h.entry);
    const where = !now ? "there is no such entry" : now.batch !== null ? `it is in the batch of entry ${now.batch}` : now.pid !== h.from.pid || now.pidStart !== h.from.start ? `process ${now.pid} holds it` : `it is ${now.state}${now.result ? `: ${now.result}` : ""}`;
    return err("io", `queue entry ${h.entry} is no longer waiting for process ${h.from.pid}: ${where}`);
  }
  const binding = moved.claim && h.prior ? { worktree: ws.root, actor: ws.actor, lander, prior: h.prior } : undefined;
  return ok({ entry: h.entry, close, binding, deadline: h.deadline, queued: h.queued });
}

/**
 * A landing a P0 entry interrupted (BR-2724) hands its entry, now waiting again at the same id, to a new process of the
 * canon it was started from, on the same run, as a handover to a newly installed canon does (BR-2704); the new process
 * waits on and parks (BR-2707). Synchronous: it runs from the signal handler, so the landing's own steps cannot go on
 * meanwhile. True once the new process holds the entry: the run's pid file names it. False, said, when it does not take
 * the entry within HANDOVER_WAIT_MS (it is then killed) or ends first; an entry it took and then left is taken back.
 */
export function handOverSync(ws: Workspace, r: Reexec, s: Standing, say: Say): boolean {
  const binding = r.binding();
  const handover: Handover = { v: 1, entry: s.entry, from: r.lander, actor: ws.actor, worktree: ws.root, subject: s.subject, branch: s.branch, close: s.close, prior: binding?.prior ?? null, deadline: s.deadline, queued: s.queued, build: canonBuild(), installed: r.watch.started.path };
  const path = join(r.run, "handover.json");
  let child: Subprocess;
  try {
    writeFileSync(`${path}.tmp`, JSON.stringify(handover));
    renameSync(`${path}.tmp`, path);
    const out = openSync(join(r.run, "out"), "a");
    const errs = openSync(join(r.run, "err"), "a");
    try {
      // reason: started like the landing itself, as BR-2704 starts a newly installed canon (BR-2390)
      child = Bun.spawn([...landCommand(), "work", "land", ...r.argv], { cwd: process.cwd(), stdout: out, stderr: errs, stdin: "ignore", detached: true, env: { ...(process.env as Record<string, string>), [RUN_ENV]: `${process.pid}:${r.run}`, [HANDOVER_ENV]: path } });
    } finally {
      closeSync(out);
      closeSync(errs);
    }
  } catch (e) {
    say(`canon: the process to wait on at this landing's place could not be started: ${(e as Error).message}`);
    return false;
  }
  const until = Date.now() + HANDOVER_WAIT_MS;
  const beat = waitPollMs(ws.config.landerStaleMs);
  let beaten = Date.now();
  for (;;) {
    // reason: this loop is synchronous, so the event loop that records the child's exit never runs; the process table says it (BR-2724)
    const ended = exitedOf(child) || childEnded(child.pid) === true;
    const held = entryHolder(ws.db, s.entry);
    if (held?.pid === child.pid && held.pidStart !== null) {
      const taker = { pid: child.pid, start: held.pidStart };
      if (!ended) {
        writeRunProcess(r.run, taker);
        return true;
      }
      // reason: it took the entry and ended before this landing left; taking it back keeps the entry from a dead lander (BR-2098)
      moveEntry(ws.db, s.entry, taker, r.lander, { worktree: ws.root, actor: ws.actor }, () => {});
      say(`canon: the process started to wait on at this landing's place took queue entry ${s.entry} and then ${howEnded(child)}`);
      return false;
    }
    if (ended) {
      say(`canon: the process started to wait on at this landing's place ${howEnded(child)} before taking queue entry ${s.entry}; what it said is in this landing's standard error`);
      return false;
    }
    if (Date.now() > until) {
      child.kill("SIGKILL");
      say(`canon: the process started to wait on at this landing's place did not take queue entry ${s.entry} within ${HANDOVER_WAIT_MS / 1000} s`);
      return false;
    }
    // reason: nobody beats a waiting entry while this landing hands it over, so it is beaten here, only while still its own (BR-2044)
    if (Date.now() - beaten >= beat) {
      beatWaiting(ws.db, s.entry, r.lander);
      beaten = Date.now();
    }
    // reason: each poll spawns ps, so it polls at a quarter second rather than handOver's 50 ms (C-836)
    Bun.sleepSync(250);
  }
}
