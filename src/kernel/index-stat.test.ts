import { afterEach, expect, test } from "bun:test";
import { copyFileSync, lutimesSync, mkdirSync, renameSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, gitEnv } from "./git.ts";
import { restampIndex } from "./index-stat.ts";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const FILES = ["a.txt", "src/b.txt", "src/deep/c.txt", "src/deep/d.txt"];
/** A whole second, so the mtime git records has no nanoseconds a copy could lose. */
const WHEN = 1_700_000_000;

function must(r: { ok: boolean; error?: { message: string } }): void {
  if (!r.ok) throw new Error(r.error!.message);
}

/**
 * A repository whose index is `version`, with or without `index.skipHash`, and a second worktree at the same commit whose
 * files are copies (new inode and ctime, same mtime and size) and whose index is a copy of the first one's: what a clone
 * of the template looks like (C-850).
 */
function copied(version: 2 | 4, skipHash: boolean): { repo: string; wt: string; index: string } {
  const base = mkdtempSync(join(tmpdir(), "canon-restamp-")); dirs.push(base);
  const repo = join(base, "repo");
  mkdirSync(join(repo, "src", "deep"), { recursive: true });
  must(git(repo, "init", "-q", "-b", "main"));
  must(git(repo, "config", "index.skipHash", String(skipHash)));
  for (const f of FILES) writeFileSync(join(repo, f), `content of ${f}\n`);
  symlinkSync("a.txt", join(repo, "link"));
  for (const f of FILES) utimesSync(join(repo, f), WHEN, WHEN);
  lutimesSync(join(repo, "link"), WHEN, WHEN);
  must(git(repo, "add", "-A"));
  must(git(repo, "commit", "-qm", "one"));
  must(git(repo, "update-index", "--index-version", String(version)));
  must(git(repo, "status", "--porcelain"));
  const wt = join(base, "wt");
  must(git(repo, "worktree", "add", "-q", "--no-checkout", "--detach", wt, "HEAD"));
  for (const f of FILES) {
    mkdirSync(join(wt, f, ".."), { recursive: true });
    copyFileSync(join(repo, f), join(wt, f));
    utimesSync(join(wt, f), WHEN, WHEN);
  }
  symlinkSync("a.txt", join(wt, "link"));
  lutimesSync(join(wt, "link"), WHEN, WHEN);
  const index = git(wt, "rev-parse", "--path-format=absolute", "--git-path", "index");
  must(index);
  if (!index.ok) throw new Error("unreachable");
  copyFileSync(join(repo, ".git", "index"), index.value);
  return { repo, wt, index: index.value };
}

// reason: git() trims its output, so the first line of `git status --porcelain` loses its leading space
/** How many index entries a default-checked `git status` in `wt` hashed again (trace2's refresh/sum_scan). */
function rescanned(wt: string): number {
  const trace = join(wt, "..", `trace-${Math.random().toString(36).slice(2)}.log`);
  const r = gitEnv(wt, { GIT_TRACE2_PERF: trace }, "status", "--porcelain");
  must(r);
  const counts = [...readFileSync(trace, "utf8").matchAll(/sum_scan:(\d+)/g)].map((m) => Number(m[1]));
  return counts.reduce((a, b) => a + b, 0);
}

// reason: git writes version 3 only for entries with extended flags (skip-worktree, intent-to-add), which are refused
for (const version of [2, 4] as const) {
  for (const skipHash of [false, true]) {
    test(`BR-2705: a copied index v${version} (skipHash ${skipHash ? "on" : "off"}) re-stamped with the copies' stat is clean under git's default check and hashes nothing`, () => {
      const { wt, index } = copied(version, skipHash);
      expect(rescanned(join(wt, "..", "repo"))).toBe(0);
      const trailerBefore = readFileSync(index).subarray(-20);
      const r = restampIndex(wt, index);
      expect(r).toEqual({ ok: true, value: { restamped: FILES.length + 1, left: 0 } });
      const raw = readFileSync(index);
      expect(raw.readUInt32BE(4)).toBe(version);
      // reason: with index.skipHash git writes no checksum; a re-stamped index keeps it that way
      expect(raw.subarray(-20).every((b) => b === 0)).toBe(skipHash);
      if (!skipHash) expect(raw.subarray(-20).equals(trailerBefore)).toBe(false);
      expect(rescanned(wt)).toBe(0);
      expect(git(wt, "status", "--porcelain")).toEqual({ ok: true, value: "" });
      const debug = git(wt, "ls-files", "--debug", "src/deep/c.txt");
      must(debug);
      if (debug.ok) expect(debug.value).toContain(`ino: ${statSync(join(wt, "src/deep/c.txt")).ino}`);
    });
  }
}

