import { checkDocuments } from "../repeat.ts";
import { duplicateHeadings, hasLessons, LESSONS_SECTION, linesSaid } from "../../../knowledge/documents/templates.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { metaAt } from "../../execution/landing.ts";
import { approvalOf, gateRefusal } from "../owner-gate.ts";
import { isWorker } from "../../delegation/worker.ts";
import { runSelectCommand } from "../../verify/select-command.ts";
import { crossTests } from "./cross-tests.ts";
import { ok } from "../../../kernel/result.ts";
import { landingPolicyOf } from "../config-keys.ts";
import { checkPolicyOf } from "../../../knowledge/check/config-keys.ts";
import { configAt } from "../../delegation/delegate.ts";
import { missingStatedFields, statedFieldsMessage } from "./fields.ts";
import { ownKindRefusal } from "../finish/preflight.ts";
import { git } from "../../../kernel/git.ts";
import type { Say, Workspace } from "../../workspace.ts";
import { changeIdsOnBranches } from "../../session/inflight.ts";
import { readWorkConfig } from "../../workspace.ts";
import { backlogNotes, check, checkNotes, noteLine, staleReportNotes, type Finding } from "../../../knowledge/check/check.ts";
import { reportsFor } from "../../verify/changes.ts";
import { backlogAt } from "../../../knowledge/documents/backlog.ts";
import { httpFetch, OPTIONS_SECTION, sources, verify, type Fetcher } from "../../../knowledge/check/sources.ts";
import { testFilesFor } from "../../../knowledge/check/tests.ts";
import { runLandingTests, tail } from "./merged-tests.ts";
import { runHooks } from "../../hooks/hooks.ts";
import { forgetEnded } from "../../verify/stop-groups.ts";
import { changePort } from "../../hooks/ports.ts";
import { type Doc } from "../../../knowledge/documents/model.ts";
import { readCorpus } from "../../../knowledge/documents/read.ts";
import type { ReviewNeeds } from "../../../knowledge/review/landed-queue.ts";
import { landingReleases } from "../../../knowledge/releases/landing.ts";
import { landingGoal } from "../../../knowledge/releases/goal-landing.ts";
import { landingConfirmations } from "../../../knowledge/quality/landing.ts";
import { advancesNotice } from "../../../knowledge/releases/features.ts";
import { isChore } from "../../session/subject.ts";
import type { Change } from "../../../knowledge/documents/model.ts";
import { landingExecution } from "../../execution/landing.ts";
import { landingAllocations } from "./allocated.ts";
import { noticeProposedDecisions } from "./proposed.ts";
import { reviewScope, reviewSettingsOn, standingTouched } from "./review-scope.ts";
import { landingGroups, type LandOptions, type LandOutcome, type Running } from "../outcome.ts";
import { checksAddedAndReviewed, checksAddedAndReviewedMessage, keysAddedAndUsed, keysAddedAndUsedMessage } from "./config-first.ts";

/** Per-kind counts and the files involved, so `canon stats` can tell which checks are precise (BR-2094, P6). */
export function findingDetail(findings: readonly Finding[]): { findings: Record<string, number>; paths: string[] } {
  const kinds: Record<string, number> = {};
  for (const f of findings) kinds[f.rule] = (kinds[f.rule] ?? 0) + 1;
  return { findings: kinds, paths: [...new Set(findings.map((f) => f.path))].sort().slice(0, 50) };
}

/** Why one change's own landing steps refused it: the refusal reason, message and canon check findings. */
export interface StepFailure {
  readonly ok: false;
  readonly reason: Extract<LandOutcome, { kind: "refused" }>["reason"];
  readonly message: string;
  readonly findings?: readonly Finding[];
}
/** `retired`: the rules and decisions retired or superseded on the tree that lands, whose open findings the landing closes (BR-2435). */
/** `review`: what the reviews after the landing read and main's reviewer (BR-2441). */
/** `closing`: the changes this landing closes, whose owner approval moving main checks once more (BR-2616, BR-2634). */
export type Steps = { readonly ok: true; readonly review: ReviewNeeds; readonly retired: readonly string[]; readonly closing: readonly ClosingChange[] } | StepFailure;

