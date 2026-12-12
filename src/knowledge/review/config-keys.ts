import { err, ok, type Result } from "../../kernel/result.ts";
import { configKey, MINUTE, optionalString, positiveNumber, positiveValue, REL_DIR, relPath, TUNABLE, optional } from "../../invocation/key.ts";
import { ADVICE_ONLY, CRITERIA_KEY, criteriaInTree, criteriaPath } from "./criteria.ts";

/** The `review` value that turns the rule and duplicate reviews off on purpose; unset lands unreviewed and says so (BR-2074, D-89). */
export const REVIEW_NONE = "none";

/** The command an unset `review` should become, as `canon init` writes it (BR-2032) and the refusal suggests (BR-2074). */
export const DEFAULT_CODEX_REVIEW = "codex exec --ephemeral --sandbox read-only -";
// reason: with its default tools the model sometimes reported its findings through a tool and printed no JSON; the prompt holds all it reads (D-120)
export const DEFAULT_REVIEW = "claude -p --model sonnet --tools '' --output-format text";

/** How to set a reviewer, first; then that turning the review off is the owner's call (BR-2074, D-51). */
export const REVIEW_WAYS_OUT = [
  `  set a reviewer in canon/config.yaml, a command that reads the review prompt on stdin and prints the verdict JSON on stdout: review: "${DEFAULT_REVIEW}"`,
  `  review: ${REVIEW_NONE} turns the review off: ask the owner first with canon human ask (canon does not check who sets it)`,
];

/**
 * The `review` value: null, empty and whitespace-only mean unset; exactly `none` is the opt-out; anything that trims and
 * case-folds to `none` but is not exactly it is a likely typo and a config error, so it is never read as a command (BR-2045).
 */
export function readReview(v: unknown): Result<string | undefined> {
  if (v === null) return ok(undefined);
  if (typeof v !== "string") return err("invalid", "`review` must be a string");
  if (v.trim() === "") return ok(undefined);
  if (v !== REVIEW_NONE && v.trim().toLowerCase() === REVIEW_NONE) return err("invalid", `\`review\` is ${JSON.stringify(v)}: to turn the review off write exactly \`review: ${REVIEW_NONE}\` (lower case, no spaces)`);
  return ok(v);
}

