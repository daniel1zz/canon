import { namedIds, quotedSpans } from "./findings/quotes.ts";
import { findDoc } from "../query/query.ts";
import { SKILL_DIRS, standingInstructions } from "../../kernel/agent.ts";
import { restatementLine, type Restatement } from "../check/restatement/restatement.ts";
import { BASIS_HEADING, hasBasis } from "../check/design-basis/design-basis.ts";
import { realpathSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import { stripCode, type Corpus, type Doc, type Domain, type Rule } from "../documents/model.ts";
import { coverage, DECISION_LABEL } from "../quality/aspects.ts";
import { inRelease, releaseScope } from "../releases/features.ts";
import { idsIn } from "../documents/types.ts";
import { contextFor, referencedIds, renderContext, ruleSection, willAmendMark, type Context } from "../query/query.ts";
import { COMMON_IN, identifiersOf, live, RELATED_LIMIT, relatedIndex, relatedTo } from "../query/related.ts";
import { err, ok, type Result } from "../../kernel/result.ts";
import { LESSONS_SECTION, section } from "../documents/templates.ts";
import { shippedUnedited } from "../../install/install.ts";
import { PROJECT_PREFIX, projectName, type ProjectCriterion } from "./criteria.ts";

/**
 * AI review of rule and decision text, the one place the data showed AI judgment pays (spec/ADR rejects
 * 15/15 real). It sees the whole domain each changed rule belongs to, not a slice, and runs on the exact
 * tree that is landing. The reviewer is any command: prompt on stdin, JSON verdict on stdout.
 */
export interface ReviewVerdict {
  readonly verdict: "ok" | "block";
  readonly findings: readonly string[];
  /** Per rule asked about in `# Wording judgements`, what the reviewer answered (BR-2239); absent when it gave none. */
  readonly wording?: Readonly<Record<string, string>>;
  /** Per rule answered "behaviour" as an object, the sentence it quoted and what that sentence requires anew (BR-2239, #256). */
  readonly wordingWhy?: Readonly<Record<string, WordingWhy>>;
}

/** Why the reviewer judged a rule's edit a behaviour change: a quote from its 规则 section now, and what that quote requires anew (BR-2239). */
export interface WordingWhy {
  readonly quote: string;
  readonly requires: string;
}

/** The wording answer format the landing and the review ask for (BR-2239). */
export const WORDING_FORMAT = '"wording":{"<rule id>":"wording" | {"verdict":"behaviour","quote":"<a sentence copied from its 规则 now>","requires":"<what that sentence requires that the version before did not>"}}';

/** A rule whose 规则 section changed while its examples did not, for the review to judge wording or behaviour (BR-2239, BR-2243). */
export interface WordingQuestion {
  readonly id: string;
  readonly title: string;
  /** The 规则 section of the version that passed before, and of the current version. */
  readonly before: string;
  readonly after: string;
  readonly examples: string;
}

/** A rule or decision file the landing deletes, with the text it had on main. */
export interface DeletedDoc {
  readonly id: string;
  readonly path: string;
  readonly text: string;
}

/** The lines a landing adds or changes in a rule or decision that was already on main (BR-2405). */
export interface AddedLines {
  readonly id: string;
  readonly path: string;
  readonly lines: readonly { readonly line: number; readonly text: string }[];
}

export interface ReviewExtras {
  /** The project's own criteria, read from main (D-180): listed as `project:<key>` beside the built-in ones. */
  readonly criteria?: readonly ProjectCriterion[];
  readonly deleted?: readonly DeletedDoc[];
  /** Rules this landing activates with the targets their planned version declared in will_amend (BR-2496). */
  readonly activated?: readonly Activation[];
  /** Domains whose README the landing changes; the review sees each whole domain. */
  readonly readmes?: readonly string[];
  /** Domain READMEs the landing deletes, with the text they had on main. */
  readonly deletedReadmes?: readonly { readonly path: string; readonly text: string }[];
  /** The change this landing belongs to; the review reads its lessons (BR-2162) and its design basis (BR-2493). */
  readonly change?: Doc | undefined;
  /** Rules the closing change recorded as wording-only edits; the review must judge each (BR-2239). */
  readonly wording?: readonly WordingQuestion[];
  /** The architecture overview, when the project has one with content: its text, and the diff this landing makes to it (empty when it does not touch it) (BR-2009, D-65). */
  readonly architecture?: { readonly text: string; readonly diff: string };
  /**
   * An incremental review (BR-2396, D-81): the changed documents passed the full review `from`, and `added` are the active
   * rules and accepted decisions that landed on main since; the prompt says so and shows them whole.
   */
  readonly incremental?: { readonly from: number; readonly added: readonly Doc[] };
  /** The lines this landing adds or changes in the changed rules and decisions that were already on main (BR-2405). */
  readonly added?: readonly AddedLines[];
  /**
   * For a changed decision or release that was already on main: the ids named in the lines this landing adds or
   * changes. Its context is the top-level domains of those rules, not of every rule its whole text names (BR-2009, #237).
   */
  readonly namedInAdded?: readonly { readonly id: string; readonly ids: readonly string[] }[];
  /** Restatements the text test finds in the added lines, given to the review as hints (BR-2405). */
  readonly restatements?: readonly Restatement[];
  /**
   * The titles of the running tests that name each changed rule, from the recorded test reports (BR-2009, #265); a changed
   * rule absent here has none. Undefined when the caller did not look them up: the section is left out.
   */
  readonly tests?: ReadonlyMap<string, readonly string[]>;
  /**
   * The test files this change adds or changes that name each changed rule and have no recorded report yet (BR-2358, #270):
   * listed as not run yet beside `tests`, so the review does not read their absence from the reports as no test.
   */
  readonly notRun?: ReadonlyMap<string, readonly string[]>;
  /**
   * One part of a review whose changed documents do not fit one call (BR-2448): this is part `i` of `n`, and `others` are the
   * changed documents the other parts show in full, listed here by id, title and first line.
   */
  readonly part?: { readonly i: number; readonly n: number; readonly others: readonly Doc[] };
  /** In a review split into several calls: the rules and decisions the changed documents name, shown whole in every call (BR-2359, #219). */
  readonly cited?: readonly Doc[];
  /**
   * In the calls after the first of a split review: the documents only changed decisions or releases name, whose whole
   * text the first call carries; here they are listed by id, title and first line (BR-2359, #241).
   */
  readonly citedFirst?: readonly Doc[];
  /** Named documents that did not fit in full beside the domain text a call needs: listed by id, title and first line (BR-2488, #229). */
  readonly citedListed?: readonly Doc[];
  /**
   * Active rules a changed planned rule may contradict without listing them in will_amend (`amendSuspects`) that are shown
   * only by id, title and first line in this call: their whole text does not fit beside the domain text (BR-2496, #259).
   */
  readonly amendListed?: ReadonlySet<string>;
  /** Those of them whose whole text this single prompt's domain context already shows; the section points there (BR-2496). */
  readonly amendBelow?: ReadonlySet<string>;
  /**
   * In the calls after the first of a split review: the releases the changed documents bring in are shown whole in call 1,
   * which holds every changed document; here they are listed by id and title (BR-2359, #242).
   */
  readonly releasesFirst?: boolean;
}

/** The key of each blocking criterion in the prompts, and `note` for a remark that never blocks (BR-2367, D-74). */
/** At most this many test titles per changed rule go into the review; the count says how many there are (#265). */
export const NAMED_TESTS_SHOWN = 10;

export const RULE_CRITERIA = ["contradiction", "untestable", "release", "amends", "overview", "restatement", "business-overlap", "source-mismatch"] as const;
/**
 * Criteria no longer in the prompt, which an answer may not use, but whose findings stored before are still read back
 * and counted under their name (D-142: `no-rejected-options` only repeated canon check's decision-options, BR-2109).
 */
export const RETIRED_CRITERIA = ["no-rejected-options"] as const;
export const DUPLICATE_CRITERIA = ["duplication"] as const;
const CRITERIA: readonly string[] = [...RULE_CRITERIA, ...DUPLICATE_CRITERIA];

/** The criteria a blocking finding must quote the documents for: it is a note when it quotes nothing (BR-2481, D-119). */
export const MUST_QUOTE: readonly string[] = ["contradiction", "restatement", "source-mismatch"];
/** What canon adds to a finding it took as a note for quoting nothing (BR-2481). */
export const unquotedNote = (criterion: string): string => `(canon: given as [${criterion}] but quotes no text, so taken as a note)`;

/**
 * The phrases with which a finding concludes there is no blocking problem; matched with all whitespace removed, ignoring
 * case. Only whole conclusions: "no conflict" or "does not contradict" were found followed by a real problem (BR-2523, C-597).
 */
export const SELF_CLEARED: readonly string[] = ["未发现阻断", "no blocking defect", "no blocking issue"];
const squashAll = (t: string): string => t.replace(/\s+/g, "").toLowerCase();
/** Whether a finding's own text concludes there is no blocking problem (BR-2523). */
export const selfCleared = (text: string): boolean => SELF_CLEARED.some((p) => squashAll(text).includes(squashAll(p)));
/** What canon adds to a finding it took as a note because its own text clears it (BR-2523). */
export const clearedNote = (criterion: string): string => `(canon: given as [${criterion}] but its own text says there is no problem, so taken as a note)`;
/** The answer format of the rule review, with the project's criteria among the keys (BR-2367, D-180). */
const answerFormatRule = (criteria: readonly ProjectCriterion[] = []): string => `{"findings":[{"criterion":"${[...RULE_CRITERIA, ...criteria.map(projectName)].join('"|"')}"|"note","text":"<one sentence, naming the id>"}]`;

/**
 * The prompt lines that state the project's criteria (D-180): each named `project:<key>` with its text from main's file; one
 * marked advice only is said to give notes. None without `review_criteria`, so such a prompt is as before.
 */
export function projectCriteriaLines(criteria: readonly ProjectCriterion[] = []): string[] {
  if (criteria.length === 0) return [];
  return [
    "The project adds criteria of its own, each with a key that starts with `project:`. Use them like the keys above: a blocking finding under one quotes the text it concerns and involves at least one document this landing changed.",
    ...criteria.map((c) => `${"`"}${projectName(c)}${"`"}${c.advisory ? " (advice only: a finding under it is taken as a note and never blocks)" : ""}: ${c.text}`),
  ];
}
export const NO_VERDICT = "Do not give a verdict: canon derives it from the keys.";

/** What each blocking criterion means, as the review prompt states it; the verifier is shown the same words (BR-2367, BR-2442). */
export const CRITERION_TEXT: Readonly<Record<string, string>> = {
  // reason: a contradiction must be shown, not felt: two passages, the same conditions and two results that cannot both hold (D-115)
  contradiction: "`contradiction`: a rule whose requirements cannot all hold together with those of another active rule (in any domain: see the rule index) or an accepted decision under the same applicable conditions. Quote both passages and name the conditions (an input, a sequence of inputs or a state history) and the two incompatible results. Two requirements that differ but can both be met are not a contradiction, and one text saying nothing is not a contrary result; a tension you cannot show that way is a `note`.",
  // reason: numbered examples are counted by canon check, not judged by the reviewer (BR-2671, #265)
  // reason: an experience goal accepted by a person is not untestable; asking to drop it made agents cut the owner's goals (D-115)
  untestable: "`untestable`: a claim in a rule that neither a test nor a stated way of accepting it can decide (vague, no boundary, examples that do not pin the boundary). A subjective goal (feel, look, being worth sharing) is decided when the text says, anywhere (an `untested:` reason, a `## 验收` section, or a decision's own words), what is accepted, what evidence is handed over, and who accepts or rejects it against the goal and records it; it needs no measurable threshold. A claim a test can decide (a name not shown early, a reward not given twice) still needs a test, even beside such a goal. When the way of accepting is missing, ask for it; never ask to delete, narrow or widen a goal or commitment, nor to choose levels or tiers the text does not set. A rule that the section # Tests that name the changed rules lists with tests is decided by them: never call it untestable for want of a test; judge only claims those test titles plainly do not cover, and quote the claim. A test file listed there as not run yet was written or changed for the rule and has not been run, so it has no titles yet: never call that rule untestable for want of a test either. An example numbered [e<k>] in a rule's 例子 is not yours to judge: canon check reports each one no test title names as BR-n#e<k>, so never call such an example untestable or untested; judge only the rule's text outside those examples. An example without a number is judged as before.",
  release: "`release`: a release is a version's PRD; the rules whose front matter says `release: R-n` are its behaviour. A rule tagged with a release that does something that release's 不做 excludes or lies outside its 范围; a release whose 不做 contradicts its own 范围 or a rule tagged with it. A feature (F-n) is a part of a release with its own 范围 and 不做, and the rules whose front matter says `feature: F-n` are its behaviour; under this key also give a rule tagged with a feature that does something that feature's 不做 excludes or lies outside its 范围, a feature whose 不做 contradicts its own 范围 or a rule tagged with it, and a feature whose 范围 does something the 不做 of a release listing it excludes or lies outside that release's 范围. Only a rule, release or feature changed in this landing can be blocked for it.",
  amends: "`amends`: a changed decision that replaces only part of an accepted decision must list it in `amends:` (one that replaces a whole decision uses `supersedes:`); a decision that says it changes part of another decision without listing it in `amends:`.",
  overview: "`overview`: when an architecture overview is shown below, it is where readers start, not the judge: where it disagrees with the active rules and accepted decisions, they win. Use this key only when the part of the overview this landing changed (its diff is shown) contradicts an active rule or an accepted decision. When a rule or decision changed in this landing makes a statement in the overview wrong, add a `note` naming the overview section.",
  restatement: "`restatement`: a changed rule or decision that, in a line this landing adds or changes, states again a behaviour another rule already states (its conditions, outcomes, numbers or order) and states it differently from that rule: another condition, outcome, number or order than the rule it copies, so the two now disagree. Quote both. A restatement that agrees with the rule it copies is a `note`, never this key: it only goes stale if that rule changes. Not a restatement at all: a line that already names the other rule (按 BR-x, 见 BR-x) and adds a few words saying which of its behaviours is meant (按 BR-11 的侦测半径); what this document adds to the other rule; a decision's source line (来源：) quoting its target; a decision's 决定 naming the rule it produced. The lines this landing adds or changes are listed under # Lines added or changed in this landing; a changed rule or decision with no entry there is new, and all of its lines are. A restatement only in lines this landing did not add or change is a `note`. Name both ids and quote the restating words.",
  // reason: a business is a name several rules point at; two names for one thing scatter a boundary again, and no count can tell them apart (BR-2447, D-98)
  "business-overlap": "`business-overlap`: a domain README's `## 业务` section lists the businesses that domain covers; a business is one boundary several of its rules draw together, not the title of a single rule. Use this key when this landing adds a line to a `## 业务` section whose business covers the same ground as another business the same domain already lists, or renames part of one. Name both business names and the domain. A line this landing did not add is a `note`; so is an overlap between two businesses it did not touch.",
  // reason: canon check only finds a 来源 excerpt in its file (BR-2252); whether it supports its option is a judgement (BR-2367, C-253)
  "source-mismatch": "`source-mismatch`: in a decision this landing added or changed, a 来源 excerpt under an option says something that does not support, or argues against, the option it is listed under (e.g. the excerpt itself shows the flaw the option ignores). Quote the excerpt and the option. An excerpt that is merely weak or indirect is a `note`.",
  duplication: "`duplication`: one requirement (an instruction, a condition or a qualifier) is stated in two standing texts, or twice in one of them, in any wording or language, and at least one of the two places is in a line this landing added or changed.",
};

/**
 * The documents the domain part of a review shows beside the changed ones (BR-2009, D-137): every live document that names a
 * changed or deleted one, every document a changed one or a deleted one's text on main names, and the RELATED_LIMIT most related to each changed rule or
 * decision (BR-2387). The rest of each domain is only in the rule index, by title.
 */
export function reviewNeighbours(corpus: Corpus, changed: readonly Doc[], deleted: readonly DeletedDoc[] = []): Set<string> {
  const touched = new Set([...changed.map((d) => d.id), ...deleted.map((d) => d.id)]);
  const keep = new Set<string>();
  for (const d of corpus.docs) {
    if (!live(d) || touched.has(d.id)) continue;
    const names = referencedIds(d, corpus.types);
    for (const id of touched) if (names.has(id)) keep.add(d.id);
  }
  // a deleted document's text on main names what it constrained, as a changed one's text does
  for (const d of deleted) for (const id of idsIn(corpus.types, stripCode(d.text))) if (id !== d.id) keep.add(id);
  const index = relatedIndex(corpus);
  for (const d of changed) {
    for (const id of referencedIds(d, corpus.types)) keep.add(id);
    if (d.kind === "rule" || d.kind === "decision") for (const r of relatedTo(corpus, d, RELATED_LIMIT, index)) keep.add(r.doc.id);
  }
  return keep;
}

/**
 * The corpus the domain part of a review is drawn from: the changed documents and their neighbours, in the domains that hold
 * them and the domains above those, with every rule of a changed rule's own (sub)domain; a domain whose README this landing
 * changes keeps all its rules (BR-2009, D-137, D-138).
 */
function scopedCorpus(corpus: Corpus, changed: readonly Doc[], extras: ReviewExtras): Corpus {
  // reason: the whole domain made a one-rule change send about 900 KB; its direct neighbours are about a tenth of that (D-137)
  const keep = reviewNeighbours(corpus, changed, extras.deleted ?? []);
  for (const d of changed) keep.add(d.id);
  const readmes = extras.readmes ?? [];
  const underReadme = (domain: string): boolean => readmes.some((n) => domain === n || domain.startsWith(`${n}/`));
  const scoped = (d: Doc): boolean => d.kind !== "rule" && d.kind !== "decision" && d.kind !== "change" && d.kind !== "extra";
  // reason: a contradiction inside the changed rule's own (sub)domain is the likeliest kind; replaying 105 past contradiction
  // findings, its rules recovered 2 of the 3 the neighbours alone missed (D-138)
  const ownDomains = new Set(changed.filter((d): d is Rule => d.kind === "rule").map((d) => d.domain));
  const docs = corpus.docs.filter((d) => scoped(d) || keep.has(d.id) || (d.kind === "rule" && (underReadme(d.domain) || ownDomains.has(d.domain))));
  const held = new Set<string>(readmes);
  for (const d of docs) if (d.kind === "rule") held.add(d.domain);
  for (const top of deletedDomains(corpus, extras.deleted ?? [])) held.add(top);
  const domains = corpus.domains.filter((x) => [...held].some((h) => h === x.name || h.startsWith(`${x.name}/`) || underReadme(x.name)));
  return { ...corpus, docs, domains };
}

/** The review prompt with every affected domain's text in it (the changed documents' neighbours, BR-2009), however large. */
export function reviewPrompt(root: string, corpus: Corpus, changed: readonly Doc[], extras: ReviewExtras = {}): string {
  const summaries = changedRuleIds(changed);
  const scoped = scopedCorpus(corpus, changed, extras);
  const tops = contextTops(scoped, changed, extras);
  const contexts = tops.map((top) => contextSection(root, scoped, top, summaries));
  // reason: one prompt shows these rules whole in their domain's context already; repeating them only adds bytes (BR-2009, BR-2496)
  const below = new Set(scoped.docs.filter((d) => d.kind === "rule" && !summaries.has(d.id) && tops.includes(d.domain.split("/")[0]!)).map((d) => d.id));
  return assemble(promptHead(corpus, changed, { ...extras, amendBelow: below }), contexts, promptTail(corpus));
}

/** A rule this landing makes active and the active rules its planned version said it would change (BR-2496). */
export interface Activation {
  readonly id: string;
  readonly targets: readonly string[];
}

/** One document as the prompt shows it: id, title, kind and status, a decision's links, its body. */
function docSection(d: Doc): string {
  // reason: the body has no front matter, so the reviewer could not see what a decision supersedes or amends (BR-2141),
  // reason: nor which business a rule draws a boundary of, which `business-overlap` has to judge (BR-2447)
  // reason: nor the untested: reason that says how a person accepts a rule, which `untestable` has to read (BR-2473, D-115)
  const links = d.kind === "decision" ? [...(d.supersedes.length ? [`supersedes: ${d.supersedes.join(", ")}`] : []), ...(d.amends.length ? [`amends: ${d.amends.join(", ")}`] : [])] : d.kind === "rule" ? [...(d.business !== undefined ? [`business: ${d.business}`] : []), ...(d.untested !== undefined ? [`untested: ${d.untested}`] : []), ...(d.willAmend?.length ? [`will_amend: ${d.willAmend.join(", ")}`] : [])] : [];
  return `## ${d.id} ${d.title} (${d.kind}${"status" in d ? `, ${d.status}` : ""})\n\n${links.map((l) => `${l}\n`).join("")}${links.length ? "\n" : ""}${d.body.trim()}\n`;
}

/** Everything in the prompt before the affected domains' text; `note` is a line for the reviewer after the answer format. */
/**
 * Where promptHead's fixed instructions end. The prompt is sent as: those instructions, the rule index and the accepted
 * decisions' titles, then what this review and this call add (answer format, notes, changed documents, domain text): the
 * part every call of every review shares comes first, so the endpoint's prefix cache can reuse it (C-576). The marker is
 * an empty line, so the parts and their byte counts are the same as in the old order.
 */
const STATIC_END = "";

/** The prompt in send order: fixed instructions, the indexes, then the rest of the head and the domain text. */
function assemble(head: readonly string[], groups: readonly string[], tail: readonly string[]): string {
  const at = head.indexOf(STATIC_END);
  if (at < 0) throw new Error("canon bug: the review prompt head lost its fixed-instructions marker");
  return [...head.slice(0, at + 1), ...tail, ...head.slice(at + 1), ...groups].join("\n");
}

function promptHead(corpus: Corpus, changed: readonly Doc[], extras: ReviewExtras, note?: string): string[] {
  const parts: string[] = [
    "You review changes to a project's rules and decisions. Rules are the current truth of what the product must do; decisions record why.",
    // reason: each blocking criterion has a key the reviewer must name on a finding, so canon derives the verdict and a finding that matches a criterion cannot pass as a note (BR-2367, D-74)
    "Every blocking criterion below has a key in backticks. A finding that matches one is given with that key; every other remark is given with the key `note`, which never blocks.",
    // reason: each criterion's meaning lives in CRITERION_TEXT so the verifier reads the same words (BR-2442): release covers a release's 不做 and 范围 (D-61), overview only text this landing wrote into it (BR-2009, D-65), restatement only lines this landing wrote (BR-2405, D-84, #177)
    ...RULE_CRITERIA.map((c) => CRITERION_TEXT[c]!),
    // reason: a project extends the review only through configuration, read from main so a change cannot loosen its own review (D-180, D-2)
    ...projectCriteriaLines(extras.criteria),
    NO_VERDICT,
    // reason: a defect left out blocks a later landing of the same text, and each call reports what it happens to notice (BR-2009, #173)
    "List every blocking defect you find, not only the first: a defect you leave out blocks a later landing of the same text. A blocking finding must involve at least one changed or deleted document; a defect only between documents this landing does not change is a `note`.",
    // reason: a decision keeps what was decided then; a line that names its replacement is history, and reviewers read it as a live contradiction (BR-2484, #57, #58)
    "A passage that says, in its own line or the line just below it, that it no longer holds and names the decision or rule that replaced it (for example 当时决定（D-89 起不再这样……）) records what was decided then: judge the replacement it names, and never give a `contradiction` or `restatement` against the replaced words. Likewise, where an accepted decision lists another in `amends:` or `supersedes:`, the later one wins where they differ: a difference between the earlier decision and the later one, or the rules that follow the later one, is not a `contradiction`. Old text that names no replacement and is listed in no `amends:` or `supersedes:` is judged as usual.",
    // reason: one review reported the same D-51 defect four times in different words (BR-2484, findings #43, #44, #46, #50)
    "Give each defect once: findings that quote the same passages for the same problem are one finding, whatever their wording; name every document it concerns in that one sentence.",
    "Do not block for wording, style or formatting.",
    // reason: remind over refuse; a refusal outside the four kinds is advice to the author, so it is a note and never blocks (BR-2009, D-139)
    "A changed rule or decision that makes a command refuse or stop work for a reason other than keeping main correct and the documents truthful, preventing lost data or a security problem, protecting machine capacity, or an owner-requested block, or that also stops unrelated work: give a `note` suggesting a standard plus a reminder, or the missing, wrong or stale context the main agent needed to judge it.",
    "A remark whose conclusion is that there is no blocking problem is a `note`: never give it a blocking key.",
    "One rule is one trigger (one command, event or kind of input) and one outcome (D-5). The error cases, exit codes and boundaries of the same trigger belong in that rule as examples, and a definition table (such as a list of exit codes) is one rule: do not suggest splitting those. Suggest a split only when a rule covers two different triggers, or two outcomes that could change independently; never block for it.",
    "Write the findings in the language the documents are written in.",
    // reason: turning a lesson into a mechanism needs the owner's confirmation; the review only reminds, never blocks (BR-2162, D-24);
    // a change's own rules and tests for its own feature or fix are not lessons and need no confirmation (D-78)
    "When the change's lessons section is shown below, add a note (never block for it) naming the change id: for a lesson marked text-only (只靠文字) without a reason although a rule, check or command could enforce it; and for a lesson about the process or tools whose mechanism is a rule, check or command this landing adds (in the changed documents) when the lesson does not say the owner confirmed it. A rule, test or check the change writes for its own feature or fix is not a lesson: give no note asking for the owner's confirmation of it.",
    // reason: a planned rule describes a later state; the change it declares it will make to an active rule is not a contradiction now, any other conflict is (BR-2496, D-127)
    "A planned rule (status planned, marked [规划中]) may list in will_amend (shown as [生效时改 ...]) the active rules the change that activates it will also change. Between such a planned rule and a rule it lists, a difference its own text says it will make in that rule when it becomes active is a declared future change: do not report it as a contradiction. Report any other conflict between them as usual, and any conflict with a rule it does not list.",
    // reason: whether a design basis is good enough is a judgement; it is never a blocking criterion, only a note (BR-2493, D-124)
    "When the change shown below has a section 方案依据 (its design basis), add a note (never block) naming the change id for each of these: a decision it says it reuses does not decide a choice the change makes (a new choice hidden behind the reuse); it names no worst failure or no result that would prove the choice wrong; its evidence for persisted data, an outside boundary or a dependency is a link or a claim with no answer to the question that kind of choice raises (how the data evolves and recovers; the outside thing's own configuration and limits; why this dependency and its limits where it runs).",
    STATIC_END,
    extras.wording?.length
      ? `Answer with JSON only: ${answerFormatRule(extras.criteria)}, ${WORDING_FORMAT}}, with one wording entry per rule under # Wording judgements`
      : `Answer with JSON only: ${answerFormatRule(extras.criteria)}}`,
    ...(note ? [note] : []),
    ...(extras.part ? [partNote(extras.part.i, extras.part.n)] : []),
    "",
  ];
  if (extras.wording?.length) parts.push(...wordingSection(extras.wording));
  if (extras.part) {
    parts.push("# Other changed documents in this landing (only id, title and first line here; each is reviewed in full in another part)", "");
    parts.push(...extras.part.others.map((d) => `- ${d.id} ${d.title} (${d.kind}${"status" in d ? `, ${d.status}` : ""}): ${firstLine(d)}`), "");
  }
  parts.push("# Changed documents (new text)");
  for (const d of changed) parts.push(docSection(d));
  if (extras.cited?.length) {
    parts.push("# Documents the changed documents name (whole text, in every call, so a relation to them can be judged here; they are not changed by this landing)");
    for (const d of extras.cited) parts.push(docSection(d));
  }
  if (extras.citedFirst?.length) {
    parts.push("# Documents only the changed decisions or releases name (whole text in call 1 of this review; here only id, title and first line; they are not changed by this landing)", "");
    parts.push(...extras.citedFirst.map((d) => `- ${d.id} ${d.title} (${d.kind}${"status" in d ? `, ${d.status}` : ""}): ${firstLine(d)}`), "");
  }
  if (extras.citedListed?.length) {
    parts.push("# More documents the changed documents name (only id, title and first line here: their whole text does not fit in a call beside the domain text; they are not changed by this landing)", "");
    parts.push(...extras.citedListed.map((d) => `- ${d.id} ${d.title} (${d.kind}${"status" in d ? `, ${d.status}` : ""}): ${firstLine(d)}`), "");
  }
  parts.push(...amendSection(corpus, changed, extras));
  const changedRules = changed.filter((d) => d.kind === "rule");
  if (extras.tests && changedRules.length) {
    // reason: the review judged untestable from the rule text alone and flagged rules tests already decide (#265, D-137)
    parts.push("# Tests that name the changed rules (titles from the latest recorded test reports; a rule with tests listed here is decided by them)", "");
    for (const r of changedRules) {
      const titles = extras.tests.get(r.id) ?? [];
      const shown = titles.slice(0, NAMED_TESTS_SHOWN);
      // reason: a test written with the rule has no report until canon work test runs it; that is not "no test" (#270, BR-2358)
      const fresh = extras.notRun?.get(r.id) ?? [];
      const head = titles.length === 0 ? (fresh.length === 0 ? "no running test names it" : "no recorded test report names it yet") : `${titles.length} test(s)${titles.length > shown.length ? `, the first ${shown.length}` : ""}`;
      parts.push(`## ${r.id}: ${head}`, ...shown.map((t) => `- ${t}`), ...fresh.map((f) => `- ${f}: not run yet (added or changed by this change, it names ${r.id}; no test report for its current text)`), "");
    }
  }
  if (extras.added?.length) {
    parts.push("# Lines added or changed in this landing", "", "For each changed rule or decision that was already on main, the lines this landing adds or changes (line number in the file, then the line). A changed rule or decision not listed here is new: all of its lines are.", "");
    for (const a of extras.added) parts.push(`## ${a.id} (${a.path})\n\n${a.lines.length ? a.lines.map((l) => `${l.line}: ${l.text}`).join("\n") : "(only lines removed)"}\n`);
  }
  if (extras.restatements?.length) {
    parts.push("# Possible restatements found by shared wording (hints: judge each yourself; a restatement in other words is not listed)", "", ...extras.restatements.map((r) => `- ${restatementLine(r)}`), "");
  }
  if (extras.incremental) {
    // reason: the changed text already passed a full review against its whole domains; only what landed since is new to it (BR-2396, D-81)
    parts.push(
      "# Incremental review",
      "",
      `The changed documents above, with exactly this text, passed a full review (event ${extras.incremental.from}) that saw the whole of their domains and the indexes. Since then the documents below landed on main. Judge only the changed documents against these documents: a criterion that holds between them blocks as usual. The domain text and the indexes further below hold only the changed and the newly landed documents, not whole domains: say nothing about what is missing from them.`,
      "",
      "## Documents landed on main since the passing review",
      "",
    );
    for (const d of extras.incremental.added) parts.push(docSection(d));
  }
  if (extras.architecture) {
    const { text, diff } = extras.architecture;
    parts.push(`# Architecture overview (canon/architecture.md, ${diff.trim() === "" ? "not changed in this landing" : "changed in this landing; the diff follows the text"})\n\n${text.trim()}\n`);
    if (diff.trim() !== "") parts.push(`## Diff of the overview in this landing\n\n${diff.trim()}\n`);
  }
  // reason: the review of a rule tagged with a release must see that release's 范围 and 不做, and that of a release the rules tagged with it (D-61, BR-2009)
  const releaseIds = new Set<string>();
  for (const d of changed) {
    if (d.kind === "release") releaseIds.add(d.id);
    else if (d.kind === "rule" && d.release !== undefined) releaseIds.add(d.release);
  }
  const changedIds = new Set(changed.map((d) => d.id));
  // reason: a feature has its own 范围 and 不做 and sits inside the releases that list it, so a changed feature or a rule
  // tagged with one brings that feature, its rules and those releases' 范围 and 不做 into the review (BR-2327, #249)
  const featureIds = new Set<string>();
  for (const d of changed) {
    if (d.kind === "feature") featureIds.add(d.id);
    else if (d.kind === "rule" && d.feature !== undefined) featureIds.add(d.feature);
  }
  const features = [...featureIds].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).map((id) => corpus.docs.find((d) => d.kind === "feature" && d.id === id)).filter((d): d is Doc => d?.kind === "feature");
  const releases = [...releaseIds].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).map((id) => corpus.docs.find((d) => d.kind === "release" && d.id === id)).filter((d): d is Doc => d?.kind === "release");
  // reason: a release's 范围, 不做 and tagged-rule list only judge the changed documents, and call 1 holds all of them; repeated in every call they took about 90 KB of each (BR-2359, #242)
  if (extras.releasesFirst && releases.length) {
    parts.push("# Releases of this landing (whole text and tagged rules in call 1 of this review; here only id and title)", "", ...releases.map((r) => `- ${r.id} ${r.title} (${"status" in r ? r.status : ""})`), "");
  }
  if (extras.releasesFirst && features.length) {
    parts.push("# Features of this landing (whole text, tagged rules and listing releases in call 1 of this review; here only id and title)", "", ...features.map((f) => `- ${f.id} ${f.title} (${"status" in f ? f.status : ""})`), "");
  }
  for (const feature of extras.releasesFirst ? [] : features) {
    if (feature.kind !== "feature") continue;
    const id = feature.id;
    const tagged = corpus.docs.filter((d): d is Rule => d.kind === "rule" && d.status !== "retired" && d.feature === id);
    const listing = corpus.docs.filter((d) => d.kind === "release" && d.features.includes(id));
    const scopeOf = (r: Doc): string => ["范围", "不做"].map((h) => `### ${r.id} ${h}\n\n${(section(r.body, `## ${h}`) ?? "(none)").trim()}`).join("\n\n");
    parts.push(`# Feature ${id} ${feature.title} (${feature.status})${changedIds.has(id) ? " (new text shown above)" : ""}\n\n${changedIds.has(id) ? "" : `${feature.body.trim()}\n\n`}Rules tagged ${id}:\n${tagged.length ? tagged.map((r) => `- ${r.id} [${r.domain}]${r.status === "planned" ? " [规划中]" : ""} ${r.title}`).join("\n") : "(none)"}\n\nReleases listing ${id}:\n${listing.length ? listing.map((r) => `- ${r.id} ${r.title} (${"status" in r ? r.status : ""})\n\n${scopeOf(r)}`).join("\n\n") : "(none)"}\n`);
  }
  for (const release of extras.releasesFirst ? [] : releases) {
    if (release.kind !== "release") continue;
    const id = release.id;
    const scope = releaseScope(corpus, release);
    const tagged = corpus.docs.filter((d): d is Rule => d.kind === "rule" && d.status !== "retired" && inRelease(d, scope));
    parts.push(`# Release ${release.id} ${release.title} (${release.status})${changedIds.has(id) ? " (new text shown above)" : ""}\n\n${changedIds.has(id) ? "" : `${release.body.trim()}\n\n`}Rules tagged ${id}:\n${tagged.length ? tagged.map((r) => `- ${r.id} [${r.domain}]${r.status === "planned" ? " [规划中]" : ""} ${r.title}`).join("\n") : "(none)"}\n`);
  }
  // reason: a quality standard belongs to an aspect of the product; the review sees the whole aspect list beside it (BR-2559, D-146)
  if (changed.some((d) => d.kind === "quality")) {
    const c = coverage(corpus);
    const rows = c.views.map((v) => `- ${v.aspect.name}${v.aspect.decision ? `: ${DECISION_LABEL[v.aspect.decision.kind]}：${v.aspect.decision.reason}` : ""}${v.standards.length ? ` (${v.standards.map((q) => q.id).join(", ")})` : ""}`);
    // reason: said only when a quality standard is reviewed, so no other review prompt grows (BR-2559)
    parts.push(`# Quality aspects (${c.list.path})\n\nA quality standard (Q-n) is judged by its \`judge\` against its \`## 门槛\`: use the key \`untestable\` also for a changed quality standard whose 门槛 is not one sentence that can be judged pass or fail; a 来源 that names no benchmarked product, measured number or recording, or user review is a \`note\`. The product's aspects follow; each quality standard names its own in \`aspect\`, with the standards in force per aspect in parentheses.\n\n${rows.length ? rows.join("\n") : "(none)"}\n`);
  }
  const change = extras.change;
  if (change?.kind === "change") {
    const lessons = section(change.body, LESSONS_SECTION);
    if (lessons !== undefined) parts.push(`# Lessons of ${change.id} ${change.title} (the change this landing belongs to)\n\n${lessons.trim()}\n`);
    // reason: the reviewer judges the basis itself, so it is shown even when the change file is not among the changed documents of this call (BR-2493)
    const basis = changeBasis(change);
    if (basis !== undefined) parts.push(`# 方案依据 of ${change.id} ${change.title} (the design basis of the change this landing belongs to)\n\n${basis.trim()}\n`);
  }
  // reason: once active the rule no longer carries will_amend and its targets may sit in another domain; the review compares them here (BR-2496, D-127)
  for (const a of extras.activated ?? []) {
    const shown = new Set(changed.map((d) => d.id));
    const targets = a.targets.map((t) => corpus.docs.find((d) => d.id === t)).filter((d): d is Doc => d !== undefined);
    parts.push(`# ${a.id} becomes active in this landing; while planned it declared it would change ${a.targets.join(", ")}\n\nJudge ${a.targets.join(", ")} against ${a.id} as active rules now: a change ${a.id}'s text says it makes in one of them that its current text does not have is a contradiction.\n\n${targets.map((t) => (shown.has(t.id) ? `## ${t.id} ${t.title} (new text shown above)\n` : docSection(t))).join("\n")}`);
  }
  if (extras.deleted?.length || extras.deletedReadmes?.length) {
    parts.push("# Deleted documents (text on main before this landing; deleting a rule removes a behaviour the product promised, retiring it keeps the record)");
    for (const d of extras.deleted ?? []) parts.push(`## ${d.id} — deleted ${d.path}\n\n${d.text.trim()}\n`);
    for (const r of extras.deletedReadmes ?? []) parts.push(`## deleted domain README ${r.path}\n\n${r.text.trim()}\n`);
  }
  if (extras.readmes?.length) parts.push(`# Domain READMEs changed: ${extras.readmes.join(", ")} (their new text is in the current context below)`);
  return parts;
}

/** How many live documents name each identifier, per corpus: a common one says nothing about one behaviour (BR-2387). */
const identifierCounts = new WeakMap<Corpus, Map<string, number>>();
function identifierCount(corpus: Corpus): Map<string, number> {
  let counts = identifierCounts.get(corpus);
  if (counts) return counts;
  counts = new Map();
  for (const d of corpus.docs) if (live(d)) for (const n of identifiersOf(d, corpus.types)) counts.set(n, (counts.get(n) ?? 0) + 1);
  identifierCounts.set(corpus, counts);
  return counts;
}

/**
 * The active rules a planned rule may contradict without listing them in its will_amend (BR-2496, #259): those it names, in
 * any domain, then those of its top-level domain that name it or share an identifier with it (a code span such as a command
 * or config key, or a document id) that at most COMMON_IN other live documents have, most shared first, at most RELATED_LIMIT
 * of these. A hint for the review only: whether one is contradicted is the review's judgement, so canon check says nothing.
 */
export function amendSuspects(corpus: Corpus, planned: Rule): Rule[] {
  if (planned.status !== "planned") return [];
  const listed = new Set(planned.willAmend ?? []);
  const candidate = (d: Doc): d is Rule => d.kind === "rule" && d.status === "active" && d.id !== planned.id && !listed.has(d.id);
  const named = referencedIds(planned, corpus.types);
  const top = planned.domain.split("/")[0]!;
  const mine = identifiersOf(planned, corpus.types);
  const counts = identifierCount(corpus);
  // reason: how common a name is counts the documents other than the planned rule itself (BR-2387)
  const rare = (n: string): boolean => (counts.get(n) ?? 0) - (live(planned) ? 1 : 0) <= COMMON_IN;
  const byNumber = (a: Rule, b: Rule): number => a.id.localeCompare(b.id, "en", { numeric: true });
  const first = corpus.docs.filter(candidate).filter((r) => named.has(r.id)).sort(byNumber);
  const shared: { rule: Rule; n: number }[] = [];
  for (const r of corpus.docs.filter(candidate)) {
    if (named.has(r.id) || r.domain.split("/")[0] !== top) continue;
    const theirs = identifiersOf(r, corpus.types);
    const n = [...mine].filter((x) => theirs.has(x) && rare(x)).length + (theirs.has(planned.id) ? 1 : 0);
    if (n > 0) shared.push({ rule: r, n });
  }
  shared.sort((a, b) => b.n - a.n || byNumber(a.rule, b.rule));
  return [...first, ...shared.slice(0, RELATED_LIMIT).map((s) => s.rule)];
}

/** Every active rule `amendSuspects` gives for the changed planned rules, each once, in order (BR-2496). */
function allAmendSuspects(corpus: Corpus, changed: readonly Doc[]): Rule[] {
  const own = new Set(changed.map((d) => d.id));
  const out = new Map<string, Rule>();
  for (const d of changed) if (d.kind === "rule") for (const r of amendSuspects(corpus, d)) if (!own.has(r.id) && !out.has(r.id)) out.set(r.id, r);
  return [...out.values()];
}

/**
 * The section asking the review to name the active rules a changed planned rule contradicts without listing them in
 * will_amend, and to suggest adding them, with those rules' text (BR-2496, BR-2036, #259): the index gives only their titles.
 * It reminds through the review's findings; nothing refuses for it (D-139, D-152).
 */
function amendSection(corpus: Corpus, changed: readonly Doc[], extras: ReviewExtras): string[] {
  const own = new Set(changed.map((d) => d.id));
  const pairs = changed.flatMap((d) => (d.kind === "rule" ? [{ planned: d, suspects: amendSuspects(corpus, d) }] : [])).filter((p) => p.suspects.length > 0);
  if (pairs.length === 0) return [];
  const cited = new Set((extras.cited ?? []).map((d) => d.id));
  const parts = [
    "# Active rules a changed planned rule may contradict without listing them in will_amend",
    "",
    // reason: a planned rule that contradicts an active rule it does not list was found only when the landing that activated it failed (#259); remind, never refuse (D-139, D-152)
    "Each changed planned rule below names these active rules, is named by them, or shares an identifier with them (a command, config key, field or document id), and does not list them in will_amend. For each pair, when what the planned rule requires cannot hold together with what the active rule says under the same conditions, give a `contradiction` that quotes both and, in the same finding, suggests adding the active rule to the planned rule's will_amend when the change that activates the planned rule will change it. A pair with no such conflict needs no finding.",
    "",
    ...pairs.map((p) => `- ${p.planned.id} (will_amend: ${p.planned.willAmend?.length ? p.planned.willAmend.join(", ") : "none"}): ${p.suspects.map((r) => r.id).join(", ")}`),
    "",
  ];
  for (const r of allAmendSuspects(corpus, changed)) {
    if (own.has(r.id)) continue;
    if (cited.has(r.id)) parts.push(`## ${r.id} ${r.title} (whole text above, under the documents the changed documents name)\n`);
    else if (extras.amendBelow?.has(r.id)) parts.push(`## ${r.id} ${r.title} (whole text in the current context of its domain below)\n`);
    else if (extras.amendListed?.has(r.id) || extras.citedListed?.some((d) => d.id === r.id)) parts.push(`## ${r.id} ${r.title} (only the first line here: its whole text does not fit in this call): ${firstLine(r)}\n`);
    else parts.push(docSection(r));
  }
  return parts;
}

/** The change's 方案依据 as the review is given it; undefined when it has none or only the template's placeholder (BR-2493). */
export function changeBasis(change: Doc): string | undefined {
  return change.kind === "change" && hasBasis(change.body) ? section(change.body, BASIS_HEADING) : undefined;
}

/** What a part of a review split by its changed documents tells the reviewer (BR-2448). */
function partNote(i: number, n: number): string {
  return `This landing changed more documents than one call can hold, so they are reviewed in ${n} parts; this is part ${i} of ${n}. Only this part's changed documents are shown in full under # Changed documents; the other changed documents are listed by id, title and first line under # Other changed documents in this landing. Judge the documents shown in full against everything shown; a contradiction with another changed document can be found only from what that list shows, and never block because a changed document is not shown in full in this part.`;
}

/** A document's first line of text after its headings, at most 200 characters, for the list of the other changed documents (BR-2448). */
function firstLine(d: Doc): string {
  const line = d.body.split("\n").map((l) => l.trim()).find((l) => l !== "" && !l.startsWith("#")) ?? "";
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
}

/** The `# Wording judgements` section: each rule's 规则 before and now, and its unchanged 例子 (BR-2239). */
function wordingSection(questions: readonly WordingQuestion[]): string[] {
  // reason: the close commit recorded these as wording-only edits; only this independent judgement lets them keep the earlier pass (BR-2239, D-32)
  const parts = [
    "# Wording judgements",
    "",
    'Each rule below changed only its 规则 section since the version that passed; its examples are the same. Answer "wording" when the edit changes no requirement: the product must do exactly what it had to before, for every input, including an edit that only states a scope the old text already implied, rephrases, or adds a reference. Answer behaviour only when the new text requires the product to do something it did not have to do before, or no longer requires something it had to: then give an object with "verdict":"behaviour", "quote" copied word for word from 规则 now (the sentence that makes the difference), and "requires" saying what it requires that the version before did not. A behaviour answer without a quote found in 规则 now counts as wording. This judgement does not affect the verdict.',
    "",
  ];
  for (const q of questions) parts.push(`## ${q.id} ${q.title}\n\n### 规则 before\n\n${q.before.trim()}\n\n### 规则 now\n\n${q.after.trim()}\n\n### 例子 (unchanged)\n\n${q.examples.trim()}\n`);
  return parts;
}

/**
 * The wording call after a landing (BR-2239, D-141): only the wording judgements, asked apart from the rule review.
 * The answer is a review answer with no findings and a `wording` entry per rule.
 */
export function wordingPrompt(questions: readonly WordingQuestion[]): string {
  return [
    "You judge edits to a project's rules. Rules are the current truth of what the product must do.",
    `Answer with JSON only: {"findings":[],${WORDING_FORMAT}}, with one wording entry per rule below.`,
    "",
    ...wordingSection(questions),
  ].join("\n");
}

/** The top-level domains whose whole text the review shows, in the order it shows them (BR-2009, #133). */
function contextTops(corpus: Corpus, changed: readonly Doc[], extras: ReviewExtras): string[] {
  const out = new Set<string>();
  for (const n of extras.readmes ?? []) out.add(n.split("/")[0]!);
  for (const d of changed) {
    // reason: the review reads the whole top-level domain, so a contradiction across its subdomains is still seen (BR-2113);
    // a decision or release brings the top-level domains of the rules it names, each given once however many name it (BR-2009, #133)
    // and only those its added or changed lines name when it was already on main, so a one-line edit of a long release stays small (#237)
    const added = extras.namedInAdded?.find((n) => n.id === d.id);
    for (const top of d.kind === "rule" ? [d.domain.split("/")[0]!] : namedTops(corpus, added ? new Set(added.ids) : referencedIds(d, corpus.types))) out.add(top);
  }
  // reason: a deletion affects the domain it leaves, so the review sees what remains there (BR-2009, #74):
  // a deleted rule's top-level domain, and the top-level domains of the rules a deleted decision named on main
  for (const top of deletedDomains(corpus, extras.deleted ?? [])) out.add(top);
  return [...out];
}

const contextHeader = (top: string): string => `# Current context for ${top}\n\n`;

/** Only rules shown whole in this prompt's Changed documents can omit their domain bodies (BR-2009). */
const changedRuleIds = (changed: readonly Doc[]): ReadonlySet<string> => new Set(changed.filter((d) => d.kind === "rule").map((d) => d.id));

function contextSection(root: string, corpus: Corpus, top: string, summaries: ReadonlySet<string>): string {
  return `${contextHeader(top)}${renderContext(root, contextFor(corpus, top), { full: true, summaries })}`;
}

/** The rule index and the accepted decisions' titles, which every call of a split review carries. */
function promptTail(corpus: Corpus): string[] {
  const parts: string[] = [];
  // reason: planned rules constrain execution too, so a contradiction with one is found as well (BR-2036, BR-2235)
  const index = corpus.docs.filter((d) => d.kind === "rule" && d.status !== "retired");
  parts.push(`# Rule index (every active and planned rule, all domains)\n\n${index.map((r) => `- ${r.id} [${r.kind === "rule" ? r.domain : ""}]${r.kind === "rule" && r.status === "planned" ? " [规划中]" : ""}${willAmendMark(r)}${r.kind === "rule" && r.release ? ` [${r.release}]` : ""}${r.kind === "rule" && r.feature ? ` [${r.feature}]` : ""} ${r.title}`).join("\n")}`);
  const accepted = corpus.docs.filter((d) => d.kind === "decision" && d.status === "accepted");
  if (accepted.length) parts.push(`# Accepted decisions\n\n${accepted.map((d) => `- ${d.id} ${d.title}`).join("\n")}`);
  return parts;
}

/** Top-level domains of the current rules among `named`, in corpus order. */
function namedTops(corpus: Corpus, named: ReadonlySet<string>): string[] {
  const tops = new Set(corpus.docs.filter((x): x is Rule => x.kind === "rule" && named.has(x.id)).map((r) => r.domain.split("/")[0]!));
  return corpus.domains.filter((d) => !d.parent && tops.has(d.name)).map((d) => d.name);
}

/** Top-level domains, still in the corpus, that the deleted documents belonged to or named. */
function deletedDomains(corpus: Corpus, deleted: readonly DeletedDoc[]): string[] {
  const out = new Set<string>();
  const exists = (name: string) => corpus.domains.some((d) => d.name === name);
  for (const d of deleted) {
    const m = d.path.match(/^canon\/rules\/(.+)\/[^/]+$/);
    if (m) {
      if (exists(m[1]!.split("/")[0]!)) out.add(m[1]!.split("/")[0]!);
      continue;
    }
    const named = idsIn(corpus.types, stripCode(d.text));
    for (const r of corpus.docs.filter((x): x is Rule => x.kind === "rule" && named.has(x.id))) if (exists(r.domain.split("/")[0]!)) out.add(r.domain.split("/")[0]!);
  }
  return [...out];
}

/** The two ways a review runs: for a landing (`land`) or for `canon work review` (`preview`). */
export type ReviewKind = "land" | "preview" | "release" | "reconcile";

/** How a review run is bounded: its time limit, and where a signal handler finds it to stop it (BR-2296). */
export interface ReviewLimits {
  readonly timeoutMs: number;
  /** Which review this is; the command is told in `CANON_REVIEW_KIND` (BR-2366). */
  readonly kind: ReviewKind;
  /** Called with the running review's stopper when it starts, and with undefined when it has ended. */
  readonly track?: (running: { kill(): void } | undefined) => void;
  /** Where a failed call keeps its prompt, stdout and stderr: `<keep>.call-<n>.prompt|out|err`, next to the review's log (BR-2482, #218). */
  readonly keep?: string;
  /** Given the command's whole stdout and stderr once it has ended, whatever the outcome. */
  readonly capture?: (out: string, errText: string) => void;
  /** Calls shared with other reviews running at once: each call takes one before it starts (BR-2487). */
  readonly slots?: Slots;
}

/** A first-come, first-served count of calls that may run at once, shared by the reviews after landing that run together (BR-2487). */
export class Slots {
  private free: number;
  private size: number;
  private readonly waiting: (() => void)[] = [];
  constructor(size: number) {
    this.free = size;
    this.size = size;
  }
  async take(): Promise<void> {
    if (this.free > 0) {
      this.free--;
      return;
    }
    await new Promise<void>((resolve) => this.waiting.push(resolve));
  }
  /** Changes the size for the calls not yet started; calls already running keep their slot. */
  resize(size: number): void {
    this.free += size - this.size;
    this.size = size;
    while (this.free > 0 && this.waiting.length > 0) {
      this.free--;
      this.waiting.shift()!();
    }
  }
  give(): void {
    // reason: after resize lowered the size below the calls running, free is negative; a freed slot first pays that back (BR-2487, #231)
    this.free++;
    while (this.free > 0 && this.waiting.length > 0) {
      this.free--;
      this.waiting.shift()!();
    }
  }
}

/** Why a review command exited non-zero: stderr's head, else stdout's tail, both labelled when both exist (BR-2216, #132). */
function failureMessage(code: number, errText: string, out: string): string {
  const e = errText.trim();
  const o = out.trim();
  // reason: `claude -p` prints its error (e.g. "Prompt is too long") on stdout and leaves stderr empty; the cause is usually at the end (BR-2216)
  if (e && o) return `review command exited ${code} (stderr): ${e.slice(0, 500)}; (stdout): ${o.slice(-500)}`;
  if (o) return `review command exited ${code} (stdout): ${o.slice(-500)}`;
  return `review command exited ${code}: ${e ? e.slice(0, 500) : "no output"}`;
}

/**
 * Runs `command` with `prompt` on stdin in its own process group, bounded by `limits` (BR-2216, BR-2296), and returns the
 * JSON between the first `{` and the last `}` of its stdout, parsed. Shared by the reviews and the verifier (BR-2442).
 */
export async function runJsonCommand(command: string, cwd: string, prompt: string, limits: ReviewLimits): Promise<Result<unknown>> {
  // reason: its own process group, so a timeout or a signal stops the reviewer's children too (claude under sh), not only sh (BR-2296)
  const proc = Bun.spawn(["sh", "-c", command], { cwd, stdin: new Blob([prompt]), stdout: "pipe", stderr: "pipe", detached: true, env: { ...process.env, CANON_REVIEW_KIND: limits.kind } });
  const kill = () => {
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      // reason: the group is already gone; nothing is left to stop
    }
  };
  limits.track?.({ kill });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    kill();
  }, limits.timeoutMs);
  let out: string, errText: string, code: number;
  try {
    [out, errText, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  } finally {
    clearTimeout(timer);
    limits.track?.(undefined);
  }
  limits.capture?.(out, errText);
  if (timedOut) return err("io", `review command did not finish within ${limits.timeoutMs / 60_000} minute(s) (review_timeout_minutes) and was stopped with its children`);
  if (code !== 0) return err("io", failureMessage(code, errText, out));
  const match = out.match(/\{[\s\S]*\}/);
  if (!match) return err("invalid", `review command printed no JSON: ${out.trim().slice(0, 300)}`);
  try {
    return ok(JSON.parse(match[0]) as unknown);
  } catch (e) {
    return err("invalid", `review JSON does not parse: ${(e as Error).message}`);
  }
}

