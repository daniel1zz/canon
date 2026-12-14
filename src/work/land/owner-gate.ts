import type { CoordDb } from "../db.ts";
import { isWorker } from "../delegation/worker.ts";

/**
 * The owner's approval of a gated change or of landing a line (BR-2616, BR-2721, D-212): a record with no text, written by
 * `canon approve` or `canon reject` (BR-2725) once the main session or a person understood the owner. The latest record
 * for the subject decides; changing the owner_gate text does not touch it, since it holds no text.
 */

export type Verdict = "approve" | "reject";

const KIND: Record<Verdict, string> = { approve: "owner.approve", reject: "owner.reject" };

export interface Approval {
  readonly approved: boolean;
  /** The latest record for the subject, if any: its event id, approve or reject, who recorded it and when. */
  readonly latest?: { readonly event: number; readonly verdict: Verdict; readonly actor: string; readonly ts: string };
}

/** The latest `canon approve` or `canon reject` for `subject` (a change id or `line-<name>`), and whether it approves. */
export function approvalOf(db: CoordDb, subject: string): Approval {
  const row = db.db
    .query<{ id: number; kind: string; actor: string; ts: string }, [string]>("SELECT id, kind, actor, ts FROM events WHERE kind IN ('owner.approve','owner.reject') AND subject = ? ORDER BY id DESC LIMIT 1")
    .get(subject);
  if (!row) return { approved: false };
  const verdict: Verdict = row.kind === KIND.approve ? "approve" : "reject";
  return { approved: verdict === "approve", latest: { event: row.id, verdict, actor: row.actor, ts: row.ts } };
}

export type Recorded = { ok: true; event: number } | { ok: false; code: "refused"; message: string };

/** Records the owner's verdict on `subject` (BR-2725): the main session or a person only, never a worker. */
export function recordVerdict(db: CoordDb, actor: string, subject: string, verdict: Verdict): Recorded {
  if (isWorker(actor)) return { ok: false, code: "refused", message: `${actor} is a worker: only the main session or a person records the owner's approval (BR-2725); hand the change back with canon work stop --reason owner` };
  return { ok: true, event: db.event(actor, KIND[verdict], subject, {}) };
}

/** The command that records the owner's approval (BR-2725). */
export const approveLine = (subject: string): string => `canon approve ${subject}`;

/** The refusal of `land --finish` for a change not approved (BR-2616); `worker` says it hands back instead. */
export function gateRefusal(id: string, gate: string, a: Approval, worker: boolean): string {
  const now = a.latest?.verdict === "reject" ? `the owner's latest word was no (recorded by ${a.latest.actor} at ${a.latest.ts.slice(0, 16)})` : "no approval is recorded";
  const how = worker
    ? "a worker cannot record the owner's approval: land without --finish or hand it back (canon work stop --reason owner), and the main session handles it"
    : `show it to the owner, and once they approve run ${approveLine(id)}`;
  return `${id} needs the owner's approval of "${gate}" before it finishes (owner_gate, BR-2616): ${now}; ${how}`;
}
