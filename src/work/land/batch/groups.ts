import type { CoordDb } from "../../db.ts";

/**
 * Landing groups (BR-2695, D-186): under `land_batch_max: agent` the main session says which changes are tested
 * together with `canon work batch`; a leader takes only the members of its own group. Kept in the coordination
 * database, so every worktree's lander reads the same groups at once (P4).
 */

export interface LandGroup {
  readonly id: number;
  /** Its changes, by number. */
  readonly members: readonly string[];
}

const byNumber = (a: string, b: string): number => Number(a.replace(/\D/g, "")) - Number(b.replace(/\D/g, "")) || a.localeCompare(b);

/** Every group, by number. */
export function landGroups(db: CoordDb): LandGroup[] {
  const rows = db.db.query<{ change: string; grp: number }, []>("SELECT change, grp FROM land_groups ORDER BY grp").all();
  const out = new Map<number, string[]>();
  for (const r of rows) (out.get(r.grp) ?? out.set(r.grp, []).get(r.grp)!).push(r.change);
  return [...out].map(([id, members]) => ({ id, members: members.sort(byNumber) }));
}

/** The other members of `change`'s group; empty when it is in none. */
export function groupMates(db: CoordDb, change: string | null): Set<string> {
  if (change === null) return new Set();
  const rows = db.db.query<{ change: string }, [string, string]>("SELECT change FROM land_groups WHERE grp = (SELECT grp FROM land_groups WHERE change = ?) AND change != ?").all(change, change);
  return new Set(rows.map((r) => r.change));
}

/** Takes `changes` out of their groups and drops every group left with one member; the groups dropped. Inside a transaction. */
function leave(db: CoordDb, changes: readonly string[]): number[] {
  const touched = new Set<number>();
  for (const c of changes) {
    const g = db.db.query<{ grp: number }, [string]>("SELECT grp FROM land_groups WHERE change = ?").get(c);
    if (!g) continue;
    touched.add(g.grp);
    db.db.query("DELETE FROM land_groups WHERE change = ?").run(c);
  }
  const gone: number[] = [];
  for (const g of touched) {
    const n = db.db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM land_groups WHERE grp = ?").get(g)!.n;
    // reason: a group of one tests nothing together, so it is void (BR-2695)
    if (n === 1) {
      db.db.query("DELETE FROM land_groups WHERE grp = ?").run(g);
      gone.push(g);
    }
  }
  return gone;
}

/**
 * Records `changes` (two or more, already checked) as a new group: each leaves the group it was in, and a group left
 * with one member is void (BR-2695). Writes `land.group` with the group and its members; returns the new group.
 */
export function formGroup(db: CoordDb, actor: string, changes: readonly string[]): LandGroup {
  return db.db.transaction(() => {
    const dissolved = leave(db, changes);
    // reason: group numbers are never reused, so a land.group event always names one group (BR-2695)
    const row = db.db.query<{ next: number }, []>("SELECT next FROM ids WHERE prefix = 'land-group'").get();
    const id = row?.next ?? 1;
    db.db.query("INSERT INTO ids(prefix, next) VALUES ('land-group', ?) ON CONFLICT(prefix) DO UPDATE SET next = excluded.next").run(id + 1);
    const at = new Date().toISOString();
    for (const c of changes) db.db.query("INSERT INTO land_groups(change, grp, actor, at) VALUES (?, ?, ?, ?)").run(c, id, actor, at);
    const members = [...changes].sort(byNumber);
    db.event(actor, "land.group", null, { group: id, members, ...(dissolved.length > 0 ? { dissolved } : {}) });
    return { id, members };
  }).immediate();
}

/** `canon work batch --clear`: `changes` leave their groups (BR-2695); writes `land.ungroup` when any was in one. */
export function clearGroups(db: CoordDb, actor: string, changes: readonly string[]): { readonly left: string[]; readonly dissolved: number[] } {
  return db.db.transaction(() => {
    const left = changes.filter((c) => db.db.query("SELECT 1 FROM land_groups WHERE change = ?").get(c) !== null);
    const dissolved = leave(db, left);
    if (left.length > 0) db.event(actor, "land.ungroup", null, { changes: left, dissolved });
    return { left, dissolved };
  }).immediate();
}

/** A change that landed leaves its group (BR-2695); its group is void if one member is left. */
export function leaveOnLanding(db: CoordDb, change: string | null): void {
  if (change === null) return;
  db.db.transaction(() => { leave(db, [change]); }).immediate();
}

/** The changes queued to land (waiting, not yet in their turn) that are in no group, by number, with when each queued. */
export function queuedUngrouped(db: CoordDb): { readonly change: string; readonly worktree: string; readonly since: string }[] {
  const rows = db.db
    .query<{ subject: string; worktree: string; since: string }, []>(
      "SELECT subject, worktree, MIN(enqueued_at) AS since FROM queue WHERE state = 'waiting' AND subject LIKE 'C-%' AND subject NOT IN (SELECT change FROM land_groups) GROUP BY subject",
    )
    .all();
  return rows.map((r) => ({ change: r.subject, worktree: r.worktree, since: r.since })).sort((a, b) => byNumber(a.change, b.change));
}