/** The prompt asked again after an answer canon could not read: the same prompt, then why the answer was refused (BR-2239, #227). */
export function retryPrompt(prompt: string, error: string): string {
  return `${prompt}\n\n# Your previous answer could not be read\n\n${error}\n\nAnswer again with JSON only, in exactly the format asked above.\n`;
}

/**
 * The reviewer's own words in an answer canon could not read (BR-2239, #252): the text of each finding in its JSON (a string,
 * or an object's `text`), else the stdout around or instead of the JSON. Empty when the answer carries no text at all.
 */
export function unparsedTexts(out: string): string[] {
  const clean = (xs: readonly string[]) => xs.map((x) => x.trim()).filter((x) => x !== "").map((x) => x.slice(0, 2000));
  const match = out.match(/\{[\s\S]*\}/);
  if (match) {
    try {
      const v = JSON.parse(match[0]) as unknown;
      const list = v !== null && typeof v === "object" && !Array.isArray(v) ? (v as { findings?: unknown }).findings : undefined;
      const texts = clean(
        (Array.isArray(list) ? list : []).map((f) =>
          typeof f === "string" ? f : f !== null && typeof f === "object" && typeof (f as { text?: unknown }).text === "string" ? (f as { text: string }).text : "",
        ),
      );
      if (texts.length > 0) return texts;
      return clean([out.replace(match[0], " ")]);
    } catch {
      // reason: JSON that does not parse is still the reviewer's text; it is kept whole below (#252)
    }
  }
  return clean([out]);
}