/** A change a landing closes, as the check just before main moves needs it: no git or files read under the write lock (BR-2634). */
export interface ClosingChange {
  readonly id: string;
  readonly ownerGate: string | undefined;
}

/**
 * One change's own landing steps before the floor (BR-2014), on the checkout `wt` at `head` (main or the batch chain at
 * `base` below it): canon check, decision sources, before_land (BR-2016, BR-2111, BR-2057); the rule and duplicate reviews
 * and the wording judgement run after the landing (BR-2441, BR-2239, D-89, D-141), so no step calls a model. A solo landing
 * runs them in its worktree; a batch, per change (BR-2172).
 */
type ChangeInput = { wt: string; base: string; main: string; head: string; before: string; subject: string | null; branch: string; running: Running; worktree: string };
export async function verifyChange(ws: Workspace, opts: LandOptions, say: Say, v: ChangeInput, batchTests?: Set<string>): Promise<Steps> {
  const { wt, subject } = v;
  const base = { value: v.base };
  const head = { value: v.head };
  const refuse = (reason: StepFailure["reason"], message: string, findings?: readonly Finding[]): StepFailure => ({ ok: false, reason, message, ...(findings ? { findings } : {}) });
  // A config key or check name added to canon's code and used in canon/config.yaml in one landing breaks every older canon (BR-2248).
  const added = keysAddedAndUsed(wt, v.main, v.head);
  if (!added.ok) return refuse("environment", added.error.message);
  const dated = checksAddedAndReviewed(wt, v.main, v.head);
  if (!dated.ok) return refuse("environment", dated.error.message);
  // reason: the same check as a new config key, since an older canon rejects both alike; one reason, one message per kind (BR-2248)
  const unknown = [...(added.value.length > 0 ? [keysAddedAndUsedMessage(added.value, v.main)] : []), ...(dated.value.length > 0 ? [checksAddedAndReviewedMessage(dated.value, v.main)] : [])];
  if (unknown.length > 0) return refuse("config-key", unknown.join("\n"));
  // reason: checked before queueing too, but main may have declared a field while this landing waited; main as it is now decides (BR-2624, #297)
  const stated = missingStatedFields(wt, v.main, ws.config);
  if ("error" in stated) return refuse("environment", stated.error);
  if (stated.lines.length > 0) return refuse("fields", statedFieldsMessage(stated.lines));
  // reason: checked before queueing too, but main's kinds may change while this landing waits; main as it is now decides,
  // over this change's own commits on the rebased tree (BR-2698, BR-2634)
  const bounds = ownKindRefusal(ws, wt, v.main, subject, v.base, v.head);
  if (typeof bounds === "object") return refuse("environment", bounds.error);
  if (bounds !== undefined) return refuse("kind", bounds);
  const tree = await treeFor(ws, say, v);
  if (!tree.ok) return tree;
  const { read, tests, landing } = tree;
  // reason: two changes that each passed on their own tree can break together; the tests the project selects for what main
  // gained since this branch forked run on the tree being landed, whatever reports they have (BR-2645)
  // reason: whether cross tests run comes from main's landed config, so a change cannot switch them off for itself (BR-2645, BR-2074)
  const landingPolicy = landingPolicyOf(configAt(ws, v.main), wt);
  if (!landingPolicy.ok) return refuse("config", `canon/config.yaml on ${v.main}: ${landingPolicy.error.message}`);
  const cross = landingPolicy.value.cross_tests && landing.testCommand ? crossTests(wt, v.before, v.base, landing.testSelectCommand, new Set(tests)) : ok({ files: [], sharedPaths: [], sharedTests: [] });
  if (!cross.ok) return refuse("environment", cross.error.message);
  if (batchTests) {
    for (const file of cross.value.files) batchTests.add(file);
  } else if (cross.value.files.length > 0 && landing.testCommand) {
    const why = [...(cross.value.sharedPaths.length ? [`both changed ${cross.value.sharedPaths.slice(0, 5).join(", ")}${cross.value.sharedPaths.length > 5 ? ", …" : ""}`] : []), ...(cross.value.sharedTests.length ? [`test_select_command picks ${cross.value.sharedTests.slice(0, 5).join(", ")}${cross.value.sharedTests.length > 5 ? ", …" : ""} for both`] : [])].join("; ");
    say(`cross tests: this change and what ${v.main} gained since it forked overlap (${why}); running the ${cross.value.files.length} test file(s) test_select_command picks for both on the tree being landed (BR-2645)`);
    const gated = await v.running.gate?.();
    if (gated && !gated.ok) return refuse("environment", gated.error.message);
    const runs = await runLandingTests(ws, wt, landing.testCommand, cross.value.files, landingGroups(v.running), ws.config.testJobs, say);
    for (const r of runs) say(`cross-tested ${r.file}: ${r.exitCode === 0 ? "pass" : "fail"}`);
    const broken = runs.find((r) => r.exitCode !== 0);
    if (broken) return refuse("check", `canon check: ${broken.file} fails on the tree being landed (BR-2645): test_select_command picks it for both this change and what ${v.main} gained since this branch forked, so the two together break it; fix it here, run canon work test ${broken.file} and land again:\n${tail(broken.output)}`);
  }
  const selected = await verifySelected(ws, say, v, v.base, tree, batchTests ? [] : cross.value.files, batchTests);
  if (!selected.ok) return selected;
  const checked = checkTree(ws, say, v, tree);
  if (!checked.ok) return checked;
  // An id the landing adds must not be one another change's worktree allocated (BR-2362, #140).
  const allocated = landingAllocations({ db: ws.db, primary: ws.primary, wt, worktree: v.worktree, base: base.value, head: head.value, corpus: read.corpus });
  if (!allocated.ok) return refuse(allocated.reason, allocated.message);
  // Execution records (D-32): planned rules made active by their change only, pass records written only by canon, and
  // still matching their rules after the rebase (BR-2240, BR-2242, BR-2244).
  const execution = landingExecution({ db: ws.db, config: landing, wt, base: base.value, head: head.value, before: v.before, corpus: read.corpus, subject, main: ws.config.main });
  if (!execution.ok) return refuse(execution.reason, execution.message);
  // A release becomes shipped only through `canon release ship`, and stays shipped (BR-2332, D-61).
  const releases = landingReleases({ primary: ws.primary, timing: ws.config.floorTiming, db: ws.db, wt, base: base.value, head: head.value, corpus: read.corpus, subject });
  if (!releases.ok) return refuse("release", releases.message);
  // Goal changes land and are listed, a chore's too; only the owner accepts a criterion waiting for them, judged by what changed (BR-2510, D-130, D-148).
  const goal = landingGoal({ db: ws.db, wt, base: base.value, head: head.value, corpus: read.corpus, subject });
  if (!goal.ok) return refuse("release", goal.message);
  // A quality standard becomes active, which says the owner confirmed it, only with the owner's answer (BR-2560, D-145).
  const confirmed = landingConfirmations({ db: ws.db, wt, base: base.value, head: head.value, corpus: read.corpus, subject });
  if (!confirmed.ok) return refuse("quality", confirmed.message);
  for (const line of goal.notices) say(line);
  // A change says which success criteria it advances, or why none; a missing or none answer is said, never refused (BR-2517, D-131).
  const advances = subject === null || isChore(subject) ? undefined : advancesNotice(read.corpus.docs.find((d): d is Change => d.kind === "change" && d.id === subject));
  if (advances) say(advances);

  // Every added, edited or deleted file under canon/rules, canon/decisions or canon/releases is reviewed after the landing
  // (BR-2009, BR-2441): rule, release and decision documents by their new text, deleted ones by their text on main, domain READMEs whole.
  const scope = reviewScope(wt, base.value, head.value, read.corpus);
  const { entries } = scope;
  if (scope.renamed.length > 0) say(`review: ${scope.renamed.length} file(s) only moved, not reviewed`);
  if (scope.linksOnly.length > 0) say(`review: ${scope.linksOnly.length} file(s) only re-recorded references, not reviewed`);
  if (scope.sourcesOnly.length > 0) say(`review: ${scope.sourcesOnly.length} decision(s) only changed their 来源 lines, which the landing checks; not reviewed`);
  // Sources new to main are checked once, here, on the tree that becomes main (BR-2111).
  // reason: whether sources are checked, and whether a quote that does not hold refuses, is main's policies.checks.source, never the change's own (BR-2111, BR-2641)
  const sourcePolicy = checkPolicyOf(configAt(ws, v.main), wt);
  if (!sourcePolicy.ok) return refuse("environment", `canon/config.yaml on main: ${sourcePolicy.error.message}`);
  if (sourcePolicy.value.source !== "off") {
    const sourceFailures = await checkSources(wt, base.value, entries, read.corpus.docs, opts.fetcher ?? httpFetch, say, (decision, source) => ws.db.event(ws.actor, "source.unverified", v.subject, { decision, source }));
    const message = `decision sources do not hold:\n${sourceFailures.map((f) => `  - ${f}`).join("\n")}`;
    if (sourceFailures.length > 0 && sourcePolicy.value.source === "refuse") return refuse("source", message);
    if (sourceFailures.length > 0) say(`note: ${message}\n(policies.checks.source is remind, so the landing goes on)`);
  }
  // reason: how a landing is reviewed (the command, its limit, the standing instruction list) comes from main's already-landed
  // config, never from the change's own tree: a change that swaps the reviewer would otherwise review itself (BR-2074, #115)
  const trusted = reviewSettingsOn(wt, v.main);
  if (!trusted.ok) return refuse("environment", `canon/config.yaml on main cannot be read for the review settings: ${trusted.error.message}`);
  // The rule and duplicate reviews run after the landing, in the background, on the commit it puts on main (BR-2441, D-89);
  // the landing only names what they will read. Standing instructions are found by main's list (BR-2143).
  // reason: the reviews after the landing read their settings at this change's own base, a batch member's at the commit below it (BR-2074)
  const below = v.base === v.main ? trusted : reviewSettingsOn(wt, v.base);
  if (!below.ok) return refuse("environment", `canon/config.yaml at ${v.base.slice(0, 9)} cannot be read for the review settings: ${below.error.message}`);
  const standing = standingTouched(wt, base.value, head.value, below.value.instructions);
  // reason: the wording-only records are judged after the landing, with the rule review, never in it (BR-2239, D-141)
  const review: ReviewNeeds = { docs: scope.reviewed, standing, wording: execution.wording, reviewer: below.value.review };
  // before_land: after canon check and the built-in steps, on the exact tree that becomes main (BR-2057).
  const hookEnv = { CANON_BASE: base.value, CANON_HEAD: head.value, CANON_BRANCH: v.branch, CANON_TARGET: ws.config.main };
  // reason: the rebased tree's config names the hooks, not the one read before the rebase: main may have dropped or renamed one (BR-2057)
  const failed = await runHooks({ db: ws.db, actor: ws.actor, event: "before_land", change: subject, cwd: wt, env: hookEnv, port: changePort(ws, subject) }, landing.hooks.before_land, say, true, landingGroups(v.running));
  forgetEnded(landingGroups(v.running));
  if (failed) return refuse("hook", `before_land \`${failed.command}\` exited ${failed.exit}\n${failed.output}`);
  // reason: a notice, never a refusal: subagents land decisions proposed by design (BR-2355)
  const proposed = noticeProposedDecisions(ws, say, { wt, base: base.value, head: head.value, subject, corpus: read.corpus });
  if (!proposed.ok) return refuse("environment", proposed.error.message);
  const retired = read.corpus.docs.filter((d) => (d.kind === "rule" && d.status === "retired") || (d.kind === "decision" && d.status === "superseded")).map((d) => d.id);
  return { ok: true, review, retired, closing: checked.closing };
}

