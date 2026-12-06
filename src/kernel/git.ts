import { Database } from "bun:sqlite";
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { spawnGit } from "./git-launch.ts";
import { locateFromFiles, REV_PARSE_ARGS, type RepoQuestion } from "./repo-location.ts";
import { type Cloner, cloneFile } from "./clonefile.ts";
import { err, ok, type Result } from "./result.ts";
import { cloneFromTemplate, type TemplateSpec } from "./worktree-template.ts";

/** Thin git wrapper. Every call is explicit about its cwd; output is trimmed stdout, failures carry stderr. */
export function git(cwd: string, ...args: string[]): Result<string> {
  return gitEnv(cwd, {}, ...args);
}

/** `git` with extra environment variables, e.g. GIT_INDEX_FILE for a scratch index. */
/**
 * True when `main` has no commit because the repository has no commit at all (a fresh `git init`): git then
 * answers "invalid reference" to everything that starts from main. A main that is merely misspelled in a
 * repository that has branches is not this case and keeps its own error (BR-2012).
 */
export function mainIsUnborn(cwd: string, main: string): boolean {
  if (git(cwd, "rev-parse", "--verify", "--quiet", `${main}^{commit}`).ok) return false;
  const branches = git(cwd, "for-each-ref", "--count=1", "refs/heads");
  return branches.ok && branches.value === "";
}

/** The next step when main has no commit: what `canon init` wrote must be committed first (BR-2012, BR-2032). */
export function firstCommitStep(main: string): string {
  return `commit what \`canon init\` wrote to ${main} first: git checkout ${main} && git add -A && git commit -m "canon init"`;
}

/** What git prints when a repository uses Git LFS and git-lfs is not on PATH: its filter, or the hooks `git lfs install` wrote. */
const LFS_MISSING = /git-lfs: command not found|'git-lfs' was not found on your path|git-lfs: not found/;

/** The line added to a git failure caused by a missing git-lfs, so the error names the tool and how to get it (BR-2650). */
export const LFS_HINT = "git-lfs is not installed, but this repository uses Git LFS (see .gitattributes): install it (macOS: brew install git-lfs; others: https://git-lfs.com), then run git lfs install";

export function gitEnv(cwd: string, env: Readonly<Record<string, string>>, ...args: string[]): Result<string> {
  const declared = checkoutEnvOf(cwd);
  if (!declared.ok) return declared;
  // reason: git commands canon runs in a worktree it made carry the project's declared `worktree.env` (BR-2702)
  const all = declared.value === undefined ? env : { ...declared.value, ...env };
  let r;
  try {
    r = spawnGit(args, { cwd, stdout: "pipe", stderr: "pipe", ...(Object.keys(all).length > 0 ? { env: { ...process.env, ...all } } : {}) });
  } catch (e) {
    const why = existsSync(cwd) ? (e instanceof Error ? e.message : String(e)) : `${cwd} does not exist`;
    return err("io", `git ${args.join(" ")}: ${why}`);
  }
  if (r.exitCode !== 0) {
    const out = (r.stderr.toString() || r.stdout.toString()).trim();
    return err("io", `git ${args.join(" ")}: ${out}${LFS_MISSING.test(out) ? `\n${LFS_HINT}` : ""}`);
  }
  return ok(r.stdout.toString().trim());
}

/** The file in a linked worktree's own git directory holding the `worktree.env` it was checked out with (BR-2702). */
const CHECKOUT_ENV_FILE = "canon-checkout-env.json";

/** The own git directory of the linked worktree whose root is `top`, from its `.git` file; undefined for anything else. */
function linkedGitDirOf(top: string): string | undefined {
  let text: string;
  try {
    text = readFileSync(join(top, ".git"), "utf8");
  } catch {
    // reason: no .git file at `top` (a primary checkout's .git is a directory, a subdirectory has none): nothing declared here
    return undefined;
  }
  const m = /^gitdir: (.+)$/m.exec(text);
  if (!m) return undefined;
  const gitdir = m[1]!.trim();
  return isAbsolute(gitdir) ? gitdir : join(top, gitdir);
}

