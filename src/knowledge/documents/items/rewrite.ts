import { behaviourHash } from "../behaviour.ts";
import type { ItemDeclaration, ReadItem } from "./model.ts";
import { readItem, sectionDrafts, type Draft } from "./read.ts";

/**
 * `canon rewrite <id>` (BR-2664, D-144): one document turned into its type's declared form. Each built-in declaration
 * with a conversion converts only the items it reads one way; the rest, and every item still unreadable afterwards,
 * are listed for a person. Edits only insert or replace text inside a line, so line numbers stay put.
 */

export interface Listed {
  readonly section: string;
  /** The item's text, as BR-2549's message quotes it. */
  readonly raw: string;
  readonly reason: string;
}

export interface Rewritten {
  readonly text: string;
  readonly converted: number;
  readonly listed: readonly Listed[];
}

/** One edit inside a line of the section: replace [from, to) with `insert`. */
interface Edit {
  readonly line: number;
  readonly from: number;
  readonly to: number;
  readonly insert: string;
}

type Outcome = { readonly kind: "edit"; readonly edit: Edit } | { readonly kind: "list"; readonly reason: string } | { readonly kind: "keep" };

/** The conversion of one declared section: every item's outcome, given its draft and how it reads now. */
type Converter = (items: readonly { readonly draft: Draft; readonly read: ReadItem }[], context: Context) => Outcome[];

/** What a conversion reads besides the section: a rule's `last_example`, 0 when it has none (BR-2664). */
interface Context {
  readonly lastExample: number;
}

const insertAt = (draft: Draft, insert: string): Outcome => {
  const first = draft.parts[0]!;
  return { kind: "edit", edit: { line: first.line, from: first.col, to: first.col, insert } };
};

const TAKEN = "采用";
const REJECTED = "否决";
const NEGATIONS = ["没有", "不再", "不", "未", "没", "非"];
/** The characters a verdict word may follow or precede in an old option; anything else is a phrasing never handled (BR-2664). */
const BEFORE = new Set([..."：:。.（(，,；;*"]);
const AFTER = new Set([..."。.：:）)，,；;（(*"]);

