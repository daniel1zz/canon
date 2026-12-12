import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isPlaceholderLine, section } from "../documents/templates.ts";
import { OPTIONS_DECLARATION } from "../documents/items/builtin.ts";
import type { ReadItem } from "../documents/items/model.ts";
import { readSectionItems } from "../documents/items/read.ts";

/**
 * A decision's options and the sources behind them (D-14). The options section must show a real choice
 * (BR-2109); a source names where a fact comes from and quotes it, so whoever reads the decision, or the
 * landing, can check the quote is really there (BR-2110, BR-2111). Both read the 方案 items as the built-in
 * declaration does (BR-2661, BR-2547): the verdict is the `[采用]`/`[否决]` marker, a source is a sub-item
 * opening with `来源：`; canon no longer guesses either from the prose (D-144).
 */
export const OPTIONS_SECTION = "## 方案";
const TAKEN = "采用";
const REJECTED = "否决";
export const SOURCE_MARK = "来源：";
/** Shortest quote, after whitespace is collapsed: a few characters match almost any page. */
export const MIN_QUOTE = 8;

export interface Source {
  readonly target: string;
  readonly quote: string;
  readonly line: string;
}

export interface OptionProblem {
  readonly message: string;
}

/** The options section's items, read by the decision type's declaration (BR-2661); none without the section. */
function optionItems(body: string): readonly ReadItem[] | undefined {
  const text = section(body, OPTIONS_SECTION);
  return text === undefined ? undefined : readSectionItems(text, OPTIONS_DECLARATION);
}

/**
 * BR-2109: at least two options, each with a verdict marker, at least one of each. An option without a marker is
 * BR-2549's note, with the `canon rewrite` line beside it, so taken and rejected are judged only once every option has one.
 */
export function optionProblems(body: string): OptionProblem[] {
  const text = section(body, OPTIONS_SECTION);
  if (text === undefined) return [];
  const lines = text.split("\n").filter((l) => l.trim() !== "");
  // reason: a section of template placeholders only is the unfilled template, which template-unfilled and
  // doc-missing-section already report; a third finding for the same cause adds nothing (BR-2109)
  if (lines.length > 0 && lines.every(isPlaceholderLine)) return [];
  const items = optionItems(body) ?? [];
  const out: OptionProblem[] = [];
  if (items.length < 2) out.push({ message: `has ${items.length} option(s) under ${OPTIONS_SECTION}; a choice needs at least two` });
  // reason: an unmarked option may be exactly the missing kind, so judging the rest would only confuse; BR-2549 notes it
  // and points to canon rewrite (BR-2109, BR-2664)
  if (items.length < 2 || items.some((i) => i.slots.verdict === undefined)) return out;
  if (!items.some((i) => i.slots.verdict === TAKEN)) out.push({ message: `no option under ${OPTIONS_SECTION} is [${TAKEN}]` });
  if (!items.some((i) => i.slots.verdict === REJECTED)) out.push({ message: `no option under ${OPTIONS_SECTION} is [${REJECTED}]` });
  return out;
}

/** A source sub-item's text after its target: the quote in full-width quotes, anything after it a comment (BR-2110). */
const QUOTED = /^“([^”]+)”/;

/** Sources: the options' sub-items that open with 来源：, and those of them that do not parse (BR-2110). */
export function sources(body: string): { sources: Source[]; malformed: string[] } {
  const out: Source[] = [];
  const malformed: string[] = [];
  for (const item of optionItems(body) ?? []) {
    for (const child of item.children) {
      if (!child.raw.startsWith(SOURCE_MARK)) continue;
      const line = child.raw;
      const target = child.slots.target;
      const quote = target === undefined ? null : QUOTED.exec(child.slots.text ?? "");
      if (target === undefined || !quote) malformed.push(line);
      else if (!/^https?:\/\//.test(target) && (isAbsolute(target) || target.split("/").includes(".."))) malformed.push(line);
      else if (collapse(quote[1]!).length < MIN_QUOTE) malformed.push(line);
      else out.push({ target, quote: quote[1]!, line });
    }
  }
  return { sources: out, malformed };
}

/**
 * Whether the options section names 来源： anywhere but at the start of a sub-item, outside backticks: such a source is
 * not one, so nothing verifies it (BR-2110).
 */
export function hasStraySource(body: string): boolean {
  const text = section(body, OPTIONS_SECTION) ?? "";
  for (const line of text.split("\n")) {
    if (isPlaceholderLine(line)) continue;
    const bare = line.replace(/`[^`\n]*`/g, " ");
    const at = bare.indexOf(SOURCE_MARK);
    if (at < 0) continue;
    // reason: an indented list item opening with 来源： is a source sub-item; a further 来源： later on the same line is not
    const sub = /^\s+(?:[-*+]|\d+[.)])\s+来源：/.exec(bare);
    if (sub === null || bare.indexOf(SOURCE_MARK, sub[0].length) >= 0) return true;
  }
  return false;
}

/** Whitespace collapsed to single spaces, so a quote matches across line breaks and indentation. */
export function collapse(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/** A page quote compared without backticks and without any whitespace (BR-2111). */
const loose = (s: string): string => s.replace(/`/g, "").replace(/\s+/g, "");

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** The visible text of an HTML page: scripts, styles and tags dropped, entities decoded; text inside `<noscript>` kept. */
export function pageText(html: string): string {
  return html
    // reason: a server-rendered page such as a Flarum forum puts its posts inside <noscript>, so only its tags go, not its text (#396, BR-2111)
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e: string) => {
      if (e[0] === "#") {
        const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : all;
      }
      return ENTITIES[e.toLowerCase()] ?? all;
    });
}