/** canon/config.yaml keys of the rule review and the duplicate review (C-135). */
export const reviewKeys = {
  review: configKey<string | undefined>({
    key: "review",
    doc: `Reviewer for rule and decision text and for standing instructions, run after each landing that changes them, in the background (BR-2441, D-89). Receives the review prompt on stdin, and in \`CANON_REVIEW_KIND\` \`land\` after a landing and for the landing's wording judgement, \`preview\` when \`canon work review\` does, \`release\` when canon's own release check does, or \`reconcile\` when \`canon finding reconcile\` does (BR-2366, BR-2411, BR-2461), and prints JSON \`{"findings":[{"criterion":"<criterion key the prompt lists>|note","text":"..."}]}\`: canon derives the verdict, which is block when a finding names a criterion (BR-2367); the older \`{"verdict":"ok"|"block","findings":["..."]}\` is still read as given. Unset lands them unreviewed and says so (BR-2074); \`${REVIEW_NONE}\` skips the reviews on purpose (D-51).`,
    default: undefined,
    schema: optionalString,
    read: readReview,
    // reason: `none` is the opt-out, not a program to look up (BR-2074)
    commands: (v) => (v === undefined || v === REVIEW_NONE ? [] : [v]),
    flow: {
      steps: ["preview.review", "after.review"],
      role: optional("写 `none`；不写时规则改动也不评审就合入，并会提示"),
      idle: (v) => (v === REVIEW_NONE ? "review 写的是 none" : v === undefined ? "review 没写" : undefined),
    },
    listed: 60,
    checked: 40,
  }),
  reviewPreview: configKey<boolean>({
    key: "review_preview",
    doc: "Whether sessions run the rule review before landing with `canon work review` (BR-2358). `false` is for a project whose `review` command refuses `CANON_REVIEW_KIND=preview`: the work guide (`canon brief`, `canon guide test`) no longer asks for it and `canon work review` says previews are off and runs nothing; the review after landing runs as usual.",
    default: true,
    schema: { type: "boolean", default: true },
    read: (v) => (typeof v === "boolean" ? ok(v) : err("invalid", "`review_preview` must be true or false")),
    flow: {
      steps: ["preview.review"],
      role: optional("写 `false`；评审命令拒绝预览的项目这样关掉，合入后的评审照常"),
      idle: (v) => (v ? undefined : "review_preview 写的是 false"),
    },
    listed: 64,
    checked: 44,
  }),
  reviewTimeoutMs: configKey<number>({
    key: "review_timeout_minutes",
    doc: "How long one run of the `review` command may take before canon stops it and its children; the review after the landing then fails (BR-2296).",
    default: 20 * MINUTE,
    schema: positiveNumber(20),
    read: positiveValue("review_timeout_minutes", MINUTE),
    flow: {
      steps: ["preview.review", "after.review"],
      role: TUNABLE,
    },
    listed: 65,
    checked: 45,
  }),
  reviewMaxPromptBytes: configKey<number>({
    key: "review_max_prompt_kb",
    doc: "The most kilobytes (UTF-8) one run of the rule review's prompt may have; a larger review is split by subdomain into several runs of the `review` command, each with every changed document, and their findings are merged (BR-2359, D-67, D-83). The fixed part alone above it fails the review.",
    default: 250 * 1024,
    schema: positiveNumber(250),
    read: positiveValue("review_max_prompt_kb", 1024),
    flow: {
      steps: ["preview.review", "after.review"],
      role: TUNABLE,
    },
    listed: 66,
    checked: 46,
  }),
  reviewParallel: configKey<number>({
    key: "review_parallel",
    doc: "How many runs of the `review` command one rule review starts at once when it is split into several calls (BR-2359, D-83); 1 runs them one after another.",
    default: 4,
    schema: { type: "integer", minimum: 1, default: 4 },
    read: (v) => (typeof v === "number" && Number.isInteger(v) && v >= 1 ? ok(v) : err("invalid", "`review_parallel` must be a whole number of at least 1")),
    flow: {
      steps: ["preview.review", "after.review"],
      role: TUNABLE,
    },
    listed: 67,
    checked: 47,
  }),
  landedReviewParallel: configKey<number>({
    key: "landed_review_parallel",
    doc: "How many queued reviews after landing the background reviewer runs at once (BR-2487, D-121); their calls together stay within `review_parallel`. 1 runs them one after another.",
    default: 1,
    schema: { type: "integer", minimum: 1, default: 1 },
    read: (v) => (typeof v === "number" && Number.isInteger(v) && v >= 1 ? ok(v) : err("invalid", "`landed_review_parallel` must be a whole number of at least 1")),
    flow: {
      steps: ["after.review"],
      role: TUNABLE,
    },
    listed: 68,
    checked: 48,
  }),
  reviewMaxCalls: configKey<number>({
    key: "review_max_calls",
    doc: "The most reviewer invocations one preview or post-land review may plan without one owner approval (BR-2490, D-123), counting rule and duplicate prompts together after reuse. A larger plan runs no reviewer: `review_over_budget` says whether the owner is asked.",
    // reason: the owner set 6 on 2026-11-15 ("6次就很多了"); more calls ask first (BR-2490, D-123)
    default: 6,
    schema: { type: "integer", minimum: 1, default: 6 },
    read: (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= 1 ? ok(v) : err("invalid", "`review_max_calls` must be a whole number of at least 1"),
    flow: {
      steps: ["preview.review", "after.review"],
      role: TUNABLE,
    },
    listed: 69,
    checked: 49,
  }),
  reviewMaxTotalPromptBytes: configKey<number>({
    key: "review_max_total_prompt_kb",
    doc: "The most total UTF-8 prompt KB (1024 bytes) one preview or post-land review may plan without one owner approval (BR-2490, D-123). Counts actual rule and duplicate prompts together, without rounding each prompt; a larger plan runs no reviewer: `review_over_budget` says whether the owner is asked.",
    default: 4096 * 1024,
    schema: positiveNumber(4096),
    read: (v) => typeof v === "number" && v > 0 && Number.isFinite(v * 1024) ? ok(v * 1024) : err("invalid", "`review_max_total_prompt_kb` must be a positive finite number of KB whose byte budget is finite"),
    flow: {
      steps: ["preview.review", "after.review"],
      role: TUNABLE,
    },
    listed: 71,
    checked: 51,
  }),
  reviewOverBudget: configKey<"skip" | "ask">({
    key: "review_over_budget",
    doc: "What a preview or post-land review whose plan is over `review_max_calls` or `review_max_total_prompt_kb` does (BR-2490): `skip` runs no reviewer and asks nobody, the review counting as not run by the owner's choice; `ask` asks the owner each time, as D-123 had it.",
    // reason: the owner always answered 不运行本次评审 and asked for that to be the default (#399, D-204)
    default: "skip",
    schema: { enum: ["skip", "ask"], default: "skip" },
    read: (v) => (v === "skip" || v === "ask" ? ok(v) : err("invalid", "`review_over_budget` must be `skip` or `ask`")),
    flow: {
      steps: ["preview.review", "after.review"],
      role: TUNABLE,
    },
    listed: 71,
    checked: 51,
  }),
  reviewCriteria: configKey<string | undefined>({
    key: CRITERIA_KEY,
    doc: `A file in the repository with the project's own review criteria (D-180): each \`## <key>\` section is one criterion, its text below the heading; a line \`${ADVICE_ONLY}\` makes its findings notes. The rule review and the duplicate review list them as \`project:<key>\` and an answer may name them; they are read from main's committed file, so a change cannot loosen its own review. Unset: only canon's built-in criteria.`,
    default: undefined,
    schema: { type: ["string", "null"], pattern: REL_DIR.source },
    // reason: a missing or malformed file is a config error in every command, as a missing script path is (BR-2045, D-180)
    read: (v, ctx) => {
      const path = criteriaPath(v);
      if (!path.ok || path.value === undefined) return path;
      const parsed = criteriaInTree(ctx.root, path.value);
      return parsed.ok ? ok(path.value) : parsed;
    },
    flow: {
      steps: ["preview.review", "after.review"],
      role: optional("不写；只用 canon 内置的评审标准"),
    },
    listed: 72,
    checked: 52,
  }),
  instructions: configKey<readonly string[]>({
    key: "instructions",
    doc: "Repo-relative files every session reads at start; changing one triggers the duplicate review (BR-2143).",
    default: ["CLAUDE.md"],
    schema: { type: "array", items: relPath, default: ["CLAUDE.md"] },
    read: (v) =>
      !Array.isArray(v) || v.some((t) => typeof t !== "string" || !REL_DIR.test(t))
        ? err("invalid", "`instructions` must be a list of file paths relative to the repository root, such as CLAUDE.md")
        : ok(v as string[]),
    flow: {
      steps: ["session.instructions"],
      role: TUNABLE,
    },
    listed: 170,
    checked: 90,
  }),
  reviewMaxUnreviewed: configKey<number>({
    key: "review_max_unreviewed",
    doc: "The post-land code review (`scripts/code-review.ts`) reviews the landings since the last review in one batch once this many are waiting (D-59, BR-2314); 1 reviews every landing.",
    default: 10,
    schema: { type: "integer", minimum: 1, default: 10 },
    read: (v) => (typeof v === "number" && Number.isInteger(v) && v >= 1 ? ok(v) : err("invalid", "`review_max_unreviewed` must be a whole number of at least 1")),
    flow: {
      steps: ["after.code_review"],
      role: TUNABLE,
    },
    listed: 171,
    checked: 91,
  }),
  reviewMaxAgeMs: configKey<number>({
    key: "review_max_age_minutes",
    doc: "The post-land code review also runs once the oldest landing not reviewed yet is this many minutes old (D-59, BR-2314); 0 reviews at once.",
    default: 60 * MINUTE,
    schema: { type: "number", minimum: 0, default: 60 },
    read: (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? ok(v * MINUTE) : err("invalid", "`review_max_age_minutes` must be a number of minutes, 0 or more")),
    flow: {
      steps: ["after.code_review"],
      role: TUNABLE,
    },
    listed: 172,
    checked: 92,
  }),
};