/** A decision option without a marker: the one verdict its own words give, or why there is no single reading (BR-2664). */
export function verdictOf(raw: string): { readonly verdict: string } | { readonly reason: string } {
  // reason: quoted words (“…”, `…`) are other people's, so a 采用 or 否决 inside them marks nothing (BR-2664, BR-2109)
  const own = raw.replace(/“[^”]*”/g, " ").replace(/`[^`]*`/g, " ");
  const hits = [...own.matchAll(/采用|否决/g)];
  if (hits.length === 0) return { reason: `no ${TAKEN} or ${REJECTED}` };
  if (new Set(hits.map((h) => h[0])).size > 1) return { reason: `both ${TAKEN} and ${REJECTED}` };
  for (const h of hits) {
    if (NEGATIONS.some((n) => own.slice(0, h.index).endsWith(n))) return { reason: "negated" };
  }
  for (const h of hits) {
    const before = own[h.index! - 1];
    const after = own[h.index! + h[0].length];
    const fits = (c: string | undefined, set: ReadonlySet<string>) => c === undefined || /\s/.test(c) || set.has(c);
    if (!fits(before, BEFORE) || !fits(after, AFTER)) return { reason: "unrecognised phrasing" };
  }
  return { verdict: hits[0]![0] };
}

/** A decision's `方案` (BR-2661): an option without `[采用]`/`[否决]` gets the one its words give, nothing else changes. */
const options: Converter = (items) =>
  items.map(({ draft, read }) => {
    if (read.slots["verdict"] !== undefined) return { kind: "keep" };
    const found = verdictOf(read.raw);
    return "verdict" in found ? insertAt(draft, `[${found.verdict}] `) : { kind: "list", reason: found.reason };
  });

/** The example numbers a rule's `例子` items carry (BR-2662). */
const numbersOf = (items: readonly ReadItem[]): number[] => items.flatMap((read) => (read.slots["example"] === undefined ? [] : [Number(read.slots["example"].slice(1))]));

/**
 * A rule's `例子` (BR-2662): each unnumbered list item gets the next `[e<k>] ` after both `last_example` and the largest
 * number already there, so a deleted example's number is never given to another (BR-2664, D-144).
 */
const examples: Converter = (items, context) => {
  let next = Math.max(context.lastExample, ...numbersOf(items.map((i) => i.read))) + 1;
  return items.map(({ draft, read }) => {
    if (read.slots["example"] !== undefined) return { kind: "keep" };
    // reason: a line before the first list item may be an introduction or an example; only a person can tell (BR-2664)
    if (!draft.listed) return { kind: "list", reason: "not a list item" };
    return insertAt(draft, `[e${next++}] `);
  });
};

/** The state marker BR-2504 reads at the end of a criterion's first line, in any of its spellings: the one place those spellings are known. */
const MARKER = /[（(]\s*(已满足|未满足|待负责人)\s*(?:[:：]([^（()）]*))?[）)]\s*$/;

/**
 * A criterion's first line with the state marker at its end written the declared way (BR-2664): `（<state>：<evidence>）`,
 * or `（<state>）` without evidence. Undefined when the line ends in no marker BR-2504 reads, or already in the declared one.
 * Success criteria read the declaration through it, so the spellings BR-2504 also reads keep their state (BR-2504, BR-2663).
 */
export function declaredMarker(first: string): { readonly from: number; readonly to: number; readonly insert: string } | undefined {
  const m = MARKER.exec(first);
  if (!m) return undefined;
  const evidence = (m[2] ?? "").trim();
  const insert = evidence === "" ? `（${m[1]}）` : `（${m[1]}：${evidence}）`;
  return m[0] === insert ? undefined : { from: m.index, to: m.index + m[0].length, insert };
}

/** A release's or feature's `成功标准` (BR-2663): a numbered criterion's half-width or spaced marker turns full-width. */
const criteria: Converter = (items) =>
  items.map(({ draft, read }) => {
    // reason: an item without S<k> is an explanation, numbered or moved by canon release migrate-criteria, not here (BR-2664, BR-2567)
    if (read.slots["id"] === undefined) return { kind: "keep" };
    const first = draft.parts[0]!;
    const edit = declaredMarker(first.text);
    if (edit === undefined) return { kind: "keep" };
    return { kind: "edit", edit: { line: first.line, from: first.col + edit.from, to: first.col + edit.to, insert: edit.insert } };
  });

/** The conversions canon has, by type then section: one for each built-in declaration that has old spellings (BR-2664). */
const CONVERTERS: Readonly<Record<string, Readonly<Record<string, Converter>>>> = {
  decision: { 方案: options },
  rule: { 例子: examples },
  release: { 成功标准: criteria },
  feature: { 成功标准: criteria },
};

/** Whether `canon rewrite` has a conversion for this type's section, so a note on it can point there (BR-2549, BR-2664). */
export const hasConversion = (typeName: string, section: string): boolean => CONVERTERS[typeName]?.[section] !== undefined;

/** The line range [start, end) of a section's text in the file, as `section` reads it: after the heading, up to the next `## `. */
function sectionRange(lines: readonly string[], bodyStart: number, heading: string): { start: number; end: number } | undefined {
  const at = lines.findIndex((l, i) => i >= bodyStart && l.trim() === heading);
  if (at < 0) return undefined;
  const rest = lines.slice(at + 1).findIndex((l) => /^##\s/.test(l));
  return { start: at + 1, end: rest < 0 ? lines.length : at + 1 + rest };
}

/** Where the body starts: after the front matter's closing `---`, or at the top when there is none. */
function bodyStartOf(lines: readonly string[]): number {
  if (lines[0]?.trim() !== "---") return 0;
  const close = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  return close < 0 ? 0 : close + 1;
}

const LAST_EXAMPLE = /^last_example:\s*(\S*)\s*$/;

/** A rule's `last_example` from its front matter lines, 0 when it has none (`canon check` refuses a bad one, BR-2664). */
function lastExampleOf(lines: readonly string[], bodyStart: number): number {
  for (const l of lines.slice(1, Math.max(0, bodyStart - 1))) {
    const m = LAST_EXAMPLE.exec(l);
    if (m) return Number(m[1]) || 0;
  }
  return 0;
}

/**
 * Raises `last_example` to the largest number the rule's examples now carry, in place: only that line changes, or it is
 * added at the front matter's end; a larger recorded number stays (BR-2664). Edits `lines`.
 */
function recordLastExample(lines: string[], bodyStart: number, declaration: ItemDeclaration): void {
  if (bodyStart === 0) return;
  const range = sectionRange(lines, bodyStart, "## 例子");
  if (range === undefined) return;
  const drafts = sectionDrafts(lines.slice(range.start, range.end).join("\n"), declaration);
  const largest = Math.max(0, ...numbersOf(drafts.map((d) => readItem(d, declaration))));
  if (largest <= lastExampleOf(lines, bodyStart)) return;
  const at = lines.findIndex((l, i) => i > 0 && i < bodyStart - 1 && LAST_EXAMPLE.test(l));
  if (at >= 0) lines[at] = `last_example: ${largest}`;
  else lines.splice(bodyStart - 1, 0, `last_example: ${largest}`);
}

/** Every item and sub-item that does not read in full, with the line its first part is on (BR-2547, BR-2549). */
function problems(drafts: readonly Draft[], items: readonly ReadItem[]): { line: number; raw: string; reason: string }[] {
  const out: { line: number; raw: string; reason: string }[] = [];
  drafts.forEach((draft, i) => {
    const item = items[i]!;
    if (item.problem !== undefined) out.push({ line: draft.parts[0]!.line, raw: item.raw, reason: item.problem });
    out.push(...problems(draft.children, item.children));
  });
  return out;
}

/**
 * Rewrites a document's whole file text by its type's declarations (BR-2664). `body` is what the behaviour hash reads
 * before and after; a rule whose hash the rewrite changed is canon's bug, so it throws and nothing is written.
 */
export function rewriteDocument(file: string, typeName: string, declarations: Readonly<Record<string, ItemDeclaration>>): Rewritten {
  const lines = file.split("\n");
  const bodyStart = bodyStartOf(lines);
  const listed: (Listed & { readonly line: number })[] = [];
  let converted = 0;
  for (const [name, declaration] of Object.entries(declarations)) {
    const range = sectionRange(lines, bodyStart, `## ${name}`);
    if (range === undefined) continue;
    const before = lines.slice(range.start, range.end);
    const drafts = sectionDrafts(before.join("\n"), declaration);
    const items = drafts.map((draft) => ({ draft, read: readItem(draft, declaration) }));
    const converter = CONVERTERS[typeName]?.[name];
    const edits: Edit[] = [];
    const listedLines = new Set<number>();
    if (converter !== undefined) {
      converter(items, { lastExample: lastExampleOf(lines, bodyStart) }).forEach((outcome, i) => {
        const { draft, read } = items[i]!;
        if (outcome.kind === "edit") edits.push(outcome.edit);
        else if (outcome.kind === "list") {
          listedLines.add(draft.parts[0]!.line);
          listed.push({ section: name, raw: read.raw, reason: outcome.reason, line: range.start + draft.parts[0]!.line });
        }
      });
    }
    const after = [...before];
    // reason: right to left, so an earlier edit on the same line keeps its columns
    for (const e of [...edits].sort((a, b) => a.line - b.line || b.from - a.from)) {
      const line = after[e.line]!;
      after[e.line] = line.slice(0, e.from) + e.insert + line.slice(e.to);
    }
    converted += edits.length;
    // reason: an item still unknown or lacking a required slot after the conversion is listed too, unless it already is (BR-2664)
    const text = after.join("\n");
    const again = sectionDrafts(text, declaration);
    for (const p of problems(again, again.map((d) => readItem(d, declaration)))) {
      if (!listedLines.has(p.line)) listed.push({ section: name, raw: p.raw, reason: p.reason, line: range.start + p.line });
    }
    lines.splice(range.start, after.length, ...after);
  }
  if (typeName === "rule" && declarations["例子"] !== undefined) recordLastExample(lines, bodyStart, declarations["例子"]);
  const text = lines.join("\n");
  if (typeName === "rule") {
    const body = (t: string) => t.split("\n").slice(bodyStartOf(t.split("\n"))).join("\n");
    // reason: a rewrite only adds or changes declared markers, which the hash leaves out; a moved hash is canon's own bug (BR-2664, BR-2236)
    if (behaviourHash(body(file)) !== behaviourHash(body(text))) throw new Error("canon bug: rewriting changed the rule's behaviour hash; nothing was written");
  }
  return { text, converted, listed: listed.sort((a, b) => a.line - b.line).map(({ line: _line, ...rest }) => rest) };
}
