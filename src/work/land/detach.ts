import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { Subprocess } from "bun";
import type { Workspace } from "../workspace.ts";
import { logFile } from "../hooks/hooks.ts";
import { canonCommand } from "../watch/watch.ts";
import { isGone, processOf, type Proc } from "../claims/liveness.ts";
import { attemptIn, closeCommitOf } from "./queue/interrupted.ts";
import { failParked, parkedRun } from "./queue/queue.ts";
import { reopen } from "./finish/finish.ts";
import { EXIT } from "../../invocation/command.ts";
import { git } from "../../kernel/git.ts";
import { groupAlive } from "../verify/stop-groups.ts";
import { hideFromSelf } from "../verify/heavy-step.ts";
import { LAUNCHER_ENV, reviveDispatcher } from "./revive.ts";

/**
 * A landing runs in its own background process; `canon work land` only follows it (D-80, BR-2390..BR-2393). The
 * background landing is `canon work land` itself started with RUN_ENV naming its follower and its run directory, which holds its
 * standard output (`out`), standard error (`err`), its exit code once it ends (`exit`), and `seen` once a follower has
 * printed it to the end.
 */

export const RUN_ENV = "CANON_LAND_RUN";

/** A parked landing's file in its run directory (D-197, BR-2707); removed once the run has its exit code. */
export const PARK_FILE = "park.json";

/**
 * Names the launcher a background landing is started with instead of canon's own executable, e.g. a script that execs
 * canon; replacing that file is then what installs a new canon for the landings it started (BR-2704).
 */
export { LAUNCHER_ENV } from "./revive.ts";

/** The command that starts canon for a background job: the launcher LAUNCHER_ENV names, else canon itself (BR-2390, BR-2704). */
export function landCommand(env: Record<string, string | undefined> = process.env): string[] {
  const launcher = env[LAUNCHER_ENV];
  return launcher ? [launcher] : canonCommand();
}

/**
 * The file whose replacement means a newly installed canon (BR-2704): the launcher, the compiled binary, or the script
 * bun runs, i.e. the last word of landCommand.
 */
export function installedFile(env: Record<string, string | undefined> = process.env): string {
  const command = landCommand(env);
  return command[command.length - 1]!;
}

/**
 * What runs in the background and how it is named to the person following it: the landing (D-80) or a test run (BR-2467).
 * `env` names the variable that marks the background process, `command` what it runs, `noun` what the messages call it.
 */
export interface BackgroundJob {
  readonly env: string;
  readonly command: readonly string[];
  readonly noun: string;
  readonly again: string;
  readonly stop: string;
  readonly dirPrefix: string;
}

export const LANDING: BackgroundJob = { env: RUN_ENV, command: ["work", "land"], noun: "landing", again: "canon work land", stop: "canon work land --stop", dirPrefix: "land-run" };

const POLL_MS = 100;
const GONE_MS = 5_000;

/**
 * This process's run directory when it is the background landing (D-80): RUN_ENV holds `<follower pid>:<dir>`, and the
 * landing is the process whose parent is that follower, or the process that directory's `pid` file names.
 */
export function backgroundRun(env: Record<string, string | undefined> = process.env, parent: number = process.ppid, name: string = RUN_ENV, self: number = process.pid): string | undefined {
  // reason: removed so this process does not read it again, but kept for the floor and hooks it starts (BR-2307); a
  // `canon work land` they run has another parent and is not the landing (BR-2390)
  const value = env === process.env ? hideFromSelf(name) : env[name];
  if (env !== process.env) delete env[name];
  const m = /^(\d+):(.+)$/.exec(value ?? "");
  const dir = m?.[2];
  if (!m || dir === undefined) return undefined;
  if (Number(m[1]) === parent) return dir;
  // reason: a follower killed right after it started the landing leaves it a child of init; the `pid` file it wrote still
  // names the landing, which must not take itself for a landing still starting and follow itself (BR-2390, BR-2392)
  return runProcess(dir)?.pid === self ? dir : undefined;
}

/** False once this landing handed itself over to a newly installed canon, which writes the exit code instead (BR-2704). */
let recording = true;

/** Writes this process's exit code into its run directory as it exits, whichever path it exits by (BR-2390). */
export function recordExit(dir: string): void {
  process.on("exit", (code) => {
    if (!recording) return;
    // reason: an exit handler that throws would hide the landing's own exit code; a follower that finds no `exit` says so (BR-2390)
    try {
      writeFileSync(join(dir, "exit"), String(code));
    } catch {
      /* the follower reports a landing that ended without a recorded result */
    }
    // reason: park.json holds the landing's whole environment; it is not kept once the run is over (D-197)
    rmSync(join(dir, PARK_FILE), { force: true });
  });
}

