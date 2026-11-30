import type { Config } from "../../invocation/config.ts";
import { git } from "../../kernel/git.ts";
import { behaviourHash, behaviourParts } from "../../knowledge/documents/behaviour.ts";
import { parseDocFile } from "../../knowledge/documents/docfile.ts";
import type { Change, Corpus, PassRecord, Rule } from "../../knowledge/documents/model.ts";
import { section } from "../../knowledge/documents/templates.ts";
import { idsIn } from "../../knowledge/documents/types.ts";
import { testFilesFor } from "../../knowledge/check/tests.ts";
import type { CoordDb } from "../db.ts";
import { blobsOf, lastReport, reportFor, type LedgerRow } from "../verify/ledger.ts";
import { caseNames, type TestCase } from "../verify/report.ts";

/**
 * What one execution proves (D-32): for the change being closed, the pass record of each rule it executes and
 * the rules that lack evidence (BR-2241), plus the migration records of a project's first close (BR-2245).
 * The same computation runs twice: before the close commit, on the change's branch, to write the records
 * (BR-2242), and at the landing on the tree that becomes main, to check them (BR-2242, BR-2244).
 */

/** A range of commits one landing of the change brought: `base..head`. */
export interface Range {
  readonly base: string;
  readonly head: string;
}

export interface PlanInput {
  /** The ledger of test reports (BR-2337): what the changed test files held, by their blob hash at `head`. */
  readonly db: CoordDb;
  /** Checkout at `head`: the worktree before the close commit, or the landing tree. */
  readonly root: string;
  readonly head: string;
  readonly corpus: Corpus;
  readonly config: Config;
  readonly change: Change;
  /** Every landing of this change: earlier ones from the event table and the current one. */
  readonly ranges: readonly Range[];
  /** Whether main holds any pass record of a done change; when not, this close migrates (BR-2245). */
  readonly mainHasPasses: boolean;
  /** Rules evaluated even when another done change already has a record of their hash: the ones the close commit recorded. */
  readonly recorded?: ReadonlySet<string>;
}

export interface Missing {
  readonly id: string;
  readonly untested: boolean;
}

export interface Plan {
  readonly records: Readonly<Record<string, PassRecord>>;
  readonly missing: readonly Missing[];
}

/** Pass records of every done change except `except`: rule id → [change id, record], highest change number first. */
export function recordsOf(corpus: Corpus, except?: string): Map<string, { change: string; record: PassRecord }[]> {
  const out = new Map<string, { change: string; record: PassRecord }[]>();
  const done = corpus.docs.filter((d): d is Change => d.kind === "change" && d.status === "done" && d.id !== except);
  done.sort((a, b) => number(b.id) - number(a.id));
  for (const c of done) for (const [id, record] of Object.entries(c.passes)) out.set(id, [...(out.get(id) ?? []), { change: c.id, record }]);
  return out;
}

const number = (id: string) => Number(id.split("-")[1]);

export function plan(input: PlanInput): Plan {
  const { corpus, change } = input;
  const others = recordsOf(corpus, change.id);
  const rules = new Map(corpus.docs.filter((d): d is Rule => d.kind === "rule").map((r) => [r.id, r]));
  const { line: touched, file: touchedInFile, comment: commented } = touchedRules({ ...input, types: corpus.types });
  const executed = executedRules(input);
  const records: Record<string, PassRecord> = {};
  const missing: Missing[] = [];
  for (const id of executed) {
    const rule = rules.get(id);
    if (!rule || rule.status !== "active") continue;
    const hash = behaviourHash(rule.body);
    if (!input.recorded?.has(id) && (others.get(id) ?? []).some((o) => o.record.hash === hash)) continue;
    if (touched.has(id)) records[id] = { hash, method: "test", wording: false };
    else if (touchedInFile.has(id)) records[id] = { hash, method: "test-file", wording: false };
    // reason: a rule-named test changed only in comments or blank lines still counts, recorded apart so no one reads it as new behaviour evidence (BR-2241, #250)
    else if (commented.has(id)) records[id] = { hash, method: "test-comment", wording: false };
    else if (rule.untested !== undefined && hasAcceptanceLine(change.body, id)) records[id] = { hash, method: "acceptance", wording: false };
    else {
      const before = passedVersion(input.root, input.head, rule, others);
      const now = behaviourParts(rule.body);
      if (before && before.parts.examples === now.examples && before.parts.statement !== now.statement) records[id] = { hash, method: before.record.method, wording: true };
      else missing.push({ id, untested: rule.untested !== undefined });
    }
  }
  if (!input.mainHasPasses) {
    const tested = testedRules(input.db, input.root, input.config, corpus);
    for (const rule of rules.values()) {
      // reason: a rule the change edits is executed by it, so it is never migrated as if no one had touched it (BR-2245, issue #104)
      if (rule.status !== "active" || executed.has(rule.id) || !tested.has(rule.id)) continue;
      records[rule.id] = { hash: behaviourHash(rule.body), method: "migration", wording: false };
    }
  }
  return { records: sorted(records), missing };
}

