import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { git } from "../../kernel/git.ts";
import { err, ok, type Result } from "../../kernel/result.ts";
import { REL_DIR } from "../../invocation/key.ts";
import { DUPLICATE_CRITERIA, RETIRED_CRITERIA, RULE_CRITERIA } from "./review.ts";

/**
 * A project's own review criteria (D-180): `review_criteria` in canon/config.yaml names a file in the repository whose every
 * `## <key>` section is one criterion, offered to the rule review and the duplicate review as `project:<key>`.
 */
export const CRITERIA_KEY = "review_criteria";
/** How a criterion is named in the prompts and in the answers. */
export const PROJECT_PREFIX = "project:";
/** A line that makes a criterion's findings notes, never blocking. */
export const ADVICE_ONLY = "只给建议";
const KEY = /^[a-z0-9-]+$/;

export interface ProjectCriterion {
  /** The section's key; the criterion is named `project:<key>`. */
  readonly key: string;
  /** The section's text, without the ADVICE_ONLY line. */
  readonly text: string;
  /** True when the section has an ADVICE_ONLY line: its findings are notes. */
  readonly advisory: boolean;
}

export const projectName = (c: ProjectCriterion): string => `${PROJECT_PREFIX}${c.key}`;

/** The value of `review_criteria`: undefined when unset (absent, null or empty), else a repo-relative path (D-180). */
export function criteriaPath(v: unknown): Result<string | undefined> {
  if (v === undefined || v === null || v === "") return ok(undefined);
  if (typeof v !== "string" || !REL_DIR.test(v)) return err("invalid", `\`${CRITERIA_KEY}\` must be a file path relative to the repository root, such as docs/review-criteria.md`);
  return ok(v);
}

/** The criteria a file's text declares; a configuration error names the key, the file and the section (D-180). */
export function parseCriteria(path: string, text: string): Result<ProjectCriterion[]> {
  const where = `\`${CRITERIA_KEY}\`: ${path}`;
  const builtIn: readonly string[] = [...RULE_CRITERIA, ...DUPLICATE_CRITERIA, ...RETIRED_CRITERIA, "note"];
  const sections: { key: string; lines: string[] }[] = [];
  for (const line of text.split("\n")) {
    const h = /^##\s+(.*?)\s*$/.exec(line);
    if (h) sections.push({ key: h[1]!, lines: [] });
    else sections.at(-1)?.lines.push(line);
  }
  if (sections.length === 0) return err("invalid", `${where} has no \`## <key>\` section; each criterion is one \`## <key>\` section with its text below`);
  const out: ProjectCriterion[] = [];
  for (const s of sections) {
    if (!KEY.test(s.key)) return err("invalid", `${where}: \`## ${s.key}\`: \`${s.key}\` is not a criterion key: use lower-case letters, digits and -`);
    if (builtIn.includes(s.key)) return err("invalid", `${where}: \`## ${s.key}\`: \`${s.key}\` is the name of a built-in criterion; give it another key`);
    if (out.some((c) => c.key === s.key)) return err("invalid", `${where}: the key \`${s.key}\` is written twice (\`## ${s.key}\`); each key names one criterion`);
    const advisory = s.lines.some((l) => l.trim() === ADVICE_ONLY);
    const body = s.lines.filter((l) => l.trim() !== ADVICE_ONLY).join("\n").trim();
    if (body === "") return err("invalid", `${where}: the key \`${s.key}\` has no text; write what the criterion asks below its heading \`## ${s.key}\``);
    out.push({ key: s.key, text: body, advisory });
  }
  return ok(out);
}

/** The criteria the file at `path` in the checkout at `root` declares (canon/config.yaml read, BR-2045). */
export function criteriaInTree(root: string, path: string): Result<ProjectCriterion[]> {
  const full = join(root, path);
  if (!existsSync(full)) return err("invalid", `\`${CRITERIA_KEY}\`: ${path} does not exist`);
  return parseCriteria(path, readFileSync(full, "utf8"));
}

/**
 * The criteria canon/config.yaml at `rev` (main) names, read from the file as committed at `rev`, never from the change's tree,
 * so a change cannot loosen its own review (D-180, as D-164 reads policies.checks). Empty when `rev` sets no `review_criteria`
 * or has no canon/config.yaml (BR-2074 reads the other review settings the same way).
 */
export function criteriaOn(wt: string, rev: string): Result<readonly ProjectCriterion[]> {
  const config = git(wt, "show", `${rev}:canon/config.yaml`);
  let raw: unknown = undefined;
  if (config.ok) {
    try {
      raw = parse(config.value) as unknown;
    } catch (e) {
      return err("invalid", `not valid YAML: ${(e as Error).message}`);
    }
  }
  const value = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>)[CRITERIA_KEY] : undefined;
  const path = criteriaPath(value);
  if (!path.ok) return path;
  if (path.value === undefined) return ok([]);
  const listed = git(wt, "ls-tree", "--name-only", rev, "--", path.value);
  if (!listed.ok) return err("io", listed.error.message);
  if (listed.value.trim() !== path.value) return err("invalid", `\`${CRITERIA_KEY}\`: ${path.value} does not exist at ${rev.slice(0, 9)}`);
  const text = git(wt, "show", `${rev}:${path.value}`);
  if (!text.ok) return err("io", text.error.message);
  return parseCriteria(path.value, text.value);
}