/**
 * Ends a landing that a newly installed canon took over (BR-2704): no exit code is written, as the run goes on in the
 * process named by the run's `pid` file, which records it.
 */
export function handedOff(): never {
  recording = false;
  process.exit(EXIT.ok);
}

/** The arguments the background landing gets: the same options as the command that starts it. */
export function landArgs(a: { finish?: boolean; timeout?: string; as?: string; critical?: string }): string[] {
  return [...(a.finish ? ["--finish"] : []), ...(a.timeout !== undefined ? ["--timeout", a.timeout] : []), ...(a.critical !== undefined ? ["--critical", a.critical] : []), ...(a.as !== undefined ? ["--as", a.as] : [])];
}

/** Starts the background landing: its own process group, no standard input, its output in a new run directory (D-80). */
export function startBackground(ws: Workspace, args: readonly string[], dir: string = newRunDir(ws), job: BackgroundJob = LANDING): { dir: string; proc: Subprocess } {
  mkdirSync(dir, { recursive: true });
  const out = openSync(join(dir, "out"), "a");
  const err = openSync(join(dir, "err"), "a");
  try {
    // reason: its own process group, so the caller's tool timeout, hang-up or Ctrl-C does not reach the landing (D-80)
    const proc = Bun.spawn([...landCommand(), ...job.command, ...args], { cwd: process.cwd(), stdout: out, stderr: err, stdin: "ignore", detached: true, env: { ...(process.env as Record<string, string>), [job.env]: `${process.pid}:${dir}` } });
    // reason: until the landing records land.start, this file is how another `canon work land` tells it is alive (BR-2392, #172)
    const me = processOf(proc.pid);
    if (me) writeRunProcess(dir, me);
    return { dir, proc };
  } finally {
    closeSync(out);
    closeSync(err);
  }
}

/** A new run directory under the coordination database's logs (BR-2390). */
export function newRunDir(ws: Workspace, prefix: string = LANDING.dirPrefix): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return logFile(ws.db, `${prefix}-${stamp}-${process.pid}`);
}

/** The latest landing from this worktree that ran in the background, with its run directory (BR-2392). */
export function lastRun(ws: Workspace): { id: number; ts: string; dir: string } | undefined {
  const r = ws.db.db.query<{ id: number; ts: string; detail: string }, [string]>("SELECT id, ts, detail FROM events WHERE kind = 'land.start' AND worktree = ? ORDER BY id DESC LIMIT 1").get(ws.root);
  if (!r) return undefined;
  const run = (JSON.parse(r.detail) as { run?: unknown }).run;
  return typeof run === "string" && existsSync(run) ? { id: r.id, ts: r.ts, dir: run } : undefined;
}

/** Names the run's landing process in its `pid` file: the one started, or the one that took it over (BR-2390, BR-2704). */
export function writeRunProcess(dir: string, p: Proc): void {
  writeFileSync(join(dir, "pid"), `${p.pid}\n${p.start}\n`);
}

/** The process a run directory's `pid` file names, once the follower that started it has written it. */
export function runProcess(dir: string): Proc | undefined {
  const p = join(dir, "pid");
  if (!existsSync(p)) return undefined;
  const [pid, start] = readFileSync(p, "utf8").split("\n");
  return pid && start ? { pid: Number(pid), start } : undefined;
}

/**
 * A landing another `canon work land` started from this worktree that has not recorded `land.start` yet (BR-2392, #172):
 * the latest `land.spawn` of this worktree with no `land.start` of the same run after it, whose run has no exit code and
 * whose landing process is alive, or, before that process is written down, whose starting `canon work land` is alive.
 */
