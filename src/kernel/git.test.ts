import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, gitEnv, LFS_HINT, toplevel } from "./git.ts";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A repository whose .gitattributes sends *.bin through Git LFS, and a PATH that has git but no git-lfs. */
function lfsRepo(): { repo: string; path: string } {
  const base = mkdtempSync(join(tmpdir(), "canon-lfs-")); dirs.push(base);
  const bin = join(base, "bin");
  mkdirSync(bin);
  symlinkSync(Bun.which("git")!, join(bin, "git"));
  const repo = join(base, "repo");
  mkdirSync(repo);
  for (const args of [["init", "-q"], ["config", "filter.lfs.process", "git-lfs filter-process"], ["config", "filter.lfs.required", "true"], ["config", "filter.lfs.clean", "git-lfs clean -- %f"]]) expect(git(repo, ...args).ok).toBe(true);
  writeFileSync(join(repo, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
  writeFileSync(join(repo, "a.bin"), "data\n");
  writeFileSync(join(repo, "a.txt"), "text\n");
  return { repo, path: bin };
}

test("BR-2650: a git command that fails because git-lfs is missing says so and how to install it; another git failure does not", () => {
  const { repo, path } = lfsRepo();
  const lfs = gitEnv(repo, { PATH: path }, "add", "a.bin");
  expect(lfs.ok).toBe(false);
  if (!lfs.ok) {
    expect(lfs.error.message).toContain("git-lfs: command not found");
    expect(lfs.error.message.endsWith(`\n${LFS_HINT}`)).toBe(true);
  }
  expect(gitEnv(repo, { PATH: path }, "add", "a.txt").ok).toBe(true);
  const other = gitEnv(repo, { PATH: path }, "rev-parse", "--verify", "no-such-ref");
  expect(other.ok).toBe(false);
  if (!other.ok) expect(other.error.message).not.toContain("git-lfs");
});

test("BR-2022: a git command in a directory that is gone fails as a result naming the directory, never throws", () => {
  const base = mkdtempSync(join(tmpdir(), "canon-gone-")); dirs.push(base);
  const gone = join(base, "removed-worktree");
  const r = git(gone, "status", "--porcelain");
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.error).toEqual({ code: "io", message: `git status --porcelain: ${gone} does not exist` });
});

test("BR-2686 #281: toplevel from inside the git directory finds the work tree that directory belongs to; a bare repository keeps git's error", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "canon-toplevel-"))); dirs.push(base);
  const repo = join(base, "repo");
  mkdirSync(repo);
  for (const args of [["init", "-q", "-b", "main"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"], ["worktree", "add", "-q", "-b", "w", join(base, "wt")]]) expect(git(repo, ...args).ok).toBe(true);
  const logs = join(repo, ".git", "canon", "logs");
  mkdirSync(logs, { recursive: true });
  const linkedLogs = join(repo, ".git", "worktrees", "wt", "logs");
  mkdirSync(linkedLogs, { recursive: true });
  const at = (cwd: string) => { const r = toplevel(cwd); return r.ok ? r.value : r.error.message; };
  expect([at(repo), at(join(repo, ".git")), at(logs), at(join(base, "wt")), at(join(repo, ".git", "worktrees", "wt")), at(linkedLogs)]).toEqual([repo, repo, repo, join(base, "wt"), join(base, "wt"), join(base, "wt")]);
  const bare = join(base, "bare.git");
  expect(git(base, "init", "-q", "--bare", bare).ok).toBe(true);
  expect(at(bare)).toContain("fatal: this operation must be run in a work tree");
});

test("BR-2686 #358: toplevel from the primary checkout's git directory finds the root while another process is half way through git worktree add", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "canon-toplevel-"))); dirs.push(base);
  const repo = join(base, "repo");
  mkdirSync(repo);
  // reason: no commit, so no detached auto-maintenance that may prune the half-made registration below
  expect(git(repo, "init", "-q", "-b", "main").ok).toBe(true);
  const logs = join(repo, ".git", "canon", "logs");
  mkdirSync(logs, { recursive: true });
  // the moment D-33 measured: git has written the registration's gitdir but not yet its commondir
  const half = join(repo, ".git", "worktrees", "half");
  mkdirSync(half, { recursive: true });
  writeFileSync(join(half, "gitdir"), `${join(base, "half", ".git")}\n`);
  writeFileSync(join(half, "commondir"), "");
  expect(git(repo, "worktree", "list", "--porcelain").ok).toBe(false);
  const r = toplevel(logs);
  expect(r.ok ? r.value : r.error.message).toBe(repo);
});
