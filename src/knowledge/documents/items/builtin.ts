import type { ItemDeclaration } from "./model.ts";

/**
 * Built-in item declarations (BR-2546): they live in canon's code, not in a project's config, and a project cannot
 * declare these sections again: a change's `教训` (BR-2551), a decision's `方案` (BR-2661), a rule's `例子` (BR-2662) and a
 * release's or feature's `成功标准` (BR-2663).
 */

/** A lesson's destination that waits on the owner (BR-2551); the agenda lists the changes with one (BR-2545). */
export const OWNER_PENDING = "待负责人确认是否固化";

/**
 * The three forms of a lesson's destination (BR-2551) as one RE2 pattern: 待负责人确认是否固化 and anything after it;
 * 只靠文字： and a reason; or text without an arrow that names a document id, a backticked name or a `canon-` skill.
 */
const LESSON_DESTINATION = `${OWNER_PENDING}.*|只靠文字：\\s*\\S.*|[^→]*(?:[A-Z][A-Z0-9]*-[0-9]+|\`[^\`→]+\`|canon-[a-z][a-z0-9-]*)[^→]*`;

/**
 * The built-in change type's `教训` section (BR-2551): each lesson is `{text}(?: → {dest})`, where `dest` is where
 * the lesson went, in one of LESSON_DESTINATION's three forms. `dest` is required, and an item the template cannot read
 * is noted, never refused (BR-2549): old changes were written before this declaration existed.
 */
export const LESSONS_DECLARATION: ItemDeclaration = {
  format: "{text}(?: → {dest})",
  slots: {
    text: { kind: "text" },
    // reason: only the three forms are a destination; anything else reads as none, noted when touched and never guessed (BR-2551, D-143)
    dest: { kind: "pattern", pattern: LESSON_DESTINATION, required: true },
  },
  // reason: a lone 无 line, or 无 followed by an explanation, says the change has no lessons (BR-2551); `none` gives BR-2547 the
  // generic way to make one such line no item, instead of a special case in the reader
  none: "^无(?:$|[。.：:（(，,]|新增)",
  onMismatch: "note",
};

/**
 * The built-in decision type's `方案` section (BR-2661): an option opens with `[采用] ` or `[否决] `, and its sources are
 * indented sub-items `来源：<target> <quote>`. Old options without a marker read as text only and are noted when touched
 * (BR-2549); `canon rewrite` adds the marker where it is sure (BR-2664).
 */
export const OPTIONS_DECLARATION: ItemDeclaration = {
  format: "(?:[{verdict}] ){text}",
  slots: { verdict: { kind: "enum", values: ["采用", "否决"], required: true }, text: { kind: "text" } },
  children: { format: "(?:来源：{target} ){text}", slots: { target: { kind: "pattern", pattern: "\\S+" }, text: { kind: "text" } } },
  onMismatch: "note",
};

/** The built-in rule type's `例子` section (BR-2662): an example may open with its number `[e<k>] `, metadata the behaviour hash leaves out (BR-2236). */
export const EXAMPLES_DECLARATION: ItemDeclaration = {
  format: "(?:[{example}] ){text}",
  slots: { example: { kind: "pattern", pattern: "e[1-9][0-9]*" }, text: { kind: "text" } },
  onMismatch: "note",
};

/**
 * The built-in release and feature types' `成功标准` section (BR-2663): `S<k>` first, the state in full-width brackets at
 * the end of the first line, which is all the template reads. The half-width spellings BR-2504 also reads give no state
 * here; criteria and `canon rewrite` turn them full-width first (BR-2664).
 */
export const CRITERIA_DECLARATION: ItemDeclaration = {
  format: "(?:{id} ){text}(?:（{state}）)",
  slots: {
    // reason: S0 and S01 are ids too, as BR-2504 and a change's R-n/S<k> reference have always read them (BR-2663)
    id: { kind: "pattern", pattern: "S[0-9]+" },
    text: { kind: "text" },
    // reason: no bracket of either width inside, so a state BR-2504 never read stays unread here (BR-2663)
    state: { kind: "pattern", pattern: "(?:已满足|未满足|待负责人)(?:：[^（）()]*)?" },
  },
  children: { format: "{text}", slots: { text: { kind: "text" } } },
  // reason: BR-2504 judges a criterion by its first line; a continuation line belongs to the item but not to its state (BR-2663, BR-2547)
  firstLine: true,
  onMismatch: "note",
};

/** Every built-in type's declared sections, by type name then section name. */
export const BUILTIN_ITEM_DECLARATIONS: Readonly<Record<string, Readonly<Record<string, ItemDeclaration>>>> = {
  change: { 教训: LESSONS_DECLARATION },
  decision: { 方案: OPTIONS_DECLARATION },
  rule: { 例子: EXAMPLES_DECLARATION },
  release: { 成功标准: CRITERIA_DECLARATION },
  feature: { 成功标准: CRITERIA_DECLARATION },
};
