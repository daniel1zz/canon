import type { Workspace } from "../../workspace.ts";
import { git, readBranchTip } from "../../../kernel/git.ts";
import { BACKLOG_FILE, parseUrgent } from "../../../knowledge/documents/backlog.ts";
import { redMain } from "../../watch/redmain.ts";
import type { LandOutcome } from "../outcome.ts";
import { ownDiffId } from "../worktree-state.ts";
import type { Priority } from "./queue.ts";
import { marks } from "./urgent.ts";
import { assignedTiers } from "../../priority/store.ts";
import { spawnGit } from "../../../kernel/git-launch.ts";

export { waitPollMs } from "./queue.ts";

/**
 * Who goes first right now: each change's tier (BR-2605), read from the coordination DB at every try, so a tier set
 * counts at the next turn; within a tier (BR-2232, BR-2363) the fix change of a failing main, the changes the owner marked with
 * `canon backlog urgent`, and the changes listed under 优先合入 in the backlog committed on main. Read from main, never from a worktree, so no change can promote itself by editing its own copy.
 */
export function priorityNow(ws: Workspace): Priority {
  const urgent = urgentOnMain(ws);
  const scoped = new Set(ws.db.db.query<{ id: number }, []>("SELECT id FROM queue WHERE scoped = 1 AND state IN ('waiting','landing')").all().map((r) => r.id));
  const tiers = new Map([...assignedTiers(ws.db).values()].map((a) => [a.change, a.tier]));
  return { fix: redMain(ws.db)?.change ?? undefined, marked: new Set(marks(ws.db).map((m) => m.change)), urgent, scoped, tiers };
}

/** The 优先合入 list last read, per repository and main, with main's commit it was read from (C-836). */
const urgentRead = new Map<string, { readonly tip: string; readonly urgent: ReadonlySet<string> }>();

/**
 * The changes listed under 优先合入 in the backlog on main. Read again only when main's commit moved: a waiting lander
 * asks at every poll, and the file on one commit never changes (C-836). When main's commit cannot be read from the ref
 * files, it is read from git every time, as before.
 */
function urgentOnMain(ws: Workspace): ReadonlySet<string> {
  const main = ws.config.main;
  const key = `${ws.primary}\0${main}`;
  const tip = readBranchTip(ws.primary, main);
  const known = urgentRead.get(key);
  if (tip !== undefined && known?.tip === tip) return known.urgent;
  const text = git(ws.primary, "cat-file", "-p", `${tip ?? `refs/heads/${main}`}:${BACKLOG_FILE}`);
  // reason: a main without canon/backlog.md lists nothing urgent; a backlog that cannot be read otherwise is checked by canon check (BR-2148).
  const urgent = text.ok ? parseUrgent(text.value, ws.config.types) : new Set<string>();
  // reason: a read that worked, or that found no backlog on that commit, is kept; any other failure may be passing (a busy
  // machine), so it is tried again next poll
  if (tip !== undefined && (text.ok || text.error.message.includes(`path '${BACKLOG_FILE}' does not exist in`))) urgentRead.set(key, { tip, urgent });
  return urgent;
}

/** What a conflict refusal tells the lander about the place it keeps in the queue (BR-2177). */
export function keptNote(until: string | null): string {
  if (!until) return "";
  return `\nThis landing keeps its place in the queue until ${until}: landing again from this worktree before then puts it back ahead of the landings queued after it; they go on landing while you resolve.`;
}

/**
 * The refusal of an entry that another lander marked abandoned: nothing moves, and the entry keeps the state
 * that lander gave it (BR-2144). `stage` says whether it was found while waiting or just before main would move.
 */
export function lostTurn(ws: Workspace, subject: string | null, wt: string, state: string, stage: "queue" | "before-main"): LandOutcome {
  const message = `this landing's queue entry is no longer active (${state}): another lander skipped it after it stopped heart-beating, so ${ws.config.main} was not moved; land again`;
  // reason: the lander was interrupted, not judged by a check, so it is its own event kind and no check in `canon stats` (BR-2144, like land.killed in BR-2099).
  ws.db.event(ws.actor, "land.lost", subject, { stage, state, diff: ownDiffId(wt, ws.config.main) });
  return { kind: "refused", reason: "lost-turn", message };
}

/**
 * Files a merge of `base` and HEAD would leave conflicted, from `git merge-tree --write-tree` (git 2.38+), which
 * merges in memory and touches neither the index nor the worktree (D-22). Not ok when the prediction cannot run
 * (an older git, a bad ref): then the real rebase at the turn decides, as before (BR-2015).
 */
export function predictedConflicts(wt: string, base: string): { ok: true; files: string[] } | { ok: false; error: string } {
  const r = spawnGit(["-c", "core.quotePath=false", "merge-tree", "--write-tree", "--name-only", "--no-messages", base, "HEAD"], { cwd: wt, stdout: "pipe", stderr: "pipe" });
  const lines = r.stdout.toString().trim().split("\n");
  // reason: exit 1 is a conflict only when the merged tree's id came first; a bad ref also exits 1, with no tree (BR-2153).
  const merged = /^[0-9a-f]{40,64}$/.test(lines[0] ?? "");
  if (r.exitCode === 0 && merged) return { ok: true, files: [] };
  if (r.exitCode !== 1 || !merged) return { ok: false, error: `git merge-tree exited ${r.exitCode}: ${r.stderr.toString().trim().split("\n")[0] ?? ""}` };
  return { ok: true, files: [...new Set(lines.slice(1).filter((l) => l !== ""))].sort() };
}
