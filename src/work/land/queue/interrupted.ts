import { existsSync } from "node:fs";
import type { Say, Workspace } from "../../workspace.ts";
import type { CoordDb } from "../../db.ts";
import { git } from "../../../kernel/git.ts";
import { isGone } from "../../claims/liveness.ts";
import { leaveOnLanding } from "../batch/groups.ts";
import { closeSubject, idOfChangeFile, reopen, type CloseCommit } from "../finish/finish.ts";
import { isChore } from "../../session/subject.ts";
import { abandonGone, finishEntry, landsBefore, NO_PRIORITY, OPEN_PARKED, type Priority } from "./queue.ts";
import { rebaseInProgress } from "../worktree-state.ts";

/**
 * Landings that never recorded a result (BR-2307..BR-2310, D-58). `canon work land` records `land.start` with its own
 * process before anything slow; a landing whose latest `land.start` has no end event and whose process is gone was
 * killed (SIGKILL, a harness timeout) where no signal handler could run (BR-2099).
 */

/** The events that end a landing: BR-2307. */
const ENDS = "('land.ok','land.refuse','land.killed','land.lost','land.interrupt')";

export type AttemptState = "running" | "parked" | "interrupted" | "landed" | "unknown";

/** A landing parked with the landing dispatcher (D-197): its entry, when it parked, who holds it now and how many land before it. */
export interface ParkedAttempt {
  readonly entry: number;
  readonly run: string;
  readonly since: string;
  readonly dispatcher: number | null;
  /** The process holding the entry is gone: the dispatcher is being started again (BR-2710). */
  readonly dispatcherGone: boolean;
  readonly ahead: number;
}

export interface Attempt {
  /** The `land.start` event. */
  readonly id: number;
  readonly ts: string;
  readonly subject: string | null;
  readonly worktree: string;
  readonly pid: number | null;
  readonly pidStart: string | null;
  readonly state: AttemptState;
  /** What the killed landing left behind; empty unless it is interrupted or landed. */
  readonly leftovers: Leftovers;
  /** The commit that reached main when the process was killed after moving main and before `land.ok` (BR-2309); only for `landed`. */
  readonly landedSha: string | null;
  /** Only for `parked`. */
  readonly parked?: ParkedAttempt;
}

export interface Leftovers {
  /** Queue entries of the dead lander that are still waiting or landing. */
  readonly queue: readonly number[];
  /** The change's close commit is the branch's top commit. */
  readonly closeCommit: boolean;
  readonly rebase: boolean;
}

const NONE: Leftovers = { queue: [], closeCommit: false, rebase: false };

interface StartRow {
  id: number;
  ts: string;
  subject: string | null;
  worktree: string;
  detail: string;
}

function toAttempt(db: CoordDb, main: string, r: StartRow, priority: Priority = NO_PRIORITY): Attempt | undefined {
  // reason: a worktree that was cleaned or dropped has nothing left to report or clean (D-58).
  if (!existsSync(r.worktree)) return undefined;
  const ended = db.db
    // reason: a member's `land.ok` is written by its batch leader, from another worktree, so the change's subject matches too (BR-2307).
    .query<{ one: number }, [number, string, string | null, string | null]>(`SELECT 1 AS one FROM events WHERE id > ? AND kind IN ${ENDS} AND (worktree = ? OR (? IS NOT NULL AND subject = ?)) LIMIT 1`)
    .get(r.id, r.worktree, r.subject, r.subject);
  if (ended) return undefined;
  const d = JSON.parse(r.detail) as { pid?: number | null; pid_start?: string | null; run?: unknown };
  const pid = typeof d.pid === "number" ? d.pid : null;
  const start = typeof d.pid_start === "string" ? d.pid_start : null;
  // reason: no recorded process, or an unreadable process table, proves nothing: say so instead of calling it killed (D-11).
  const gone = pid !== null && start !== null ? isGone({ pid, start }) : undefined;
  const dead = gone === true;
  // reason: a landing that parked with the landing dispatcher ended its process without a result on purpose; its entry
  // still waits under its run, so it is waiting, not killed (BR-2307, BR-2308, D-197)
  const parked = dead && typeof d.run === "string" ? parkedOf(db, r.id, d.run, priority) : undefined;
  if (parked) return { id: r.id, ts: r.ts, subject: r.subject, worktree: r.worktree, pid, pidStart: start, state: "parked", leftovers: NONE, landedSha: null, parked };
  // reason: killed between moving main and recording `land.ok`, main already holds the change: it landed, nothing is given back (BR-2309).
  const landedSha = dead ? reachedMain(db, main, r.worktree, pid!, start!) : null;
  const state: AttemptState = gone === undefined ? "unknown" : !gone ? "running" : landedSha !== null ? "landed" : "interrupted";
  return { id: r.id, ts: r.ts, subject: r.subject, worktree: r.worktree, pid, pidStart: start, state, leftovers: dead ? leftoversOf(db, r.worktree, r.subject, pid!, start!) : NONE, landedSha };
}

