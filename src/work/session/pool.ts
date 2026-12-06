import { existsSync, mkdirSync, readdirSync, rmdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Say, Workspace } from "../workspace.ts";
import { ok, type Result } from "../../kernel/result.ts";
import { git, gitEnv, isClean, matchSparse, recordCheckoutEnv, removeWorktree, withWorktreeLock, worktreeHeld } from "../../kernel/git.ts";
import { worktreesDirOf } from "./config-keys.ts";

/**
 * The worktree pool (BR-2703, D-193): a change worktree that `canon work clean` could delete without losing work is moved
 * into `<worktrees>/.pool/<slot>` instead, detached at main, while the pool has room (`worktree.pool`); the next start
 * moves one out and switches it to its new branch, so git rewrites only the files that differ and the regenerable
 * ignored files (dependencies, caches) are still there. Every pool step runs under the exclusive worktree lock (BR-2223),
 * which also serializes the pool's rows between processes.
 */

// reason: the table belongs to this module, so it is created where it is used; CREATE ... IF NOT EXISTS is safe to race (BR-2078)
const SCHEMA = `CREATE TABLE IF NOT EXISTS worktree_pool (
  slot INTEGER PRIMARY KEY,        -- the pooled worktree is <worktrees>/.pool/<slot>
  at   TEXT NOT NULL               -- when it entered the pool
)`;

/** `<worktrees>/.pool`: where pooled worktrees wait, outside the change worktrees `canon work clean` looks at (BR-2047). */
export function poolDir(ws: Workspace): string {
  return join(worktreesDirOf(ws.config, ws.primary), ".pool");
}

/** Whether `path` is a pooled worktree's directory (or under one), not a change's. */
export function isPooled(ws: Workspace, path: string): boolean {
  return path.startsWith(`${poolDir(ws)}/`);
}

const slotPath = (ws: Workspace, slot: number): string => join(poolDir(ws), String(slot));

function slots(ws: Workspace): number[] {
  ws.db.db.exec(SCHEMA);
  return ws.db.db.query<{ slot: number }, []>("SELECT slot FROM worktree_pool ORDER BY slot").all().map((r) => r.slot);
}

const drop = (ws: Workspace, slot: number): void => void ws.db.db.query("DELETE FROM worktree_pool WHERE slot = ?").run(slot);

/** The number of worktrees in the pool now, for `canon work status` (BR-2192). */
export function pooledCount(ws: Workspace): number {
  return slots(ws).length;
}

/** Leaves the pool directory once it holds nothing, so an empty pool leaves no trace. */
function tidy(ws: Workspace): void {
  const dir = poolDir(ws);
  try {
    if (existsSync(dir) && readdirSync(dir).length === 0) rmdirSync(dir);
  } catch {
    // reason: a pooled worktree moved in meanwhile; the directory is in use, which is fine
  }
}

/**
 * Puts the change worktree `path`, which `canon work clean` would delete (BR-2019), into the pool: detached at main's
 * current tip, then moved to a free slot. ok(undefined) when it did not go in: the pool is off or full, or git would not
 * detach or move it; the caller then deletes it as before. On success, the pooled directory.
 */
export function enterPool(ws: Workspace, path: string): Result<string | undefined> {
  const size = ws.config.worktreePool;
  if (size <= 0 || slots(ws).length >= size) return ok(undefined);
  // reason: the branch is deleted next (BR-2188), so the worktree lets go of it; detaching at main's tip means the next start
  // switches only what main gains meanwhile. Outside the lock, like a checkout that populates a new worktree (BR-2702).
  const detached = git(path, "checkout", "-q", "--detach", ws.config.main);
  if (!detached.ok) return ok(undefined);
  const r = withWorktreeLock(ws.primary, "change", (): string | undefined => {
    const taken = new Set(slots(ws));
    if (taken.size >= size) return undefined;
    // reason: git refuses to move a worktree that changed since clean's checks too, but a moved one with changes would be handed to the next change
    const clean = isClean(path);
    if (!clean.ok || !clean.value) return undefined;
    let slot = 1;
    while (taken.has(slot) || existsSync(slotPath(ws, slot))) slot++;
    const to = slotPath(ws, slot);
    mkdirSync(dirname(to), { recursive: true });
    if (!worktreeHeld(ws.primary, "move", path, to).ok) return undefined;
    ws.db.db.query("INSERT INTO worktree_pool(slot, at) VALUES (?, ?)").run(slot, new Date().toISOString());
    return to;
  });
  if (!r.ok) return ok(undefined);
  if (r.value !== undefined) ws.db.event(ws.actor, "pool.enter", null, { from: path, to: r.value });
  return ok(r.value);
}

