import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Say, Workspace } from "../workspace.ts";
import type { Proc } from "../claims/liveness.ts";
import type { LanderBinding } from "../claims/claims.ts";
import { canonBuild } from "../../kernel/build.ts";
import { err, ok, type Result } from "../../kernel/result.ts";
import { hideFromSelf, heavyEnv } from "../verify/heavy-step.ts";
import { entryHolder, requestPark, unparkEntry, waitPollMs, withdrawPark, beatWaiting } from "./queue/queue.ts";
import { closeCommitOf } from "./queue/interrupted.ts";
import { PARK_FILE, writeRunProcess, RUN_ENV } from "./detach.ts";
import { HANDOVER_ENV, type Handover, type TakenOver } from "./reexec.ts";
import { dispatcherLog, startDispatcher } from "./revive.ts";

/**
 * Parking (D-197, BR-NEW-2, BR-NEW-4): a background landing waiting in the queue hands its entry and claim to the
 * repository's landing dispatcher at the same safe point where it would hand over to a newly installed canon (BR-2704),
 * and exits; the dispatcher waits on its behalf and, once there is something to do, starts a landing process that takes
 * the entry back and goes on with the existing code.
 */

export { PARK_FILE } from "./detach.ts";

/** Names the dispatcher that started a landing to go on with a parked one (`<pid>\t<start>`, BR-NEW-4). */
export const UNPARK_ENV = "CANON_LAND_UNPARK";

/**
 * Set to 0, a background landing never parks and waits itself as before D-197: for the tests of what a landing waiting
 * itself does (BR-2704); a landing started with it inherits it.
 */
export const NO_PARK_ENV = "CANON_LAND_PARK";

/** How long a landing waits for the dispatcher to take its entry before it keeps waiting itself (BR-NEW-2). */
export const PARK_WAIT_MS = 60_000;

/** How long after that it tries again (BR-NEW-2). */
export const PARK_RETRY_MS = 10 * 60_000;

/** The parking side of a background landing: its run, options, process and claim binding, and when it may park next. */
export interface Parking {
  readonly run: string;
  readonly argv: readonly string[];
  readonly lander: Proc;
  readonly binding: () => LanderBinding | undefined;
  /** Not before this time (ms since the epoch): set after the dispatcher did not take the entry. */
  notBefore: number;
  /** Told the run while the landing parks, undefined once it no longer does, so its signal handler knows (BR-2099). */
  readonly onPark: (run: string | undefined) => void;
}

/** Where the waiting landing stands when it parks. */
export interface ParkStanding {
  readonly entry: number;
  readonly subject: string | null;
  readonly branch: string;
  readonly close: boolean;
  readonly deadline: number;
  readonly queued: number;
}

