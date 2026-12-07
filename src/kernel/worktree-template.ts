import { copyFileSync, existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { type Cloner, cloneTree, type ClonePlan, globPlan } from "./clonefile.ts";
import { git, gitEnv, ignoredPaths, recordCheckoutEnv, unregenerable, sparseArgs, WORKTREE_LOCK_ENV, WORKTREE_LOCK_WAIT_MS, withLockFile, withWorktreeLock, worktreeHeld, type WorktreeCheckout } from "./git.ts";
import { restampIndex } from "./index-stat.ts";
import { err, ok, type Result } from "./result.ts";

/**
 * The worktree template (C-850): one checkout of main kept under the git common directory, registered as its own worktree,
 * holding only those ignored files of the primary checkout, when it was made, that canon counts as regenerable (dependencies,
 * caches, BR-2019) minus the paths the project leaves out: never a local secret such as `.env`, never an untracked file. A new worktree on APFS is registered with `git worktree add --no-checkout`, gets a clonefile(2) copy of
 * each top-level entry of the template and a copy of its index, has that index re-stamped with the clones' stat
 * (index-stat.ts), and is switched to its target with a two-tree read-tree that rewrites only the files that differ. The
 * template is updated and cloned under its own lock, and cloned only after git's default check found it clean.
 */

/** What the template needs to know about the project: its main branch, the paths it leaves out, where change worktrees live. */
export interface TemplateSpec {
  readonly main: string;
  /** Repository-relative globs of files the template does not take from the primary checkout (`worktree.template.exclude`). */
  readonly exclude: readonly string[];
  /** The absolute directory of change worktrees; never copied into the template when it is inside the primary checkout. */
  readonly worktrees: string;
  /** Names of ignored files canon counts as regenerable (`regenerable`, BR-2019): the only ignored files the template takes. */
  readonly regenerable: readonly string[];
}

/** `<git common dir>/canon/worktree-template.json`: the `regenerable` and `exclude` the template was made with. */
const madeWithPath = (common: string): string => `${templateDir(common)}.json`;
const madeWith = (spec: TemplateSpec): string => JSON.stringify({ regenerable: spec.regenerable, exclude: spec.exclude });

/**
 * How cloneFromTemplate ended. `done`: the worktree is made, or failed the way a full checkout would have (the add itself),
 * so its result is final. `failed`: the worktree was added but its checkout hook failed; the caller removes it.
 * `skipped`: nothing was made; the caller checks out in full. `added`: the worktree is registered at its target but its files
 * cannot be trusted; the caller empties it and checks it out in full where it is.
 */
export type TemplateOutcome =
  | { readonly kind: "done"; readonly value: Result<string> }
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "skipped"; readonly reason: string }
  | { readonly kind: "added"; readonly reason: string };

/** `<git common dir>/canon/worktree-template`: the template's directory. */
export function templateDir(common: string): string {
  return join(common, "canon", "worktree-template");
}

function commonDir(cwd: string): Result<string> {
  const r = git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
  return r.ok ? ok(r.value) : r;
}

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/** The index file of the work tree `dir`. */
function indexOf(dir: string): Result<string> {
  return git(dir, "rev-parse", "--path-format=absolute", "--git-path", "index");
}

