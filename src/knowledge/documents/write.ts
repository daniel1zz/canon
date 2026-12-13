import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import { git, listWorktreesKeepingState } from "../../kernel/git.ts";
import type { CoordDb } from "../../work/db.ts";
import { err, ok, type Result } from "../../kernel/result.ts";
import { parseDocFile, renderDocFile } from "./docfile.ts";
import { slugify, type Corpus, type Doc } from "./model.ts";
import { CANON_DIR } from "./read.ts";
import { domainReadme, templateFor } from "./templates.ts";
import { CONFIGURABLE_CHECKS, type CheckAction } from "../check/policy.ts";
import { RESERVED_FIELDS, typeNamed } from "./types.ts";
import { shapeText } from "./fields.ts";
import { statedProblem, valueOf } from "./stated.ts";
import { linkMeta, type ChangeLinks } from "../changes/links.ts";

/**
 * Creating documents is the only write canon performs on knowledge files: it allocates the id and lays
 * out the file. Editing a document's text is ordinary file editing by the agent; changing a status goes
 * through `setMeta` so the front matter stays valid.
 */
export interface NewDoc {
  /** Type name: rule, decision, change, note, or a type declared in config. */
  readonly kind: string;
  readonly title: string;
  readonly body?: string;
  /** rule only */
  readonly domain?: string;
  readonly untested?: string;
  /** decision only */
  readonly supersedes?: string;
  /** change only */
  readonly rules?: readonly string[];
  /** quality only: its aspect, judge and what it covers (BR-2553) */
  readonly quality?: { readonly aspect: string; readonly judge: string; readonly covers: readonly string[] };
  /** change only: its release or feature, issues and dependencies, written by the command that creates it (BR-2562) */
  readonly links?: ChangeLinks;
  /** Declared fields the creating command was given and checked (BR-2620): written into the front matter as they are. */
  readonly fields?: Readonly<Record<string, unknown>>;
  /** An id already allocated by the caller (work start allocates the change id before the worktree exists). */
  readonly id?: string;
}

/** The highest number of `prefix` in the corpus: its documents' ids and the numbers in its file names (BR-2002). */
export function highestNumber(corpus: Corpus, prefix: string): number {
  let max = corpus.numbers[prefix] ?? 0;
  for (const d of corpus.docs) {
    const [p, n] = d.id.split("-");
    if (p === prefix) max = Math.max(max, Number(n));
  }
  return max;
}

/**
 * The highest `prefix` number any document on a declared line's branch uses (BR-2717, D-207), 0 when there is none: a
 * line's documents are not in this checkout, and the allocation counter alone would hand their numbers out again if the
 * coordination database were lost. The lines are this checkout's canon/config.yaml `lines` (`branch`, else `line/<name>`).
 */
export function highestOnLines(root: string, prefix: string): number {
  let raw: unknown;
  try {
    raw = (parse(readFileSync(join(root, "canon/config.yaml"), "utf8")) as Record<string, unknown> | null)?.["lines"];
  } catch {
    return 0;
  }
  if (!Array.isArray(raw)) return 0;
  const id = new RegExp(`(?:^|/)${prefix}-(\\d+)(?:[-.]|$)`);
  let max = 0;
  for (const e of raw as Record<string, unknown>[]) {
    const branch = typeof e?.["branch"] === "string" ? e["branch"] : typeof e?.["name"] === "string" ? `line/${e["name"]}` : undefined;
    if (branch === undefined) continue;
    const files = git(root, "ls-tree", "-r", "--name-only", `refs/heads/${branch}`, "--", `${CANON_DIR}/`);
    if (!files.ok) continue;
    for (const f of files.value.split("\n")) {
      const m = f.match(id);
      if (m) max = Math.max(max, Number(m[1]));
    }
  }
  return max;
}

/**
 * The highest `prefix` number any open change uses outside this checkout (BR-2002, #384), 0 when there is none: in the
 * files of each `change/` branch's latest commit and in the working tree of each change worktree, by file name. A
 * number written by hand there has no allocation record, and the counter alone would hand it to another change.
 */
export function highestOnChanges(root: string, prefix: string): Result<number> {
  const id = new RegExp(`(?:^|/)${prefix}-(\\d+)(?:[-.]|$)`);
  let max = 0;
  const see = (name: string) => {
    const m = name.match(id);
    if (m) max = Math.max(max, Number(m[1]));
  };
  // reason: documents outside any git repository have no change branches or worktrees to read
  if (!git(root, "rev-parse", "--git-dir").ok) return ok(0);
  const branches = git(root, "for-each-ref", "--format=%(refname)", "refs/heads/change/");
  if (!branches.ok) return branches;
  for (const ref of branches.value === "" ? [] : branches.value.split("\n")) {
    const files = git(root, "ls-tree", "-r", "--name-only", ref, "--", `${CANON_DIR}/`);
    if (!files.ok) return files;
    for (const f of files.value.split("\n")) see(f);
  }
  const trees = listWorktreesKeepingState(root);
  if (!trees.ok) return trees;
  for (const tree of trees.value) {
    const dir = join(tree.path, CANON_DIR);
    let names: string[];
    try {
      names = readdirSync(dir, { recursive: true }) as string[];
    } catch {
      continue; // reason: a worktree removed by hand is still listed until git worktree prune; it holds no files
    }
    for (const n of names) see(n);
  }
  return ok(max);
}