test("BR-2705: without re-stamping, git's default check hashes every copied file once (why the index is re-stamped)", () => {
  const { wt } = copied(2, false);
  expect(rescanned(wt)).toBe(FILES.length + 1);
});

test("BR-2705: an entry whose file has another mtime or size is left for git to check, and git finds the change", () => {
  const { wt, index } = copied(4, true);
  writeFileSync(join(wt, "a.txt"), "changed and longer\n");
  writeFileSync(join(wt, "src/b.txt"), "content of src/b.tx_\n");
  rmSync(join(wt, "src/deep/d.txt"));
  const r = restampIndex(wt, index);
  expect(r).toEqual({ ok: true, value: { restamped: 2, left: 3 } });
  expect(git(wt, "status", "--porcelain")).toEqual({ ok: true, value: "M a.txt\n M src/b.txt\n D src/deep/d.txt" });
});

/** Waits until the wall clock is in a later whole second than now: git compares ctime to the second (no USE_NSEC on macOS). */
function nextSecond(): void {
  const now = Math.floor(Date.now() / 1000);
  while (Math.floor(Date.now() / 1000) === now) Bun.sleepSync(20);
}

test("BR-2705: after re-stamping, a same-size edit that keeps the exact mtime is still seen by git's default check", () => {
  for (const version of [2, 4] as const) {
    const { wt, index } = copied(version, version === 4);
    must(restampIndex(wt, index));
    expect(git(wt, "status", "--porcelain")).toEqual({ ok: true, value: "" });
    // an editor's atomic save: a new inode, same size, mtime put back
    const c = join(wt, "src/deep/c.txt");
    writeFileSync(`${c}.tmp`, "CONTENT OF src/deep/c.txt\n");
    renameSync(`${c}.tmp`, c);
    utimesSync(c, WHEN, WHEN);
    // an edit in place a second later: same inode, same size, mtime put back, only the ctime moves
    nextSecond();
    const d = join(wt, "src/deep/d.txt");
    writeFileSync(d, "CONTENT OF src/deep/d.txt\n");
    utimesSync(d, WHEN, WHEN);
    expect(statSync(d).mtimeMs).toBe(WHEN * 1000);
    expect(git(wt, "status", "--porcelain")).toEqual({ ok: true, value: "M src/deep/c.txt\n M src/deep/d.txt" });
    // reason: the relaxed check the re-stamp replaces misses both edits (C-850)
    expect(git(wt, "-c", "core.checkStat=minimal", "-c", "core.trustctime=false", "diff-files", "--name-only")).toEqual({ ok: true, value: "" });
  }
});

test("BR-2705: an index it does not know how to re-stamp is refused, never guessed at", () => {
  const split = copied(2, false);
  must(git(split.repo, "update-index", "--split-index"));
  copyFileSync(join(split.repo, ".git", "index"), split.index);
  const a = restampIndex(split.wt, split.index);
  expect(a.ok).toBe(false);
  if (!a.ok) expect(a.error.message).toContain("is a split index");

  const skip = copied(2, false);
  must(git(skip.repo, "update-index", "--skip-worktree", "a.txt"));
  copyFileSync(join(skip.repo, ".git", "index"), skip.index);
  const b = restampIndex(skip.wt, skip.index);
  expect(b.ok).toBe(false);
  if (!b.ok) expect(b.error.message).toContain("skip-worktree");

  const damaged = copied(2, false);
  const raw = readFileSync(damaged.index);
  raw[raw.length - 30] = raw[raw.length - 30]! ^ 0xff;
  writeFileSync(damaged.index, raw);
  const c = restampIndex(damaged.wt, damaged.index);
  expect(c.ok).toBe(false);
  if (!c.ok) expect(c.error.message).toContain("checksum");

  const short = copied(4, true);
  const whole = readFileSync(short.index);
  writeFileSync(short.index, Buffer.concat([whole.subarray(0, 60), Buffer.alloc(20)]));
  const d = restampIndex(short.wt, short.index);
  expect(d.ok).toBe(false);
  if (!d.ok) expect(d.error.message).toContain("ends inside entry");

  // reason: a refused index is left exactly as it was
  const before = readFileSync(split.index);
  expect(restampIndex(split.wt, split.index).ok).toBe(false);
  expect(readFileSync(split.index).equals(before)).toBe(true);
});