/**
 * The environment the worktree whose root is `cwd` was checked out with, written by addDeclaredWorktree; undefined when
 * it has none (BR-2702). A file canon cannot read back is an error, never an empty environment.
 */
function checkoutEnvOf(cwd: string): Result<Readonly<Record<string, string>> | undefined> {
  const gitdir = linkedGitDirOf(cwd);
  if (gitdir === undefined) return ok(undefined);
  const file = join(gitdir, CHECKOUT_ENV_FILE);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return ok(undefined);
    return err("io", `cannot read ${file}: ${(e as Error).message}`);
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || Object.values(parsed).some((v) => typeof v !== "string")) throw new Error("not a mapping of strings");
    return ok(parsed as Record<string, string>);
  } catch (e) {
    return err("io", `cannot read ${file}: ${(e as Error).message}`);
  }
}

/**
 * What `git rev-parse` prints for a question about where the repository is (`--git-dir`, `--git-common-dir`,
 * `--path-format=absolute --git-common-dir`, `--show-toplevel`), read from the `.git` entry when the files settle it
 * and asked of git otherwise, so the text and the failure are git's either way (C-845). `run` is for tests counting git.
 */
export function repoLocation(cwd: string, q: RepoQuestion, run: typeof git = git): Result<string> {
  const known = locateFromFiles(cwd, q);
  return known !== undefined ? ok(known) : run(cwd, "rev-parse", ...REV_PARSE_ARGS[q]);
}

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/**
 * The commit `refs/heads/<branch>` names, read from the ref files without starting git (C-836): the loose ref, else its
 * line in packed-refs. Undefined whenever the files do not settle it (a symbolic ref, another ref store, GIT_DIR set), so
 * the caller asks git instead.
 */
export function readBranchTip(top: string, branch: string): string | undefined {
  if (process.env["GIT_DIR"] || process.env["GIT_COMMON_DIR"] || branch.startsWith("refs/") || branch.includes("..")) return undefined;
  const dir = locateFromFiles(top, "absolute-git-common-dir");
  if (dir === undefined) return undefined;
  const ref = `refs/heads/${branch}`;
  try {
    const loose = readFileSync(join(dir, ref), "utf8").trim();
    return SHA.test(loose) ? loose : undefined;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
  }
  try {
    for (const line of readFileSync(join(dir, "packed-refs"), "utf8").split("\n")) {
      const [sha, name] = line.split(" ");
      if (name === ref && sha !== undefined && SHA.test(sha)) return sha;
    }
  } catch {
    // reason: no packed-refs file; git decides below
  }
  return undefined;
}

/**
 * The root of the work tree `cwd` belongs to. Inside the git directory (`.git/canon/logs`, or a linked worktree's
 * `.git/worktrees/<name>`) git refuses `--show-toplevel`, so the root is found from the git directory instead: a linked
 * worktree's gitdir names its `.git` file, the common dir belongs to the primary checkout. Either way the answer is the
 * one `--show-toplevel` gives from inside that work tree (#281). A bare repository has no work tree and keeps git's error.
 */
export function toplevel(cwd: string): Result<string> {
  const top = repoLocation(cwd, "show-toplevel");
  if (top.ok) return top;
  const inside = git(cwd, "rev-parse", "--is-inside-git-dir");
  if (!inside.ok || inside.value !== "true") return top;
  const dir = git(cwd, "rev-parse", "--path-format=absolute", "--absolute-git-dir", "--git-common-dir");
  if (!dir.ok) return top;
  const [gitDir, common] = dir.value.split("\n");
  if (gitDir === undefined || common === undefined) return top;
  let root: string | undefined;
  if (gitDir !== common) {
    // reason: a linked worktree's gitdir holds the path of its `.git` file, whose directory is the worktree root
    try { root = dirname(readFileSync(join(gitDir, "gitdir"), "utf8").trim()); } catch { return top; }
  } else {
    // reason: the primary checkout's `.git` usually sits in its root; confirming that needs no worktree list, which an
    // unlocked reader can see fail while another process runs `git worktree add` (#358, D-33)
    const candidate = dirname(common);
    const back = existsSync(candidate) ? repoLocation(candidate, "absolute-git-common-dir") : undefined;
    if (back?.ok && back.value === common) root = candidate;
    else {
      const list = primaryWorktreeLocked(cwd);
      if (!list.ok) return top;
      const first = list.value.split("\n\n")[0]?.split("\n") ?? [];
      if (first.includes("bare")) return top;
      root = first.find((l) => l.startsWith("worktree "))?.slice(9);
    }
  }
  if (root === undefined || !existsSync(root)) return top;
  const resolved = repoLocation(root, "show-toplevel");
  return resolved.ok ? resolved : top;
}