/**
 * Creates a document of any type the corpus knows: allocates its id, lays out the file, writes the default
 * status, the declared extra fields (empty, to be filled: BR-2054) and the template body.
 */
export function createDoc(root: string, corpus: Corpus, db: CoordDb, actor: string, input: NewDoc, templates: Readonly<Record<string, string>> = {}, lessons: CheckAction = CONFIGURABLE_CHECKS.lessons): Result<Doc["path"]> {
  const title = input.title.trim();
  if (title === "") return err("invalid", "a title is required");
  const type = typeNamed(corpus.types, input.kind);
  if (!type) return err("not_found", `no document type ${input.kind}; declared types: ${corpus.types.map((t) => t.name).join(", ")}`);
  const prefix = type.prefix;
  // reason: the creating command checked these before allocating the id (BR-2620); a field it was not given is not written (BR-2054)
  const extra = { ...(input.fields ?? {}) };
  let path: string;
  let meta: Record<string, unknown>;
  if (type.name === "rule") {
    if (!input.domain) return err("invalid", "a rule needs a domain");
    if (!corpus.domains.some((d) => d.name === input.domain)) {
      return err("not_found", `domain ${input.domain} does not exist; create it with \`canon rule domain ${input.domain}\``);
    }
    const elsewhere = highestOnChanges(root, prefix);
    if (!elsewhere.ok) return elsewhere;
    const id = db.allocate(prefix, Math.max(highestNumber(corpus, prefix), highestOnLines(root, prefix), elsewhere.value), actor);
    path = join(CANON_DIR, type.dir, input.domain, `${id}.md`);
    meta = { id, title, status: type.defaultStatus, untested: input.untested, ...extra };
  } else {
    if (input.id !== undefined && !input.id.startsWith(`${prefix}-`)) return err("invalid", `${input.id} is not a ${type.name} id`);
    // reason: a given id allocates nothing, so the other changes are not read for it
    const elsewhere = input.id === undefined ? highestOnChanges(root, prefix) : ok(0);
    if (!elsewhere.ok) return elsewhere;
    const id = input.id ?? db.allocate(prefix, Math.max(highestNumber(corpus, prefix), highestOnLines(root, prefix), elsewhere.value), actor);
    const slug = slugify(title);
    path = join(CANON_DIR, type.dir, slug ? `${id}-${slug}.md` : `${id}.md`);
    meta =
      type.name === "decision"
        ? { id, title, status: type.defaultStatus, supersedes: input.supersedes, ...extra }
        : type.name === "change"
          ? { id, title, status: type.defaultStatus, rules: [...(input.rules ?? [])], ...(input.links ? linkMeta(input.links) : {}), ...extra }
          : type.name === "quality" && input.quality
            ? { id, title, status: type.defaultStatus, aspect: input.quality.aspect, judge: input.quality.judge, covers: [...input.quality.covers], ...extra }
            : { id, title, status: type.defaultStatus, ...extra };
  }
  const full = join(root, path);
  if (existsSync(full)) return err("conflict", `${path} already exists`);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, renderDocFile(meta, input.body ?? templateFor(type.name, templates, type.sections, lessons)));
  return ok(path);
}

/**
 * BR-2115: only a top-level domain of a project without `code_root` names its code (`--code`); a subdomain,
 * or any domain under a code root, is business only and its code is found by convention or through the
 * enclosing domain (D-15).
 */
export function createDomain(root: string, name: string, code: readonly string[], description: string, codeRoot: string | undefined): Result<string> {
  const segments = name.split("/");
  if (!segments.every((s) => /^[a-z0-9][a-z0-9-]*$/.test(s))) return err("invalid", "a domain name is lowercase letters, digits and dashes; a subdomain is <domain>/<name> (BR-2113)");
  if (code.length > 0 && segments.length > 1) return err("invalid", `a subdomain names no code (no --code): its code is found through ${segments[0]}`);
  if (code.length > 0 && codeRoot !== undefined) return err("invalid", `no --code with code_root: the domain's code is ${codeRoot}/${name}`);
  if (code.length === 0 && segments.length === 1 && codeRoot === undefined) return err("invalid", "a top-level domain must name at least one code directory (--code), unless canon/config.yaml sets code_root");
  const path = join(CANON_DIR, "rules", ...segments, "README.md");
  const full = join(root, path);
  if (existsSync(full)) return err("conflict", `domain ${name} already exists`);
  const parent = segments.slice(0, -1);
  if (parent.length > 0 && !existsSync(join(root, CANON_DIR, "rules", ...parent, "README.md"))) {
    return err("not_found", `domain ${parent.join("/")} does not exist; create it before its subdomain ${name}`);
  }
  mkdirSync(dirname(full), { recursive: true });
  const body = domainReadme(name, description);
  writeFileSync(full, code.length > 0 ? renderDocFile({ code: [...code] }, body) : body);
  return ok(codeRoot !== undefined ? `${path}\ncode: ${codeRoot}/${name} (create it; canon check reports a domain without its directory)` : path);
}