/** How one answer becomes a verdict; the release check passes its own, which places each finding (BR-2411, D-107). */
export type AnswerParser = (answer: unknown) => Result<ReviewVerdict>;

export async function runReview(command: string, cwd: string, prompt: string, limits: ReviewLimits, parse: AnswerParser = parseAnswer): Promise<Result<ReviewVerdict>> {
  const v = await runJsonCommand(command, cwd, prompt, limits);
  return v.ok ? parse(v.value) : v;
}

/** What canon adds to a finding under a project criterion marked advice only (D-180). */
export const adviceNote = (criterion: string): string => `(canon: [${criterion}] only gives advice, so taken as a note)`;

/** What one review answer means: the verdict canon derives, the findings as text, the wording answers (BR-2367, D-74). */
export const parseAnswer: AnswerParser = (v) => answerParser([])(v);

/** The parser of answers that may also name the project's criteria `project:<key>` (BR-2367, D-180). */
export const answerParser = (criteria: readonly ProjectCriterion[]): AnswerParser => (v) => parseWith(v, criteria);

function parseWith(v: unknown, criteria: readonly ProjectCriterion[]): Result<ReviewVerdict> {
  const project = new Map(criteria.map((c) => [projectName(c), c]));
  const known: readonly string[] = [...CRITERIA, ...project.keys()];
  // reason: a project criterion must quote what it concerns, as a contradiction must (BR-2481, D-180)
  const mustQuote = (c: string): boolean => MUST_QUOTE.includes(c) || project.has(c);
  const a = v !== null && typeof v === "object" && !Array.isArray(v) ? (v as { verdict?: unknown; findings?: unknown; wording?: unknown }) : {};
  const w = a.wording;
  const entries = w !== null && typeof w === "object" && !Array.isArray(w) ? Object.entries(w as Record<string, unknown>) : undefined;
  const isEntryObject = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === "object" && !Array.isArray(x);
  // reason: a behaviour answer is an object carrying the quote that makes the difference; its verdict is the entry's answer (BR-2239, #256)
  const wording = entries ? Object.fromEntries(entries.map(([k, x]) => [k, isEntryObject(x) ? String(x["verdict"] ?? "") : String(x)])) : undefined;
  const why = entries
    ? Object.fromEntries(entries.filter(([, x]) => isEntryObject(x)).map(([k, x]) => { const o = x as Record<string, unknown>; return [k, { quote: typeof o["quote"] === "string" ? o["quote"] : "", requires: typeof o["requires"] === "string" ? o["requires"] : "" }]; }))
    : undefined;
  const extra = { ...(wording ? { wording } : {}), ...(why && Object.keys(why).length > 0 ? { wordingWhy: why } : {}) };
  const list = Array.isArray(a.findings) ? a.findings : [];
  const isObject = (f: unknown): boolean => f !== null && typeof f === "object" && !Array.isArray(f);
  if (!list.some(isObject)) {
    // reason: an answer in the format before BR-2367 has no criterion on its findings; its `verdict` is taken as stated, never guessed (D-74)
    const findings = list.map(String);
    if (a.verdict === "ok" || a.verdict === "block") return ok({ verdict: a.verdict, findings, ...extra });
    if (a.verdict === undefined && Array.isArray(a.findings) && list.length === 0) return ok({ verdict: "ok", findings: [], ...extra });
    return err("invalid", a.verdict === undefined ? `review answer has no verdict and no findings with a criterion: ${JSON.stringify(a.findings ?? null).slice(0, 200)}` : `review verdict must be "ok" or "block", got ${JSON.stringify(a.verdict)}`);
  }
  const findings: string[] = [];
  let blocking = false;
  for (const [i, f] of list.entries()) {
    const bad = (why: string) => err("invalid", `review finding ${i + 1} ${why}; each finding is {"criterion":"<${known.join("|")}|note>","text":"<sentence>"}`);
    if (!isObject(f)) return bad("is not an object");
    const { criterion, text } = f as { criterion?: unknown; text?: unknown };
    if (typeof text !== "string" || text.trim() === "") return bad("has no text");
    if (criterion === "note") findings.push(text);
    // reason: the project marked this criterion advice only: its findings are notes (D-180)
    else if (typeof criterion === "string" && project.get(criterion)?.advisory) findings.push(`${text} ${adviceNote(criterion)}`);
    // reason: these are about text that exists; one that quotes none of it cannot be checked, and the ones seen said they found nothing (BR-2481, D-119, #219)
    else if (typeof criterion === "string" && mustQuote(criterion) && quotedSpans(text).length === 0) findings.push(`${text} ${unquotedNote(criterion)}`);
    // reason: a finding that itself concludes there is no blocking problem blocks nothing; recorded as open it waited on the owner (BR-2523, C-597)
    else if (typeof criterion === "string" && known.includes(criterion) && selfCleared(text)) findings.push(`${text} ${clearedNote(criterion)}`);
    else if (typeof criterion === "string" && known.includes(criterion)) {
      blocking = true;
      findings.push(`[${criterion}] ${text}`);
    } else return bad(`has criterion ${JSON.stringify(criterion ?? null)}, not a criterion name or "note"`);
  }
  return ok({ verdict: blocking ? "block" : "ok", findings, ...extra });
}

