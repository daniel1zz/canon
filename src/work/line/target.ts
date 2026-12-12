import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../../kernel/git.ts";
import type { Config } from "../../invocation/config.ts";
import { parseDocFile } from "../../knowledge/documents/docfile.ts";
import { parse } from "yaml";
import type { Result } from "../../kernel/result.ts";
import { readLines, underDomain, type Line } from "./config.ts";
import { canonDoc, matchesPatterns } from "../land/lanes-config.ts";

/**
 * The `line` the change file of worktree `root` names, when `root` is on a change branch (`change/<id>`) whose change file
 * writes one; undefined otherwise. Read from the worktree, so a line written on the branch counts before it lands.
 */
export function lineOfWorktree(root: string): string | undefined {
  const line = changeMetaOfWorktree(root)?.["line"];
  return typeof line === "string" && line.trim() !== "" ? line.trim() : undefined;
}

/** The front matter of the change file of worktree `root` when it is on a change branch, undefined otherwise. */
export function changeMetaOfWorktree(root: string): Record<string, unknown> | undefined {
  const branch = git(root, "symbolic-ref", "--quiet", "--short", "HEAD");
  if (!branch.ok || !branch.value.startsWith("change/")) return undefined;
  const id = branch.value.slice("change/".length).match(/^[A-Z]+-\d+/)?.[0];
  if (id === undefined) return undefined;
  const dir = join(root, "canon/changes");
  if (!existsSync(dir)) return undefined;
  const file = readdirSync(dir).find((f) => f === `${id}.md` || f.startsWith(`${id}-`));
  if (file === undefined) return undefined;
  const doc = parseDocFile(readFileSync(join(dir, file), "utf8"), file);
  return doc.ok ? (doc.value.meta as Record<string, unknown>) : undefined;
}

/**
 * The configuration a command in worktree `root` works with (BR-2716, D-207): for a change on a declared line, the line's
 * branch takes main's place as the branch it starts from, rebases onto, is checked and floored against and moves, and
 * the line has no lanes (D-174 lanes are main's); otherwise `config` unchanged. `line` is the declaration used.
 */
export function onLine(config: Config, root: string): { readonly config: Config; readonly line?: Line; readonly mainline: string; readonly undeclared?: string } {
  const name = lineOfWorktree(root);
  if (name === undefined) return { config, mainline: config.main };
  const line = config.lines.find((l) => l.name === name);
  if (line === undefined) return { config, mainline: config.main, undeclared: name };
  return { config: { ...config, main: line.branch, lanes: [] }, line, mainline: config.main };
}

/** The lines `ref`'s canon/config.yaml declares (BR-2715), read from git in `root`: [] when the file or key is absent. */
export function linesAt(root: string, ref: string): Result<Line[]> {
  const text = git(root, "show", `${ref}:canon/config.yaml`);
  const raw = text.ok ? ((parse(text.value) ?? {}) as Record<string, unknown>) : {};
  return readLines(raw["lines"], { root, raw });
}

/**
 * The refusal for change `subject` on line `name` whose own changes `base..head` leave the line's paths (BR-2716, as
 * BR-2698 for kinds), or undefined when none does: canon's documents (canon/ except canon/config.yaml and canon/templates)
 * are never out of bounds. The declaration is the project main's (`mainline`), so a line cannot widen itself.
 */
export function lineRefusal(root: string, wt: string, mainline: string, subject: string, name: string, base: string, head: string): string | undefined | { error: string } {
  const lines = linesAt(root, mainline);
  if (!lines.ok) return { error: `canon/config.yaml on ${mainline}: ${lines.error.message}` };
  const line = lines.value.find((l) => l.name === name);
  if (line === undefined) return `${subject} is on line ${name}, which ${mainline}'s canon/config.yaml does not declare under \`lines\` (declared: ${lines.value.length === 0 ? "none" : lines.value.map((l) => l.name).join(", ")}) (BR-2716); declare it on ${mainline} first`;
  const diff = git(wt, "-c", "core.quotePath=false", "diff", "--name-only", "--no-renames", base, head);
  if (!diff.ok) return { error: `cannot list the paths ${subject} changes to check its line ${name}: ${diff.error.message}` };
  const out = [...new Set(diff.value.split("\n").filter((p) => p !== "" && !canonDoc(p) && !matchesPatterns(p, line.paths)))].sort();
  if (out.length === 0) return undefined;
  return [`${subject} lands on line ${name} (paths: ${line.paths.join(", ")}), but it changes ${out.length} path(s) outside them (BR-2716); move that work to a change on ${mainline}, which reaches the line when main is synced into it:`, ...out.map((p) => `  ${p}`)].join("\n");
}

/**
 * The document `id` as a declared line's branch has it, for a view from main or another line (BR-2717, D-207): the first
 * line (in declaration order) whose branch has a file of that id under canon/, with its path and text; undefined when
 * none has. A line whose branch is `current` (the branch this worktree treats as main) is not looked at again.
 */
