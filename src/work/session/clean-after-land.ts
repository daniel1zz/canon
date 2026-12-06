import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { CoordDb } from "../db.ts";
import type { Say, Workspace } from "../workspace.ts";
import { logFile } from "../hooks/hooks.ts";
import { canonCommand } from "../watch/watch.ts";
import { err, ok, type Result } from "../../kernel/result.ts";
import { isChore } from "./subject.ts";
import { clean } from "./session.ts";
import { isGone, processOf } from "../claims/liveness.ts";

/**
 * The landed worktree removed after `canon work land --finish` (BR-2486, #228): a background `canon work clean <subject>
 * --after-landing`, started once main holds the work, removes it under the same conditions as `canon work clean` (BR-2019).
 * The landing's own processes, and the shell it was run from, sit inside the worktree until they exit, so it waits for them.
 */

/** Set to 0, neither `land --finish` nor `stop --release` starts the background removal (tests run it themselves). */
export const CLEAN_AFTER_LAND_ENV = "CANON_CLEAN_AFTER_LAND";

/** The last line of a finished removal's log. */
export const CLEAN_DONE = "clean: done";

/** Seconds between the tries while a process is still inside: about two minutes in all (BR-2486). */
export const CLEAN_RETRY_DELAYS_MS: readonly number[] = [1000, 2000, 4000, 8000, 15000, 30000, 30000, 30000];

export const cleanLog = (db: CoordDb, subject: string): string => logFile(db, `clean-${subject}.log`);

/** The flag of `canon work clean` that removes a released change's worktree and keeps its branch (BR-2025). */
export const AFTER_RELEASE_FLAG = "after-release";

/**
 * Spawns `canon work clean <subject> --<flag>` in the background, logging to the subject's clean log; the log, or the
 * reason it could not be started.
 */
function spawnClean(ws: Workspace, subject: string, flag: string): Result<string> {
  const log = cleanLog(ws.db, subject);
  mkdirSync(dirname(log), { recursive: true });
  const fd = openSync(log, "w");
  try {
    // reason: its own process group, from the primary checkout, so it outlives the command and is never inside the worktree it removes (BR-2486)
    const p = Bun.spawn([...canonCommand(), "work", "clean", subject, `--${flag}`], { cwd: ws.primary, stdout: fd, stderr: fd, stdin: "ignore", detached: true, env: { ...(process.env as Record<string, string>) } });
    p.unref();
    // reason: canon uninstall waits for a removal still running, so the process is recorded where it can be checked (BR-2283, BR-2486)
    const proc = processOf(p.pid);
    ws.db.event(ws.actor, "clean.start", subject, { log, pid: p.pid, start: proc?.start ?? null });
    return ok(log);
  } catch (e) {
    return err("io", (e as Error).message);
  } finally {
    closeSync(fd);
  }
}

/** Starts the background removal of `subject`'s worktree; never waits for it. One that cannot be started is said, not fatal. */
export function startCleanAfterLanding(ws: Workspace, say: Say, subject: string): void {
  if (process.env[CLEAN_AFTER_LAND_ENV] === "0") return;
  const log = spawnClean(ws, subject, "after-landing");
  if (!log.ok) {
    say(`${subject}'s worktree was not removed: \`canon work clean ${subject} --after-landing\` could not be started in the background (${log.error.message}); run canon work clean ${subject} once you have left it`);
    return;
  }
  say(`${subject}'s worktree is removed in the background once nothing runs inside it, when canon work clean would remove it (log: ${log.value}); canon work after-land --wait ${subject} reports it`);
}

const inUse = (kept: readonly string[]): boolean => kept.some((k) => k.includes(": in use by "));

/** The command that checks a released change's worktree out again (BR-2025). */
const resumeCommand = (subject: string): string => (isChore(subject) ? `canon chore start ${subject}` : `canon work start ${subject}`);

/**
 * After `canon work stop --release` (BR-2025, #315): removes the released change's worktree and keeps its branch and handoff,
 * under the conditions `canon work clean` removes one (BR-2019) except that its commits need not be on main, since the branch
 * holds them. Judged from the primary checkout, since the command runs in the worktree itself. A process inside, such as the
 * shell that ran the command, leaves the removal to the background, as `land --finish` does (BR-2486); any other reason keeps
 * the worktree, saying why. Never fails the stop: the handoff and release are recorded already.
 */