/** What canon adds to a blocking finding that names only documents the landing did not change (BR-2485). */
export const outsideNote = (criterion: string): string => `(canon: given as [${criterion}] but names no document this landing changed or deleted, so taken as a note)`;

/** The criteria whose subject is not a document id (the overview's diff, a README's 业务 section), so they are never demoted for it (BR-2485). */
const NOT_BY_ID: readonly string[] = ["overview", "business-overlap"];

/**
 * A rule review's verdict with every blocking finding that names document ids, none of them changed or deleted by this
 * landing, taken as a note (BR-2485); the verdict is derived again. A landing that changed no document with an id, and an
 * answer in the format before BR-2367, are left as they are.
 */
export function onlyChangedBlock(v: ReviewVerdict, changed: ReadonlySet<string>): ReviewVerdict {
  if (changed.size === 0) return v;
  let keyed = false;
  let blocking = false;
  const findings = v.findings.map((f) => {
    const m = /^\[((?:project:)?[a-z0-9-]+)\] /.exec(f);
    // reason: canon writes `[project:<key>]` only for a criterion the project declared; it is judged like a built-in one (BR-2485, D-180)
    if (!m || !((RULE_CRITERIA as readonly string[]).includes(m[1]!) || m[1]!.startsWith(PROJECT_PREFIX))) return f;
    keyed = true;
    const text = f.slice(m[0].length);
    const ids = namedIds(text);
    // reason: the prompt already says a defect only between unchanged documents is a note, and reviewers still block on them (BR-2485, BR-2009)
    if (!NOT_BY_ID.includes(m[1]!) && ids.length > 0 && !ids.some((id) => changed.has(id))) return `${text} ${outsideNote(m[1]!)}`;
    blocking = true;
    return f;
  });
  if (!keyed) return v;
  return { ...v, verdict: blocking ? "block" : "ok", findings };
}

