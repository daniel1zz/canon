import type { CoordDb } from "../../db.ts";
import type { Say } from "../../workspace.ts";
import { git, readBranchTip } from "../../../kernel/git.ts";
import { ok } from "../../../kernel/result.ts";
import { tryTurn, type Priority, type Turn } from "./queue.ts";
import type { Proc } from "../../claims/liveness.ts";
import { predictedConflicts } from "./wait.ts";
import { requestPreemption } from "./preempt.ts";

/**
 * One step of waiting in the landing queue, the same for a landing process waiting itself and for the landing dispatcher
 * waiting on a parked landing's behalf (D-197, BR-2708): one try for the turn (the entry's heartbeat, BR-2044), the
 * result of a batch it is tested in (BR-2172, BR-2173), a conflict predicted when main moved (BR-2153) and the deadline
 * (BR-2048). It decides, and writes nothing besides what tryTurn writes: what a result does is the landing's.
 */

/** Whose entry it is and the settings it was queued with. */
export interface Waiter {
  readonly db: CoordDb;
  readonly entry: number;
  /** The worktree the landing runs in: the conflict prediction merges its HEAD. */
  readonly wt: string;
  readonly main: string;
  readonly staleMs: number;
  readonly keepMs: number;
  /** Who is named on the `queue.abandon` events this try writes. */
  readonly actor: string;
}

/** What waiting remembers from one step to the next. */
export interface Waiting {
  /** Until when it waits, in ms since the epoch; moved later by the time spent in a batch (BR-2048). */
  deadline: number;
  readonly queued: number;
  /** When it started being tested in another lander's batch. */
  batchedSince: number | undefined;
  /** Main's commit the conflict prediction last ran on. */
  lastMain: string;
  /** -1 before the first try, -2 while batched, else the entries ahead last said. */
  lastAhead: number;
  lastWaiting: string;
}

export const startWaiting = (deadline: number, queued: number, said = false): Waiting => ({ deadline, queued, batchedSince: undefined, lastMain: "", lastAhead: said ? -3 : -1, lastWaiting: "" });

export type Step =
  /** Keep waiting; `left` says it just came back from a batch, so its deadline moved. */
  | { readonly kind: "wait"; readonly turn: Turn; readonly batched: boolean; readonly left: boolean }
  | { readonly kind: "mine"; readonly turn: Turn }
  | { readonly kind: "lost"; readonly state: string; readonly turn: Turn }
  | { readonly kind: "landed"; readonly by: NonNullable<Turn["landedBy"]>; readonly turn: Turn }
  | { readonly kind: "refused"; readonly by: NonNullable<Turn["refusedBy"]>; readonly turn: Turn }
  | { readonly kind: "conflict"; readonly tip: string; readonly files: readonly string[]; readonly turn: Turn }
  | { readonly kind: "timeout"; readonly ahead: number; readonly turn: Turn };

export interface StepOptions {
  /** The waiter was not running for longer than the stale time: judge nobody on this try (BR-2044). */
  readonly frozen?: boolean;
  /** False when this round has no time left for the conflict prediction; it then runs at the next step (D-197). */
  readonly predict?: () => boolean;
  /** Said with the first `waiting:` line only. */
  readonly hint?: string;
  /** The dispatcher's own process and its probes this round (TryOptions). */
  readonly self?: Proc;
  readonly probes?: Map<string, boolean | undefined>;
}

export function waitStep(w: Waiter, s: Waiting, priority: Priority, say: Say, opts: StepOptions = {}): Step {
  const turn = tryTurn(w.db, w.entry, w.staleMs, priority, { ms: w.keepMs, actor: w.actor }, { ...(opts.frozen ? { frozen: true } : {}), ...(opts.self ? { self: opts.self } : {}), ...(opts.probes ? { probes: opts.probes } : {}) });
  // reason: a P0 entry asks the lower-tier landings under way that hold it back to step back (BR-2724, D-209)
  if (turn.preempt) requestPreemption(w.db, w.actor, turn.preempt, say);
  let left = false;
  if (!turn.batched && s.batchedSince !== undefined) {
    // reason: the deadline moves later by the time spent in the batch, so a member that comes back keeps the wait it had left (BR-2048, issue #75).
    s.deadline += Date.now() - s.batchedSince;
    s.batchedSince = undefined;
    left = true;
  }
  // A later lander skipped this entry while it was silent; it may already have moved main (BR-2144, issue #29).
  if (turn.lost !== undefined) return { kind: "lost", state: turn.lost, turn };
  // The lander ahead tested this change in its batch and landed it (BR-2172).
  if (turn.landedBy) return { kind: "landed", by: turn.landedBy, turn };
  // The lander ahead found that the floor fails once this change joins its batch (BR-2173).
  if (turn.refusedBy) return { kind: "refused", by: turn.refusedBy, turn };
  // While another lander tests this change in its batch, it neither refuses nor times out: the batch settles it (BR-2172).
  if (turn.batched) {
    s.batchedSince ??= Date.now();
    if (s.lastAhead !== -2) say(`being tested in the batch of queue entry ${turn.batched.leader}; keep this worktree as it is`);
    s.lastAhead = -2;
    return { kind: "wait", turn, batched: true, left };
  }
  if (turn.mine) return { kind: "mine", turn };
  // reason: said the first time the lander waits, the moment a session needs it, instead of in every session's guide (BR-2654, D-169)
  const background = s.lastAhead === -1 && opts.hint ? opts.hint : "";
  // reason: with lanes only the entries in the lanes it occupies hold it back, so only they are counted, lane by lane (BR-2674)
  const waiting = turn.aheadIn ? `canon: waiting: ${turn.aheadIn.filter((a) => a.ahead > 0).map((a) => `${a.ahead} landing(s) ahead in lane ${a.lane}`).join(", ") || `${turn.ahead} landing(s) ahead`}` : `waiting: ${turn.ahead} landing(s) ahead`;
  if (waiting !== s.lastWaiting) say(`${waiting}${background}`);
  s.lastWaiting = waiting;
  s.lastAhead = turn.ahead;
  // Each time main moves while this lander waits, a merge of main and HEAD in memory predicts the rebase:
  // a conflict refuses now instead of when the turn comes, and the worktree is not touched (BR-2153, D-22).
  // reason: main's commit is read from the ref files at every poll, git only when they do not settle it (C-836)
  const read = readBranchTip(w.wt, w.main);
  const tip = read !== undefined ? ok(read) : git(w.wt, "rev-parse", w.main);
  if (tip.ok && tip.value !== s.lastMain && (opts.predict?.() ?? true)) {
    s.lastMain = tip.value;
    const predicted = predictedConflicts(w.wt, tip.value);
    if (!predicted.ok) say(`conflict check while waiting did not run (${predicted.error}); a conflict shows at the turn`);
    const files = predicted.ok ? predicted.files : [];
    if (files.length > 0) return { kind: "conflict", tip: tip.value, files, turn };
  }
  if (Date.now() > s.deadline) return { kind: "timeout", ahead: turn.ahead, turn };
  return { kind: "wait", turn, batched: false, left };
}