/** The landing tree as canon check reads it: its documents, test files, config and reports (BR-2005, BR-2381). */
interface Tree {
  readonly tested: readonly string[];
  readonly ok: true;
  readonly read: ReturnType<typeof readCorpus>;
  readonly tests: string[];
  readonly landing: Extract<ReturnType<typeof readWorkConfig>, { ok: true }>["value"];
  readonly onBranches: Extract<ReturnType<typeof changeIdsOnBranches>, { ok: true }>["value"];
  readonly listed: Extract<ReturnType<typeof backlogAt>, { ok: true }>["value"];
  readonly reports: Extract<ReturnType<typeof reportsFor>, { ok: true }>["value"];
}

type TreeInput = Pick<ChangeInput, "wt" | "main" | "running">;

/**
 * Reads the landing tree in `v.wt` for canon check, first running the relevant test files whose content there has no report
 * (BR-2381): the change's own steps (BR-2014) and the gate's check (BR-2676) both read it this way.
 */
async function treeFor(ws: Workspace, say: Say, v: TreeInput): Promise<Tree | StepFailure> {
  const { wt } = v;
  const refuse = (reason: StepFailure["reason"], message: string): StepFailure => ({ ok: false, reason, message });
  const documents = checkDocuments(ws, wt, v.main);
  if (!documents.ok) return refuse("environment", documents.message);
  if (documents.findings.length > 0) return { ok: false, reason: "check", message: `canon check: ${documents.findings.length} document finding(s)`, findings: documents.findings };
  const read = readCorpus(wt, ws.config.types, ws.config);
  const testsFound = testFilesFor(wt, ws.config);
  if (!testsFound.ok) return refuse("check", testsFound.error.message);
  const tests = testsFound.value;
  // reason: the config of the tree that is landing decides which commands and tests apply to it (BR-2005)
  const landing = readWorkConfig(wt);
  if (!landing.ok) return refuse("check", `canon check: cannot read canon/config.yaml of the landing tree: ${landing.error.message}`);
  const onBranches = changeIdsOnBranches(ws);
  if (!onBranches.ok) return refuse("environment", onBranches.error.message);
  // reason: only the landing that adds a dangling backlog id is refused for it; one main already lists is a note (BR-2150, #112)
  const listed = backlogAt(wt, v.main, ws.config.types);
  if (!listed.ok) return refuse("environment", listed.error.message);
  // reason: a relevant test file whose content on the landing tree has no report (the rebase merged main's edits into it, or
  // main changed one naming a rule this change touches) is run here, not refused as unreported (BR-2381, BR-2344, D-141)
  let reports = reportsFor(ws.db, wt, landing.value, read.corpus, tests);
  if (!reports.ok) return refuse("environment", reports.error.message);
  const unreported = [...reports.value.relevant].sort();
  if (unreported.length > 0 && landing.value.testCommand) {
    // reason: the test files the landing runs itself are a heavy step: the turn waits for the load before the first of them (BR-2630)
    const gated = await v.running.gate?.();
    if (gated && !gated.ok) return refuse("environment", gated.error.message);
    const runs = await runLandingTests(ws, wt, landing.value.testCommand, unreported, landingGroups(v.running), ws.config.testJobs, say);
    for (const r of runs) say(`tested ${r.file} after the rebase, as its content there had no report: ${r.exitCode === 0 ? "pass" : "fail"}`);
    const broken = runs.find((r) => r.exitCode !== 0);
    if (broken) return refuse("check", `canon check: ${broken.file} fails on the tree being landed, after the rebase (BR-2381); rebase onto main, fix it, run canon work test and land again:\n${tail(broken.output)}`);
    reports = reportsFor(ws.db, wt, landing.value, read.corpus, tests);
    if (!reports.ok) return refuse("environment", reports.error.message);
  }
  return { ok: true, read, tests, tested: unreported, landing: landing.value, onBranches: onBranches.value, listed: listed.value, reports: reports.value };
}