/** Text every session reads at start, gathered from the tree that is landing (BR-2143). */
export interface StandingText {
  /** The configured instruction files that exist, path and whole text. */
  readonly files: readonly { readonly path: string; readonly text: string }[];
  /** Each project skill's front-matter description, the only part of a skill loaded into every session; `shipped` when canon wrote it and the project left it as written (BR-2410). */
  readonly skills: readonly { readonly path: string; readonly description: string; readonly shipped?: boolean }[];
}

export const SKILL_FILE = /^\.(?:claude|agents)\/skills\/[^/]+\/SKILL\.md$/;

export function standingText(root: string, instructions: readonly string[]): StandingText {
  const shipped = shippedUnedited(root);
  const files = standingInstructions(instructions).filter((p) => existsSync(join(root, p))).map((path) => ({ path, text: readFileSync(join(root, path), "utf8") }));
  const skills: { path: string; description: string; shipped?: boolean }[] = [];
  const seen = new Set<string>();
  for (const skillDir of Object.values(SKILL_DIRS)) {
    const dir = join(root, skillDir);
    for (const name of existsSync(dir) ? readdirSync(dir).sort() : []) {
      const path = `${skillDir}/${name}/SKILL.md`;
      if (!existsSync(join(root, path))) continue;
      const physical = realpathSync(join(root, path));
      if (seen.has(physical)) continue;
      seen.add(physical);
      const front = readFileSync(join(root, path), "utf8").match(/^---\n([\s\S]*?)\n---/);
      let description: string;
      try {
        const meta = front ? (parse(front[1]!) as { description?: unknown } | null) : null;
        description = typeof meta?.description === "string" ? meta.description : "(no description)";
      } catch (e) {
        description = `(front matter does not parse: ${(e as Error).message.split("\n")[0]})`;
      }
      skills.push({ path, description, ...(shipped.has(path) ? { shipped: true } : {}) });
    }
  }
  return { files, skills };
}