/**
 * BR-2241: the rules this execution covers, the change's `rules:` and every rule one of its landings changed the
 * behaviour hash of, compared by id between each range's base and head; a pure move keeps its hash and stays out.
 */
export function executedRules(input: Pick<PlanInput, "root" | "change" | "ranges" | "corpus">): Set<string> {
  const out = new Set(input.change.rules);
  const prefix = `${input.corpus.types.find((t) => t.name === "rule")!.prefix}-`;
  for (const r of input.ranges) {
    const diff = git(input.root, "-c", "core.quotePath=false", "diff", "--name-only", "--no-renames", r.base, r.head, "--", "canon/rules");
    if (!diff.ok) continue;
    const ids = new Set(diff.value.split("\n").map((p) => p.split("/").pop()?.replace(/\.md$/, "") ?? "").filter((id) => id.startsWith(prefix)));
    if (ids.size === 0) continue;
    const before = rulesAt(input.root, r.base, ids);
    const after = rulesAt(input.root, r.head, ids);
    for (const id of ids) if (before.get(id)?.hash !== after.get(id)?.hash) out.add(id);
  }
  return out;
}

/** Status and behaviour hash of the rules `ids` in the tree at `ref`, by id, wherever under canon/rules their files are. */
export function rulesAt(root: string, ref: string, ids: ReadonlySet<string>): Map<string, { status: string; hash: string }> {
  const out = new Map<string, { status: string; hash: string }>();
  const files = git(root, "-c", "core.quotePath=false", "ls-tree", "-r", "--name-only", ref, "--", "canon/rules");
  if (!files.ok) return out;
  for (const path of files.value.split("\n")) {
    const id = path.split("/").pop()?.replace(/\.md$/, "");
    if (!id || !ids.has(id)) continue;
    const text = git(root, "show", `${ref}:${path}`);
    const parsed = text.ok ? parseDocFile(text.value, path) : undefined;
    if (!parsed?.ok) continue;
    out.set(id, { status: String(parsed.value.meta["status"] ?? "active"), hash: behaviourHash(parsed.value.body) });
  }
  return out;
}

function sorted(records: Record<string, PassRecord>): Record<string, PassRecord> {
  return Object.fromEntries(Object.entries(records).sort(([a], [b]) => a.split("-")[0]!.localeCompare(b.split("-")[0]!) || number(a) - number(b)));
}

/** The acceptance section of a change (BR-2241). */
export const ACCEPTANCE_SECTION = "## 验收";

/** BR-2241: a line `- BR-n：<how it was checked> → <what was seen>` under `## 验收`, both sides filled. */
export function hasAcceptanceLine(body: string, id: string): boolean {
  const text = section(body, ACCEPTANCE_SECTION) ?? "";
  return text.split("\n").some((l) => {
    const m = /^\s*[-*+]\s+([A-Z][A-Z0-9]*-\d+)\s*[：:]\s*(.*?)\s*→\s*(.*?)\s*$/.exec(l);
    return m !== null && m[1] === id && m[2] !== "" && m[3] !== "";
  });
}


/** Whether a repository path is a test file by the config (BR-2005's files), judged by name so an earlier landing's files count too. */
function isTestPath(config: Pick<Config, "tests">, path: string): boolean {
  if (path.split("/").includes("node_modules")) return false;
  return (config.tests ?? []).some((g) => new Bun.Glob(g).match(path));
}

