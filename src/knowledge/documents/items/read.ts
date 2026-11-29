import { RE2JS } from "re2js";
import { isPlaceholderLine, LIST_MARKER } from "../templates.ts";
import type { ItemDeclaration, ReadItem, SlotType } from "./model.ts";
import { parseTemplate, type TemplatePart } from "./template.ts";

/**
 * Reads a section's items by its declaration (BR-2547): split the section into items, then match each item's text
 * against the template from start to end. An item the template does not fit is unknown, with the reason; canon
 * never guesses another spelling.
 *
 * reason: every regular expression here runs on RE2JS, which matches in time linear in the item's length, so no declared
 * `pattern` or `none` can hang a command that reads documents, and no match is given up after too many steps (BR-2547, D-153)
 */

/** Compiled expressions by source: the same declaration is matched against every item of every document. */
const compiled = new Map<string, RE2JS>();

/** Compiles an expression for the linear-time engine (D-153); throws RE2JS's syntax error for one it cannot run. */
export function linearRegex(source: string): RE2JS {
  let re = compiled.get(source);
  if (re === undefined) {
    re = RE2JS.compile(source);
    compiled.set(source, re);
  }
  return re;
}

interface Template {
  readonly format: string;
  readonly slots: Readonly<Record<string, SlotType>>;
}

/** One line's text in an item, with where it starts in the section: line index and column (UTF-16), so edits can go back to the source. */
export interface Part {
  readonly text: string;
  readonly line: number;
  readonly col: number;
}

/** An item's lines before matching: its text parts, its indented sub-items when a children declaration reads them, and whether it is a list item. */
export interface Draft {
  readonly parts: readonly Part[];
  readonly children: readonly Draft[];
  /** A top-level list item; false for a line read as an item of its own (a section without list items, or a line before the first one). */
  readonly listed: boolean;
}

/** A sub-item's list marker, with the indentation that makes it one (BR-2547). */
const CHILD_MARKER = /^\s+(?:[-*+]|\d+[.)])\s+/;
const INDENTED = /^\s/;

/**
 * Reads one declared section (BR-2547). When splitting gives exactly one item and the declaration's `none` regular
 * expression matches it, the section has no items: that is how a section says it holds nothing, such as a change's
 * lone `无` (BR-2551).
 */
export function readSectionItems(text: string, declaration: ItemDeclaration): ReadItem[] {
  return sectionDrafts(text, declaration).map((draft) => readDraft(draft, declaration));
}

/** The section's items before matching, with their positions; none when the declaration's `none` says the section is empty (BR-2547). */
export function sectionDrafts(text: string, declaration: ItemDeclaration): Draft[] {
  const drafts = splitItems(text, declaration.children !== undefined);
  if (drafts.length === 1 && declaration.none !== undefined) {
    let none: RE2JS;
    try {
      none = linearRegex(declaration.none);
    } catch (e) {
      // reason: the config is checked when it is read (BR-2546), so only a declaration built in code reaches this
      throw new Error(`the declaration's none is not a valid regular expression: ${(e as Error).message}`);
    }
    if (none.test(rawOf(drafts[0]!))) return [];
  }
  return drafts;
}

/** An item's text without its list marker, its lines joined by one space (BR-2547). */
export function rawOf(draft: Draft): string {
  return draft.parts.map((part) => part.text).filter((text) => text !== "").join(" ");
}

/** A line's text after `stripped` was left of it (marker removed), trimmed, with the column where that text starts. */
function partOf(line: string, index: number, stripped: string): Part {
  const text = stripped.trim();
  return { text, line: index, col: line.length - stripped.length + (stripped.length - stripped.trimStart().length) };
}

/** Splits a section's text into items: top-level list items when there are any, otherwise one item per non-empty line (BR-2547). */
function splitItems(text: string, childrenDeclared: boolean): Draft[] {
  const lines = text.split("\n");
  if (!lines.some((line) => LIST_MARKER.test(line))) {
    const drafts: Draft[] = [];
    lines.forEach((line, i) => {
      if (line.trim() === "" || isPlaceholderLine(line)) return;
      drafts.push({ parts: [partOf(line, i, line)], children: [], listed: false });
    });
    return drafts;
  }
  const drafts: { parts: Part[]; children: { parts: Part[]; children: Draft[]; listed: boolean }[]; listed: boolean }[] = [];
  let item: (typeof drafts)[number] | undefined;
  let child: { parts: Part[]; children: Draft[]; listed: boolean } | undefined;
  // reason: before the first top-level list item a line is no item's continuation, so each non-empty line is an item of its
  // own, as in a section without list items; BR-2547's none example reads `无` and `- 另一条` as two items
  let leading = true;
  lines.forEach((line, i) => {
    if (LIST_MARKER.test(line)) {
      leading = false;
      item = { parts: [partOf(line, i, line.replace(LIST_MARKER, ""))], children: [], listed: true };
      drafts.push(item);
      child = undefined;
    } else if (leading) {
      const part = partOf(line, i, line.replace(CHILD_MARKER, ""));
      if (part.text === "") return;
      drafts.push({ parts: [part], children: [], listed: false });
    } else if (CHILD_MARKER.test(line)) {
      if (item === undefined) return;
      const sub = partOf(line, i, line.replace(CHILD_MARKER, ""));
      if (childrenDeclared) {
        child = { parts: [sub], children: [], listed: true };
        item.children.push(child);
      } else {
        // reason: an indented list item is a sub-item read on its own only with a children declaration; otherwise it joins the item (BR-2547)
        item.parts.push(sub);
      }
    } else {
      const part = partOf(line, i, line);
      if (part.text === "" || item === undefined) return;
      if (childrenDeclared && child !== undefined && INDENTED.test(line)) child.parts.push(part);
      else item.parts.push(part);
    }
  });
  // reason: a template placeholder line is no item (BR-2547, BR-2035), and neither is an item's placeholder first line
  return drafts
    .filter((draft) => !isPlaceholderLine(draft.parts[0]?.text ?? ""))
    .map((draft) => ({
      parts: draft.parts.filter((part) => part.text !== ""),
      children: draft.children.filter((c) => !isPlaceholderLine(c.parts[0]?.text ?? "")),
      listed: draft.listed,
    }));
}

