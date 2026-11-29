import { claimOfWorktree } from "../claims/claims.ts";
import { isWorker } from "../delegation/worker.ts";
import type { Workspace } from "../workspace.ts";

/**
 * The actor the run's events are written under (BR-2613): the worker holding this worktree's change when the session
 * running it is that worker's own session without --as, so its test runs are told apart from its main session's.
 */
export function testActor(ws: Workspace): Workspace {
  const claim = claimOfWorktree(ws.db, ws.root);
  if (!claim || !isWorker(claim.actor) || claim.actor.split(":").slice(0, 2).join(":") !== ws.actor) return ws;
  return { ...ws, actor: claim.actor };
}
