import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { CoordDb } from "../db.ts";
import type { Subprocess } from "bun";
import { isGone, type Proc } from "../claims/liveness.ts";

/**
 * The landing dispatcher's registration and how it is started (D-197, BR-NEW-1, BR-NEW-5). At most one dispatcher per
 * coordination database waits for every parked landing; it is registered in the one-row `land_dispatcher` table and
 * started on demand. Kept free of the landing's own code: every command that opens the coordination database checks
 * here, cheaply, whether parked landings have lost their dispatcher.
 */

/** Names the launcher background canon processes are started with (BR-2704); the dispatcher is started with it too. */
export const LAUNCHER_ENV = "CANON_LAND_LAUNCHER";

/** Names the dispatcher a new dispatcher takes over from when a new canon was installed (`<pid>\t<start>`, BR-2704, D-197). */
export const DISPATCH_FROM_ENV = "CANON_DISPATCH_FROM";

/** Set in the dispatcher's own environment: the workspace it opens does not start another dispatcher while it starts up (BR-NEW-5). */
const DISPATCHING_ENV = "CANON_DISPATCHING";

/** The variables a background landing reads about itself; a dispatcher started from one must not inherit them. */
const OWN_VARIABLES = ["CANON_LAND_RUN", "CANON_LAND_HANDOVER", "CANON_LAND_UNPARK", DISPATCH_FROM_ENV, DISPATCHING_ENV];

export interface Registration {
  readonly pid: number;
  readonly pid_start: string;
  readonly build: string;
  readonly beat: string;
  readonly started_at: string;
}

export function registration(db: CoordDb): Registration | undefined {
  return db.db.query<Registration, []>("SELECT pid, pid_start, build, beat, started_at FROM land_dispatcher WHERE id = 1").get() ?? undefined;
}

/** How often the dispatcher runs a round, at most, as a waiting landing tries for its turn (BR-2044). */
export const DISPATCH_POLL_MS = 2000;

/** The command that starts canon: the launcher, else this canon's executable or its source run by bun (BR-2390, BR-2704). */
export function canonLaunch(env: Record<string, string | undefined> = process.env): string[] {
  const launcher = env[LAUNCHER_ENV];
  if (launcher) return [launcher];
  // reason: the same answer as canonCommand in work/watch, written here so every command can load this file cheaply (D-197)
  if (import.meta.dir.startsWith("/$bunfs")) return [process.execPath];
  const source = join(import.meta.dir, "..", "..", "invocation", "main.ts");
  return [process.execPath, existsSync(source) ? source : Bun.main];
}

/**
 * The checkout the dispatcher runs in: the primary checkout, `<common dir>/..` when the common dir is `.git`, or `fallback`
 * (a parked entry's worktree) otherwise; the dispatcher moves to the primary checkout itself once it opened the workspace.
 */
export function dispatcherHome(db: CoordDb, fallback: string): string {
  const common = dirname(dirname(db.db.filename));
  const primary = dirname(common);
  return basename(common) === ".git" && existsSync(primary) ? primary : fallback;
}

/** When this process last started a dispatcher: one start per process within START_GAP_MS, so a follower polling does not start many. */
let startedAt = 0;
const START_GAP_MS = 5_000;

/** The log the dispatcher writes, beside the coordination database (BR-NEW-1). */
export const dispatcherLog = (db: CoordDb): string => join(dirname(db.db.filename), "logs", "land-dispatcher.log");

/**
 * Starts `canon work land --dispatch` in its own process group, no standard input, output in the dispatcher log, unless a
 * registered dispatcher is alive (BR-NEW-1). Never waits for it. `from` names the dispatcher it takes over from (BR-2704).
 * An error says why it could not be started.
 */
export function startDispatcher(db: CoordDb, cwd: string, opts: { readonly from?: Proc; readonly force?: boolean; readonly env?: Record<string, string | undefined> } = {}): { readonly started: boolean; readonly proc?: Subprocess; readonly error?: string } {
  const reg = registration(db);
  if (!opts.from && reg && isGone({ pid: reg.pid, start: reg.pid_start }) !== true) return { started: false };
  if (!opts.force && !opts.from && Date.now() - startedAt < START_GAP_MS) return { started: false };
  const base = opts.env ?? process.env;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined && !OWN_VARIABLES.includes(k)) env[k] = v;
  if (opts.from) env[DISPATCH_FROM_ENV] = `${opts.from.pid}\t${opts.from.start}`;
  env[DISPATCHING_ENV] = "1";
  const log = dispatcherLog(db);
  try {
    mkdirSync(dirname(log), { recursive: true });
    const fd = openSync(log, "a");
    try {
      // reason: its own process group, so a signal to the session or landing that started it does not stop it (BR-NEW-1)
      const p = Bun.spawn([...canonLaunch(env), "work", "land", "--dispatch"], { cwd, stdout: fd, stderr: fd, stdin: "ignore", detached: true, env });
      p.unref();
      startedAt = Date.now();
      return { started: true, proc: p };
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    return { started: false, error: `the landing dispatcher could not be started: ${(e as Error).message}` };
  }
}

/**
 * The cheap check every command that opens the coordination database makes (BR-NEW-5): a parked landing is waiting or
 * landing, and the registered dispatcher has not beaten for two rounds → its process is probed (D-11) and, gone, a new
 * dispatcher is started, not waited for. One query when nothing is parked.
 */
export function reviveDispatcher(db: CoordDb, cwd?: string, opts: { readonly probe?: boolean } = {}): { readonly started: boolean; readonly error?: string } {
  if (process.env[DISPATCHING_ENV] === "1") return { started: false };
  // reason: the same open parked entries as OPEN_PARKED in queue.ts, written out so this file stays free of the queue's code
  const rows = db.db.query<{ worktree: string; pid: number | null; pid_start: string | null }, [string]>("SELECT worktree, pid, pid_start FROM queue WHERE parked IS NOT NULL AND (state IN ('waiting','landing','landed','failed') OR (state = 'abandoned' AND keep_until >= ?))").all(new Date().toISOString());
  const parked = rows[0];
  if (!parked) return { started: false };
  const reg = registration(db);
  // reason: with no dispatcher registered, a live holder is a landing asking to park, which starts one itself; only an
  // entry whose holder is gone needs one started here, so commands run meanwhile do not start one each (BR-NEW-5)
  if (!reg && rows.every((r) => r.pid !== null && r.pid_start !== null && isGone({ pid: r.pid, start: r.pid_start }) === false)) return { started: false };
  // reason: `probe` is a follower that saw the process its run names end: it probes at once instead of waiting for the beat to age (BR-NEW-5)
  if (reg && !opts.probe && Date.now() - Date.parse(reg.beat) < 2 * DISPATCH_POLL_MS) return { started: false };
  if (reg && isGone({ pid: reg.pid, start: reg.pid_start }) !== true) return { started: false };
  return startDispatcher(db, cwd ?? dispatcherHome(db, parked.worktree));
}