/** The text a template is matched against: the whole item, or its first line for a declaration that reads only that (BR-2547, BR-2663). */
function matchedText(draft: Draft, template: ItemDeclaration | Template): string {
  return (template as { readonly firstLine?: true }).firstLine === true ? (draft.parts[0]?.text ?? "") : rawOf(draft);
}

function readDraft(draft: Draft, template: ItemDeclaration | Template): ReadItem {
  const raw = rawOf(draft);
  const match = matchItem(matchedText(draft, template), template);
  let problem: string | undefined;
  let slots: Record<string, string> = {};
  if (match.kind === "unknown") problem = match.reason;
  else {
    slots = match.slots;
    const missing = Object.entries(template.slots)
      .filter(([name, type]) => (type as { readonly required?: boolean }).required === true && slots[name] === undefined)
      .map(([name]) => name);
    if (missing.length > 0) problem = `lacks ${missing.join(", ")}`;
  }
  const childTemplate = (template as { readonly children?: Template }).children;
  const children = childTemplate === undefined ? [] : draft.children.map((c) => readDraft(c, childTemplate));
  return { raw, slots, children, ...(problem !== undefined ? { problem } : {}) };
}

/** Reads one item (its draft) by a declaration, as BR-2547 does for a section; the rewrite reads converted items with it (BR-2664). */
export const readItem = (draft: Draft, declaration: ItemDeclaration): ReadItem => readDraft(draft, declaration);

type Match =
  | { readonly kind: "read"; readonly slots: Record<string, string>; readonly spans: readonly (readonly [number, number])[] }
  | { readonly kind: "unknown"; readonly reason: string };

