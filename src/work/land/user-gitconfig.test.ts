import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { project, sh } from "../testkit.ts";
import { spawnGit } from "../../kernel/git-launch.ts";

// scripts/test.sh runs every test with one fixed git config, so a user's own git settings never meet canon's git calls
// (C-223). This file alone points the canon it spawns, and the git it runs, at a config with settings that change what git
// does or prints: fast-forward-only merges, rebasing pulls, quoted non-ASCII paths, auto-stash on rebase, another default branch.

const TIMED = 60_000;
const CLI = join(import.meta.dir, "../../invocation/main.ts");

function unusualGitEnv(): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "canon-user-gitconfig-"));
  writeFileSync(join(dir, "empty"), "");
  writeFileSync(
    join(dir, "gitconfig"),
    [
      "[user]", "\tname = u", "\temail = u@u",
      "[init]", "\tdefaultBranch = trunk",
      "[merge]", "\tff = only",
      "[pull]", "\trebase = true",
      "[core]", "\tquotePath = true", `\texcludesFile = ${dir}/empty`, `\tattributesFile = ${dir}/empty`,
      "[rebase]", "\tautoStash = true",
      "[commit]", "\tgpgSign = false",
      "[advice]", "\tdetachedHead = false", "\tstatusHints = false", "\tskippedCherryPicks = false",
      "",
    ].join("\n"),
  );
  return { GIT_CONFIG_GLOBAL: join(dir, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
}

describe("canon's git flows under a user's unusual git config", () => {
  test("BR-2012, BR-2014, BR-2015, BR-2019: start, commit, land with the floor after a rebase onto a moved main, and clean, under a user's unusual git config", async () => {
    const env = unusualGitEnv();
    const root = project();

    const canon = (cwd: string, ...args: string[]) => {
      const r = Bun.spawnSync(["bun", CLI, ...args], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, ...env, CANON_ACTOR: "agent:a" } });
      return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
    };
    const git = (cwd: string, ...args: string[]) => {
      const r = spawnGit(args, { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, ...env } });
      if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
      return r.stdout.toString().trim();
    };
    // the config really is in effect for what this test runs
    expect(git(root, "config", "--get", "core.quotePath")).toBe("true");
    expect(git(root, "config", "--get", "merge.ff")).toBe("only");

    /** `canon work start --title`, then the sections a landing requires (BR-2035, BR-2091), committed with the user's git. */
    const start = (title: string) => {
      const r = canon(root, "work", "start", "--title", title, "--owner-gate", "none: test fixture", "--advances", "none: test fixture");
      expect({ code: r.code, err: r.err }).toEqual({ code: 0, err: expect.any(String) });
      const change = /\bC-\d+\b/.exec(r.out + r.err)![0];
      const wt = sh(root, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9)).find((p) => existsSync(join(p, "canon/changes")) && readdirSync(join(p, "canon/changes")).some((f) => f.startsWith(`${change}-`) || f === `${change}.md`))!;
      const dir = join(wt, "canon/changes");
      const file = readdirSync(dir).find((f) => f.startsWith(`${change}-`) || f === `${change}.md`)!;
      const text = readFileSync(join(dir, file), "utf8");
      writeFileSync(join(dir, file), text.slice(0, text.indexOf("---\n", 4) + 4) + `\n## 为什么\n\n${title}.\n\n## 要改什么\n\n${title}.\n\n## 教训\n\n无。\n\n## 任务\n\n- [x] ${title}\n`);
      git(wt, "commit", "-q", "-a", "-m", `${change}: sections`);
      return { change, wt };
    };

    // two changes from the same main; each adds a file whose name core.quotePath prints quoted
    const a = start("First");
    const b = start("Second");
    writeFileSync(join(a.wt, "文档 a.txt"), "a\n");
    git(a.wt, "add", "-A");
    git(a.wt, "commit", "-q", "-m", "add 文档 a");
    writeFileSync(join(b.wt, "文档 b.txt"), "b\n");
    git(b.wt, "add", "-A");
    git(b.wt, "commit", "-q", "-m", "add 文档 b");

    const first = canon(a.wt, "work", "land", "--finish");
    expect({ code: first.code, err: first.err }).toEqual({ code: 0, err: expect.any(String) });
    const movedMain = git(root, "rev-parse", "main");

    // main moved under the second change: its landing rebases onto it, runs the floor and fast-forwards main
    const second = canon(b.wt, "work", "land", "--finish");
    expect({ code: second.code, err: second.err }).toEqual({ code: 0, err: expect.any(String) });
    expect(git(root, "merge-base", "--is-ancestor", movedMain, "main")).toBe("");
    const tree = git(root, "-c", "core.quotePath=false", "ls-tree", "-r", "--name-only", "main").split("\n");
    expect(tree).toContain("文档 a.txt");
    expect(tree).toContain("文档 b.txt");
    expect(git(root, "status", "--porcelain")).toBe("");

    // a red floor still keeps main where it was under this config (BR-2014)
    const red = start("Red");
    writeFileSync(join(red.wt, "FAIL"), "x\n");
    git(red.wt, "add", "FAIL");
    git(red.wt, "commit", "-q", "-m", "red");
    const before = git(root, "rev-parse", "main");
    expect(canon(red.wt, "work", "land").code).toBe(1);
    expect(git(root, "rev-parse", "main")).toBe(before);

    // a conflicting rebase is refused and the work kept as it was, with no auto-stash left behind (BR-2015)
    const c = start("Conflict");
    const d = start("Conflict too");
    writeFileSync(join(c.wt, "app.txt"), "c\n");
    git(c.wt, "commit", "-q", "-a", "-m", "c");
    writeFileSync(join(d.wt, "app.txt"), "d\n");
    git(d.wt, "commit", "-q", "-a", "-m", "d");
    expect(canon(c.wt, "work", "land", "--finish").code).toBe(0);
    const dHead = git(d.wt, "rev-parse", "HEAD");
    const conflict = canon(d.wt, "work", "land");
    expect(conflict.code).not.toBe(0);
    expect(conflict.err).toContain("conflicts in: app.txt");
    expect(git(d.wt, "rev-parse", "HEAD")).toBe(dHead);
    expect(git(d.wt, "status", "--porcelain")).toBe("");
    expect(git(d.wt, "stash", "list")).toBe("");

    // the landed worktrees are cleaned (BR-2019)
    const cleaned = canon(root, "work", "clean", a.change, b.change);
    expect({ code: cleaned.code, err: cleaned.err }).toEqual({ code: 0, err: expect.any(String) });
    expect(existsSync(a.wt)).toBe(false);
    expect(existsSync(b.wt)).toBe(false);
  }, TIMED);
});