/** The unfinished landings of every worktree: its latest `land.start`, when nothing ended it. */
export function openAttempts(db: CoordDb, main: string, priority?: Priority): Attempt[] {
  const rows = db.db
    .query<StartRow, []>("SELECT id, ts, subject, worktree, detail FROM events WHERE kind = 'land.start' AND id IN (SELECT MAX(id) FROM events WHERE kind = 'land.start' GROUP BY worktree) ORDER BY id")
    .all();
  return rows.flatMap((r) => toAttempt(db, main, r, priority) ?? []);
}

/**
 * The parked landing of the run a `land.start` recorded: its entry waiting or landing with `parked` naming the run, held
 * by the dispatcher (after `land.park`) or by the landing that asked, gone before the dispatcher took it (BR-2710).
 */
function parkedOf(db: CoordDb, start: number, run: string, priority: Priority): ParkedAttempt | undefined {
  const q = db.db.query<{ id: number; subject: string | null; pid: number | null; pid_start: string | null; enqueued_at: string }, [string, string]>(`SELECT id, subject, pid, pid_start, enqueued_at FROM queue WHERE parked = ? AND ${OPEN_PARKED} ORDER BY id DESC LIMIT 1`).get(run, new Date().toISOString());
  if (!q) return undefined;
  const parkedAt = db.db.query<{ ts: string }, [number, string]>("SELECT ts FROM events WHERE id > ? AND kind = 'land.park' AND json_extract(detail, '$.run') = ? ORDER BY id DESC LIMIT 1").get(start, run);
  const holder = q.pid !== null && q.pid_start !== null ? { pid: q.pid, start: q.pid_start } : null;
  const others = db.db.query<{ id: number; subject: string | null; state: string }, [number]>("SELECT id, subject, state FROM queue WHERE id != ? AND state IN ('waiting','landing')").all(q.id);
  const ahead = others.filter((o) => o.state === "landing" || landsBefore(o, q, priority)).length;
  return { entry: q.id, run, since: parkedAt?.ts ?? q.enqueued_at, dispatcher: holder?.pid ?? null, dispatcherGone: holder === null || isGone(holder) === true, ahead };
}

/** The unfinished landing of one worktree. */
export function attemptIn(db: CoordDb, main: string, worktree: string, priority?: Priority): Attempt | undefined {
  const r = db.db.query<StartRow, [string]>("SELECT id, ts, subject, worktree, detail FROM events WHERE kind = 'land.start' AND worktree = ? ORDER BY id DESC LIMIT 1").get(worktree);
  return r ? toAttempt(db, main, r, priority) : undefined;
}

/**
 * The branch's HEAD when it is already on main, for a lander that had a queue entry and left no rebase midway: its
 * landing moved main and was killed before `land.ok`. Null otherwise.
 */