/** A report keyed by the test file alone cannot prove that the code it exercises still passes. */
async function verifySelected(ws: Workspace, say: Say, v: TreeInput & { head: string }, base: string, tree: Tree, cross: readonly string[], batchTests?: Set<string>): Promise<{ ok: true } | StepFailure> {
  const { testSelectCommand, testCommand } = tree.landing;
  if (!testSelectCommand || !testCommand) return { ok: true };
  const changed = git(v.wt, "-c", "core.quotePath=false", "diff", "--name-only", "--no-renames", base, v.head);
  if (!changed.ok) return { ok: false, reason: "environment", message: changed.error.message };
  const selection = runSelectCommand(v.wt, testSelectCommand, changed.value.split("\n").filter(Boolean), new Set(tree.tests));
  if (!selection.ok) return { ok: false, reason: "environment", message: selection.error.message };
  const passed = new Set([...tree.tested, ...cross]);
  const files = [...new Set(selection.value.chosen.map((c) => c.file))].filter((file) => !passed.has(file)).sort();
  if (batchTests) {
    for (const file of files) batchTests.add(file);
    return { ok: true };
  }
  if (files.length === 0) return { ok: true };
  say(`testing ${files.length} file(s) picked by test_select_command for this landing`);
  const gated = await v.running.gate?.();
  if (gated && !gated.ok) return { ok: false, reason: "environment", message: gated.error.message };
  const runs = await runLandingTests(ws, v.wt, testCommand, files, landingGroups(v.running), ws.config.testJobs, say);
  const broken = runs.find((run) => run.exitCode !== 0);
  if (broken) return { ok: false, reason: "check", message: `${broken.file} selected by test_select_command failed on the landing tree (BR-2381):\n${tail(broken.output)}` };
  return { ok: true };
}