/**
 * BR-2241: the rules a running test names that one of the change's landings added, changed or removed a line in.
 * `line`: every testcase of the file's report at `head` has a `line`, and a changed line falls to the nearest testcase
 * starting at or before it (a deletion, to the line after the deletion point); `file`: some testcase has no `line`, so the
 * file being changed is all the evidence there is (method `test-file`).
 */
export function touchedRules(input: Pick<PlanInput, "db" | "root" | "ranges"> & { config: Pick<Config, "tests">; types: Corpus["types"] }): { line: Set<string>; file: Set<string>; comment: Set<string> } {
  const line = new Set<string>();
  const file = new Set<string>();
  const comment = new Set<string>();
  const types = input.types;
  const prefix = `${types.find((t) => t.name === "rule")!.prefix}-`;
  const ids = (c: TestCase) => [...idsIn(types, caseNames(c))].filter((id) => id.startsWith(prefix));
  for (const r of input.ranges) {
    const diff = git(input.root, "-c", "core.quotePath=false", "diff", "-U0", "--no-color", "--no-ext-diff", r.base, r.head);
    if (!diff.ok) continue;
    for (const [path, hunks] of newSideHunks(diff.value)) {
      if (!isTestPath(input.config, path) || hunks.length === 0) continue;
      // reason: the report is keyed by the file's content at `head`, the tree that becomes main (BR-2337, D-64)
      const blob = git(input.root, "rev-parse", `${r.head}:${path}`);
      const row = blob.ok ? reportFor(input.db, path, blob.value) : undefined;
      if (!row) continue;
      const lined = row.cases.every((c) => c.line !== undefined);
      if (!lined) {
        for (const c of row.cases) if (c.runs) for (const id of ids(c)) file.add(id);
        continue;
      }
      const ordered = [...row.cases].sort((a, b) => a.line! - b.line!);
      for (const { from, count, text } of hunks) {
        const only = commentOnly(path, text);
        // reason: a deletion (`+c,0`) falls after line c, so it belongs to the testcase that holds line c + 1 (BR-2241)
        const first = count > 0 ? from : from + 1;
        for (let l = first; l < first + Math.max(count, 1); l++) {
          let owner: TestCase | undefined;
          for (const c of ordered) if (c.line! <= l) owner = c;
          if (owner?.runs) for (const id of ids(owner)) (only ? comment : line).add(id);
        }
      }
    }
  }
  for (const id of line) file.delete(id);
  for (const id of [...line, ...file]) comment.delete(id);
  return { line, file, comment };
}

/** Per file of a `-U0` diff, the new-side hunks as [first line, line count]; a deleted file has none. */
export function newSideLines(diff: string): Map<string, [number, number][]> {
  return new Map([...newSideHunks(diff)].map(([path, hunks]) => [path, hunks.map((h): [number, number] => [h.from, h.count])]));
}

/** A new-side hunk of a `-U0` diff: its first line, line count, and its text: the added lines, or the removed ones when it only deletes. */
export interface Hunk {
  readonly from: number;
  readonly count: number;
  readonly text: readonly string[];
}

/** Per file of a `-U0` diff, its new-side hunks with their text; a deleted file has none. */
export function newSideHunks(diff: string): Map<string, Hunk[]> {
  const out = new Map<string, { from: number; count: number; added: string[]; removed: string[] }[]>();
  let current: string | undefined;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      const p = line.slice(4);
      current = p === "/dev/null" ? undefined : p.replace(/^b\//, "");
      if (current !== undefined && !out.has(current)) out.set(current, []);
      continue;
    }
    if (line.startsWith("--- ")) continue;
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m && current !== undefined) {
      out.get(current)!.push({ from: Number(m[1]), count: m[2] === undefined ? 1 : Number(m[2]), added: [], removed: [] });
      continue;
    }
    const last = current === undefined ? undefined : out.get(current)!.at(-1);
    if (!last) continue;
    if (line.startsWith("+")) last.added.push(line.slice(1));
    else if (line.startsWith("-")) last.removed.push(line.slice(1));
  }
  return new Map([...out].map(([path, hs]) => [path, hs.map((h) => ({ from: h.from, count: h.count, text: h.count > 0 ? h.added : h.removed }))]));
}