function reachedMain(db: CoordDb, main: string, wt: string, pid: number, start: string): string | null {
  const entered = db.db.query<{ one: number }, [number, string]>("SELECT 1 AS one FROM queue WHERE pid = ? AND pid_start = ? LIMIT 1").get(pid, start);
  if (!entered || rebaseInProgress(wt)) return null;
  const head = git(wt, "rev-parse", "HEAD");
  if (!head.ok || !git(wt, "merge-base", "--is-ancestor", head.value, main).ok) return null;
  return head.value;
}

/** The change's close commit when it is the branch's top commit, read back from git (BR-2309, BR-2704). */
export function closeCommitOf(wt: string, subject: string | null): CloseCommit | undefined {
  if (!subject) return undefined;
  const top = git(wt, "log", "-1", "--format=%s");
  const files = git(wt, "-c", "core.quotePath=false", "diff", "--name-only", "HEAD~1", "HEAD");
  if (!top.ok || top.value !== closeSubject(subject) || !files.ok || files.value === "") return undefined;
  // reason: besides the change file the close commit may hold the reference records the landing added after the rebase (BR-2440)
  const paths = files.value.split("\n");
  // reason: a chore's close commit adds its light change file, named by its C number, not by the chore identity (BR-2458, D-150)
  const added = isChore(subject) ? git(wt, "-c", "core.quotePath=false", "diff", "--name-only", "--diff-filter=A", "HEAD~1", "HEAD", "--", "canon/") : undefined;
  if (added && !added.ok) return undefined;
  const own = added ? added.value.split("\n").filter((p) => p !== "") : paths.filter((p) => { const name = p.slice(p.lastIndexOf("/") + 1); return name === `${subject}.md` || name.startsWith(`${subject}-`); });
  const stamped = paths.filter((p) => p !== own[0]);
  if (own.length !== 1 || stamped.some((p) => !p.startsWith("canon/") || !p.endsWith(".md"))) return undefined;
  return { subject, doc: added ? idOfChangeFile(own[0]!) ?? subject : subject, path: own[0]!, stamped };
}

// reason: a member its leader locked in is about to be on main; it is not this attempt's to give up (BR-2172).
const OPEN_ENTRY = "state IN ('waiting','landing') AND NOT (state = 'landing' AND batch IS NOT NULL)";

function leftoversOf(db: CoordDb, wt: string, subject: string | null, pid: number, start: string): Leftovers {
  const queue = db.db.query<{ id: number }, [number, string]>(`SELECT id FROM queue WHERE pid = ? AND pid_start = ? AND ${OPEN_ENTRY} ORDER BY id`).all(pid, start).map((q) => q.id);
  return { queue, closeCommit: closeCommitOf(wt, subject) !== undefined, rebase: rebaseInProgress(wt) };
}