export function removeReleased(ws: Workspace, say: Say, subject: string, worktree: string): void {
  const resume = `its branch is kept, and ${resumeCommand(subject)} checks it out again`;
  const r = clean({ ...ws, root: ws.primary }, () => {}, [subject], { released: true });
  if (!r.ok) {
    say(`${subject}: kept its worktree ${worktree}: ${r.error.message}`);
    return;
  }
  if (r.value.removed.length > 0) {
    say(`${subject}: removed its worktree ${worktree}; ${resume}`);
    return;
  }
  const kept = r.value.kept[0] ?? `${worktree}: not found among the change worktrees`;
  if (!inUse([kept])) {
    say(`${subject}: kept its worktree ${kept}`);
    return;
  }
  if (process.env[CLEAN_AFTER_LAND_ENV] === "0") {
    say(`${subject}: kept its worktree ${kept}`);
    return;
  }
  const log = spawnClean(ws, subject, AFTER_RELEASE_FLAG);
  if (!log.ok) {
    say(`${subject}: kept its worktree ${kept}; \`canon work clean ${subject} --${AFTER_RELEASE_FLAG}\` could not be started in the background (${log.error.message}): run it once you have left the worktree`);
    return;
  }
  say(`${subject}: its worktree ${worktree} is removed in the background once nothing runs inside it (log: ${log.value}); ${resume}`);
}

/**
 * `canon work clean <subject> --after-landing` (BR-2486): `clean` of that one worktree, tried again after each delay while
 * the only reason it stays is a process inside it; any other reason, or the last try, ends it with the reason said.
 * `released`: `--after-release`, the worktree of a released change, whose branch is kept (BR-2025).
 */
export async function cleanAfterLanding(ws: Workspace, say: Say, subject: string, delaysMs: readonly number[] = CLEAN_RETRY_DELAYS_MS, released = false): Promise<Result<{ removed: string[]; kept: string[]; pooled: string[] }>> {
  const again = released ? `canon work clean ${subject} --${AFTER_RELEASE_FLAG}` : `canon work clean ${subject}`;
  for (let i = 0; ; i++) {
    const r = clean(ws, () => {}, [subject], { released });
    if (!r.ok || r.value.removed.length > 0 || !inUse(r.value.kept) || i >= delaysMs.length) {
      if (r.ok) {
        for (const p of r.value.removed) say(`removed ${p}${released ? `; its branch is kept, and ${resumeCommand(subject)} checks it out again` : ""}${r.value.pooled.includes(p) ? " (into the worktree pool, for the next start to reuse)" : ""}`);
        for (const k of r.value.kept) say(`kept ${k}${inUse([k]) ? `; run ${again} once you have left it` : ""}`);
      }
      return r;
    }
    await Bun.sleep(delaysMs[i]!);
  }
}

/**
 * The background removals still running (BR-2283, BR-2486): the latest one started for each subject whose log has no
 * `clean: done` and whose process is not provably gone (an unreadable process table counts as running, D-11).
 */
export function runningCleanups(db: CoordDb): { readonly subject: string; readonly log: string }[] {
  const rows = db.db.query<{ subject: string; detail: string }, []>("SELECT subject, detail FROM events WHERE kind = 'clean.start' AND id IN (SELECT MAX(id) FROM events WHERE kind = 'clean.start' GROUP BY subject)").all();
  return rows.flatMap((r) => {
    const d = JSON.parse(r.detail) as { log: string; pid: number; start: string | null };
    const read = readCleanAfterLanding(db, r.subject);
    if (!read || read.done) return [];
    // reason: a process whose start could not be read when it was started is judged by its pid alone (BR-2486)
    const gone = d.start === null ? processOf(d.pid) === undefined : isGone({ pid: d.pid, start: d.start }) === true;
    return gone ? [] : [{ subject: r.subject, log: d.log }];
  });
}

/** The subject of the latest background removal started, for `canon work after-land` named no change (BR-2486). */
export function latestCleanup(db: CoordDb): string | undefined {
  return db.db.query<{ subject: string }, []>("SELECT subject FROM events WHERE kind = 'clean.start' ORDER BY id DESC LIMIT 1").get()?.subject;
}

/** The background removal's log for `subject`, as `canon work after-land` reports it; undefined when none was started. */
export function readCleanAfterLanding(db: CoordDb, subject: string): { readonly log: string; readonly lines: readonly string[]; readonly done: boolean } | undefined {
  const log = cleanLog(db, subject);
  if (!existsSync(log)) return undefined;
  const lines = readFileSync(log, "utf8").trimEnd().split("\n").filter((l) => l !== "");
  return { log, lines, done: lines.includes(CLEAN_DONE) };
}