const SHIPPED_NOTE = "A description marked `(shipped by canon)` is written by canon and cannot be changed in this project: when both places of a duplication are such texts, neither block nor note it; when the project's own text duplicates one in a line this landing added or changed, block as usual and say to keep the canon text and change the project's.";

export function duplicatePrompt(changed: readonly string[], standing: StandingText, guide: string | undefined, changedSkills: readonly { path: string; text: string }[] = [], diffs: readonly { path: string; diff: string }[] = [], criteria: readonly ProjectCriterion[] = []): string {
  const keys = ["duplication", ...criteria.map(projectName)];
  const parts: string[] = [
    "You review the standing instructions of a project: text loaded into every AI coding session at start. The same requirement written in two places drifts apart, and the reader no longer knows which one holds.",
    "Block only duplication this landing introduces: one requirement (an instruction, a condition or a qualifier) is stated in two standing texts below, or twice in one of them, in any wording or language, and at least one of the two places is in a line this landing added or changed (a `+` line of the diffs below). A moved line (removed in one place, added in another) counts as added; a deleted line creates no duplication.",
    "Duplication that lies entirely in unchanged text was already there: do not block for it; you may list it as a `note`.",
    "Do not block for: a one-line pointer to where a requirement is stated; a project-specific qualifier added to a general requirement stated elsewhere; facts or descriptions that are not requirements; wording, style or formatting.",
    "Each finding names both places (file or source, and the sentence) and which one to keep.",
    "Write the findings in the language the changed text is written in.",
    // reason: same answer format as the rule review, so canon derives the verdict here too (BR-2367, D-74)
    criteria.length === 0
      ? `\`duplication\` is the only blocking criterion: a finding that matches it is given with the key \`duplication\`; every other remark (old duplication in unchanged text, a pointer, a qualifier) is given with the key \`note\`, which never blocks. ${NO_VERDICT}`
      : `\`duplication\` is a blocking criterion: a finding that matches it is given with the key \`duplication\`; every other remark (old duplication in unchanged text, a pointer, a qualifier) is given with the key \`note\`, which never blocks, unless it matches one of the project's criteria below. ${NO_VERDICT}`,
    // reason: the project's criteria judge its skills and instruction files too (D-180)
    ...projectCriteriaLines(criteria),
    `Answer with JSON only: {"findings":[{"criterion":${keys.map((k) => `"${k}"`).join("|")}|"note","text":"<one sentence>"}]}`,
    "",
    `# Changed in this landing: ${changed.join(", ")}`,
  ];
  if (guide !== undefined) parts.push(`# canon brief workflow guide (printed at the start of every session)\n\n${guide.trim()}\n`);
  for (const f of standing.files) parts.push(`# ${f.path} (instruction file, loaded whole)\n\n${f.text.trim()}\n`);
  if (standing.skills.length) parts.push(`# Skill descriptions (each loaded into every session)\n\n${standing.skills.map((s) => `- ${s.path}: ${s.description}${s.shipped ? " (shipped by canon)" : ""}`).join("\n")}`);
  // reason: the project cannot change what canon ships, so duplication among those texts must not refuse its landing (BR-2410, #182)
  if (standing.skills.some((s) => s.shipped)) parts.push(SHIPPED_NOTE);
  // reason: the reviewer runs in main's tree (BR-2216), so a changed skill's body must travel in the prompt, or it reads main's old text (#122)
  for (const f of changedSkills) parts.push(`# ${f.path} (changed in this landing, full new text)\n\n${f.text.trim()}\n`);
  // reason: without the diff the reviewer cannot tell duplication this landing added from old duplication in the same file (BR-2143, #121)
  for (const d of diffs) parts.push(`# ${d.path} (diff of this landing, \`+\` lines are added or changed)\n\n${d.diff.trim()}\n`);
  return parts.join("\n");
}

const bytes = (text: string): number => Buffer.byteLength(text);
const kb = (n: number): string => `${Math.ceil(n / 1024)}`;

/** One call of a split review: the groups of domain text it carries, per top-level domain, and their estimated size. */
interface Call {
  readonly groups: Map<string, { readonly emitted: Set<string>; readonly blocks: string[] }>;
  size: number;
}

/** The note a call of a split review carries: which call it is and how many there are (BR-2359). */
/** The active or proposed rules and decisions the changed documents name, other than themselves, by id (BR-2359, #219). */
export function citedDocs(corpus: Corpus, changed: readonly Doc[]): Doc[] {
  return byId(namedInOrder(corpus, changed));
}

const byId = (docs: readonly Doc[]): Doc[] => [...docs].sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));

/** The rules and decisions the changed documents name, in the order they are first named (BR-2488). */
function namedInOrder(corpus: Corpus, changed: readonly Doc[]): Doc[] {
  const own = new Set(changed.map((d) => d.id));
  const seen = new Set<string>();
  const ids: string[] = [];
  // reason: namedIds sorts, so the order of first mention is read from the text itself (BR-2488)
  for (const d of changed) for (const m of `${d.title}\n${d.body}`.matchAll(/\b(BR|D)-(\d+)\b/g)) {
    const id = `${m[1]}-${m[2]}`;
    if (!own.has(id) && !seen.has(id)) seen.add(id), ids.push(id);
  }
  return ids.map((id) => findDoc(corpus, id)).filter((d): d is Doc => d !== undefined && (d.kind === "rule" || d.kind === "decision"));
}

function callNote(i: number, n: number): string {
  return `This review is split into ${n} calls because of its size; this is call ${i} of ${n}. Every call shows the same changed documents, the documents they name, the rule index and the accepted decisions' titles, and only part of the affected domains' text: judge what is shown, and never block because a rule or domain text is not shown in this call.`;
}

/**
 * The bytes the note adds to a call when there are at most `maxCalls` calls, joining newline included. The count is known only
 * after packing, but its digits can only be fewer than those of `maxCalls`, so the note of call `maxCalls` of `maxCalls` is the
 * largest, and reserving its measured size up front makes the estimate exact or above, never below (BR-2359, #160).
 */