/** Writes `park.json` readable by this user only (BR-NEW-2): it holds the landing's whole environment. */
export function writePark(path: string, park: Handover): void {
  writeFileSync(`${path}.tmp`, JSON.stringify(park), { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

/** The environment the landing was started with, without the variables that say what this process is (BR-NEW-4). */
function startedEnv(): Record<string, string> {
  const env = { ...heavyEnv({}) };
  // reason: heavyEnv marks project commands of a heavy step; the landing started again is no such command (BR-2630)
  delete env["CANON_HEAVY_STEP"];
  for (const k of [RUN_ENV, HANDOVER_ENV, UNPARK_ENV]) delete env[k];
  return env;
}

/**
 * Parks the waiting landing (BR-NEW-2): writes `park.json`, marks its entry parked, makes sure the dispatcher runs, then
 * waits up to PARK_WAIT_MS for it to take the entry, beating the entry while it is still its own. True once the dispatcher
 * holds it: the run's `pid` names the dispatcher and the caller ends without an exit code (handedOff). False when it was
 * not taken, said; the landing keeps waiting and tries again after PARK_RETRY_MS.
 */
export async function park(ws: Workspace, p: Parking, s: ParkStanding, say: Say): Promise<boolean> {
  const binding = p.binding();
  const path = join(p.run, PARK_FILE);
  const record: Handover = {
    v: 1, entry: s.entry, from: p.lander, actor: ws.actor, worktree: ws.root, subject: s.subject, branch: s.branch, close: s.close, prior: binding?.prior ?? null, deadline: s.deadline, queued: s.queued, build: canonBuild(), installed: "",
    park: { run: p.run, argv: [...p.argv], env: startedEnv(), main: ws.config.main, staleMs: ws.config.landerStaleMs, keepMs: ws.config.landKeepPlaceMs, leaseMs: ws.config.claimLeaseMs, at: Date.now() },
  };
  const giveUp = (why: string): false => {
    p.notBefore = Date.now() + PARK_RETRY_MS;
    rmSync(path, { force: true });
    say(`canon: the landing dispatcher did not take this landing: ${why}; it keeps waiting itself at its place and tries again in ${PARK_RETRY_MS / 60_000} minutes`);
    return false;
  };
  try {
    writePark(path, record);
  } catch (e) {
    return giveUp(`${PARK_FILE} could not be written: ${(e as Error).message}`);
  }
  if (!requestPark(ws.db, s.entry, p.lander, p.run)) {
    rmSync(path, { force: true });
    return false;
  }
  const started = startDispatcher(ws.db, ws.primary, { force: true });
  const until = Date.now() + PARK_WAIT_MS;
  const beat = waitPollMs(ws.config.landerStaleMs);
  let beaten = Date.now();
  for (;;) {
    const held = entryHolder(ws.db, s.entry);
    if (!held) return giveUp("its queue entry is gone");
    if (held.pid !== p.lander.pid || held.pidStart !== p.lander.start) {
      if (held.pid !== null && held.pidStart !== null) writeRunProcess(p.run, { pid: held.pid, start: held.pidStart });
      say(`canon: parked with the repository's landing dispatcher (process ${held.pid}); it waits there at the same place`);
      return true;
    }
    if (Date.now() > until) {
      // reason: the request is taken back only while the entry is still this landing's; otherwise the dispatcher took it just now
      if (withdrawPark(ws.db, s.entry, p.lander)) return giveUp(started.error ?? `it did not take queue entry ${s.entry} within ${PARK_WAIT_MS / 1000} s (log: ${dispatcherLog(ws.db)})`);
      continue;
    }
    // reason: this landing does not try for its turn while it parks, so it beats its entry here, only while still its own (BR-2044)
    if (Date.now() - beaten >= beat) {
      beatWaiting(ws.db, s.entry, p.lander);
      beaten = Date.now();
    }
    await Bun.sleep(100);
  }
}

/** The dispatcher a landing was started to go on for, taken out of the environment so nothing it starts sees it. */
export function unparkFrom(): Proc | undefined {
  const value = hideFromSelf(UNPARK_ENV);
  const m = /^(\d+)\t(.+)$/.exec(value ?? "");
  return m ? { pid: Number(m[1]), start: m[2]! } : undefined;
}

/**
 * The side of the landing the dispatcher started (BR-NEW-4): checks the parked landing is this worktree's, actor's,
 * change's and branch's, then takes its entry and the claim bound to the dispatcher in one write transaction, clearing
 * `parked` and recording `land.start` (this process, the same run, `unpark_of`). `turn` says the dispatcher took the turn
 * for it, so it lands now without trying again (BR-2122). Nothing changes on an error.
 */
export function unparkTakeOver(ws: Workspace, h: Handover, from: Proc | undefined, at: { readonly subject: string | null; readonly branch: string; readonly lander: Proc | undefined; readonly run: string }): Result<TakenOver & { readonly turn: boolean }> {
  const lander = at.lander;
  if (!lander) return err("io", "this process's start time cannot be read, so it cannot hold the queue entry (D-11)");
  if (!from) return err("io", `no landing dispatcher is named (${UNPARK_ENV}), so there is nobody to take the parked landing from`);
  if (h.worktree !== ws.root) return err("io", `the parked landing is for ${h.worktree}, not ${ws.root}`);
  if (h.actor !== ws.actor) return err("io", `the parked landing is for ${h.actor}, but this process acts as ${ws.actor}`);
  if (h.subject !== at.subject) return err("io", `the parked landing is for ${h.subject ?? "no claim"}, but this worktree holds ${at.subject ?? "none"}`);
  if (h.branch !== at.branch) return err("io", `the parked landing is for branch ${h.branch}, but ${at.branch} is checked out`);
  const close = h.close ? closeCommitOf(ws.root, h.subject) : undefined;
  if (h.close && !close) return err("io", `the parked landing made its close commit, but it is not the top commit of ${h.branch}`);
  const taken = unparkEntry(ws.db, h.entry, from, lander, { worktree: ws.root, actor: ws.actor }, () => {
    // reason: the latest land.start names this process and the run, so status, --stop and a follower find it (BR-2307, BR-2392)
    ws.db.event(ws.actor, "land.start", h.subject, { pid: lander.pid, pid_start: lander.start, run: at.run, unpark_of: h.entry });
  });
  if (!taken) {
    const now = entryHolder(ws.db, h.entry);
    return err("io", `queue entry ${h.entry} is no longer parked with the landing dispatcher (process ${from.pid}): ${!now ? "there is no such entry" : `process ${now.pid} holds it, ${now.state}`}`);
  }
  // reason: until this process took it, the run's pid named the dispatcher; a follower follows this process now (BR-2390)
  writeRunProcess(at.run, lander);
  const binding = taken.claim && h.prior ? { worktree: ws.root, actor: ws.actor, lander, prior: h.prior } : undefined;
  return ok({ entry: h.entry, close, binding, deadline: h.deadline, queued: h.queued, turn: taken.state === "landing" && taken.batch === null });
}

/** Whether background landings park (BR-NEW-2); off only where NO_PARK_ENV is 0. */
export const parkingOn = (env: Record<string, string | undefined> = process.env): boolean => env[NO_PARK_ENV] !== "0";