/** canon check on the landing tree, by main's check policies (BR-2641); its notes are said, its findings refuse. */
function checkTree(ws: Workspace, say: Say, v: Pick<ChangeInput, "wt" | "main" | "base" | "head">, tree: Tree): { readonly ok: true; readonly closing: readonly ClosingChange[] } | StepFailure {
  // reason: which checks refuse comes from main's landed config, never the change's own tree, so a change cannot relax them for itself (BR-2641, BR-2074)
  const policy = checkPolicyOf(configAt(ws, v.main), v.wt);
  if (!policy.ok) return { ok: false, reason: "config", message: `canon/config.yaml on ${v.main}: ${policy.error.message}` };
  const changed = git(v.wt, "-c", "core.quotePath=false", "diff", "--name-only", "--diff-filter=AM", v.base, v.head, "--", "canon/changes");
  if (!changed.ok) return { ok: false, reason: "environment", message: changed.error.message };
  const paths = new Set(changed.value.split("\n"));
  // reason: the changes this landing closes, judged again at its turn: main's policy, the owner's answer or main's edit of the change file may have changed while it waited (BR-2641, BR-2616, BR-2634, #325, #301)
  const closing = tree.read.corpus.docs.filter((doc): doc is Change => doc.kind === "change" && doc.status === "done" && !doc.chore && paths.has(doc.path) && metaAt(v.wt, v.base, doc.path)?.status !== "done");
  // reason: the rebase may merge main's edit of the change file into a second ## 教训, which canon check no longer reports once the change is done (BR-2596, BR-2634, C-796)
  for (const doc of closing) {
    const twice = duplicateHeadings(readFileSync(join(v.wt, doc.path), "utf8")).find((h) => h.heading === LESSONS_SECTION);
    if (twice) return { ok: false, reason: "lessons", message: `${doc.id}: ${LESSONS_SECTION} appears on lines ${linesSaid(twice.lines)} of ${doc.path} after the rebase onto main; canon reads only the first, so merge them into one section; commit, then land --finish again` };
  }
  if (policy.value.lessons === "refuse") {
    const empty = closing.find((doc) => !hasLessons(doc.body));
    if (empty) return { ok: false, reason: "lessons", message: `${empty.id} has no filled ${LESSONS_SECTION} section and main now requires one; record its lessons or 无, commit, then land --finish again` };
  }
  for (const doc of closing) {
    if (doc.ownerGate === undefined) continue;
    const approval = approvalOf(ws.db, doc.id, doc.ownerGate);
    if (!approval.approved) return { ok: false, reason: "owner-gate", message: gateRefusal(doc.id, doc.ownerGate, approval, isWorker(ws.actor)) };
  }
  const input = { root: v.wt, ...tree.read, testFiles: tree.tests, reports: tree.reports, branchChanges: tree.onBranches, backlogBase: new Set(tree.listed.map((e) => e.id)), architecture: { refs: [v.base], since: v.base }, checkPolicy: policy.value };
  const findings = check(input);
  for (const n of backlogNotes(input)) say(noteLine(n));
  for (const n of staleReportNotes(input)) say(noteLine(n));
  // reason: what this work should still complete in its documents is said, never refused (D-139)
  for (const n of checkNotes(input)) say(noteLine(n));
  if (findings.length > 0) return { ok: false, reason: "check", message: `canon check: ${findings.length} finding(s)`, findings };
  return { ok: true, closing: closing.map((doc) => ({ id: doc.id, ownerGate: doc.ownerGate })) };
}