function startingRun(ws: Workspace): { ts: string; dir: string; ended: boolean } | undefined {
  const r = ws.db.db.query<{ id: number; ts: string; detail: string }, [string]>("SELECT id, ts, detail FROM events WHERE kind = 'land.spawn' AND worktree = ? ORDER BY id DESC LIMIT 1").get(ws.root);
  if (!r) return undefined;
  const run = (JSON.parse(r.detail) as { run?: unknown }).run;
  if (typeof run !== "string") return undefined;
  const started = ws.db.db.query<{ one: number }, [number, string, string]>("SELECT 1 AS one FROM events WHERE id > ? AND kind = 'land.start' AND worktree = ? AND json_extract(detail, '$.run') = ? LIMIT 1").get(r.id, ws.root, run);
  if (started) return undefined;
  // reason: a landing that ended before land.start (e.g. refused as claimed) is reported like any unseen result (BR-2392)
  if (exitOf(run) !== undefined) return existsSync(join(run, "seen")) ? undefined : { ts: r.ts, dir: run, ended: true };
  const proc = runProcess(run);
  if (proc) return isGone(proc) === false ? { ts: r.ts, dir: run, ended: false } : undefined;
  // reason: a starter killed before it started the landing leaves no landing; it is not waited for (BR-2392)
  const d = JSON.parse(r.detail) as { pid?: unknown; pid_start?: unknown };
  const starter = typeof d.pid === "number" && typeof d.pid_start === "string" ? { pid: d.pid, start: d.pid_start } : undefined;
  return starter && isGone(starter) === false ? { ts: r.ts, dir: run, ended: false } : undefined;
}

/** Copies what a stream file gained since `at` to the file descriptor `fd`; returns the new offset. */
function drain(path: string, fd: number, at: number): number {
  if (!existsSync(path)) return at;
  const f = openSync(path, "r");
  try {
    const size = fstatSync(f).size;
    if (size <= at) return at;
    const buf = Buffer.alloc(size - at);
    const n = readSync(f, buf, 0, buf.length, at);
    writeSync(fd, buf.subarray(0, n));
    return at + n;
  } finally {
    closeSync(f);
  }
}

export function exitOf(dir: string): number | undefined {
  const p = join(dir, "exit");
  if (!existsSync(p)) return undefined;
  const text = readFileSync(p, "utf8").trim();
  const n = Number(text);
  return text !== "" && Number.isInteger(n) ? n : undefined;
}

/** The background landing's process: the subprocess this follower started, or the process `land.start` recorded. */
export type Lander = { readonly proc: Subprocess } | { readonly recorded: Proc } | { readonly over: true };

const pidOf = (l: Lander): number | null => ("proc" in l ? l.proc.pid : "recorded" in l ? l.recorded.pid : null);

const ended = (l: Lander): boolean => ("proc" in l ? l.proc.exitCode !== null || l.proc.signalCode !== null : "recorded" in l ? isGone(l.recorded) === true : true);

/** Waits until the landing process has ended; a recorded process is given at most GONE_MS, as its exit code is already known. */
async function gone(l: Lander): Promise<void> {
  if ("proc" in l) await l.proc.exited;
  else if ("recorded" in l) for (const until = Date.now() + GONE_MS; isGone(l.recorded) === false && Date.now() < until; ) await Bun.sleep(POLL_MS / 4);
}

/** How often a follower reads a parked landing's output: it rarely changes while the dispatcher waits for it (D-197). */
const PARKED_POLL_MS = 1_000;
/** How long a follower waits for a new dispatcher to name itself in a parked run whose dispatcher is gone (BR-2710). */
const REVIVE_WAIT_MS = 10_000;

/** Whether this run's landing is parked with the landing dispatcher: its entry is waiting or landing with `parked` naming the run. */
export const isParkedRun = (ws: Workspace, dir: string): boolean => parkedRun(ws.db, dir);

/**
 * Follows a background landing (BR-2390): prints its standard output and standard error as they grow, from the start,
 * and returns its exit code once it ends, marking it seen. It follows the process the run's `pid` file names at each
 * read, so it goes on across a handover (BR-2704), parking with the landing dispatcher and the landing process the
 * dispatcher starts again (D-197); while the landing is parked it reads once a second and starts the dispatcher again
 * when it is gone (BR-2710). A landing whose process ended without writing its exit code (killed where no handler runs)
 * returns 75 with what to do next. A SIGINT, SIGTERM or SIGHUP to the follower only detaches it (BR-2391).
 */
/** The signals that only detach a follower (BR-2391). */
const DETACH_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
/** Signals that came before `follow` took over: they detach it the moment it does, instead of killing the process (#402, BR-2391). */
const held: NodeJS.Signals[] = [];
const holdSignal = (signal: NodeJS.Signals) => void held.push(signal);

/** From now on a detaching signal is held until `follow` takes over, so one that comes while the landing is being started never kills (#402, BR-2391). */
export function holdDetachSignals(): void {
  for (const s of DETACH_SIGNALS) process.on(s, holdSignal);
}