/**
 * Takes a worktree out of the pool for a new start: moved to `path`, its sparse checkout and checkout environment made
 * what `worktree` declares now (BR-2702), then `git checkout <checkout>` switches it, changing only the files that differ.
 * A pooled worktree that is gone, not clean, or that git cannot move is dropped from the pool and the next one tried.
 * True when `path` now holds the started branch; false when the pool had none usable, so the caller adds a worktree as before.
 */
export function takeFromPool(ws: Workspace, path: string, checkout: readonly string[], say: Say): boolean {
  if (ws.config.worktreePool <= 0) return false;
  const declared = ws.config.worktree;
  const r = withWorktreeLock(ws.primary, "change", (): number | undefined => {
    for (const slot of slots(ws)) {
      const from = slotPath(ws, slot);
      drop(ws, slot);
      if (!existsSync(from)) {
        // reason: a pooled directory deleted by hand leaves a registration that would block nothing but clutter the list
        worktreeHeld(ws.primary, "prune");
        ws.db.event(ws.actor, "pool.drop", null, { slot, reason: "gone" });
        continue;
      }
      const clean = isClean(from);
      if (!clean.ok || !clean.value) {
        // reason: something changed it after it entered the pool; it is no longer canon's to hand out or delete
        say(`note: left ${from} out of the worktree pool: ${clean.ok ? "it has uncommitted changes" : clean.error.message}`);
        ws.db.event(ws.actor, "pool.drop", null, { slot, reason: "changed" });
        continue;
      }
      mkdirSync(dirname(path), { recursive: true });
      const moved = worktreeHeld(ws.primary, "move", from, path);
      if (!moved.ok) {
        worktreeHeld(ws.primary, "remove", "--force", from);
        ws.db.event(ws.actor, "pool.drop", null, { slot, reason: moved.error.message });
        continue;
      }
      const env = recordCheckoutEnv(path, declared?.env ?? {});
      const sparse = env.ok ? matchSparse(path, declared?.sparse) : env;
      if (!sparse.ok) {
        worktreeHeld(ws.primary, "remove", "--force", path);
        ws.db.event(ws.actor, "pool.drop", null, { slot, reason: sparse.error.message });
        continue;
      }
      return slot;
    }
    return undefined;
  });
  tidy(ws);
  if (!r.ok || r.value === undefined) return false;
  // reason: a two-tree switch from main's old tip: git rewrites only the files that differ, ignored files stay (BR-2703)
  const switched = gitEnv(path, {}, "checkout", "-q", ...checkout);
  if (!switched.ok) {
    removeWorktree(ws.primary, "--force", path);
    ws.db.event(ws.actor, "pool.drop", null, { slot: r.value, reason: switched.error.message });
    return false;
  }
  ws.db.event(ws.actor, "pool.take", null, { slot: r.value, to: path });
  return true;
}

/**
 * Deletes every pooled worktree (`canon uninstall`, BR-2280) and those beyond `keep`, the highest slots first, as
 * `canon work clean` deletes a worktree: without --force, so git refuses one that changed. The deleted directories.
 */
export function trimPool(ws: Workspace, keep: number, say: Say): string[] {
  const all = slots(ws);
  const removed: string[] = [];
  for (const slot of all.slice(Math.max(0, keep)).reverse()) {
    const path = slotPath(ws, slot);
    const r = withWorktreeLock(ws.primary, "change", (): boolean => {
      if (!slots(ws).includes(slot)) return false;
      drop(ws, slot);
      if (!existsSync(path)) {
        worktreeHeld(ws.primary, "prune");
        return false;
      }
      const rm = worktreeHeld(ws.primary, "remove", path);
      if (!rm.ok) say(`note: left ${path} out of the worktree pool: ${rm.error.message}`);
      return rm.ok;
    });
    if (r.ok && r.value) {
      removed.push(path);
      say(`removed ${path}`);
    }
  }
  tidy(ws);
  return removed;
}