/**
 * The gate's recheck when main moved since the lane test base without touching the landing's lanes (BR-2676): canon check
 * and before_land again on the rebased tree `head` over main `main`, before_land with BR-2057's environment plus
 * `CANON_HOOK_STAGE=gate` and `CANON_LANE_BASE`, so a hook can skip itself when what it reads has not changed since.
 */
export async function gateRecheck(ws: Workspace, say: Say, v: { wt: string; main: string; head: string; laneBase: string; subject: string | null; branch: string; running: Running }): Promise<{ readonly ok: true } | StepFailure> {
  const tree = await treeFor(ws, say, v);
  if (!tree.ok) return tree;
  const selected = await verifySelected(ws, say, v, v.main, tree, []);
  if (!selected.ok) return selected;
  const checked = checkTree(ws, say, { ...v, base: v.main }, tree);
  if (!checked.ok) return checked;
  const hookEnv = { CANON_BASE: v.main, CANON_HEAD: v.head, CANON_BRANCH: v.branch, CANON_HOOK_STAGE: "gate", CANON_LANE_BASE: v.laneBase, CANON_TARGET: ws.config.main };
  const failed = await runHooks({ db: ws.db, actor: ws.actor, event: "before_land", change: v.subject, cwd: v.wt, env: hookEnv, port: changePort(ws, v.subject) }, tree.landing.hooks.before_land, say, true, landingGroups(v.running));
  forgetEnded(landingGroups(v.running));
  if (failed) return { ok: false, reason: "hook", message: `before_land \`${failed.command}\` exited ${failed.exit} in the gate, on the tree rebased onto ${v.main.slice(0, 9)} (BR-2676)\n${failed.output}` };
  return { ok: true };
}