function noteRoom(corpus: Corpus, maxCalls: number): number {
  const n = Math.max(2, maxCalls);
  return bytes(promptHead(corpus, [], {}, callNote(n, n)).join("\n")) - bytes(promptHead(corpus, [], {}).join("\n"));
}

/** The most calls packing the top domains can make: each call holds at least one piece, a rule or a README without rules. */
function maxCalls(root: string, corpus: Corpus, tops: readonly string[]): number {
  let n = 1;
  for (const top of tops) {
    const { ctx } = packer(root, corpus, top);
    n += ctx.domains.length + ctx.rules.length;
  }
  return n;
}

/** What every call carries apart from the changed documents and the domain text: instructions, rule index, accepted decision titles, the split note. */
function fixedBytes(corpus: Corpus, room: number): number {
  return bytes([...promptHead(corpus, [], {})].join("\n")) + bytes(promptTail(corpus).join("\n")) + room;
}

/** The pieces one top domain's text is packed from, and what a call pays for them (BR-2359). `g`: the group of this domain already in the call. */
function packer(root: string, corpus: Corpus, top: string, summaries: ReadonlySet<string> = new Set()) {
  const ctx = contextFor(corpus, top);
  const only = (d: Domain, rules: Context["rules"], withLists: boolean): Context => ({ ...ctx, domains: [d], rules, ...(withLists ? {} : { decisions: [], changes: [], extras: [], others: [] }) });
  const readme = (d: Domain): string => renderContext(root, only(d, [], d.name === top), { full: true });
  const chain = (d: Domain): Domain[] => ctx.domains.filter((x) => x.name === d.name || d.name.startsWith(`${x.name}/`));
  const rule = (r: Rule): string => ruleSection(r, !summaries.has(r.id));
  // what adding `rules` of `d` costs: the group header unless `g` is there, the READMEs of d and its parents not in `g` yet, the rules
  const price = (g: { readonly emitted: Set<string> } | undefined, d: Domain, rules: readonly Rule[]): number => {
    let n = g ? 0 : bytes(contextHeader(top)) + 1;
    for (const x of chain(d)) if (!g?.emitted.has(x.name)) n += bytes(readme(x)) + 1;
    for (const r of rules) n += bytes(rule(r)) + 1;
    return n;
  };
  return { ctx, readme, chain, price, rule };
}

/**
 * Whether the top domain's own README with its lists is most of a `piece` of that domain: then splitting the domain into
 * subdomains cannot shrink it, the lists stay with the top domain (BR-2359, #145).
 */
function topReadmeIsLarge(root: string, corpus: Corpus, top: string, piece: number): boolean {
  const { ctx, readme } = packer(root, corpus, top);
  const d = ctx.domains.find((x) => x.name === top);
  return d !== undefined && bytes(readme(d)) * 2 > piece;
}

/** The way out of a domain piece that is too large for `review_max_prompt_kb`, shared by the refusal and the early hint (BR-2359, #145). */
export function pieceRemedy(root: string, corpus: Corpus, need: number, piece: number, where: string): string {
  const top = where.split("/")[0]!;
  const raise = `raise review_max_prompt_kb in canon/config.yaml to at least ${kb(need)} KB`;
  if (topReadmeIsLarge(root, corpus, top, piece)) return `${raise}, or shorten the README of ${top}: it and the lists after it (decisions, changes and other documents that name ${top}'s rules) are most of the piece, and splitting ${top} into subdomains does not make them smaller`;
  return `${raise}, or split ${where} into subdomains (canon rule domain ${where}/<name>) so a piece of it is smaller`;
}

/** The bytes the changed documents (and the other per-change parts of the head) add to a prompt (BR-2359); one definition for the refusal and the size hint (BR-2375). */
export function changedBytes(corpus: Corpus, changed: readonly Doc[], extras: ReviewExtras): number {
  const headEmpty = bytes([...promptHead(corpus, [], {})].join("\n"));
  return Math.max(0, bytes(promptHead(corpus, changed, extras).join("\n")) - headEmpty);
}

/** What to do about a smallest prompt of `need` bytes that is over `budget`, by which part is large (BR-2359, #136, #145). */
export function refusalRemedy(root: string, corpus: Corpus, s: { docs: number; index: number; piece: number; where: string | undefined; need: number; budget: number }): string {
  // reason: splitting the change only shrinks the changed documents, so it helps only when they are the largest part and the rest fits alone (BR-2359, #136)
  const splitHelps = s.docs >= s.index && s.docs >= s.piece && s.index + s.piece < s.budget;
  if (splitHelps) return "land the changed documents in several smaller changes";
  const rest = s.piece > 0 && s.where ? pieceRemedy(root, corpus, s.need, s.piece, s.where) : `raise review_max_prompt_kb in canon/config.yaml to at least ${kb(s.need)} KB`;
  return `splitting the change cannot help, the changed documents are not what makes it too large: ${rest}`;
}

/** One top domain's smallest piece the rule review can be given, with the fixed part it comes with (BR-2359, #145). */
export interface DomainPiece {
  readonly top: string;
  /** The (sub)domain whose piece it is, the one to split. */
  readonly where: string;
  /** Bytes of the piece: its README chain and its largest rule. */
  readonly piece: number;
}

/**
 * The size of the smallest review piece of every top domain, for a warning before a change is refused: the same prices
 * `reviewPrompts` packs with. `fixed` is what every call carries besides the changed documents, which are not known without a change.
 */
export function reviewSizes(root: string, corpus: Corpus): { readonly fixed: number; readonly pieces: readonly DomainPiece[] } {
  const tops = corpus.domains.filter((d) => !d.parent).map((d) => d.name);
  return { fixed: fixedBytes(corpus, noteRoom(corpus, maxCalls(root, corpus, tops))), pieces: domainPieces(root, corpus, tops) };
}

/** The largest indivisible piece per domain, priced exactly as this prompt displays it (BR-2359). */
function domainPieces(root: string, corpus: Corpus, tops: readonly string[], summaries: ReadonlySet<string> = new Set()): DomainPiece[] {
  const pieces: DomainPiece[] = [];
  for (const top of tops) {
    const { ctx, price } = packer(root, corpus, top, summaries);
    let worst: DomainPiece | undefined;
    for (const d of ctx.domains) {
      const rules = ctx.rules.filter((r) => r.domain === d.name);
      // reason: a subdomain that does not fit whole is packed one rule at a time, so the piece that must fit is its largest rule with the READMEs above it (BR-2359)
      const alone = rules.length ? rules.map((r) => price(undefined, d, [r])) : [price(undefined, d, [])];
      const piece = Math.max(...alone);
      if (!worst || piece > worst.piece) worst = { top, where: d.name, piece };
    }
    if (worst) pieces.push(worst);
  }
  return pieces;
}

/**
 * The prompts one rule review is made of (BR-2359, D-67). Everything fits in `budgetBytes`: one prompt, exactly what
 * `reviewPrompt` gives. Otherwise every call carries the changed documents, the rule index and the accepted decisions'
 * titles, plus the affected domains' text packed by subdomain; a fixed part that alone is over budget is an error.
 */
export function reviewPrompts(root: string, corpus: Corpus, changed: readonly Doc[], extras: ReviewExtras, budgetBytes: number): Result<readonly string[]> {
  const whole = reviewPrompt(root, corpus, changed, extras);
  if (bytes(whole) <= budgetBytes) return ok([whole]);

  const tail = promptTail(corpus);
  const scoped = scopedCorpus(corpus, changed, extras);
  // reason: the size split puts a cited rule wherever its domain falls, and a call without it cannot judge 按 BR-n; every call carries them (BR-2359, #219)
  extras = { ...extras, cited: citedDocs(corpus, changed) };
  // reason: one changed document naming many documents made every call too large to send, so the review never ran; the named
  // documents are kept whole in the order first named while the call still has room for the largest domain piece it needs (BR-2488, #229)
  const summaries = changedRuleIds(changed);
  const sizes = domainPieces(root, scoped, contextTops(scoped, changed, extras), summaries);
  const largest = Math.max(0, ...contextTops(scoped, changed, extras).map((t) => sizes.find((p) => p.top === t)?.piece ?? 0));
  const roomFor = (ex: ReviewExtras): number => bytes([...promptHead(corpus, changed, ex), ...tail].join("\n")) + noteRoom(corpus, maxCalls(root, scoped, contextTops(scoped, changed, ex))) + largest;
  // reason: the planned rule's suspects are a hint; their whole text gives way first, last suspect first, before the documents it names (BR-2496, BR-2488)
  const suspects = allAmendSuspects(corpus, changed);
  for (let i = suspects.length - 1; i >= 0 && roomFor(extras) > budgetBytes; i--) extras = { ...extras, amendListed: new Set([...(extras.amendListed ?? []), suspects[i]!.id]) };
  if (roomFor(extras) > budgetBytes) {
    const kept: Doc[] = [];
    const listed: Doc[] = [];
    for (const d of namedInOrder(corpus, changed)) {
      const tryKept = byId([...kept, d]);
      if (roomFor({ ...extras, cited: tryKept, citedListed: byId([...listed, ...namedInOrder(corpus, changed).filter((x) => x !== d && !kept.includes(x) && !listed.includes(x))]) }) <= budgetBytes) kept.push(d);
      else listed.push(d);
    }
    extras = { ...extras, cited: byId(kept), citedListed: byId(listed) };
  }
  // reason: a changed rule's 按 BR-n needs BR-n beside it in every call (#219), but a decision or release naming dozens of
  // documents repeated them whole in each call, so the fixed part multiplied the calls (#241): those go whole in call 1 only
  const ruleNamed = new Set(changed.filter((d) => d.kind === "rule").flatMap((d) => [...referencedIds(d, corpus.types)]));
  const noWording: ReviewExtras = { ...extras, wording: [], releasesFirst: true, cited: (extras.cited ?? []).filter((d) => ruleNamed.has(d.id)), citedFirst: (extras.cited ?? []).filter((d) => !ruleNamed.has(d.id)) };
  const room = noteRoom(corpus, maxCalls(root, scoped, contextTops(scoped, changed, extras)));
  const fixed = (first: boolean): number => bytes([...promptHead(corpus, changed, first ? extras : noWording), ...tail].join("\n")) + room;
  // the three parts of the smallest prompt, so a refusal can say which one is too large (BR-2359, D-67, #136)
  const docsBytes = changedBytes(corpus, changed, extras);
  const indexBytes = fixedBytes(corpus, room);
  /** `piece`: the domain text the smallest call needs on top of the fixed parts, `where`: the domain to split when that is the large part. */
  const tooBig = (need: number, what: string, piece = 0, where?: string): Result<never> => {
    const sizes = `changed documents ${kb(docsBytes)} KB, review instructions + rule index + accepted decision titles ${kb(indexBytes)} KB, domain text ${kb(piece)} KB`;
    const remedy = refusalRemedy(root, scoped, { docs: docsBytes, index: indexBytes, piece, where, need, budget: budgetBytes });
    return err("invalid", `the rule review prompt cannot be made smaller than ${kb(need)} KB (${what}), above review_max_prompt_kb = ${kb(budgetBytes)} KB; sizes: ${sizes}: ${remedy}`);
  };
  if (fixed(true) > budgetBytes) return tooBig(fixed(true), "the changed documents, the rule index and the accepted decisions' titles, which every call carries");

  const calls: Call[] = [];
  let cur: Call = { groups: new Map(), size: 0 };
  calls.push(cur);
  const fixedRest = fixed(false);
  const roomOf = (c: Call): number => (c === calls[0] ? budgetBytes - fixed(true) : budgetBytes - fixedRest);

  for (const top of contextTops(scoped, changed, extras)) {
    const { ctx, readme, chain, rule, price: priceIn } = packer(root, scoped, top, summaries);
    const price = (call: Call, d: Domain, rules: readonly Rule[]): number => priceIn(call.groups.get(top), d, rules);
    const add = (call: Call, d: Domain, rules: readonly Rule[]): void => {
      call.size += price(call, d, rules);
      let g = call.groups.get(top);
      if (!g) call.groups.set(top, (g = { emitted: new Set(), blocks: [] }));
      for (const x of chain(d)) {
        if (g.emitted.has(x.name)) continue;
        g.emitted.add(x.name);
        g.blocks.push(readme(x));
      }
      for (const r of rules) g.blocks.push(rule(r));
    };
    const empty = (): Call => ({ groups: new Map(), size: 0 });
    for (const d of ctx.domains) {
      const rules = ctx.rules.filter((r) => r.domain === d.name);
      if (price(cur, d, rules) <= roomOf(cur) - cur.size) {
        add(cur, d, rules);
        continue;
      }
      // a subdomain goes whole into the next call when it fits there, one rule at a time only when it fits nowhere
      const next = empty();
      if (cur.size > 0 && price(next, d, rules) <= budgetBytes - fixedRest) {
        calls.push((cur = next));
        add(cur, d, rules);
        continue;
      }
      if (rules.length === 0) return tooBig(price(next, d, rules) + fixedRest, `the README of ${d.name}`, price(next, d, rules), d.name);
      for (const r of rules) {
        if (price(cur, d, [r]) > roomOf(cur) - cur.size) {
          if (cur.size > 0) calls.push((cur = empty()));
          const need = price(cur, d, [r]) + (budgetBytes - roomOf(cur));
          if (need > budgetBytes) return tooBig(need, `${r.id} with the domain texts above it, the smallest piece of ${top} the review can be given`, price(cur, d, [r]), d.name);
        }
        add(cur, d, [r]);
      }
    }
  }

  const prompts = calls.map((call, i) => {
    const note = calls.length > 1 ? callNote(i + 1, calls.length) : undefined;
    const groups = [...call.groups].map(([top, g]) => `${contextHeader(top)}${g.blocks.join("\n")}`);
    return assemble(promptHead(corpus, changed, i === 0 ? extras : noWording, note), groups, tail);
  });
  const worst = Math.max(...prompts.map(bytes));
  // reason: every piece fits and the note room is its measured size, so this is a defect of the packer, not something raising the budget fixes (BR-2359, #160)
  if (worst > budgetBytes) throw new Error(`canon bug: a call of the split rule review is ${worst} bytes, above review_max_prompt_kb = ${kb(budgetBytes)} KB (${budgetBytes} bytes) although every piece fits; report it with the change that was reviewed (#160)`);
  return ok(prompts);
}

