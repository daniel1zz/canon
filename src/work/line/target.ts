import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../../kernel/git.ts";
import type { Config } from "../../invocation/config.ts";
import { parseDocFile } from "../../knowledge/documents/docfile.ts";
import { parse } from "yaml";
import type { Result } from "../../kernel/result.ts";
import { readLines, type Line } from "./config.ts";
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