/**
 * Sets front-matter fields of an existing document, leaving the body untouched. With `expectStatus`, the file's
 * status is compared again right before writing: a status changed since the caller read it (a landing closing the
 * change meanwhile) is a conflict and nothing is written, so a check made on the old status cannot be overridden (BR-2041).
 */
export function setMeta(root: string, doc: Doc, patch: Record<string, unknown>, expectStatus?: string): Result<void> {
  const full = join(root, doc.path);
  const parsed = parseDocFile(readFileSync(full, "utf8"), doc.path);
  if (!parsed.ok) return parsed;
  const now = parsed.value.meta["status"];
  // reason: a file without `status` has its type's default, which is what the caller read
  if (expectStatus !== undefined && now !== undefined && now !== expectStatus) return err("conflict", `${doc.id} is now ${String(now)}, not ${expectStatus} as read; nothing written, run the command again`);
  writeFileSync(full, renderDocFile({ ...parsed.value.meta, ...patch }, parsed.value.body));
  return ok(undefined);
}

/** The command that writes each front-matter field canon owns, said when `canon doc set` is asked for one (BR-2621). */
const OWNED_BY: Readonly<Record<string, string>> = {
  status: "the type's own status command (canon decision accept, canon rule retire, canon change drop, canon work land --finish, canon doc status)",
  passes: "canon work land --finish",
  links: "canon links confirm",
  landed_in: "canon change close",
  shipped_at: "canon release ship",
  merged_into: "canon release drop --into",
  chore: "canon chore land",
  last_example: "canon rewrite",
  release: "canon change link", feature: "canon change link", issues: "canon change link", depends_on: "canon change link", done_by: "canon change link --done-by",
};

/**
 * BR-2621: sets one declared field of document `id` in the worktree at `root` to `value` (`undefined` removes an optional
 * one), checked against its type's declaration; nothing is written on any refusal or when the value is already that.
 */
export function setField(root: string, corpus: Corpus, id: string, field: string, value: string | null | undefined): Result<{ id: string; path: string; field: string; before?: unknown; after?: unknown; changed: boolean }> {
  const doc = corpus.docs.find((d) => d.id === id.toUpperCase());
  if (!doc) return err("not_found", `${id} is not a document here`);
  const typeName = doc.kind === "extra" ? doc.type : doc.kind;
  const type = typeNamed(corpus.types, typeName);
  if (!type) return err("not_found", `${doc.id}'s type ${typeName} is not declared`);
  const decl = type.fields.find((f) => f.name === field);
  if (!decl) {
    const owner = OWNED_BY[field];
    if (owner || RESERVED_FIELDS.has(field)) return err("invalid", `\`${field}\` is written by canon, not by canon doc set: use ${owner ?? "the command that manages it"}`);
    return err("invalid", `${type.name} declares no field \`${field}\`; its declared fields: ${type.fields.map((f) => f.name).join(", ") || "(none)"} (BR-2619)`);
  }
  if (value === null) return err("invalid", `give the value of \`${field}\` (${shapeText(decl)}), or --clear to remove an optional field`);
  if (value === undefined && decl.due === "create") return err("invalid", `\`${field}\` is stated when a ${type.name} is created (due: create), so it cannot be removed; set another value instead`);
  const after = value === undefined ? undefined : valueOf(decl, value);
  if (after !== undefined) {
    const problem = statedProblem(type, decl, after, { corpus, ...(doc.kind === "rule" ? { domain: doc.domain } : {}) });
    if (problem) return err("invalid", `${problem} (BR-2621)`);
  }
  const full = join(root, doc.path);
  const parsed = parseDocFile(readFileSync(full, "utf8"), doc.path);
  if (!parsed.ok) return parsed;
  const before = parsed.value.meta[field];
  if (JSON.stringify(before) === JSON.stringify(after)) return ok({ id: doc.id, path: doc.path, field, before, after, changed: false });
  const meta = { ...parsed.value.meta };
  if (after === undefined) delete meta[field];
  else meta[field] = after;
  writeFileSync(full, renderDocFile(meta, parsed.value.body));
  return ok({ id: doc.id, path: doc.path, field, before, after, changed: true });
}
