import { createHash } from "node:crypto";
import { err, ok, type CanonError, type Result } from "../../kernel/result.ts";
import type { CoordDb } from "../../work/db.ts";
import { ask } from "../../work/humans/questions.ts";

interface ReviewPlan {
  readonly kind: "preview" | "land";
  readonly subject: string;
  readonly reviewer: string;
  readonly command: string;
  readonly maxCalls: number;
  readonly maxBytes: number;
  /** `skip`: over budget runs nothing and asks nobody; `ask`: asks the owner (BR-2490). */
  readonly overBudget: "skip" | "ask";
  readonly prompts: readonly string[];
}

type Permission = { readonly allowed: true } | { readonly allowed: false; readonly message: string; readonly question: number } | { readonly allowed: false; readonly message: string; readonly skipped: true };
const APPROVE = "同意本次评审";
/** The option by which the owner declines a review over budget (BR-2490). */
export const BUDGET_DECLINE = "不运行本次评审";

/** Whether an owner's answer approves one run of a plan over budget: the option or the literal short 同意 (BR-2490, BR-2021). */
const approves = (answer: string | null | undefined): boolean => answer === APPROVE || answer === "同意";

/** Whether budget question `question` is answered with an approval no run has spent yet (BR-2490). */
export function unspentApproval(db: CoordDb, question: number): boolean {
  const q = db.db.query<{ answer: string | null }, [number]>("SELECT answer FROM questions WHERE id = ?").get(question);
  return approves(q?.answer) && !db.db.query("SELECT 1 FROM events WHERE kind = 'review.budget.consume' AND json_extract(detail, '$.question') = ? LIMIT 1").get(question);
}

/** A review refused for its budget, with the question that asks the owner, or skipped by `review_over_budget: skip` (BR-2490). */
export type BudgetRefusal = CanonError & ({ readonly question: number } | { readonly skipped: true });

/** Whether a review error is a review skipped over its budget by `review_over_budget: skip` (BR-2490). */
export const budgetSkipped = (e: CanonError): boolean => "skipped" in e && e.skipped === true;

/** The budget question a review error was refused on; undefined for any other error (BR-2490). */
export const budgetQuestion = (e: CanonError): number | undefined => ("question" in e && typeof e.question === "number" ? e.question : undefined);

/** Check the complete actual call plan, and atomically spend one exact owner approval (BR-2490, D-123). */
export function reviewBudget(db: CoordDb, actor: string, plan: ReviewPlan): Result<Permission> {
  const calls = plan.prompts.length;
  const bytes = plan.prompts.reduce((sum, p) => sum + Buffer.byteLength(p, "utf8"), 0);
  if (calls <= plan.maxCalls && bytes <= plan.maxBytes) return ok({ allowed: true });
  const digest = createHash("sha256");
  for (const part of [plan.kind, plan.subject, plan.reviewer, plan.command, String(plan.maxCalls), String(plan.maxBytes), ...plan.prompts]) {
    digest.update(`${Buffer.byteLength(part)}:`).update(part).update("\n");
  }
  const hash = digest.digest("hex");
  const detail = { hash, review: plan.kind, reviewer: plan.reviewer, calls, bytes, maxCalls: plan.maxCalls, maxBytes: plan.maxBytes };
  if (plan.overBudget === "skip") {
    db.event(actor, "review.budget.skip", plan.subject, detail);
    return ok({ allowed: false, skipped: true, message: `review budget: ${plan.kind} review of ${plan.subject} plans ${calls} call(s) and ${bytes} prompt bytes, over review_max_calls=${plan.maxCalls} or review_max_total_prompt_kb=${plan.maxBytes / 1024}; review_over_budget is skip, so no reviewer was run and nobody is asked (BR-2490). Set review_over_budget: ask, or raise the limits, to have it run.` });
  }
  const question = `${plan.kind} 评审 ${plan.subject} 计划调用 ${calls} 次、总提示 ${bytes} 字节（${Math.ceil(bytes / 1024)} KB），超过本次预算。review_max_calls=${plan.maxCalls}，review_max_total_prompt_kb=${plan.maxBytes / 1024}。计划指纹 ${hash}。是否同意本次评审？`;
  try {
    // reason: checking the answer, consuming it or creating the next question shares one write lock (BR-2490).
    return db.db.transaction((): Result<Permission> => {
      const previous = db.db.query<{ id: number; answer: string | null }, [string]>(
        "SELECT q.id, q.answer FROM events e JOIN questions q ON q.id = json_extract(e.detail, '$.question') WHERE e.kind = 'review.budget.ask' AND json_extract(e.detail, '$.hash') = ? ORDER BY e.id DESC LIMIT 1",
      ).get(hash);
      const consumed = previous && db.db.query("SELECT 1 FROM events WHERE kind = 'review.budget.consume' AND json_extract(detail, '$.question') = ? LIMIT 1").get(previous.id);
      // reason: preserve a human's literal short assent instead of rewriting it as an option (BR-2021).
      if (previous && approves(previous.answer) && !consumed) {
        db.event(actor, "review.budget.consume", plan.subject, { ...detail, question: previous.id });
        return ok({ allowed: true });
      }
      let id = previous?.id;
      if (!previous || consumed) {
        id = ask(db, actor, plan.subject, question, [APPROVE, BUDGET_DECLINE]);
        db.event(actor, "review.budget.ask", plan.subject, { ...detail, question: id });
      }
      const retry = plan.kind === "preview" ? "canon work review" : `canon work review-landed --again ${plan.subject}`;
      return ok({ allowed: false, message: `review budget: question #${id}: ${question} No reviewer was run. Ask the owner with this question and record their answer with canon human answer; after approval retry ${retry}.`, question: id! });
    }).immediate();
  } catch (e) {
    return err("io", `the review budget question or approval could not be recorded: ${(e as Error).message}; no reviewer was run`);
  }
}