/** Whether `tree` is a registered worktree of the repository whose common dir is `common`. */
function registered(tree: string, common: string): boolean {
  if (!existsSync(join(tree, ".git"))) return false;
  const top = git(tree, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir");
  if (!top.ok) return false;
  const [t, c] = top.value.split("\n");
  return t !== undefined && c !== undefined && real(t) === real(tree) && real(c) === real(common);
}

/** Removes the template's registration and directory, so the next use makes it again. */
function dropAt(cwd: string, tree: string): void {
  withWorktreeLock(cwd, "change", () => {
    worktreeHeld(cwd, "remove", "--force", tree);
    worktreeHeld(cwd, "prune");
  });
  rmSync(tree, { recursive: true, force: true });
  rmSync(`${tree}.json`, { force: true });
}

/** Removes the worktree template of the repository containing `cwd` (`canon uninstall`, BR-2280). True when there was one. */
export function dropTemplate(cwd: string): Result<boolean> {
  const common = commonDir(cwd);
  if (!common.ok) return common;
  const tree = templateDir(common.value);
  if (!existsSync(tree) && !registered(tree, common.value)) return ok(false);
  dropAt(cwd, tree);
  return ok(true);
}

/** What `git status` (default stat checks, untracked files too) reports in `tree`; empty when it is clean. */
function statusOf(tree: string): Result<string> {
  return gitEnv(tree, {}, "status", "--porcelain");
}

const firstLines = (text: string): string => {
  const lines = text.split("\n").filter((l) => l !== "");
  return `${lines.slice(0, 3).join("; ")}${lines.length > 3 ? ` (and ${lines.length - 3} more)` : ""}`;
};

/**
 * Makes the template: registered detached at `tip` without a checkout, every top-level entry of the primary checkout
 * cloned in (not `.git`, not the change worktrees, not what `exclude` matches), and the primary's index copied and
 * re-stamped. The caller resets it to `tip` and checks it.
 */
function seed(cwd: string, spec: TemplateSpec, tree: string, tip: string, clone: Cloner): Result<void> {
  const primary = git(cwd, "rev-parse", "--show-toplevel");
  if (!primary.ok) return primary;
  rmSync(tree, { recursive: true, force: true });
  // reason: a leftover registration of a template directory that is gone would make the add refuse the path (BR-2223)
  const pruned = withWorktreeLock(cwd, "change", () => worktreeHeld(cwd, "prune"));
  if (!pruned.ok) return pruned;
  const added = withWorktreeLock(cwd, "change", () => gitEnv(cwd, { [WORKTREE_LOCK_ENV]: "1" }, "worktree", "add", "--no-checkout", "--detach", tree, tip));
  const made = added.ok ? added.value : added;
  if (!made.ok) return made;
  const inside = relative(real(primary.value), real(spec.worktrees));
  const filled = ((): Result<unknown> => {
    // reason: an ignored file canon does not count as regenerable may be a local secret (.env) or someone's work; it is
    // never copied into every worktree and into review trees (BR-2705, BR-2019). Untracked files are someone's work too.
    const ignored = ignoredPaths(primary.value);
    if (!ignored.ok) return ignored;
    const untracked = git(primary.value, "ls-files", "-z", "--others", "--exclude-standard", "--directory");
    if (!untracked.ok) return untracked;
    const strip = (p: string): string => p.replace(/\/+$/, "");
    const fixed = [
      ".git",
      ...(inside !== "" && !inside.startsWith("..") && !isAbsolute(inside) ? [inside] : []),
      ...unregenerable(ignored.value, spec.regenerable).map(strip),
      ...untracked.value.split("\0").filter((p) => p !== "").map(strip),
    ];
    const cloned = cloneTree(primary.value, tree, globPlan(spec.exclude, fixed), clone);
    if (!cloned.ok) return cloned;
    const from = indexOf(primary.value);
    if (!from.ok) return from;
    const to = indexOf(tree);
    if (!to.ok) return to;
    const copied = copy(from.value, to.value);
    if (!copied.ok) return copied;
    const stamped = restampIndex(tree, to.value);
    if (!stamped.ok) return stamped;
    // reason: an ignored file made in the primary after the scans above and before its directory was cloned is in the
    // template now; what the template holds is checked again, so no secret it was not meant to carry stays (BR-2705, #378)
    const late = ignoredPaths(tree);
    if (!late.ok) return late;
    try {
      for (const p of unregenerable(late.value, spec.regenerable)) rmSync(join(tree, strip(p)), { recursive: true, force: true });
    } catch (e) {
      return err("io", `cannot remove an ignored file that is not regenerable from the template: ${(e as Error).message}`);
    }
    return ok(undefined);
  })();
  if (!filled.ok) {
    dropAt(cwd, tree);
    return err("io", `cannot make the worktree template from ${primary.value}: ${filled.error.message}`);
  }
  try {
    writeFileSync(`${tree}.json`, madeWith(spec));
  } catch (e) {
    dropAt(cwd, tree);
    return err("io", `cannot record how the worktree template was made: ${(e as Error).message}`);
  }
  return ok(undefined);
}

/** Whether the template was made with the `regenerable` and `exclude` the project declares now. */
function madeAsDeclared(common: string, spec: TemplateSpec): boolean {
  try {
    return readFileSync(madeWithPath(common), "utf8") === madeWith(spec);
  } catch {
    return false;
  }
}

function copy(from: string, to: string): Result<void> {
  try {
    copyFileSync(from, to);
    return ok(undefined);
  } catch (e) {
    return err("io", `cannot copy ${from} to ${to}: ${(e as Error).message}`);
  }
}

/** Resets the template to `tip`, git rewriting only the files that differ, and removes untracked files (not ignored ones). */
function resetTo(tree: string, tip: string): Result<void> {
  const reset = gitEnv(tree, {}, "reset", "-q", "--hard", tip);
  if (!reset.ok) return reset;
  const cleaned = gitEnv(tree, {}, "clean", "-ffdq");
  return cleaned.ok ? ok(undefined) : cleaned;
}

/**
 * The template at main's tip and clean by git's default check, made or fast-forwarded first. Caller holds the template lock.
 * A template that stays unclean after one reset, or that git cannot reset, is removed, so the next use makes it again.
 */
function readyTemplate(cwd: string, spec: TemplateSpec, common: string, env: Readonly<Record<string, string>>, clone: Cloner): Result<{ tree: string; tip: string; index: string }> {
  const tree = templateDir(common);
  const tip = git(cwd, "rev-parse", "--verify", "--quiet", `${spec.main}^{commit}`);
  if (!tip.ok) return err("io", `${spec.main} has no commit to keep the worktree template at`);
  let fresh = false;
  // reason: a template made under another `regenerable` or `exclude` may hold files the project now keeps out (BR-2705)
  if (registered(tree, common) && !madeAsDeclared(common, spec)) dropAt(cwd, tree);
  if (!registered(tree, common)) {
    const made = seed(cwd, spec, tree, tip.value, clone);
    if (!made.ok) return made;
    fresh = true;
  }
  // reason: the template runs git under the project's checkout environment, as every worktree canon makes does (BR-2702)
  const recorded = recordCheckoutEnv(tree, env);
  if (!recorded.ok) return recorded;
  const head = git(tree, "rev-parse", "HEAD");
  if (fresh || !head.ok || head.value !== tip.value) {
    const r = resetTo(tree, tip.value);
    if (!r.ok) {
      dropAt(cwd, tree);
      return err("io", `cannot bring the worktree template up to ${spec.main}: ${r.error.message.split("\n")[0]}`);
    }
  }
  // reason: a clone's index entries are trusted only because the template is clean against its index (C-850)
  let status = statusOf(tree);
  if (!status.ok || status.value !== "") {
    const r = resetTo(tree, tip.value);
    status = r.ok ? statusOf(tree) : r as Result<string>;
    if (!status.ok || status.value !== "") {
      const why = status.ok ? firstLines(status.value) : status.error.message.split("\n")[0];
      dropAt(cwd, tree);
      return err("io", `the worktree template was not clean after a reset to ${spec.main} (${why}); it was removed and is made again next time`);
    }
  }
  const index = indexOf(tree);
  if (!index.ok) return index;
  return ok({ tree, tip: tip.value, index: index.value });
}

/** The entries of the template a new worktree with the sparse declaration `sparse` does not need cloned (BR-2702). */
function sparsePlan(sparse: WorktreeCheckout["sparse"]): ClonePlan {
  if (sparse === undefined) return globPlan([], [".git"]);
  if ("exclude" in sparse) return globPlan([], [".git", ...sparse.exclude]);
  // reason: cone mode keeps the files at the top and the listed directories; a top-level directory no listed path is in is
  // never checked out, and `git sparse-checkout set` trims what is cloned inside the others (BR-2702)
  const tops = new Set(sparse.include.map((d) => d.split("/")[0]!));
  return { skip: (rel, dir) => rel === ".git" || (dir && !rel.includes("/") && !tops.has(rel)), open: () => false };
}

/**
 * Checks `dir` with git's default stat checks after a refresh: no file differs from the index, the index is HEAD's tree,
 * and no untracked file is there. Undefined when clean, else what is not.
 */
function unclean(dir: string): string | undefined {
  gitEnv(dir, {}, "update-index", "-q", "--refresh");
  const files = gitEnv(dir, {}, "diff-files", "--name-only");
  if (!files.ok) return files.error.message.split("\n")[0];
  if (files.value !== "") return `files differ from the index: ${firstLines(files.value)}`;
  const index = gitEnv(dir, {}, "diff-index", "--cached", "--name-only", "HEAD");
  if (!index.ok) return index.error.message.split("\n")[0];
  if (index.value !== "") return `the index differs from HEAD: ${firstLines(index.value)}`;
  const untracked = gitEnv(dir, {}, "ls-files", "--others", "--exclude-standard", "--directory");
  if (!untracked.ok) return untracked.error.message.split("\n")[0];
  if (untracked.value !== "") return `untracked files: ${firstLines(untracked.value)}`;
  return undefined;
}

const ZERO_SHA1 = "0".repeat(40);

/**
 * Adds the worktree `dir` (`git worktree add <args>`, args name `dir`) as a clone of the template (see the module note),
 * checked out the way `checkout` declares (BR-2702). See TemplateOutcome for how it ends; every outcome but `done` has a
 * reason or message the caller says.
 */
export function cloneFromTemplate(cwd: string, spec: TemplateSpec, checkout: WorktreeCheckout | undefined, dir: string, args: readonly string[], hooks: boolean, clone: Cloner): TemplateOutcome {
  const skipped = (reason: string): TemplateOutcome => ({ kind: "skipped", reason });
  const added = (reason: string): TemplateOutcome => ({ kind: "added", reason });
  if (process.platform !== "darwin") return skipped(`clonefile(2) needs macOS, this is ${process.platform}`);
  // reason: a canon run from a git hook of a command its parent runs under the worktree lock may also be under the
  // template lock the parent holds; waiting for it would deadlock (D-33)
  if (process.env[WORKTREE_LOCK_ENV] === "1") return skipped("run from a git hook of another canon worktree command");
  const format = git(cwd, "rev-parse", "--show-object-format");
  if (!format.ok) return skipped(format.error.message.split("\n")[0]!);
  if (format.value !== "sha1") return skipped(`the repository uses ${format.value} object names; only sha1 indexes are re-stamped`);
  const common = commonDir(cwd);
  if (!common.ok) return skipped(common.error.message);
  const env = checkout?.env ?? {};
  const locked = { ...env, [WORKTREE_LOCK_ENV]: "1" };
  const held = withLockFile(join(common.value, "canon", "worktree-template.lock"), "change", (): TemplateOutcome | { tip: string; made: string } => {
    const t = readyTemplate(cwd, spec, common.value, env, clone);
    if (!t.ok) return skipped(t.error.message);
    const add = withWorktreeLock(cwd, "change", () => gitEnv(cwd, locked, "worktree", "add", "--no-checkout", ...args));
    const made = add.ok ? add.value : add;
    if (!made.ok) return { kind: "done", value: made };
    if (Object.keys(env).length > 0) {
      const recorded = recordCheckoutEnv(dir, env);
      if (!recorded.ok) return added(recorded.error.message);
    }
    const cloned = cloneTree(t.value.tree, dir, sparsePlan(checkout?.sparse), clone);
    if (!cloned.ok) return added(cloned.error.message);
    const index = indexOf(dir);
    const copied = index.ok ? copy(t.value.index, index.value) : index;
    if (!copied.ok) return added(copied.error.message);
    return { tip: t.value.tip, made: made.value };
  }, WORKTREE_LOCK_WAIT_MS, "the worktree template lock", "updating or cloning the worktree template");
  if (!held.ok) return skipped(held.error.message);
  if ("kind" in held.value) return held.value;
  const { tip, made } = held.value;
  const index = indexOf(dir);
  const stamped = index.ok ? restampIndex(dir, index.value) : index;
  if (!stamped.ok) return added(stamped.error.message);
  const head = git(dir, "rev-parse", "HEAD");
  if (!head.ok) return added(head.error.message);
  // reason: the index and files are main's tip; a two-tree read-tree to the target rewrites only the files that differ (C-850)
  if (head.value !== tip) {
    const switched = gitEnv(dir, {}, "read-tree", "-m", "-u", tip, head.value);
    if (!switched.ok) return added(`switching from ${tip.slice(0, 9)} to ${head.value.slice(0, 9)}: ${switched.error.message.split("\n")[0]}`);
  }
  if (checkout?.sparse !== undefined) {
    const sparse = checkout.sparse;
    // reason: the first sparse-checkout set writes extensions.worktreeConfig to the shared .git/config (BR-2223, BR-2702)
    const set = withWorktreeLock(cwd, "change", () => gitEnv(dir, locked, "sparse-checkout", "set", ...sparseArgs(sparse)));
    const r = set.ok ? set.value : set;
    if (!r.ok) return added(r.error.message.split("\n")[0]!);
  }
  const dirty = unclean(dir);
  if (dirty !== undefined) return added(`the clone was not clean after the switch: ${dirty}`);
  if (hooks) {
    // reason: `git worktree add` runs post-checkout with a null old HEAD; the clone keeps that for the hooks it runs (BR-2014)
    const hook = gitEnv(dir, {}, "hook", "run", "--ignore-missing", "post-checkout", "--", ZERO_SHA1, head.value, "1");
    if (!hook.ok) return { kind: "failed", message: hook.error.message };
  }
  return { kind: "done", value: ok(made) };
}