/** Matches one item's text against the template, choosing the match BR-2547's order asks for. */
function matchItem(raw: string, template: Template): Match {
  const parsed = parseTemplate(template.format);
  // reason: the config was checked when it was read, so this is only reachable for a declaration built in code
  if (!parsed.ok) return { kind: "unknown", reason: `the template is invalid (${parsed.error.message})` };
  const parts = parsed.value;
  const optionals = parts.filter((part) => part.kind === "optional").length;
  for (const mask of masksByPreference(optionals)) {
    const built = buildRegex(parts, mask, template.slots);
    let matcher: ReturnType<RE2JS["matcher"]>;
    try {
      matcher = linearRegex(`^${built.source}$`).matcher(raw);
    } catch (e) {
      // reason: a pattern that cannot be embedded was refused when the declaration was read, so reaching here is canon's own bug; fail loud instead of reading the item as unmatched (BR-2547)
      throw new Error(`canon bug: item pattern ${JSON.stringify(built.source)} did not compile: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!matcher.matches()) continue;
    const slots: Record<string, string> = {};
    let fits = true;
    for (const [name, group] of built.groups) {
      const value = (matcher.group(group) ?? "").trim();
      // reason: a metadata value that does not fit its type counts as its optional part being absent (BR-2547)
      if (value === "") {
        fits = false;
        break;
      }
      slots[name] = value;
    }
    if (fits) return { kind: "read", slots, spans: built.optionalGroups.map((g) => [matcher.start(g), matcher.end(g)] as const) };
  }
  return { kind: "unknown", reason: missingLiteral(raw, parts) };
}

/**
 * The section's text with every present optional part of each item cut out of the source, children included: what
 * a rule's behaviour hash reads, so adding, changing or converting markers leaves it as it was (BR-2236, D-144). An
 * item that does not match keeps its text.
 */
export function stripMetadata(text: string, declaration: ItemDeclaration): string {
  const lines = text.split("\n");
  const cuts: { line: number; from: number; to: number }[] = [];
  const collect = (draft: Draft, template: Template): void => {
    // reason: spans count from the start of the first part, so first-line matching maps back the same way (BR-2663)
    const match = matchItem(matchedText(draft, template), template);
    if (match.kind === "read") for (const span of match.spans) cuts.push(...sourceCuts(draft, span));
    const childTemplate = (template as { readonly children?: Template }).children;
    if (childTemplate !== undefined) for (const c of draft.children) collect(c, childTemplate);
  };
  for (const draft of sectionDrafts(text, declaration)) collect(draft, declaration);
  // reason: cut from the right so earlier columns on the same line stay valid
  cuts.sort((a, b) => a.line - b.line || b.from - a.from);
  for (const cut of cuts) {
    const line = lines[cut.line]!;
    lines[cut.line] = line.slice(0, cut.from) + line.slice(cut.to);
  }
  return lines.join("\n");
}

/** Where a span of an item's raw text lies in the source lines: one cut per part it touches; the joining spaces have no source. */
export function sourceCuts(draft: Draft, span: readonly [number, number]): { line: number; from: number; to: number }[] {
  const out: { line: number; from: number; to: number }[] = [];
  let offset = 0;
  for (const part of draft.parts) {
    if (part.text === "") continue;
    const from = Math.max(span[0], offset);
    const to = Math.min(span[1], offset + part.text.length);
    if (from < to) out.push({ line: part.line, from: part.col + from - offset, to: part.col + to - offset });
    offset += part.text.length + 1;
  }
  return out;
}

/** Presence masks in BR-2547's order: most optional parts present first, then earlier optional parts present first. */
function masksByPreference(count: number): number[] {
  const masks = Array.from({ length: 1 << count }, (_, mask) => mask);
  const present = (mask: number): number => {
    let n = 0;
    for (let i = 0; i < count; i++) if ((mask & (1 << i)) !== 0) n++;
    return n;
  };
  return masks.sort((a, b) => {
    const countA = present(a);
    const countB = present(b);
    if (countA !== countB) return countB - countA;
    // reason: bit i is the i-th optional part in the template's order, so the one with the earlier part present wins (BR-2547)
    for (let i = 0; i < count; i++) {
      const inA = (a & (1 << i)) !== 0;
      const inB = (b & (1 << i)) !== 0;
      if (inA !== inB) return inA ? -1 : 1;
    }
    return 0;
  });
}

interface Built {
  readonly source: string;
  /** Slot name → the name of its capture group. */
  readonly groups: ReadonlyMap<string, string>;
  /** The capture group of each present optional part, in template order. */
  readonly optionalGroups: readonly string[];
}

/** The regular expression for one presence mask: each slot's group holds one value of its type, greedy so earlier slots take more. */
function buildRegex(parts: readonly TemplatePart[], mask: number, slotTypes: Readonly<Record<string, SlotType>>): Built {
  const groups = new Map<string, string>();
  const optionalGroups: string[] = [];
  let optional = 0;
  let group = 0;
  const emit = (list: readonly TemplatePart[]): string => {
    let out = "";
    for (const part of list) {
      if (part.kind === "literal") {
        out += escapeRegex(part.text);
      } else if (part.kind === "slot") {
        const type = slotTypes[part.name];
        // reason: every slot in a template is declared, so an absent one is a declaration checked nowhere
        if (type === undefined) throw new Error(`slot ${part.name} has no declared type`);
        const groupName = `s${group++}`;
        groups.set(part.name, groupName);
        out += `(?<${groupName}>${slotSource(type)})`;
      } else {
        const index = optional++;
        if ((mask & (1 << index)) !== 0) {
          const name = `o${index}`;
          optionalGroups.push(name);
          out += `(?<${name}>${emit(part.parts)})`;
        }
      }
    }
    return out;
  };
  return { source: emit(parts), groups, optionalGroups };
}

function slotSource(type: SlotType): string {
  switch (type.kind) {
    case "text":
      // reason: a text slot is non-empty prose, greedy so the slot before it takes as much as the rest of the template allows (BR-2547)
      return `[\\s\\S]+`;
    case "id":
      return `[A-Z][A-Z0-9]*-[0-9]+`;
    case "ids":
      return `[A-Z][A-Z0-9]*-[0-9]+(?:[,，、]${JS_SPACE}*[A-Z][A-Z0-9]*-[0-9]+)*`;
    case "enum":
      // reason: longest first, so a value that is a prefix of another does not win the alternation (BR-2546)
      return type.values.slice().sort((a, b) => b.length - a.length).map(escapeRegex).join("|");
    case "pattern":
      return type.pattern;
  }
}

/**
 * JavaScript's `\s` in RE2 syntax: RE2's own `\s` is ASCII only, and an ids slot has always allowed any space after its
 * separator, a full-width one included (BR-2546).
 */
const JS_SPACE = `[\\s\\x{0B}\\p{Z}\\x{FEFF}]`;

const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The reason an item did not fit: the first literal the item lacks, or that it does not fit the template at all (BR-2547). */
function missingLiteral(raw: string, parts: readonly TemplatePart[]): string {
  for (const part of parts) {
    if (part.kind === "literal" && part.text !== "" && !raw.includes(part.text)) return `missing ${JSON.stringify(part.text)}`;
  }
  return "does not match the template";
}