/** The prompts of a review whose changed documents may be split into parts, and the documents each part shows in full (BR-2448). */
export interface PartedPrompts {
  readonly prompts: readonly string[];
  /** One entry per part; a single entry with every changed document when the review was not split by documents. */
  readonly parts: readonly (readonly Doc[])[];
}

/**
 * The prompts of a review after landing (BR-2448): `reviewPrompts` when it can make them; otherwise, when the changed documents
 * are what does not fit, they are split into parts, in order of their domain, each part as many documents as fit with the
 * fixed part and the largest domain piece it needs, and each part reviewed as `reviewPrompts` reviews (BR-2359). Every part
 * lists the other changed documents by id, title and first line; the deleted documents, the domain READMEs, the change's lessons and
 * the wording judgements go with the first part; the overview with every part. A single changed document that does not fit is the
 * error `reviewPrompts` gives for it alone.
 */
export function reviewPromptParts(root: string, corpus: Corpus, changed: readonly Doc[], extras: ReviewExtras, budgetBytes: number): Result<PartedPrompts> {
  const whole = reviewPrompts(root, corpus, changed, extras, budgetBytes);
  if (whole.ok) return ok({ prompts: whole.value, parts: [changed] });
  if (changed.length < 2) return whole;
  const tail = bytes(promptTail(corpus).join("\n"));
  // reason: the documents of one domain go together, so a contradiction between them is seen whole in one part (BR-2448)
  const key = (d: Doc): string => (d.kind === "rule" ? `0 ${d.domain}` : `1 ${d.kind}`);
  const order = [...changed].sort((a, b) => key(a).localeCompare(key(b)));
  const extrasOf = (docs: readonly Doc[], i: number, n: number): ReviewExtras => {
    const ids = new Set(docs.map((d) => d.id));
    const mine = new Set(docs);
    const others = order.filter((d) => !mine.has(d));
    return {
      ...(i === 1 ? extras : { change: undefined, wording: [] }),
      ...(extras.architecture ? { architecture: extras.architecture } : {}),
      added: (extras.added ?? []).filter((a) => ids.has(a.id)),
      namedInAdded: (extras.namedInAdded ?? []).filter((a) => ids.has(a.id)),
      restatements: (extras.restatements ?? []).filter((r) => ids.has(r.id)),
      // reason: the activated rule's targets go with the part that shows the rule in full, or no call could compare them (BR-2496)
      activated: (extras.activated ?? []).filter((x) => ids.has(x.id)),
      part: { i, n, others },
    };
  };
  // the smallest prompt a part can have: its head with the most digits a part number can have, the tail, the split note's room and its largest domain piece
  const fits = (docs: readonly Doc[], i: number): boolean => {
    const ex = extrasOf(docs, i, changed.length);
    const tops = contextTops(corpus, docs, ex);
    const piece = Math.max(0, ...domainPieces(root, corpus, tops, changedRuleIds(docs)).map((p) => p.piece));
    return bytes(promptHead(corpus, docs, ex).join("\n")) + tail + noteRoom(corpus, maxCalls(root, corpus, tops)) + piece + 2 <= budgetBytes;
  };
  const groups: Doc[][] = [];
  let cur: Doc[] = [];
  for (const d of order) {
    if (fits([...cur, d], groups.length + 1)) {
      cur.push(d);
      continue;
    }
    if (cur.length > 0) groups.push(cur);
    cur = [d];
    if (fits(cur, groups.length + 1)) continue;
    // reason: one changed document that does not fit even alone cannot be split further; the error is the one its own review gives (BR-2448, BR-2359)
    const alone = reviewPrompts(root, corpus, cur, extrasOf(cur, groups.length + 1, changed.length), budgetBytes);
    if (!alone.ok) return alone;
  }
  groups.push(cur);
  const prompts: string[] = [];
  for (const [i, g] of groups.entries()) {
    const r = reviewPrompts(root, corpus, g, extrasOf(g, i + 1, groups.length), budgetBytes);
    if (!r.ok) return r;
    prompts.push(...r.value);
  }
  return ok({ prompts, parts: groups });
}

/** The line a review split by its changed documents prints: how many parts and which documents each shows in full (BR-2448). */
export function partsNote(parts: readonly (readonly Doc[])[]): string | undefined {
  return parts.length > 1 ? `the changed documents do not fit one call, so they are reviewed in ${parts.length} parts: ${parts.map((p, i) => `${i + 1}: ${p.map((d) => d.id).join(", ")}`).join("; ")}` : undefined;
}

/** `Ncalls` sizes line for the landing output, e.g. `2 calls by size (review_max_prompt_kb): 1: 241 KB, 2: 224 KB`; undefined for a single call. */
export function splitNote(prompts: readonly string[]): string | undefined {
  return prompts.length > 1 ? `split into ${prompts.length} calls by size (review_max_prompt_kb): ${prompts.map((p, i) => `${i + 1}: ${kb(bytes(p))} KB`).join(", ")}` : undefined;
}

/**
 * Runs the calls of one review, at most `parallel` at a time, and merges their verdicts (BR-2359, D-67, D-83): `block` if any
 * call blocked, the findings of all calls in call order without repeats, the wording answers of the first call. A call that
 * fails ends the review at once: the calls still running are stopped and no other starts (BR-2216).
 */
/**
 * Which call failed and after how long, and where its prompt and output are kept (BR-2482, #218): without them a failure that
 * only some calls hit cannot be reproduced. A kept file that cannot be written is said, never hidden.
 */
function callFailure(n: number, of: number, ms: number, kept: { prompt: string; out: string; errText: string }, keep: string | undefined): string {
  const head = `call ${n} of ${of} failed after ${Math.round(ms / 1000)} s`;
  if (keep === undefined) return head;
  const base = `${keep}.call-${n}`;
  try {
    mkdirSync(dirname(base), { recursive: true });
    writeFileSync(`${base}.prompt`, kept.prompt);
    writeFileSync(`${base}.out`, kept.out);
    writeFileSync(`${base}.err`, kept.errText);
    return `${head} (its prompt, stdout and stderr: ${base}.prompt, .out, .err)`;
  } catch (e) {
    return `${head} (its prompt and output could not be kept at ${base}.*: ${(e as Error).message})`;
  }
}

export async function runReviews(command: string, cwd: string, prompts: readonly string[], limits: ReviewLimits, parallel = 1, parse: AnswerParser = parseAnswer): Promise<Result<ReviewVerdict>> {
  const results: (ReviewVerdict | undefined)[] = prompts.map(() => undefined);
  const running = new Set<{ kill(): void }>();
  let failed: Result<never> | undefined;
  const stopAll = (): void => {
    for (const r of running) r.kill();
  };
  limits.track?.({ kill: stopAll });
  let next = 0;
  const worker = async (): Promise<void> => {
    while (failed === undefined && next < prompts.length) {
      const i = next++;
      let mine: { kill(): void } | undefined;
      const track = (r: { kill(): void } | undefined): void => {
        if (r) running.add((mine = r));
        else if (mine) running.delete(mine);
      };
      let out = "";
      let errText = "";
      const started = Date.now();
      await limits.slots?.take();
      let one: Result<ReviewVerdict>;
      try {
        one = failed === undefined ? await runReview(command, cwd, prompts[i]!, { ...limits, track, capture: (o, e) => ((out = o), (errText = e)) }, parse) : err("io", "stopped");
      } finally {
        limits.slots?.give();
      }
      if (failed !== undefined) return;
      if (!one.ok) {
        // reason: the first failure is the one reported; the calls it stops fail too, only because they were stopped (BR-2216)
        if (failed === undefined) {
          failed = err(one.error.code, `${callFailure(i + 1, prompts.length, Date.now() - started, { prompt: prompts[i]!, out, errText }, limits.keep)}: ${one.error.message}`);
          stopAll();
        }
        return;
      }
      results[i] = one.value;
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.max(1, Math.min(parallel, prompts.length)) }, worker));
  } finally {
    limits.track?.(undefined);
  }
  if (failed !== undefined) return failed;
  const all = results as ReviewVerdict[];
  const first = all[0]!;
  return ok({ verdict: all.some((x) => x.verdict === "block") ? "block" : "ok", findings: [...new Set(all.flatMap((x) => x.findings))], ...(first.wording ? { wording: first.wording } : {}), ...(first.wordingWhy ? { wordingWhy: first.wordingWhy } : {}) });
}

/**
 * The wording answers as the landing acts on them (BR-2239, #256): a "behaviour" answer stands only with a quote found in the
 * rule's 规则 section now (whitespace squashed, as source quotes are compared); without one it counts as "wording", and the
 * rule is listed in `unquoted` so the caller can say so. Other answers are kept as given.
 */
export function judgeWording(questions: readonly WordingQuestion[], answers: Readonly<Record<string, string>> | undefined, why: Readonly<Record<string, WordingWhy>> | undefined): { answers: Record<string, string>; unquoted: string[] } {
  const squash = (t: string): string => t.replace(/\s+/g, " ").trim();
  const out: Record<string, string> = { ...(answers ?? {}) };
  const unquoted: string[] = [];
  for (const q of questions) {
    if (out[q.id] !== "behaviour") continue;
    const quote = squash(why?.[q.id]?.quote ?? "");
    if (quote !== "" && squash(q.after).includes(quote)) continue;
    out[q.id] = "wording";
    unquoted.push(q.id);
  }
  return { answers: out, unquoted };
}