/**
 * `git worktree list --porcelain` read under the shared worktree lock (D-33), raw so a bare entry stays visible; when
 * the lock's directory does not exist it reads unlocked, as listWorktreesKeepingState does (BR-2280).
 */
function primaryWorktreeLocked(cwd: string): Result<string> {
  const list = () => git(cwd, "worktree", "list", "--porcelain");
  const path = worktreeLockPath(cwd);
  if (!path.ok) return path;
  if (!existsSync(dirname(path.value))) return list();
  const r = withWorktreeLock(cwd, "read", list);
  return r.ok ? r.value : r;
}

export interface WorktreeInfo {
  readonly path: string;
  readonly head: string;
  readonly branch?: string; // short name, absent when detached
}

export function listWorktrees(cwd: string): Result<WorktreeInfo[]> {
  const r = git(cwd, "worktree", "list", "--porcelain");
  if (!r.ok) return r;
  const out: WorktreeInfo[] = [];
  for (const block of r.value.split("\n\n")) {
    const lines = block.split("\n");
    const path = lines.find((l) => l.startsWith("worktree "))?.slice(9);
    const head = lines.find((l) => l.startsWith("HEAD "))?.slice(5);
    const branch = lines.find((l) => l.startsWith("branch "))?.slice(7).replace(/^refs\/heads\//, "");
    if (path && head) out.push({ path, head, ...(branch ? { branch } : {}) });
  }
  return ok(out);
}

export function isClean(cwd: string): Result<boolean> {
  const r = git(cwd, "status", "--porcelain");
  return r.ok ? ok(r.value === "") : r;
}

/** Git-ignored files under a worktree, relative to it; a directory that is ignored as a whole appears once, as `dir/`. */
export function ignoredPaths(cwd: string): Result<string[]> {
  const r = git(cwd, "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory");
  return r.ok ? ok(r.value.split("\0").filter((p) => p !== "")) : r;
}

/**
 * The ignored paths that are work rather than rebuildable output: no segment of the path matches a
 * `regenerable` name (BR-2019). `node_modules/` and `pkg/dist/` are regenerable by default, `.env` is not.
 */
export function unregenerable(paths: readonly string[], regenerable: readonly string[]): string[] {
  const globs = regenerable.map((p) => new Bun.Glob(p));
  return paths.filter((p) => !p.replace(/\/+$/, "").split("/").some((seg) => globs.some((g) => g.match(seg))));
}

/** How long canon waits for another canon process to finish adding or removing a worktree before failing loud. */
export const WORKTREE_LOCK_WAIT_MS = 300_000;

/** Set in the environment of a git command run under the worktree lock, so a canon run from its hooks does not wait on its own parent. */
export const WORKTREE_LOCK_ENV = "CANON_WORKTREE_LOCK_HELD";

/** `<git common dir>/canon/worktree.lock`: one lock for every worktree of the repository containing `cwd`. */
export function worktreeLockPath(cwd: string): Result<string> {
  const r = repoLocation(cwd, "git-common-dir");
  if (!r.ok) return r;
  return ok(join(isAbsolute(r.value) ? r.value : join(cwd, r.value), "canon", "worktree.lock"));
}

/**
 * Runs `fn` holding the repository's worktree lock (BR-2223, D-33). "change" is exclusive: no other canon process
 * changes or reads `.git/worktrees` meanwhile. "read" is shared: readers run together, but never while a change is
 * under way. The lock is a SQLite transaction on its own empty file: the others wait for it (SQLite's busy timeout),
 * and the OS drops it when the holder dies, so a crash never leaves it stuck.
 */
export function withWorktreeLock<T>(cwd: string, mode: "change" | "read", fn: () => T, waitMs: number = WORKTREE_LOCK_WAIT_MS): Result<T> {
  // reason: a canon run from a git hook of the locked command itself; its parent holds the lock, so waiting would deadlock (D-33)
  if (process.env[WORKTREE_LOCK_ENV] === "1") return ok(fn());
  const path = worktreeLockPath(cwd);
  if (!path.ok) return path;
  return withLockFile(path.value, mode, fn, waitMs, "the worktree lock", "adding or removing a worktree");
}

/**
 * Runs `fn` holding the lock file `path` (D-33): a SQLite transaction on its own empty file, exclusive for "change" and
 * shared for "read"; the others wait for it (SQLite's busy timeout), and the OS drops it when the holder dies. `name` and
 * `doing` word the error when the wait runs out.
 */
export function withLockFile<T>(path: string, mode: "change" | "read", fn: () => T, waitMs: number, name: string, doing: string): Result<T> {
  let db: Database | undefined;
  try {
    mkdirSync(dirname(path), { recursive: true });
    db = new Database(path, { create: true });
    db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(waitMs))};`);
    if (mode === "change") db.exec("BEGIN EXCLUSIVE;");
    else {
      db.exec("BEGIN;");
      db.query("SELECT count(*) FROM sqlite_master").get(); // takes the shared lock
    }
  } catch (e) {
    db?.close();
    const message = (e as Error).message;
    if (/database is locked|SQLITE_BUSY/i.test(message)) return err("io", `waited ${waitMs} ms for ${name} ${path}: another canon process is still ${doing}`);
    return err("io", `cannot take ${name} ${path}: ${message}`);
  }
  try {
    return ok(fn());
  } finally {
    db.exec("ROLLBACK;");
    db.close();
  }
}

function lockedWorktreeChange(cwd: string, args: readonly string[]): Result<string> {
  const r = withWorktreeLock(cwd, "change", () => gitEnv(cwd, { [WORKTREE_LOCK_ENV]: "1" }, "worktree", ...args));
  return r.ok ? r.value : r;
}

/** `git worktree prune` under the exclusive worktree lock: it deletes `.git/worktrees/<id>` entries another process may be reading (BR-2223). */
export function pruneWorktrees(cwd: string): Result<string> {
  return lockedWorktreeChange(cwd, ["prune"]);
}

/**
 * `git worktree add <args>` under the exclusive worktree lock. git reads every `.git/worktrees/<id>` while adding or
 * listing and dies on one another add has made but not finished (`failed to read .git/worktrees/<id>/commondir`,
 * issue #32), so canon never runs one while another canon process is adding (BR-2223, D-33).
 */
export function addWorktree(cwd: string, ...args: string[]): Result<string> {
  return lockedWorktreeChange(cwd, ["add", ...args]);
}

/**
 * How a project wants the worktrees canon makes checked out (`worktree` in canon/config.yaml, BR-2702): a sparse checkout
 * (only `include`, or everything but `exclude`) and the environment the checkout and later git commands run with.
 */
export interface WorktreeCheckout {
  readonly sparse?: { readonly include: readonly string[] } | { readonly exclude: readonly string[] };
  readonly env: Readonly<Record<string, string>>;
}

/** The `git sparse-checkout set` arguments of a declaration: cone mode for include, non-cone patterns for exclude (BR-2702). */
export function sparseArgs(sparse: NonNullable<WorktreeCheckout["sparse"]>): string[] {
  if ("include" in sparse) return ["--cone", ...sparse.include];
  return ["--no-cone", "/*", ...sparse.exclude.map((d) => `!/${d}/`)];
}

/**
 * Adds the worktree `dir` with `git worktree add <args>` (args name `dir`) checked out the way `checkout` declares
 * (BR-2702): without a declaration this is exactly addWorktree. With `env` only, the add runs under it. With `sparse`, the
 * worktree is added with --no-checkout, the sparse checkout is set, and HEAD is checked out under `env`. `env` is
 * recorded in the worktree's own git directory so every later git command canon runs there carries it too.
 * `hooks: false` populates with `git read-tree` so no checkout hook runs (BR-2014). A worktree whose checkout fails
 * is removed again, so no half-made one is left. With `template`, it is first made as a clone of the worktree template
 * (worktree-template.ts, C-850); when that cannot be done it says so in one line and checks out in full as above.
 */
export function addDeclaredWorktree(cwd: string, checkout: WorktreeCheckout | undefined, dir: string, args: readonly string[], options: AddWorktreeOptions = {}): Result<string> {
  const hooks = options.hooks !== false;
  if (options.template !== undefined) {
    const cloned = cloneFromTemplate(cwd, options.template, checkout, dir, args, hooks, options.clone ?? cloneFile);
    if (cloned.kind === "done") return cloned.value;
    if (cloned.kind === "failed") return undone(cwd, dir, cloned.message);
    // reason: never a silent fallback: one line says the worktree is checked out in full and why (C-850)
    (options.say ?? ((line: string) => void process.stderr.write(`${line}\n`)))(`worktree ${dir}: checked out in full, not cloned from the worktree template: ${cloned.reason.split("\n")[0]}`);
    if (cloned.kind === "added") return refill(cwd, checkout, dir, hooks);
  }
  if (checkout === undefined) {
    if (hooks) return addWorktree(cwd, ...args);
    const added = addWorktree(cwd, "--no-checkout", ...args);
    if (!added.ok) return added;
    return populate(cwd, dir, {}, false);
  }
  const { env, sparse } = checkout;
  const deferred = sparse !== undefined || !hooks;
  const locked = { ...env, [WORKTREE_LOCK_ENV]: "1" };
  // reason: the first sparse-checkout set writes extensions.worktreeConfig to the shared .git/config; under the worktree
  // lock two starts never race for config.lock (BR-2223)
  let exists = false;
  const added = withWorktreeLock(cwd, "change", (): Result<string> => {
    const made = gitEnv(cwd, locked, "worktree", "add", ...(deferred ? ["--no-checkout"] : []), ...args);
    if (!made.ok) return made;
    exists = true;
    if (Object.keys(env).length > 0) {
      const recorded = recordCheckoutEnv(dir, env);
      if (!recorded.ok) return recorded;
    }
    if (sparse !== undefined) {
      const set = gitEnv(dir, locked, "sparse-checkout", "set", ...sparseArgs(sparse));
      if (!set.ok) return set;
    }
    return made;
  });
  const made = added.ok ? added.value : added;
  // reason: only a worktree this call added is removed again; a failed add may have met a directory that was already there
  if (!made.ok) return exists ? undone(cwd, dir, made.error.message) : made;
  return deferred ? populate(cwd, dir, env, hooks) : made;
}

/** How addDeclaredWorktree makes a worktree beyond the project's declaration. */
export interface AddWorktreeOptions {
  /** false: populate with `git read-tree`, so no checkout hook runs (BR-2014). */
  readonly hooks?: boolean;
  /** Clone the worktree from the worktree template on APFS instead of a full checkout (C-850); undefined: a full checkout. */
  readonly template?: TemplateSpec | undefined;
  /** Where the line saying a template clone fell back to a full checkout goes; standard error when not given. */
  readonly say?: (line: string) => void;
  /** The clone call; tests pass one that fails, as another file system would. */
  readonly clone?: Cloner;
}

/**
 * Checks out in full, where it is, a worktree a template clone registered but could not finish (C-850): its files and
 * index go, then the declared sparse checkout and a full checkout follow, as for a worktree added with --no-checkout.
 */
function refill(cwd: string, checkout: WorktreeCheckout | undefined, dir: string, hooks: boolean): Result<string> {
  const env = checkout?.env ?? {};
  try {
    for (const name of readdirSync(dir)) if (name !== ".git") rmSync(join(dir, name), { recursive: true, force: true });
    const index = git(dir, "rev-parse", "--path-format=absolute", "--git-path", "index");
    if (!index.ok) return undone(cwd, dir, index.error.message);
    rmSync(index.value, { force: true });
  } catch (e) {
    return undone(cwd, dir, `cannot empty ${dir} for a full checkout: ${(e as Error).message}`);
  }
  const recorded = recordCheckoutEnv(dir, env);
  if (!recorded.ok) return undone(cwd, dir, recorded.error.message);
  if (checkout?.sparse !== undefined) {
    const sparse = checkout.sparse;
    const set = withWorktreeLock(cwd, "change", () => gitEnv(dir, { ...env, [WORKTREE_LOCK_ENV]: "1" }, "sparse-checkout", "set", ...sparseArgs(sparse)));
    const r = set.ok ? set.value : set;
    if (!r.ok) return undone(cwd, dir, r.error.message);
  }
  return populate(cwd, dir, env, hooks);
}

/**
 * Records `env` as the checkout environment of the linked worktree `dir` (BR-2702), so every later git command canon runs
 * there carries it; an empty `env` removes the record.
 */
export function recordCheckoutEnv(dir: string, env: Readonly<Record<string, string>>): Result<void> {
  const gitdir = linkedGitDirOf(dir);
  if (gitdir === undefined) return err("io", `${dir} has no .git file of a linked worktree`);
  try {
    if (Object.keys(env).length > 0) writeFileSync(join(gitdir, CHECKOUT_ENV_FILE), JSON.stringify(env));
    else rmSync(join(gitdir, CHECKOUT_ENV_FILE), { force: true });
    return ok(undefined);
  } catch (e) {
    return err("io", `cannot record the checkout environment of ${dir}: ${(e as Error).message}`);
  }
}

/**
 * Makes the sparse checkout of the existing worktree `dir` what `sparse` declares (undefined: a full checkout), read back
 * from git and changed only when it differs: `git sparse-checkout set` or `disable`, which update the files (BR-2702, BR-2703).
 * The caller holds the exclusive worktree lock: the first `sparse-checkout set` writes the shared .git/config (BR-2223).
 * True when it changed the checkout.
 */
export function matchSparse(dir: string, sparse: WorktreeCheckout["sparse"]): Result<boolean> {
  const locked = { [WORKTREE_LOCK_ENV]: "1" };
  const on = git(dir, "config", "--bool", "core.sparseCheckout");
  const isOn = on.ok && on.value === "true";
  if (sparse === undefined) {
    if (!isOn) return ok(false);
    const off = gitEnv(dir, locked, "sparse-checkout", "disable");
    return off.ok ? ok(true) : off;
  }
  if (isOn) {
    const cone = git(dir, "config", "--bool", "core.sparseCheckoutCone");
    const isCone = cone.ok && cone.value === "true";
    const list = git(dir, "sparse-checkout", "list");
    const have = list.ok ? list.value.split("\n").filter((l) => l !== "") : undefined;
    const want = "include" in sparse ? [...new Set(sparse.include)].sort() : ["/*", ...sparse.exclude.map((d) => `!/${d}/`)];
    const same = have !== undefined && isCone === ("include" in sparse) && have.length === want.length && have.every((p, i) => p === want[i]);
    if (same) return ok(false);
  }
  const set = gitEnv(dir, locked, "sparse-checkout", "set", ...sparseArgs(sparse));
  return set.ok ? ok(true) : set;
}

/** Checks HEAD out into the --no-checkout worktree `dir`; `read-tree` when no checkout hook may run (BR-2014). */
function populate(cwd: string, dir: string, env: Readonly<Record<string, string>>, hooks: boolean): Result<string> {
  const r = hooks ? gitEnv(dir, env, "checkout", "-q") : gitEnv(dir, env, "read-tree", "--reset", "-u", "HEAD");
  return r.ok ? r : undone(cwd, dir, r.error.message);
}

function undone(cwd: string, dir: string, message: string): Result<string> {
  removeWorktree(cwd, "--force", dir);
  rmSync(dir, { recursive: true, force: true });
  return err("io", message);
}

/**
 * The line saying the worktree `dir` is a sparse checkout, read from git: which directories it has or lacks, so an agent
 * knows some are not there (BR-2702). Undefined when it is a full checkout.
 */
export function sparseLine(dir: string): string | undefined {
  const on = git(dir, "config", "--bool", "core.sparseCheckout");
  if (!on.ok || on.value !== "true") return undefined;
  const list = git(dir, "sparse-checkout", "list");
  if (!list.ok) return `sparse checkout: ${list.error.message.split("\n")[0]}`;
  const patterns = list.value.split("\n").filter((l) => l !== "");
  const cone = git(dir, "config", "--bool", "core.sparseCheckoutCone");
  if (cone.ok && cone.value === "true") return `sparse checkout: only ${patterns.join(", ")} and the files at the top are checked out; other directories are not in this worktree`;
  const excluded = patterns.flatMap((p) => (/^!\/(.+)\/$/.exec(p)?.slice(1, 2) ?? []));
  if (patterns[0] === "/*" && excluded.length === patterns.length - 1) return `sparse checkout: ${excluded.join(", ")} not checked out; everything else is`;
  return `sparse checkout: patterns ${patterns.join(" ")}`;
}

/** `git worktree remove <args>` under the exclusive worktree lock: removing deletes a registration file by file (BR-2223, D-33). */
export function removeWorktree(cwd: string, ...args: string[]): Result<string> {
  return lockedWorktreeChange(cwd, ["remove", ...args]);
}

/**
 * `git worktree move|remove|prune <args>` for a caller that already holds the exclusive worktree lock
 * (withWorktreeLock "change", BR-2223): the worktree pool moves worktrees and drops broken ones in one locked step (BR-2703).
 */
export function worktreeHeld(cwd: string, op: "move" | "remove" | "prune", ...args: string[]): Result<string> {
  return gitEnv(cwd, { [WORKTREE_LOCK_ENV]: "1" }, "worktree", op, ...args);
}

/** listWorktrees under the shared worktree lock, so it never reads a registration another canon process is adding (BR-2223, D-33). */
export function listWorktreesLocked(cwd: string): Result<WorktreeInfo[]> {
  const r = withWorktreeLock(cwd, "read", () => listWorktrees(cwd));
  return r.ok ? r.value : r;
}

/**
 * listWorktreesLocked, except when the directory holding the worktree lock does not exist: taking the lock would
 * create canon's state directory again, which `canon uninstall` has to leave gone (BR-2280). Without that directory
 * no canon process holds the lock, so reading unlocked races nothing canon does (BR-2223).
 */
export function listWorktreesKeepingState(cwd: string): Result<WorktreeInfo[]> {
  const path = worktreeLockPath(cwd);
  if (!path.ok) return path;
  // reason: no state directory, so no canon lock holder to wait for, and taking the lock would recreate it (BR-2280, BR-2223)
  if (!existsSync(dirname(path.value))) return listWorktrees(cwd);
  return listWorktreesLocked(cwd);
}

/** How long moveBranch waits for another git command to release the worktree's index lock (BR-2258). */
export const INDEX_LOCK_WAIT_MS = 2_000;

/** Why moveBranch left the branch and the files as they were. */
export type BranchMoveFailure =
  | { readonly kind: "locked"; readonly message: string }
  | { readonly kind: "moved"; readonly message: string }
  | { readonly kind: "files"; readonly message: string }
  | { readonly kind: "io"; readonly message: string }
  // the index could not be replaced and undoing the move failed too: the branch or the files have moved (BR-2258)
  | { readonly kind: "undo"; readonly message: string };

/** The file operations moveBranch uses on the index; tests pass ones that fail, as a full disk would. */
export interface IndexFiles {
  readonly copy: (from: string, to: string) => void;
  readonly rename: (from: string, to: string) => void;
}

const INDEX_FILES: IndexFiles = { copy: copyFileSync, rename: renameSync };

/**
 * Moves the branch checked out in `wt` from `from` to `to`, with its index and files following, as one step against
 * other git commands in that worktree (BR-2258, D-39): it takes git's own lock, `<index>.lock`, the way git does, so
 * a `git commit` or `git add` started meanwhile dies on it instead of committing the old index on the new HEAD
 * (issue #36). Under the lock the branch moves by a compare-and-swap from `from`, and `git read-tree -m -u` builds the
 * new index in a scratch file, which then replaces the index. A HEAD that is no longer `from`, or files with local
 * edits read-tree would overwrite, leave the branch, the index and the files as they were. Undefined when it moved.
 */
export function moveBranch(wt: string, from: string, to: string, message: string, waitMs: number = INDEX_LOCK_WAIT_MS, files: IndexFiles = INDEX_FILES): BranchMoveFailure | undefined {
  const fail = (kind: BranchMoveFailure["kind"], text: string): BranchMoveFailure => ({ kind, message: text });
  const index = git(wt, "rev-parse", "--path-format=absolute", "--git-path", "index");
  if (!index.ok) return fail("locked", index.error.message);
  const lock = `${index.value}.lock`;
  const scratch = `${index.value}.canon-move`;
  let fd: number | undefined;
  for (const until = Date.now() + waitMs; ; ) {
    try {
      // reason: created exclusively, as git creates it; git itself never waits for it, so a short wait covers a `git status` refresh (BR-2258).
      fd = openSync(lock, "wx");
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return fail("locked", `cannot take ${lock}: ${(e as Error).message}`);
      if (Date.now() >= until) return fail("locked", `${lock} exists: another git command is using this worktree's index`);
      Bun.sleepSync(25);
    }
  }
  let moved = false;
  let synced = false;
  try {
    // reason: copied before HEAD moves, so a copy that fails (a full disk) leaves nothing to undo (issue #95).
    files.copy(index.value, scratch);
    const cas = git(wt, "update-ref", "-m", message, "HEAD", to, from);
    if (!cas.ok) return fail("moved", `HEAD is no longer ${from.slice(0, 9)}`);
    moved = true;
    const sync = gitEnv(wt, { GIT_INDEX_FILE: scratch }, "read-tree", "-m", "-u", from, to);
    if (!sync.ok) {
      const why = sync.error.message.split("\n")[0] ?? "read-tree failed";
      const head = git(wt, "update-ref", "-m", `${message} (undone)`, "HEAD", from, to);
      // reason: an undo that fails is said, never reported as nothing changed (BR-2258, issue #100).
      if (!head.ok) return fail("undo", `${why}; HEAD could not be moved back to ${from.slice(0, 9)} (${head.error.message.split("\n")[0]}): HEAD is ${to.slice(0, 9)} while the index and the files are still ${from.slice(0, 9)}'s; check git status before committing`);
      return fail("files", why);
    }
    synced = true;
    files.rename(scratch, index.value);
    return undefined;
  } catch (e) {
    // reason: HEAD and the files go back to `from`, where the index still is, so no commit records one tree on top of the other (BR-2258, issue #95).
    const back = synced ? gitEnv(wt, { GIT_INDEX_FILE: scratch }, "read-tree", "-m", "-u", to, from) : ok("");
    const head = moved ? git(wt, "update-ref", "-m", `${message} (undone)`, "HEAD", from, to) : ok("");
    const why = `the index could not be replaced (${(e as Error).message})`;
    // reason: an undo that fails is said, never reported as nothing changed (BR-2258, issue #100).
    if (!head.ok) return fail("undo", `${why}; HEAD could not be moved back to ${from.slice(0, 9)} (${head.error.message.split("\n")[0]}): HEAD is ${to.slice(0, 9)} while the index is still ${from.slice(0, 9)}'s; check git status before committing`);
    if (!back.ok) return fail("undo", `${why}; the branch was left as it was, but the files could not be put back (${back.error.message.split("\n")[0]}): they hold ${to.slice(0, 9)}'s content, and git status shows them as uncommitted changes`);
    return fail("io", `${why}; the branch and the files were left as they were`);
  } finally {
    closeSync(fd);
    rmSync(scratch, { force: true });
    rmSync(lock, { force: true });
  }
}