/** The line-comment marker of a test file, by its extension (BR-2241, #250); undefined for an extension not listed. */
const COMMENT: Readonly<Record<string, string>> = Object.fromEntries([
  ...["py", "gd", "rb", "sh"].map((e) => [e, "#"]),
  ...["ts", "tsx", "js", "jsx", "mjs", "cjs", "go", "rs", "swift", "kt", "java", "c", "cc", "cpp", "cs"].map((e) => [e, "//"]),
  ...["lua", "sql"].map((e) => [e, "--"]),
]);

/**
 * Whether every line of a hunk is blank or a line comment of its file's language (BR-2241, #250). An extension not listed
 * has no comment marker, so only blank lines count; a block comment's inner lines are not recognised and count as code.
 */
export function commentOnly(path: string, text: readonly string[]): boolean {
  const marker = COMMENT[path.slice(path.lastIndexOf(".") + 1).toLowerCase()];
  return text.every((l) => { const t = l.trim(); return t === "" || (marker !== undefined && t.startsWith(marker)); });
}

/** Rules a running testcase names in the tree at `root`, from the ledger (BR-2005's reading), for migration (BR-2245). */
export function testedRules(db: CoordDb, root: string, config: Config, corpus: Corpus): Set<string> {
  const out = new Set<string>();
  const found = testFilesFor(root, config);
  const files = found.ok ? found.value : [];
  const blobs = blobsOf(root, files);
  for (const file of files) {
    const blob = blobs.get(file);
    const row: LedgerRow | undefined = (blob === undefined ? undefined : reportFor(db, file, blob)) ?? lastReport(db, file);
    for (const c of row?.cases ?? []) if (c.runs) for (const id of idsIn(corpus.types, caseNames(c))) out.add(id);
  }
  return out;
}

/**
 * BR-2243: the newest earlier version of the rule's file (following moves) whose behaviour hash some other done change
 * recorded, with that record; undefined when there is none.
 */
export function passedVersion(root: string, head: string, rule: Rule, others: Map<string, { change: string; record: PassRecord }[]>): { parts: { statement: string; examples: string }; record: PassRecord; body: string } | undefined {
  const known = others.get(rule.id) ?? [];
  if (known.length === 0) return undefined;
  const log = git(root, "-c", "core.quotePath=false", "log", "--follow", "--format=%x00%H", "--name-only", head, "--", rule.path);
  if (!log.ok) return undefined;
  for (const block of log.value.split("\0").slice(1)) {
    const [sha, ...rest] = block.split("\n").filter((l) => l !== "");
    const path = rest[0];
    if (!sha || !path) continue;
    const text = git(root, "show", `${sha}:${path}`);
    if (!text.ok) continue;
    const parsed = parseDocFile(text.value, path);
    if (!parsed.ok) continue;
    const hash = behaviourHash(parsed.value.body);
    const hit = known.find((k) => k.record.hash === hash);
    if (hit) return { parts: behaviourParts(parsed.value.body), record: hit.record, body: parsed.value.body };
  }
  return undefined;
}

/** The ranges earlier landings of `change` brought, from their `land.ok` events (BR-2241); events without `base` are older than this record. */
export function earlierLandings(db: CoordDb, change: string): Range[] {
  const rows = db.db.query<{ detail: string }, [string]>("SELECT detail FROM events WHERE kind = 'land.ok' AND subject = ? ORDER BY id").all(change);
  const out: Range[] = [];
  for (const row of rows) {
    try {
      const d = JSON.parse(row.detail) as { base?: unknown; sha?: unknown };
      if (typeof d.base === "string" && typeof d.sha === "string") out.push({ base: d.base, head: d.sha });
    } catch {
      // reason: a detail that does not parse names no range; it cannot have come from a landing that recorded one
    }
  }
  return out;
}

/** Whether any done change in the tree at `ref` holds a pass record (BR-2245). */
export function hasPassesAt(root: string, ref: string): boolean {
  const files = git(root, "grep", "-l", "-e", "^passes:", ref, "--", "canon/changes");
  if (!files.ok || files.value === "") return false;
  for (const entry of files.value.split("\n")) {
    const path = entry.slice(ref.length + 1);
    const text = git(root, "show", `${ref}:${path}`);
    if (!text.ok) continue;
    const parsed = parseDocFile(text.value, path);
    if (!parsed.ok) continue;
    const passes = parsed.value.meta["passes"];
    if (parsed.value.meta["status"] === "done" && passes && typeof passes === "object" && Object.keys(passes).length > 0) return true;
  }
  return false;
}
