import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, repoLocation } from "./git.ts";
import { REV_PARSE_ARGS, type RepoQuestion } from "./repo-location.ts";
import type { Result } from "./result.ts";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const QUESTIONS = Object.keys(REV_PARSE_ARGS) as RepoQuestion[];

function must(r: Result<string>): string {
  if (!r.ok) throw new Error(r.error.message);
  return r.value;
}

/** A git runner that counts the processes it starts. */
function counting(): { run: typeof git; calls: () => number } {
  let n = 0;
  return { run: (cwd, ...args) => { n++; return git(cwd, ...args); }, calls: () => n };
}

/**
 * A main checkout `m` with a commit and a subdirectory `a/b`, a linked worktree `wt` with `c/d`, and symlinks into
 * both. The base sits under the OS temp directory, which on macOS is itself reached through a symlink.
 */
function layout(): string {
  const base = mkdtempSync(join(tmpdir(), "canon-loc-")); dirs.push(base);
  const m = join(base, "m");
  mkdirSync(join(m, "a", "b"), { recursive: true });
  must(git(base, "init", "-q", "-b", "main", m));
  must(git(m, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "i"));
  must(git(m, "worktree", "add", "-q", join(base, "wt"), "-b", "x"));
  mkdirSync(join(base, "wt", "c", "d"), { recursive: true });
  symlinkSync(join(m, "a"), join(base, "mlink"));
  symlinkSync(join(base, "wt", "c"), join(base, "wlink"));
  return base;
}

/** Every question asked in `dir` gets git's exact answer, and no git process starts for it. */
function expectSameAsGitWithoutGit(dir: string): void {
  for (const q of QUESTIONS) {
    const c = counting();
    const mine = repoLocation(dir, q, c.run);
    const theirs = git(dir, "rev-parse", ...REV_PARSE_ARGS[q]);
    expect({ dir, q, r: mine }).toEqual({ dir, q, r: theirs });
    expect({ dir, q, calls: c.calls() }).toEqual({ dir, q, calls: 0 });
  }
}

/** Every question asked in `dir` is answered by git itself (one process each), so the answer is git's. */
function expectAskedOfGit(dir: string): void {
  for (const q of QUESTIONS) {
    const c = counting();
    const mine = repoLocation(dir, q, c.run);
    const theirs = git(dir, "rev-parse", ...REV_PARSE_ARGS[q]);
    expect({ dir, q, r: mine }).toEqual({ dir, q, r: theirs });
    expect({ dir, q, calls: c.calls() }).toEqual({ dir, q, calls: 1 });
  }
}

test("C-845: in the main checkout, a subdirectory, a linked worktree and its subdirectory the answer is git's, read without starting git", () => {
  const base = layout();
  for (const d of ["m", "m/a", "m/a/b", "wt", "wt/c/d"]) expectSameAsGitWithoutGit(join(base, d));
});

test("C-845: a directory entered through a symlink gets git's answer, which names the real paths", () => {
  const base = layout();
  for (const d of ["mlink", "wlink"]) expectSameAsGitWithoutGit(join(base, d));
});

test("C-845: a .git file naming its git directory by a relative path gets git's answer", () => {
  const base = layout();
  writeFileSync(join(base, "wt", ".git"), "gitdir: ../m/.git/worktrees/wt\n");
  expectSameAsGitWithoutGit(join(base, "wt"));
  expectSameAsGitWithoutGit(join(base, "wt", "c", "d"));
  // a separate git directory without a commondir file, named relatively
  const r = join(base, "r");
  must(git(base, "init", "-q", "--separate-git-dir", join(base, "store"), r));
  writeFileSync(join(r, ".git"), "gitdir: ../store\n");
  expectSameAsGitWithoutGit(r);
});

test("C-845: a second question in the same process starts no git either", () => {
  const base = layout();
  const c = counting();
  const dir = join(base, "wt", "c");
  const first = repoLocation(dir, "absolute-git-common-dir", c.run);
  const second = repoLocation(dir, "absolute-git-common-dir", c.run);
  expect(second).toEqual(first);
  expect(must(first)).toBe(must(git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir")));
  expect(c.calls()).toBe(0);
});

test("C-845: a worktree whose .git file is rewritten after a question gets the new answer, not the remembered one", () => {
  const base = layout();
  const wt = join(base, "wt");
  expectSameAsGitWithoutGit(wt);
  must(git(join(base, "m"), "worktree", "add", "-q", join(base, "wt2"), "-b", "y"));
  writeFileSync(join(wt, ".git"), `gitdir: ${join(base, "m", ".git", "worktrees", "wt2")}\n`);
  expectSameAsGitWithoutGit(wt);
});

test("C-845: a directory asked about before it is in a repository is answered once git init made it one", () => {
  const base = mkdtempSync(join(tmpdir(), "canon-loc-")); dirs.push(base);
  const c = counting();
  const before = repoLocation(base, "show-toplevel", c.run);
  expect(before.ok).toBe(false);
  must(git(base, "init", "-q"));
  expect(repoLocation(base, "show-toplevel", c.run)).toEqual(git(base, "rev-parse", "--show-toplevel"));
  expect(c.calls()).toBe(1);
});

test("C-845: with GIT_DIR, GIT_WORK_TREE, GIT_COMMON_DIR, GIT_CEILING_DIRECTORIES or GIT_DISCOVERY_ACROSS_FILESYSTEM set, git answers", () => {
  const base = layout();
  const m = join(base, "m");
  const sub = join(m, "a");
  const cases: Record<string, string> = {
    GIT_DIR: join(m, ".git"),
    GIT_WORK_TREE: m,
    GIT_COMMON_DIR: join(m, ".git"),
    GIT_CEILING_DIRECTORIES: m,
    GIT_DISCOVERY_ACROSS_FILESYSTEM: "1",
  };
  for (const [k, v] of Object.entries(cases)) {
    const saved = process.env[k];
    process.env[k] = v;
    try {
      expectAskedOfGit(sub);
    } finally {
      if (saved === undefined) delete process.env[k];
      else process.env[k] = saved;
    }
  }
});

test("C-845: inside the git directory, in a bare repository and with core.worktree set, git answers", () => {
  const base = layout();
  const m = join(base, "m");
  expectAskedOfGit(join(m, ".git"));
  expectAskedOfGit(join(m, ".git", "refs"));
  expectAskedOfGit(join(m, ".git", "worktrees", "wt"));
  const bare = join(base, "bare.git");
  must(git(base, "init", "-q", "--bare", bare));
  expectAskedOfGit(bare);
  const moved = join(base, "moved");
  must(git(base, "init", "-q", moved));
  mkdirSync(join(base, "elsewhere"));
  must(git(moved, "config", "core.worktree", join(base, "elsewhere")));
  expectAskedOfGit(moved);
});

test("C-845: a .git file git cannot read, or one naming no repository, leaves the answer and the failure to git", () => {
  const base = layout();
  const wt = join(base, "wt");
  writeFileSync(join(wt, ".git"), "not a gitdir line\n");
  expectAskedOfGit(wt);
  writeFileSync(join(wt, ".git"), `gitdir: ${join(base, "nowhere")}\n`);
  expectAskedOfGit(wt);
  writeFileSync(join(wt, ".git"), `gitdir: ${join(base, "m", ".git", "worktrees", "wt")}\n`);
  chmodSync(join(wt, ".git"), 0o000);
  try {
    expectAskedOfGit(wt);
  } finally {
    chmodSync(join(wt, ".git"), 0o644);
  }
});