export async function follow(ws: Workspace, dir: string, lander: Lander, pid: number | null, job: BackgroundJob = LANDING): Promise<number> {
  let following = lander;
  let shown = pid;
  let out = 0;
  let err = 0;
  const detach = (signal: NodeJS.Signals) => {
    out = drain(join(dir, "out"), 1, out);
    err = drain(join(dir, "err"), 2, err);
    writeSync(2, `canon: detached (${signal}); the ${job.noun} goes on in the background${shown !== null ? ` (process ${shown})` : ""}. Follow it again: ${job.again} (in ${ws.root}); stop it: ${job.stop}\n`);
    process.exit(EXIT.timeout);
  };
  for (const s of DETACH_SIGNALS) {
    process.on(s, detach);
    process.off(s, holdSignal);
  }
  if (held.length > 0) detach(held[0]!);
  // reason: the process the run's pid file names now, when it is another live one than the one followed (BR-2704, D-197)
  const switched = (): boolean => {
    const next = runProcess(dir);
    if (!next || next.pid === pidOf(following) || isGone(next) !== false) return false;
    following = { recorded: next };
    shown = next.pid;
    return true;
  };
  try {
    for (;;) {
      out = drain(join(dir, "out"), 1, out);
      err = drain(join(dir, "err"), 2, err);
      const code = exitOf(dir);
      const parked = job === LANDING && code === undefined && isParkedRun(ws, dir);
      if (parked) reviveDispatcher(ws.db, ws.primary);
      if (code === undefined && runProcess(dir)?.pid !== pidOf(following)) switched();
      if (code !== undefined || ended(following)) {
        // reason: the exit file is written as the process exits, so it is read once more after the process is seen gone (BR-2390)
        const last = code ?? exitOf(dir);
        // reason: a landing that handed itself over (to a newly installed canon, BR-2704, or to the landing dispatcher, D-197)
        // ends without an exit code after naming the process that took over in the run's pid file; the run goes on there
        if (last === undefined && switched()) continue;
        // reason: a parked landing whose dispatcher is gone waits for a new one to name itself in the pid file (BR-2710)
        if (last === undefined && job === LANDING && isParkedRun(ws, dir)) {
          const until = Date.now() + REVIVE_WAIT_MS;
          let back = false;
          while (!back && Date.now() < until && exitOf(dir) === undefined) {
            reviveDispatcher(ws.db, ws.primary, { probe: true });
            await Bun.sleep(POLL_MS * 2);
            back = switched();
          }
          if (back || exitOf(dir) !== undefined) continue;
        }
        // reason: the exit code may be written by the landing process the dispatcher started, after the follower last looked at the pid file
        if (last !== undefined) switched();
        out = drain(join(dir, "out"), 1, out);
        err = drain(join(dir, "err"), 2, err);
        writeFileSync(join(dir, "seen"), "");
        // reason: the exit file is written just before the process ends; returning only once it is gone leaves no landing process behind the command (BR-2390)
        await gone(following);
        if (last !== undefined) return last;
        writeSync(2, `canon: the ${job.noun} process${shown !== null ? ` ${shown}` : ""} ended without recording a result (killed where no handler runs); run ${job.again} again: it says what was left and cleans it up\n`);
        return EXIT.timeout;
      }
      await Bun.sleep(parked ? PARKED_POLL_MS : POLL_MS);
    }
  } finally {
    for (const s of DETACH_SIGNALS) process.off(s, detach);
  }
}

/**
 * `canon work land` without RUN_ENV (BR-2390, BR-2392): follows this worktree's landing still running in the
 * background, or reports one that ended while no follower printed its end; otherwise starts a new background landing
 * and follows it. Returns the exit code.
 */
