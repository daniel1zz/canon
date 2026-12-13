import { err, ok, type Result } from "../../kernel/result.ts";
import { git } from "../../kernel/git.ts";
import type { Workspace } from "../workspace.ts";
import { CANON_DIR } from "../../knowledge/documents/read.ts";
import { catBlobs } from "../../knowledge/links/start.ts";
import { parseDocFile } from "../../knowledge/documents/docfile.ts";

/**
 * `canon issues` (BR-2168, BR-2169, BR-2170): the project's open GitHub issues, each with the commits on main
 * that name it as fixed, so a fixed issue left open is seen. Read only: canon never closes an issue itself.
 */

export interface Issue {
  readonly number: number;
  readonly title: string;
  readonly url: string;
}

export interface FixCommit {
  readonly sha: string;
  readonly subject: string;
}

export interface IssueStatus extends Issue {
  /** Commits on main naming this issue as fixed, newest first; empty when none does. */
  readonly fixedBy: readonly FixCommit[];
}

/** GitHub's closing keywords followed by an issue reference: "fixes #28", "Closes: #3". */
const KEYWORD = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?\s+#(\d+)\b/gi;
/** A parenthesised group, ASCII or full-width, as in "(C-117, #34)". */
const GROUP = /[(（]([^()（）]*)[)）]/g;

/**
 * Issue numbers a commit message names as fixed (BR-2169): after a closing keyword, or inside a parenthesised
 * group that also names a change ("(C-117, #34)") whose `issues` list on main holds that number. The commit that
 * opens a change only says which issue it is about, so it names nothing as fixed.
 */