/** What `status`, `brief`, `after-land` and the next landing say about an unfinished landing (BR-2308, BR-2310). */
export function describeAttempt(a: Attempt): string[] {
  const who = `${a.subject ?? "-"} (${a.worktree})`;
  if (a.state === "running") return [`${who}: landing running, process ${a.pid} since ${a.ts}`];
  if (a.state === "parked" && a.parked) {
    const p = a.parked;
    // reason: a parked landing is waiting, not interrupted, also while its dispatcher is being started again (BR-2308, BR-2710)
    return [p.dispatcherGone ? `${who}: waiting (dispatcher gone, restarting): queue entry #${p.entry}, ${p.ahead} landing(s) ahead` : `${who}: waiting: queue entry #${p.entry}, parked with the landing dispatcher (process ${p.dispatcher}) since ${p.since}, ${p.ahead} landing(s) ahead`];
  }
  if (a.state === "unknown") return [`${who}: landing started ${a.ts} has no recorded result; whether its process is still running could not be read`];
  if (a.state === "landed") {
    const out = [`${who}: the landing reached main (${a.landedSha?.slice(0, 9)}) but its process ${a.pid} (started ${a.ts}) is gone and no landing result was recorded`];
    out.push(`  nothing is taken back; the next \`canon work land\` in ${a.worktree} records the landing (after_land commands did not run for it)`);
    return out;
  }
  const out = [`${who}: landing INTERRUPTED: its process ${a.pid} (started ${a.ts}) is gone and no landing result was recorded`];
  const l = a.leftovers;
  if (l.queue.length > 0) out.push(`  left behind: queue entry ${l.queue.map((q) => `#${q}`).join(", ")} (the next landing from this worktree gives it up)`);
  if (l.closeCommit) out.push(`  left behind: the close commit is the branch's top commit (the next landing from this worktree takes it back)`);
  if (l.rebase) out.push(`  left behind: a rebase stopped midway; run \`git rebase --abort\` in ${a.worktree} before landing again (canon does not undo it: it may be one you started)`);
  out.push(`  next: run \`canon work land\` again in ${a.worktree}`);
  return out;
}

/** Queue entries whose lander process is gone, for `canon work status` (BR-2308). */
export function goneLanders(db: CoordDb): Set<number> {
  // reason: a parked entry whose dispatcher is gone is waiting for a new one, said as such, not as a gone lander (BR-2308, D-197)
  const rows = db.db.query<{ id: number; pid: number; pid_start: string }, []>("SELECT id, pid, pid_start FROM queue WHERE state IN ('waiting','landing') AND pid IS NOT NULL AND pid_start IS NOT NULL AND parked IS NULL").all();
  return new Set(rows.filter((r) => isGone({ pid: r.pid, start: r.pid_start }) === true).map((r) => r.id));
}

/**
 * The next landing from a worktree whose previous landing was killed: says so, takes back what it can (BR-2309).
 * A rebase left midway is only named: it may be one the person started after the kill.
 */
export function settleInterrupted(ws: Workspace, say: Say): { sha: string } | undefined {
  const a = attemptIn(ws.db, ws.config.main, ws.root);
  if (!a) return undefined;
  if (a.state === "running") {
    say(`the previous landing from this worktree is still running (process ${a.pid}, started ${a.ts})`);
    return undefined;
  }
  if (a.state === "landed" && a.landedSha !== null) {
    // reason: land.ok, not land.interrupt: stats, the red-main fix check and the evidence ranges read only land.ok (BR-2309, D-58).
    // No base and no diff: they are unknown now, and their readers treat a land.ok without them as unknown.
    for (const line of describeAttempt(a)) say(line);
    for (const q of a.leftovers.queue) finishEntry(ws.db, q, "landed", a.landedSha);
    const branch = git(ws.root, "rev-parse", "--abbrev-ref", "HEAD");
    ws.db.event(ws.actor, "land.ok", a.subject, { sha: a.landedSha, branch: branch.ok ? branch.value : null, recovered: true, start: a.id, pid: a.pid });
    leaveOnLanding(ws.db, a.subject);
    return { sha: a.landedSha };
  }
  if (a.state !== "interrupted") return undefined;
  for (const line of describeAttempt(a)) say(line);
  // reason: leftovers are only found for a dead process, so pid and start are recorded; the entry is this worktree's own, and its next landing takes the kept place back (BR-2380).
  if (a.pid !== null && a.pidStart !== null) {
    for (const q of a.leftovers.queue) abandonGone(ws.db, q, { pid: a.pid, start: a.pidStart }, { ms: ws.config.landKeepPlaceMs, actor: ws.actor });
  }
  const close = a.leftovers.rebase ? undefined : closeCommitOf(ws.root, a.subject);
  const reopened = close !== undefined && reopen(ws.root, close, say);
  ws.db.event(ws.actor, "land.interrupt", a.subject, { start: a.id, pid: a.pid, queue: a.leftovers.queue, close_commit_reopened: reopened, rebase_in_progress: a.leftovers.rebase });
  return undefined;
}