export async function landInBackground(ws: Workspace, args: readonly string[]): Promise<number> {
  // reason: the handlers follow installs come after the landing is spawned and its process looked up; a signal in between must detach too (#402, BR-2391)
  holdDetachSignals();
  type Decision =
    | { readonly starting: { ts: string; dir: string } }
    | { readonly running: { ts: string; dir: string }; readonly proc: Proc }
    | { readonly unseen: { ts: string; dir: string } }
    | { readonly spawn: string };
  // reason: deciding that no landing runs and recording the one about to start happen in one write transaction, so two
  // `canon work land` started together cannot both start a landing for this worktree (BR-2392, #172)
  const decided = ws.db.db.transaction((): Decision => {
    const starting = startingRun(ws);
    if (starting) return starting.ended ? { unseen: starting } : { starting };
    const last = lastRun(ws);
    if (last) {
      const a = attemptIn(ws.db, ws.config.main, ws.root);
      if (a && a.id === last.id && a.state === "running" && a.pid !== null && a.pidStart !== null) return { running: last, proc: { pid: a.pid, start: a.pidStart } };
      // reason: a landing parked with the landing dispatcher still runs; it is followed through the process its run names (BR-2392, D-197)
      const named = a?.state === "parked" && a.id === last.id ? runProcess(last.dir) : undefined;
      if (named) return { running: last, proc: named };
      if (exitOf(last.dir) !== undefined && !existsSync(join(last.dir, "seen"))) return { unseen: last };
    }
    const dir = newRunDir(ws);
    mkdirSync(dir, { recursive: true });
    const me = processOf(process.pid);
    ws.db.event(ws.actor, "land.spawn", null, { run: dir, pid: me?.pid ?? null, pid_start: me?.start ?? null });
    return { spawn: dir };
  }).immediate();
  if ("starting" in decided) {
    writeSync(2, `canon: the landing started ${decided.starting.ts} from this worktree is still starting; following it instead of starting another\n`);
    let proc = runProcess(decided.starting.dir);
    for (let i = 0; !proc && i < 50; i++) {
      await Bun.sleep(POLL_MS);
      proc = runProcess(decided.starting.dir);
    }
    return follow(ws, decided.starting.dir, proc ? { recorded: proc } : { over: true }, proc?.pid ?? null);
  }
  if ("running" in decided) {
    writeSync(2, `canon: the landing started ${decided.running.ts} from this worktree is still running (process ${decided.proc.pid}); following it instead of starting another\n`);
    return follow(ws, decided.running.dir, { recorded: decided.proc }, decided.proc.pid);
  }
  if ("unseen" in decided) {
    writeSync(2, `canon: the landing started ${decided.unseen.ts} from this worktree ended while nothing followed it; its output follows. Run canon work land again to land anew\n`);
    return follow(ws, decided.unseen.dir, { over: true }, null);
  }
  const { dir, proc } = startBackground(ws, args, decided.spawn);
  return follow(ws, dir, { proc }, proc.pid);
}

/**
 * `canon work land --stop` (BR-2393): SIGTERM to this worktree's running landing, which gives its turn up (BR-2099);
 * waits for it to end and prints its output. 0 once stopped; not found when no landing is running here.
 */
export async function stopLanding(ws: Workspace): Promise<{ ok: true; code: number } | { ok: false; code: "not_found" | "io"; message: string }> {
  const first = attemptIn(ws.db, ws.config.main, ws.root);
  // reason: a parked landing is given up by this process itself; the landing dispatcher is never signalled (BR-2393, D-197)
  if (first?.state === "parked" && first.parked) {
    const stopped = await stopParked(ws, first.parked.run, first.ts);
    if (stopped) return stopped;
  }
  const a = attemptIn(ws.db, ws.config.main, ws.root);
  if (!a || a.state !== "running" || a.pid === null || a.pidStart === null) return { ok: false, code: "not_found", message: `no landing is running from this worktree (${ws.root})` };
  try {
    process.kill(a.pid, "SIGTERM");
  } catch (e) {
    return { ok: false, code: "io", message: `cannot signal the landing process ${a.pid}: ${(e as Error).message}` };
  }
  const run = lastRun(ws);
  const recorded = { pid: a.pid, start: a.pidStart };
  if (run && run.id === a.id) await follow(ws, run.dir, { recorded }, a.pid);
  else while (isGone(recorded) !== true) await Bun.sleep(POLL_MS);
  // reason: a command the landing stopped mid-way may leave a file half changed; `git commit -a` would record it (BR-2393, #262)
  const changed = git(ws.root, "-c", "core.quotePath=false", "diff", "--name-only", "HEAD");
  if (changed.ok && changed.value !== "") {
    const files = changed.value.split("\n");
    const more = files.length > 10 ? ` and ${files.length - 10} more` : "";
    writeSync(2, `canon: tracked files differ from HEAD after the landing stopped: ${files.slice(0, 10).join(", ")}${more}; a command it stopped may have left them half changed: look at git diff before committing\n`);
  }
  const left = leftRunning(ws, a.id);
  if (left.length > 0) {
    return { ok: false, code: "io", message: `the landing started ${a.ts} (process ${a.pid}) ended, but process group(s) it started still run after SIGKILL: ${left.join(", ")}; stop them with ${left.map((g) => `kill -KILL -${g}`).join("; ")}` };
  }
  writeSync(1, `stopped the landing started ${a.ts} (process ${a.pid})\n`);
  return { ok: true, code: EXIT.ok };
}