export function docOnLines(root: string, mainline: string, current: string, id: string): Result<{ readonly line: Line; readonly path: string; readonly text: string } | undefined> {
  const lines = linesAt(root, mainline);
  if (!lines.ok) return lines;
  const upper = id.toUpperCase();
  const file = new RegExp(`(?:^|/)${upper.replace(/[^A-Z0-9-]/g, "")}(?:-[a-z0-9-]+)?\\.md$`);
  for (const line of lines.value) {
    if (line.branch === current) continue;
    const ref = `refs/heads/${line.branch}`;
    if (!git(root, "rev-parse", "--verify", "-q", `${ref}^{commit}`).ok) continue;
    const files = git(root, "-c", "core.quotePath=false", "ls-tree", "-r", "--name-only", ref, "--", "canon/");
    if (!files.ok) return files;
    const path = files.value.split("\n").find((p) => file.test(p));
    if (path === undefined) continue;
    const text = git(root, "show", `${ref}:${path}`);
    if (!text.ok) return text;
    return { ok: true, value: { line, path, text: text.value } };
  }
  return { ok: true, value: undefined };
}

/** The `line` a decision's text writes in its front matter, undefined when none or the text does not parse. */
function decisionLine(text: string, file: string): string | undefined {
  const doc = parseDocFile(text, file);
  const line = doc.ok ? (doc.value.meta as Record<string, unknown>)["line"] : undefined;
  return typeof line === "string" && line.trim() !== "" ? line.trim() : undefined;
}

/**
 * The refusal for `subject`, a change on line `name` or (undefined) one landing on main, whose own changes `base..head`
 * touch documents another target owns (BR-2722), or undefined when none does: the files under a rule domain a line's
 * `domains` declares change only on that line, and a decision changes only on the line its `line:` names before and after
 * (a new one on a line must name it). The declaration is the project main's (`mainline`), as for paths (BR-2716).
 */
export function ownedDocsRefusal(root: string, wt: string, mainline: string, subject: string, name: string | undefined, base: string, head: string): string | undefined | { error: string } {
  const lines = linesAt(root, mainline);
  if (!lines.ok) return { error: `canon/config.yaml on ${mainline}: ${lines.error.message}` };
  if (lines.value.length === 0) return undefined;
  const line = name === undefined ? undefined : lines.value.find((l) => l.name === name);
  // reason: a change on an undeclared line is refused by lineRefusal, which says how to declare it (BR-2716)
  if (name !== undefined && line === undefined) return undefined;
  const diff = git(wt, "-c", "core.quotePath=false", "diff", "--name-status", "--no-renames", base, head, "--", "canon/rules/", "canon/decisions/");
  if (!diff.ok) return { error: `cannot list the documents ${subject} changes to check who owns them: ${diff.error.message}` };
  const out: string[] = [];
  for (const row of diff.value.split("\n").filter((r) => r !== "")) {
    const [status, path] = row.split("\t") as [string, string];
    if (path.startsWith("canon/rules/")) {
      const domain = path.slice("canon/rules/".length).split("/").slice(0, -1).join("/");
      const owner = lines.value.find((l) => l.domains.some((d) => underDomain(domain, d)));
      if (owner?.name === name) continue;
      out.push(`  ${path} (domain ${domain === "" ? "(top)" : domain}: ${owner ? `line ${owner.name}'s` : `${mainline}'s`})`);
    } else if (path.startsWith("canon/decisions/") && path.endsWith(".md")) {
      const read = (ref: string) => {
        const t = git(wt, "show", `${ref}:${path}`);
        return t.ok ? decisionLine(t.value, path) : undefined;
      };
      const before = status.startsWith("A") ? undefined : read(base);
      const after = status.startsWith("D") ? undefined : read(head);
      const mine = (v: string | undefined) => v === name;
      const fine = name === undefined ? before === undefined && after === undefined : status.startsWith("A") ? mine(after) : status.startsWith("D") ? mine(before) : mine(before) && mine(after);
      if (fine) continue;
      const says = (v: string | undefined) => (v === undefined ? "no line:" : `line: ${v}`);
      out.push(`  ${path} (${status.startsWith("A") ? `new, ${says(after)}` : status.startsWith("D") ? `deleted, had ${says(before)}` : `${says(before)} → ${says(after)}`})`);
    }
  }
  if (out.length === 0) return undefined;
  const lead =
    name === undefined
      ? `${subject} lands on ${mainline}, but it changes ${out.length} document(s) a line owns (BR-2722); change them in a change on that line (canon work start --line <name>):`
      : `${subject} lands on line ${name}, but it changes ${out.length} document(s) the line does not own (BR-2722): a rule outside its domains (${line!.domains.length === 0 ? "it owns none" : line!.domains.join(", ")}) or a decision without line: ${name} changes on ${mainline} or the line that owns it, and reaches this line when main is synced into it; a decision new on this line writes line: ${name} itself:`;
  return [lead, ...out].join("\n");
}