/**
 * BR-2111: every source line a decision added by this landing gives that is not already on main (in that decision) is
 * verified against what it names. A page that is gone (404, 410) or readable without the quote fails; one that cannot be
 * fetched, refuses canon or is not text (a PDF) is a note, since the third party's availability is no lie in the document. A
 * new decision citing no source at all is a note, not a refusal (D-139).
 */
async function checkSources(wt: string, base: string, entries: readonly { status: string; path: string }[], docs: readonly Doc[], fetcher: Fetcher, say: Say, unverifiedSource: (decision: string, source: string) => void): Promise<string[]> {
  const failures: string[] = [];
  const touched = new Map(entries.filter((e) => e.status !== "D" && e.path.startsWith("canon/decisions/")).map((e) => [e.path, e.status]));
  for (const d of docs) {
    if (d.kind !== "decision" || !touched.has(d.path)) continue;
    const now = sources(d.body).sources;
    if (touched.get(d.path) === "A" && now.length === 0) {
      say(`note: ${d.id} is new and cites no source under ${OPTIONS_SECTION} (来源：<URL or repository path> “<quote>”): add one where it rests on an outside fact; the landing goes on (BR-2111, D-139)`);
      continue;
    }
    const old = git(wt, "show", `${base}:${d.path}`);
    const before = new Set(old.ok ? sources(old.value).sources.map((s) => `${s.target} ${s.quote}`) : []);
    const unverified: string[] = [];
    for (const f of await verify(wt, now.filter((s) => !before.has(`${s.target} ${s.quote}`)), fetcher, unverified)) failures.push(`${d.id}: ${f}`);
    for (const u of unverified) {
      say(`note: ${d.id}: ${u}; the quote was not verified and the landing goes on (BR-2111)`);
      unverifiedSource(d.id, u);
    }
  }
  return failures;
}
