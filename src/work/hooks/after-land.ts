import type { Workspace } from "../workspace.ts";
import { batchState, renderAfterLand, settleBackgroundHooks, type BackgroundBatch, type BatchState } from "./hooks.ts";
import { ensureLandedReviewer, landedReview, type Job } from "../../knowledge/review/landed-queue.ts";
import { CLEAN_DONE, latestCleanup, readCleanAfterLanding } from "../session/clean-after-land.ts";
import { ensureAcceptRunner, landedAcceptance, renderAcceptance, type AcceptJob } from "../../knowledge/accept/landed.ts";

/**
 * What `canon work after-land` reports for one landing (BR-2166, BR-2441): its background after_land commands and the review
 * of the commit it put on main. The review is the one of the same landing (queue entry) as the batch; a project with no
 * after_land commands gets the latest review of the change (or of all).
 */
export interface AfterLand {
  readonly batch: BackgroundBatch | undefined;
  /** `declined`: the budget question the owner answered 不运行本次评审, which is why it did not run (BR-2490). */
  readonly review: (Job & { readonly lines: readonly string[]; readonly declined?: number; readonly skipped?: true }) | undefined;
  /** The removal of the landed worktree started by land --finish (BR-2486), when one was started. */
  readonly clean?: ReturnType<typeof readCleanAfterLanding>;
  /** The acceptance after the same landing (BR-2667), when one was queued. */
  readonly acceptance?: AcceptJob & { readonly lines: readonly string[] };
}

export function readAfterLand(ws: Workspace, change: string | undefined, log?: string, job?: number): AfterLand {
  const batch = settleBackgroundHooks(ws.db, ws.actor, change, log);
  const review = job !== undefined ? landedReview(ws.db, { id: job }) : batch ? (batch.entry !== null ? landedReview(ws.db, { entry: batch.entry }) : undefined) : landedReview(ws.db, change !== undefined ? { change } : {});
  // reason: a landing with no after_land commands and no review still has its worktree removal to report (BR-2486)
  const entry = batch?.entry;
  // reason: the acceptance of the same landing as the batch; with neither, the change's latest (BR-2667)
  const acceptance = entry !== undefined && entry !== null ? landedAcceptance(ws.db, { entry }) : landedAcceptance(ws.db, change !== undefined ? { change } : {});
  const subject = change ?? batch?.change ?? review?.change ?? acceptance?.change ?? latestCleanup(ws.db);
  const clean = subject ? readCleanAfterLanding(ws.db, subject) : undefined;
  return { batch, review, ...(clean ? { clean } : {}), ...(acceptance ? { acceptance } : {}) };
}

// reason: a review the owner declined over its budget did not fail; it was not wanted (BR-2490, BR-2166)
const reviewState = (j: Job & { readonly declined?: number; readonly skipped?: true }): BatchState => (j.state === "done" || (j.state === "failed" && (j.declined !== undefined || j.skipped === true)) ? "ok" : j.state === "failed" ? "failed" : "running");

/** BR-2667: could not run is a failure, queued or running is not finished; a rule's or standard's fail is not (it goes to the agenda). */
const acceptState = (j: AcceptJob): BatchState => (j.state === "failed" ? "failed" : j.state === "queued" || j.state === "running" ? "running" : "ok");

/** One failure fails the whole; then a missing log; then anything still running or queued (BR-2166). */
export function afterLandState(r: AfterLand): BatchState {
  const states = [...(r.batch ? [batchState(r.batch)] : []), ...(r.review ? [reviewState(r.review)] : []), ...(r.acceptance ? [acceptState(r.acceptance)] : []), ...(r.clean && !r.clean.done ? ["running" as const] : [])];
  for (const s of ["failed", "unknown", "running"] as const) if (states.includes(s)) return s;
  return "ok";
}

/**
 * Reads until the batch's commands and the review have all finished, the log is gone or `timeoutMs` passes (BR-2167). It
 * stays on what it read first, and starts the reviewer when a review waits with none alive, so a queued review is never left
 * behind (BR-2441).
 */
export async function waitAfterLand(ws: Workspace, change: string | undefined, timeoutMs: number, pollMs = 1000): Promise<AfterLand> {
  const deadline = Date.now() + timeoutMs;
  let log: string | undefined;
  let job: number | undefined;
  for (;;) {
    const r = readAfterLand(ws, change, log, job);
    log = r.batch?.log;
    job = r.review?.id;
    if (r.review && reviewState(r.review) === "running") ensureLandedReviewer(ws, () => {});
    // reason: a queued acceptance whose runner died is run by a new one, so it is never left behind (BR-2667)
    if (r.acceptance && acceptState(r.acceptance) === "running") ensureAcceptRunner(ws, () => {});
    const batchDone = !r.batch || !r.batch.logFound || r.batch.commands.every((c) => c.exit !== null);
    const reviewDone = !r.review || reviewState(r.review) !== "running";
    const cleanDone = !r.clean || r.clean.done;
    const acceptDone = !r.acceptance || acceptState(r.acceptance) !== "running";
    if ((batchDone && reviewDone && cleanDone && acceptDone) || Date.now() >= deadline) return r;
    await Bun.sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
  }
}

/** The batch's report (BR-2166), then the review's state and its log's lines (BR-2441). */
export function renderAfterLandAll(r: AfterLand): string {
  const out: string[] = [];
  if (r.batch) out.push(renderAfterLand(r.batch));
  if (r.review) {
    const what = r.review.declined !== undefined ? `not run: the owner declined it (question #${r.review.declined}: 不运行本次评审)` : r.review.skipped ? "not run: over its budget, and review_over_budget is skip (BR-2490)" : { queued: "queued, not started yet", running: "running", done: "finished", failed: "could not run" }[r.review.state];
    out.push(`review after the landing${r.review.change ? ` of ${r.review.change}` : ""} (log: ${r.review.log}): ${what}`, ...r.review.lines.map((l) => `  ${l}`));
  }
  if (r.acceptance) out.push(...renderAcceptance(r.acceptance));
  if (r.clean) out.push(`removal of the landed worktree (log: ${r.clean.log}): ${r.clean.done ? "finished" : "running"}`, ...r.clean.lines.filter((l) => l !== CLEAN_DONE).map((l) => `  ${l}`));
  return out.join("\n");
}