export type Fetcher = (url: string) => Promise<{ status: number; text: string; type?: string }>;

export const httpFetch: Fetcher = async (url) => {
  const r = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(20_000), headers: { "user-agent": "canon-source-check" } });
  const type = r.headers.get("content-type") ?? "";
  // reason: a PDF or other binary body is not text canon can search, and reading it as text only wastes memory (BR-2111)
  return { status: r.status, type, text: readable(type) ? await r.text() : "" };
};

/** Whether a response of this content type is text whose words canon can search: HTML, XML, JSON or plain text; no type is taken as text. */
const readable = (type: string): boolean => type === "" || /^(text\/|application\/(xhtml\+xml|xml|json|[a-z.+-]*\+(xml|json))\b)/i.test(type.trim());

/**
 * BR-2111: whether each source's quote is really in what it names. A repository path is read from `root`
 * (the tree that becomes main); a URL is fetched. Returns one message per source that does not hold.
 */
export async function verify(root: string, list: readonly Source[], fetcher: Fetcher = httpFetch, unverified: string[] = []): Promise<string[]> {
  const failures: string[] = [];
  for (const s of list) {
    const want = collapse(s.quote);
    if (/^https?:\/\//.test(s.target)) {
      let got: { status: number; text: string; type?: string };
      try {
        got = await fetcher(s.target);
      } catch (e) {
        // reason: a timeout or DNS failure says nothing about the quote; the third party's availability is no lie in the document (BR-2111, D-139)
        unverified.push(`${s.target} could not be fetched (${e instanceof Error ? e.message : String(e)})`);
        continue;
      }
      // reason: only a page that is gone (404, 410) shows the source no longer exists; a refusal to serve canon (401, 403, 429, 5xx) shows nothing about it (BR-2111)
      if (got.status === 404 || got.status === 410) failures.push(`${s.target} answered HTTP ${got.status}`);
      else if (got.status < 200 || got.status >= 300) unverified.push(`${s.target} answered HTTP ${got.status}`);
      else if (!readable(got.type ?? "")) unverified.push(`${s.target} is ${got.type}, whose text canon cannot read`);
      // reason: a page renders `code` as a tag, which becomes a space and loses its backticks, so the page reads "x , y" for "`x`, y" (BR-2111)
      else if (!loose(pageText(got.text)).includes(loose(s.quote))) failures.push(`${s.target} does not contain “${want}”`);
      continue;
    }
    const failure = fileSourceFailure(root, s);
    if (failure !== undefined) failures.push(failure.message);
  }
  return failures;
}

/** A repository-path source's file, without its `:line` or `:from-to` suffix. */
export function sourceFile(s: Source): string {
  return s.target.replace(/:\d+(?:-\d+)?$/, "");
}

/**
 * Why a repository-path source does not hold in the tree at `root`, or undefined when it does: its file must be a
 * file there and hold the quote, whitespace collapsed on both sides. The one matcher behind the landing's check of
 * new sources (BR-2111) and `canon check`'s offline check of every current decision's sources (BR-2252).
 */
export function fileSourceFailure(root: string, s: Source): { kind: "no-file" | "no-quote" | "link"; message: string } | undefined {
  const path = sourceFile(s);
  const full = resolve(join(root, path));
  const inside = relative(resolve(root), full);
  if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) return { kind: "no-file", message: `${path} is not a file in the repository` };
  // reason: a link is never followed, so a link to a file outside the repository cannot be read, or probed for
  // existence, through a source (BR-2186, BR-2252); only the parts below root count, root itself may sit under one
  let at = resolve(root);
  for (const part of inside.split(sep)) {
    at = join(at, part);
    let link: boolean;
    try {
      link = lstatSync(at).isSymbolicLink();
    } catch {
      return { kind: "no-file", message: `${path} is not a file in the repository` };
    }
    if (link) return { kind: "link", message: `${path} is a symbolic link; canon does not follow links, so it was not read` };
  }
  if (!existsSync(full) || !statSync(full).isFile()) return { kind: "no-file", message: `${path} is not a file in the repository` };
  const want = collapse(s.quote);
  if (!collapse(readFileSync(full, "utf8")).includes(want)) return { kind: "no-quote", message: `${path} does not contain “${want}”` };
  return undefined;
}