/**
 * `--stop` for a landing parked with the landing dispatcher (BR-2393, D-197): in one write transaction its entry, still
 * waiting (or with its turn just taken) under this run, is failed as `killed`, keeping its place (BR-2099, BR-2368), and
 * `land.killed` is recorded; then this process takes the close commit back, puts the claim back on the session process,
 * writes the run's exit code 143 and prints the run. An entry a leader has locked in a batch is waited for until the
 * batch settles. Undefined when the landing left for a landing process meanwhile: that one is signalled as before.
 */
async function stopParked(ws: Workspace, run: string, since: string): Promise<{ ok: true; code: number } | undefined> {
  const park = readHandoverFile(join(run, PARK_FILE));
  const keepMs = park?.park?.keepMs ?? ws.config.landKeepPlaceMs;
  let said = false;
  for (;;) {
    const r = ws.db.db.transaction(() => {
      const row = ws.db.db.query<{ id: number; state: string; batch: number | null; pid: number | null; pid_start: string | null; subject: string | null }, [string]>("SELECT id, state, batch, pid, pid_start, subject FROM queue WHERE parked = ? AND state IN ('waiting','landing') ORDER BY id DESC LIMIT 1").get(run);
      if (!row) return undefined;
      if (row.state === "landing" && row.batch !== null) return "locked" as const;
      const failed = failParked(ws.db, row.id, run, keepMs);
      if (!failed) return undefined;
      ws.db.event(ws.actor, "land.killed", row.subject, { signal: "SIGTERM", parked: true, entry: row.id, ...(failed.until ? { keeps_place_until: failed.until } : {}) });
      return { row, until: failed.until };
    }).immediate();
    if (r === undefined) return undefined;
    if (r === "locked") {
      if (!said) writeSync(2, "canon: the parked landing is locked in a batch whose leader is moving main; waiting for the batch to settle\n");
      said = true;
      await Bun.sleep(POLL_MS * 5);
      continue;
    }
    const lines: string[] = [];
    const say = (l: string) => lines.push(l);
    if (r.until) say(`landing stopped by canon work land --stop while parked; this landing keeps its place in the queue until ${r.until}: landing again from this worktree before then puts it back ahead of the landings queued after it`);
    if (park?.close) {
      const close = closeCommitOf(ws.root, park.subject);
      if (close) reopen(ws.root, close, say);
    }
    // reason: the claim named the dispatcher while the landing was parked; it names the session process again (BR-2142)
    if (park?.prior && r.row.pid !== null && r.row.pid_start !== null) ws.db.db.query("UPDATE claims SET pid = ?, pid_start = ?, version = version + 1 WHERE worktree = ? AND holder = ? AND pid = ? AND pid_start = ?").run(park.prior.pid, park.prior.pid_start, ws.root, park.actor, r.row.pid, r.row.pid_start);
    appendFileSync(join(run, "out"), lines.map((l) => `${l}\n`).join(""));
    writeFileSync(join(run, "exit"), "143");
    rmSync(join(run, PARK_FILE), { force: true });
    drain(join(run, "out"), 1, 0);
    drain(join(run, "err"), 2, 0);
    writeFileSync(join(run, "seen"), "");
    writeSync(1, `stopped the landing started ${since}, parked with the landing dispatcher (queue entry ${r.row.id})\n`);
    return { ok: true, code: EXIT.ok };
  }
}

/** A handover or park file, or undefined when it cannot be read. */
function readHandoverFile(path: string): { subject: string | null; actor: string; close: boolean; prior: { pid: number; pid_start: string } | null; park?: { keepMs: number } } | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as ReturnType<typeof readHandoverFile>;
  } catch {
    return undefined;
  }
}

/**
 * The process groups the landing whose `land.start` is event `start` recorded as still running after SIGKILL when it was
 * stopped (`left_running` of its `land.killed`, BR-2099), that still have a process now (BR-2393).
 */
export function leftRunning(ws: Workspace, start: number): number[] {
  const r = ws.db.db.query<{ detail: string }, [number, string]>("SELECT detail FROM events WHERE id > ? AND kind = 'land.killed' AND worktree = ? ORDER BY id LIMIT 1").get(start, ws.root);
  if (!r) return [];
  const groups = (JSON.parse(r.detail) as { left_running?: unknown }).left_running;
  return Array.isArray(groups) ? groups.filter((g): g is number => typeof g === "number" && g > 1 && groupAlive(g)) : [];
}
