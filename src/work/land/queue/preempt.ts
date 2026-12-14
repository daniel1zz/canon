import type { CoordDb } from "../../db.ts";
import type { Say } from "../../workspace.ts";
import type { Proc } from "../../claims/liveness.ts";
import type { Preemptible } from "./queue.ts";

/**
 * A P0 entry interrupting a lower-tier landing under way (BR-2724, D-209). The asking side records the request in one
 * write transaction, only while that landing still holds its turn and was not asked this turn, then signals its process.
 * The landing's side (its SIGUSR2 handler) either declines, or puts its entry back to waiting at the same id and hands
 * the entry to a new process that waits on.
 */

/** The signal a P0 entry sends to the landing it interrupts (BR-2724). */
export const PREEMPT_SIGNAL: NodeJS.Signals = "SIGUSR2";

/** Asks each landing in `targets` to step back; returns the entries asked. A landing that ended meanwhile is not asked. */
export function requestPreemption(db: CoordDb, actor: string, targets: readonly Preemptible[], say: Say, kill: (pid: number, signal: NodeJS.Signals) => void = process.kill): number[] {
  const asked: number[] = [];
  for (const t of targets) {
    // reason: recorded only while the landing still holds its turn and nobody asked it this turn, so it is asked once (BR-2724)
    const marked = db.db.transaction(() => {
      const done = db.db.query("UPDATE queue SET preempt = 'requested' WHERE id = ? AND state = 'landing' AND preempt IS NULL AND pid = ? AND pid_start = ?").run(t.id, t.pid, t.pidStart).changes > 0;
      // reason: an interruption, not a check's verdict, so its own event kind and no check in `canon stats` (BR-2067, BR-2724)
      if (done) db.event(actor, "land.preempt", t.subject, { entry: t.id, by: t.by, pid: t.pid });
      return done;
    }).immediate();
    if (!marked) continue;
    try {
      kill(t.pid, PREEMPT_SIGNAL);
      say(`canon: ${t.by ?? "this landing"} is P0: asked the landing of ${t.subject ?? "a chore"} (queue entry ${t.id}) to step back`);
    } catch (e) {
      say(`canon: could not signal the landing of ${t.subject ?? "a chore"} (process ${t.pid}): ${(e as Error).message}`);
    }
    asked.push(t.id);
  }
  return asked;
}

/** Whether `self`'s entry was asked to step back and still holds its own turn, outside the gate that moves main (BR-2724). */
export function preemptRequested(db: CoordDb, entryId: number, self: Proc): boolean {
  return db.db.query("SELECT 1 FROM queue WHERE id = ? AND state = 'landing' AND preempt = 'requested' AND pid = ? AND pid_start = ? AND batch IS NULL AND gate_at IS NULL").get(entryId, self.pid, self.start) !== null;
}

/** The landing says no for this turn (BR-2724): it is not asked again until its entry takes another turn. */
export function declinePreemption(db: CoordDb, actor: string, entryId: number, subject: string | null, why: string): void {
  db.db.transaction(() => {
    if (db.db.query("UPDATE queue SET preempt = 'declined' WHERE id = ? AND preempt = 'requested'").run(entryId).changes > 0) {
      db.event(actor, "land.preempt.declined", subject, { entry: entryId, why });
    }
  }).immediate();
}

/**
 * Puts `self`'s entry back to waiting at the same id (BR-2724), only while `self` holds its turn and was asked; records
 * `land.preempted` with the step the landing had reached. False when it no longer holds the turn as asked.
 */
export function stepBack(db: CoordDb, actor: string, entryId: number, self: Proc, subject: string | null, at: string): boolean {
  return db.db.transaction(() => {
    const now = new Date().toISOString();
    const done = db.db.query("UPDATE queue SET state = 'waiting', preempt = NULL, heartbeat = ? WHERE id = ? AND state = 'landing' AND preempt = 'requested' AND pid = ? AND pid_start = ? AND batch IS NULL AND gate_at IS NULL").run(now, entryId, self.pid, self.start).changes > 0;
    if (done) db.event(actor, "land.preempted", subject, { entry: entryId, at });
    return done;
  }).immediate();
}

/** The change whose P0 entry last asked entry `entryId` to step back (BR-2724), from its `land.preempt` event. */
export function preemptedBy(db: CoordDb, entryId: number): string | null {
  const row = db.db.query<{ by: string | null }, [number]>("SELECT json_extract(detail, '$.by') AS by FROM events WHERE kind = 'land.preempt' AND json_extract(detail, '$.entry') = ? ORDER BY id DESC LIMIT 1").get(entryId);
  return row?.by ?? null;
}