export function fixedIn(message: string, changePrefix: string, issuesOf: (change: string) => readonly number[] | undefined): number[] {
  if (/^canon: open /.test(message)) return [];
  const out = new Set<number>();
  for (const m of message.matchAll(KEYWORD)) out.add(Number(m[1]));
  const change = new RegExp(`\\b${changePrefix}-\\d+\\b`, "g");
  for (const g of message.matchAll(GROUP)) {
    // reason: a review finding is written #n too, in the same number range; only the change's own issues list tells a GitHub issue apart (BR-2169, #400)
    const listed = new Set([...g[1]!.matchAll(change)].flatMap((c) => issuesOf(c[0]) ?? []));
    for (const n of g[1]!.matchAll(/#(\d+)\b/g)) if (listed.has(Number(n[1]))) out.add(Number(n[1]));
  }
  return [...out].sort((a, b) => a - b);
}

/** Each change on main with the GitHub issues its front matter lists under `issues` (BR-2561); changes listing none are absent. */
function changeIssues(ws: Workspace): Result<Map<string, readonly number[]>> {
  const type = ws.config.types.find((t) => t.name === "change")!;
  const dir = `${CANON_DIR}/${type.dir}`;
  const listed = git(ws.primary, "-c", "core.quotePath=false", "ls-tree", "--full-tree", ws.config.main, "--", `${dir}/`);
  if (!listed.ok) return listed;
  const file = new RegExp(`^${dir}/(${type.prefix}-\\d+)\\.md$`);
  const files: { id: string; blob: string }[] = [];
  for (const line of listed.value.split("\n")) {
    const tab = line.indexOf("\t");
    const id = tab < 0 ? undefined : file.exec(line.slice(tab + 1))?.[1];
    if (id) files.push({ id, blob: line.slice(0, tab).split(" ")[2]! });
  }
  const texts = catBlobs(ws.primary, files.map((f) => f.blob));
  if (!texts.ok) return texts;
  const out = new Map<string, readonly number[]>();
  for (const f of files) {
    const text = texts.value.get(f.blob)!;
    // reason: parsing the YAML of every change file costs most of the read; only one that has the key is parsed
    if (!/^issues:/m.test(text)) continue;
    const doc = parseDocFile(text, `${dir}/${f.id}.md`);
    const issues = doc.ok ? doc.value.meta["issues"] : undefined;
    if (Array.isArray(issues)) out.set(f.id, issues.filter((n): n is number => Number.isInteger(n)));
  }
  return ok(out);
}

/** Runs gh; a missing gh or a failed call is an environment error with a message that says what to do (BR-2170). */
function gh(cwd: string, ...args: string[]): Result<string> {
  let r: ReturnType<typeof Bun.spawnSync>;
  try {
    r = Bun.spawnSync(["gh", ...args], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  } catch {
    return err("io", "gh (the GitHub CLI) is not installed or not on PATH; install it from https://cli.github.com and run gh auth login");
  }
  if (r.exitCode !== 0) return err("io", (r.stderr?.toString() || r.stdout?.toString() || "").trim());
  return ok(r.stdout?.toString() ?? "");
}

/**
 * Whether issue `n` exists, open or closed, in the repository gh resolves from `cwd` (BR-2693). Not found only when gh
 * answers that it cannot resolve the number; a missing gh or any other failure is an environment error with gh's message.
 */
export function issueExists(cwd: string, n: number): Result<void> {
  const r = gh(cwd, "issue", "view", String(n), "--json", "number");
  if (r.ok) return ok(undefined);
  if (r.error.message.startsWith("gh (the GitHub CLI)")) return r;
  if (/could not resolve to an issue/i.test(r.error.message)) return err("not_found", `#${n} is not an issue gh can find: ${r.error.message}`);
  return err("io", `gh issue view ${n} failed: ${r.error.message}`);
}

/** The most open issues `gh issue list` is asked for; reading exactly this many means more may be open (BR-2225). */
export const ISSUE_LIMIT = 1000;

/** Said whenever exactly ISSUE_LIMIT issues were read, so the issues past the limit are not dropped silently (BR-2225). */
export const LIMIT_NOTE = "the most canon reads; more may be open and are not listed";

/** The open issues of the repository `gh` resolves from this checkout. */
export function openIssues(cwd: string): Result<Issue[]> {
  const list = gh(cwd, "issue", "list", "--state", "open", "--limit", String(ISSUE_LIMIT), "--json", "number,title,url");
  if (!list.ok) {
    if (list.error.message.startsWith("gh (the GitHub CLI)")) return list;
    const auth = gh(cwd, "auth", "status");
    if (!auth.ok && !auth.error.message.startsWith("gh (the GitHub CLI)")) return err("io", `gh is not authenticated: run gh auth login (${auth.error.message.split("\n")[0]})`);
    return err("io", `gh issue list failed: ${list.error.message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(list.value);
  } catch {
    return err("io", `gh issue list printed something that is not JSON: ${list.value.slice(0, 200)}`);
  }
  if (!Array.isArray(parsed)) return err("io", "gh issue list did not print a list");
  return ok(parsed.map((i: { number: number; title: string; url: string }) => ({ number: i.number, title: i.title, url: i.url })).sort((a, b) => b.number - a.number));
}

/** Every commit on main with the issues it names as fixed. */
function fixCommits(ws: Workspace): Result<Map<number, FixCommit[]>> {
  const log = git(ws.primary, "log", ws.config.main, "--format=%H%x1f%s%x1f%b%x1e");
  if (!log.ok) return log;
  const prefix = ws.config.types.find((t) => t.name === "change")!.prefix;
  const issues = changeIssues(ws);
  if (!issues.ok) return issues;
  const out = new Map<number, FixCommit[]>();
  for (const rec of log.value.split("\x1e")) {
    const [sha, subject, body] = rec.trim().split("\x1f");
    if (!sha || subject === undefined) continue;
    for (const n of fixedIn(`${subject}\n${body ?? ""}`, prefix, (c) => issues.value.get(c))) {
      const list = out.get(n) ?? [];
      list.push({ sha, subject });
      out.set(n, list);
    }
  }
  return ok(out);
}

export function issueStatus(ws: Workspace): Result<IssueStatus[]> {
  const issues = openIssues(ws.primary);
  if (!issues.ok) return issues;
  const fixes = fixCommits(ws);
  if (!fixes.ok) return fixes;
  return ok(issues.value.map((i) => ({ ...i, fixedBy: fixes.value.get(i.number) ?? [] })));
}

export function renderIssues(list: readonly IssueStatus[], main: string): string[] {
  const out: string[] = [];
  for (const i of list) {
    out.push(`#${i.number}  ${i.title}`);
    if (i.fixedBy.length === 0) out.push(`    open: no commit on ${main} names it as fixed`);
    else for (const c of i.fixedBy) out.push(`    named as fixed on ${main} by ${c.sha.slice(0, 9)} ${c.subject}`);
  }
  const fixed = list.filter((i) => i.fixedBy.length > 0);
  out.push(`${list.length} open issue(s)${list.length >= ISSUE_LIMIT ? ` (${LIMIT_NOTE})` : ""}; ${fixed.length} named as fixed by a commit on ${main}${fixed.length ? `: ${fixed.map((i) => `#${i.number}`).join(", ")}` : ""}`);
  if (fixed.length) out.push("canon does not close issues: check each fix against the issue, then gh issue close <n> --comment \"<commit>\"");
  return out;
}
