import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BRIEF_COMMAND, CHECK_AS_COMMAND, GOAL_COMMAND, MODEL_COMMAND, OWNER_RECORD_COMMAND, RECORD_COMMAND, RESTATEMENT_COMMAND, RESTATEMENT_MATCHER, SNAPSHOT_COMMAND, planUnhook } from "./hook.ts";
import { CoordDb } from "../work/db.ts";
import { enqueue, tryTurn } from "../work/land/queue/queue.ts";
import { spawnGit } from "../kernel/git-launch.ts";

/** The PreToolUse entry canon installs (BR-2185); a project with canon's current settings has it. */
const SNAPSHOT_ENTRY = { matcher: "Bash", hooks: [{ type: "command", command: SNAPSHOT_COMMAND }] };
/** The PreToolUse entry that checks --as (BR-2343); a project with canon's current settings has it. */
const CHECK_AS_ENTRY = { matcher: "Bash", hooks: [{ type: "command", command: CHECK_AS_COMMAND }] };
/** The PostToolUse entry canon installs (BR-2274); a project with canon's current settings has it. */
const RECORD_ENTRY = { matcher: "AskUserQuestion", hooks: [{ type: "command", command: RECORD_COMMAND }] };
const RESTATEMENT_ENTRY = { matcher: RESTATEMENT_MATCHER, hooks: [{ type: "command", command: RESTATEMENT_COMMAND }] };
const GOAL_ENTRY = { hooks: [{ type: "command", command: GOAL_COMMAND }] };
/** The model record canon adds to SessionStart and PostModelSwitch (BR-2533). */
const MODEL_ENTRY = { hooks: [{ type: "command", command: MODEL_COMMAND }] };
/** The owner inbox record canon adds to UserPromptSubmit (BR-2691). */
const OWNER_ENTRY = { hooks: [{ type: "command", command: OWNER_RECORD_COMMAND }] };
/** The worktree setting canon installs (BR-2264); a project with canon's current settings has it. */
const WORKTREE = { baseRef: "head" };

const MAIN = join(import.meta.dir, "..", "invocation", "main.ts");

function dir(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "canon-update-"));
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), text);
  }
  return root;
}

function canon(cwd: string, env: Record<string, string>, ...args: string[]) {
  const r = Bun.spawnSync(["bun", MAIN, ...args], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CANON_ACTOR: "agent:test", ...env } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

const git = (cwd: string, ...args: string[]) => spawnGit(args, { cwd, stdout: "pipe", stderr: "pipe" }).stdout.toString().trim();

/** Commits the index onto main past canon's guard, as a fixture standing in for a landed change (BR-2123). */
function commitOnMain(root: string, message: string) {
  const c = git(root, "commit-tree", git(root, "write-tree"), "-p", "HEAD", "-m", message);
  spawnGit(["update-ref", "refs/heads/main", c], { cwd: root, env: { ...process.env, CANON_LAND_MAIN: c } });
}

/** A canon project initialised from a fixture skills source and committed on main. */
function project() {
  const src = dir({ "canon-a/SKILL.md": "a v1\n", "canon-b/SKILL.md": "b v1\n" });
  const root = mkdtempSync(join(tmpdir(), "canon-update-repo-"));
  for (const args of [["init", "-q", "-b", "main"], ["config", "user.email", "t@t"], ["config", "user.name", "t"]]) git(root, ...args);
  const env = { CANON_SKILLS_SOURCE: src };
  expect(canon(root, env, "init", "--floor", "true").code).toBe(0);
  writeFileSync(join(root, "canon/config.yaml"), 'floor: "true"\ntests: []\nreview: none\n'); // the updates land skill changes without a reviewer, on purpose (BR-2074)
  git(root, "add", "-A");
  git(root, "commit", "-qm", "init");
  // links_since names the first commit, so only what a test changes is out of date (BR-2452)
  writeFileSync(join(root, "canon/config.yaml"), `floor: "true"\ntests: []\nreview: none\nlinks_since: "${git(root, "rev-parse", "HEAD")}"\n`);
  git(root, "add", "-A");
  commitOnMain(root, "links_since");
  return { src, root, env };
}

describe("finding and applying updates", () => {
  test("BR-2084: --check reports up to date, then lists what is out of date (and what was edited here) with exit 1", () => {
    const { src, root, env } = project();
    const ok = canon(root, env, "update", "--check");
    expect([ok.code, ok.out]).toEqual([0, expect.stringContaining("up to date")]);
    writeFileSync(join(src, "canon-a/SKILL.md"), "a v2\n");
    writeFileSync(join(root, ".claude/skills/canon-b/SKILL.md"), "b edited here\n");
    writeFileSync(join(src, "canon-b/SKILL.md"), "b v2\n");
    const r = canon(root, env, "update", "--check");
    expect(r.code).toBe(1);
    expect(r.out).toContain("skill canon-a/SKILL.md");
    expect(r.out).toContain("skill canon-b/SKILL.md  (edited in this project)");
    expect(readFileSync(join(root, ".claude/skills/canon-a/SKILL.md"), "utf8")).toBe("a v1\n"); // --check changes nothing
  });

  test("BR-2084: --check only reads: it does not create the coordination database", () => {
    const { root, env } = project();
    expect(existsSync(join(root, ".git/canon/state.db"))).toBe(false);
    expect(canon(root, env, "update", "--check").code).toBe(0);
    expect(existsSync(join(root, ".git/canon"))).toBe(false);
  });

  test("BR-2084 BR-2087: a project without the session hook is out of date", () => {
    const { root, env } = project();
    writeFileSync(join(root, ".claude/settings.json"), JSON.stringify({ permissions: { allow: [] } }));
    const r = canon(root, env, "update", "--check");
    expect(r.code).toBe(1);
    expect(r.out).toContain("hook: canon brief at session start");
  });

  test("BR-2085: brief and work start print one notice line when something is out of date, and nothing about it when current", () => {
    const { src, root, env } = project();
    expect(canon(root, env, "brief").out).not.toContain("out of date");
    writeFileSync(join(src, "canon-a/SKILL.md"), "a v2\n");
    const b = canon(root, env, "brief").out;
    expect(b.split("\n").filter((l) => l.includes("out of date"))).toEqual([expect.stringContaining("tell the user; when they want it, run `canon update`")]);
    expect(canon(root, env, "work", "start", "--owner-gate", "none: test", "--advances", "none: test", "--title", "Other work").out).toContain("canon update");
    expect(readFileSync(join(root, ".claude/skills/canon-a/SKILL.md"), "utf8")).toBe("a v1\n"); // discovery never updates
  });

  test("BR-2084 BR-2085: a project without canon/architecture.md is out of date: --check lists it, brief and work start say so", () => {
    const { root, env } = project();
    git(root, "rm", "-q", "canon/architecture.md");
    commitOnMain(root, "no overview");
    git(root, "reset", "-q", "--hard", "main");
    const r = canon(root, env, "update", "--check");
    expect(r.code).toBe(1);
    expect(r.out).toContain("file canon/architecture.md: missing");
    expect(canon(root, env, "brief").out.split("\n").filter((l) => l.includes("out of date"))).toEqual([expect.stringContaining("1 item(s)")]);
    expect(existsSync(join(root, "canon/architecture.md"))).toBe(false); // discovery never writes it
  });

  test("BR-2086: when install and staging leave no difference (a missing local overview already on main), update releases its chore, worktree and branch, says there is nothing to land and exits 0, with no commit", () => {
    const { root, env } = project();
    const before = git(root, "rev-parse", "main");
    rmSync(join(root, "canon/architecture.md"));
    const r = canon(root, env, "update");
    expect(r.code).toBe(0);
    expect((r.out + r.err).split("\n")).toContain("no project file changes to land");
    // the chore was started, so there was something to release
    expect(r.out + r.err).toMatch(/chore-[0-9a-f-]+/);
    expect(git(root, "rev-parse", "main")).toBe(before);
    expect(git(root, "branch", "--list", "chore/*")).toBe("");
    expect(git(root, "worktree", "list", "--porcelain")).not.toContain("/chore-");
    const worktrees = `${root}.worktrees`;
    expect(existsSync(worktrees) ? readdirSync(worktrees).filter((d) => d.startsWith("chore-")) : []).toEqual([]);
    const db = CoordDb.open(join(root, ".git/canon/state.db"), root);
    if (!db.ok) throw new Error(db.error.message);
    expect(db.value.db.query("SELECT subject FROM claims WHERE subject LIKE 'chore-%'").all()).toEqual([]);
    db.value.close();
    const status = canon(root, env, "work", "status", "--json");
    expect(status.code).toBe(0);
    expect((JSON.parse(status.out) as { chores: unknown[] }).chores).toEqual([]);
  });

  test("BR-2086: update writes the headings-only template for a missing overview in a change and lands it; once there, a second update does nothing", () => {
    const { root, env } = project();
    git(root, "rm", "-q", "canon/architecture.md");
    commitOnMain(root, "no overview");
    git(root, "reset", "-q", "--hard", "main");
    const r = canon(root, env, "update");
    expect(r.out + r.err).toMatch(/updated to \w+ in chore-[0-9a-f-]+, landed/);
    expect(r.code).toBe(0);
    // the update lands through the normal steps; nothing in it needs a review here, so no review after landing is queued (BR-2441)
    expect(r.out + r.err).not.toContain("reviewed after the landing");
    expect(git(root, "show", "main:canon/architecture.md")).toBe("---\ntitle: 架构总览\n---\n# 架构总览\n\n## 上下文\n\n## 容器\n\n## 主要流程");
    expect(canon(root, env, "update", "--check").code).toBe(0);
    expect(canon(root, env, "update").out).toContain("up to date");
  });

  test("BR-2086: update never overwrites an overview the project has, and does not list it as out of date", () => {
    const { src, root, env } = project();
    const mine = "---\ntitle: 架构总览\n---\n# 架构总览\n\n## 容器\n\n- `src/app`\n";
    writeFileSync(join(root, "canon/architecture.md"), mine);
    git(root, "add", "-A");
    commitOnMain(root, "my overview");
    git(root, "reset", "-q", "--hard", "main");
    writeFileSync(join(src, "canon-a/SKILL.md"), "a v2\n");
    expect(canon(root, env, "update", "--check").out).not.toContain("architecture.md");
    expect(canon(root, env, "update").code).toBe(0);
    expect(git(root, "show", "main:canon/architecture.md")).toBe(mine.trim());
  });

  /** Commits `config` as canon/config.yaml on main of `root` and checks it out. */
  const setConfig = (root: string, config: string) => {
    writeFileSync(join(root, "canon/config.yaml"), config);
    git(root, "add", "-A");
    commitOnMain(root, "config");
    git(root, "reset", "-q", "--hard", "main");
  };

  test("BR-2452 BR-2084: a config without links_since is out of date; update writes main's commit at the end in a change, keeps every other line, and is then current", () => {
    const { root, env } = project();
    const mine = '# my note\nfloor: "true"\ntests: []\nreview: none\n';
    setConfig(root, mine);
    const check = canon(root, env, "update", "--check");
    expect(check.code).toBe(1);
    expect(check.out).toContain("config canon/config.yaml: links_since missing");
    expect(readFileSync(join(root, "canon/config.yaml"), "utf8")).toBe(mine); // --check writes nothing
    const tip = git(root, "rev-parse", "main");
    const r = canon(root, env, "update");
    expect([r.code, r.out + r.err]).toEqual([0, expect.stringMatching(/updated to \w+ in chore-[0-9a-f-]+, landed/)]);
    const landed = git(root, "show", "main:canon/config.yaml");
    expect(landed.startsWith(mine)).toBe(true);
    expect(landed.endsWith(`\nlinks_since: "${tip}"`)).toBe(true);
    expect(landed.split("\n").at(-2)).toMatch(/^# /); // the comment above it
    expect(canon(root, env, "update", "--check").code).toBe(0);
    expect(canon(root, env, "links", "list").code).toBe(0);
  });

  test("BR-2452: links_since written as null is replaced in place, so the file has one links_since", () => {
    const { root, env } = project();
    setConfig(root, 'floor: "true"\nlinks_since: null\ntests: []\nreview: none\n');
    expect(canon(root, env, "update", "--check").out).toContain("links_since missing");
    const tip = git(root, "rev-parse", "main");
    expect(canon(root, env, "update").code).toBe(0);
    expect(git(root, "show", "main:canon/config.yaml")).toBe(`floor: "true"\nlinks_since: "${tip}"\ntests: []\nreview: none`);
  });

  test("BR-2452: an existing links_since is never changed, also when the update lands for something else", () => {
    const { src, root, env } = project();
    const before = git(root, "show", "main:canon/config.yaml");
    expect(canon(root, env, "update", "--check").out).not.toContain("links_since");
    writeFileSync(join(src, "canon-a/SKILL.md"), "a v2\n");
    expect(canon(root, env, "update").code).toBe(0);
    expect(git(root, "show", "main:.claude/skills/canon-a/SKILL.md")).toBe("a v2");
    expect(git(root, "show", "main:canon/config.yaml")).toBe(before);
  });

  test("BR-2452: with no commit on main links_since is not out of date", () => {
    const src = dir({ "canon-a/SKILL.md": "a v1\n" });
    const root = mkdtempSync(join(tmpdir(), "canon-update-unborn-"));
    git(root, "init", "-q", "-b", "main");
    const env = { CANON_SKILLS_SOURCE: src };
    expect(canon(root, env, "init", "--floor", "true").code).toBe(0);
    const check = canon(root, env, "update", "--check");
    expect(check.code).toBe(0);
    expect(check.out + check.err).not.toContain("links_since");
  });

  test("BR-2085 BR-2195: when the skills source is missing or the manifest is broken, brief says it cannot check, and why", () => {
    const { root, env } = project();
    const missing = canon(root, { CANON_SKILLS_SOURCE: join(root, "no-such-skills") }, "brief");
    expect(missing.out.split("\n").filter((l) => l.includes("cannot check"))).toEqual([expect.stringContaining("canon project files: cannot check for updates (cannot find canon's skills")]);
    writeFileSync(join(root, ".claude/skills/.canon-skills.json"), "{ broken");
    expect(canon(root, env, "brief").out).toContain("canon project files: cannot check for updates (.claude/skills/.canon-skills.json is not valid JSON");
  });

  test("BR-2196: update writes the change's title, sections and commit message itself", () => {
    const { src, root, env } = project();
    writeFileSync(join(src, "canon-a/SKILL.md"), "a v2\n");
    writeFileSync(join(root, ".claude/settings.json"), "{}\n");
    git(root, "add", "-A");
    commitOnMain(root, "no session hook");
    const version = canon(root, env, "update", "--check").out.match(/version (\w+)/)![1];
    const r = canon(root, env, "update");
    expect(r.code).toBe(0);
    const change = r.out.match(/in (chore-[0-9a-f-]+), landed/)![1]!;
    expect(git(root, "log", "--format=%s", "main")).toContain(`Update canon project files to ${version} (${change})`);
    expect(git(root, "ls-tree", "--name-only", "main", "canon/changes/")).toBe("canon/changes/C-1.md"); // the light change file its landing wrote (BR-2458)
    const text = git(root, "log", "-1", "--format=%B", "main~1");
    expect(text).toContain(`Update canon project files to ${version} (${change})`);
    expect(text).toContain("- skill canon-a/SKILL.md\n- hook: canon brief at session start (.claude/settings.json)");
    expect(text).toContain('- setting: worktree.baseRef "head"');
  });

  test("BR-2086: update lands as its own change through the normal landing, and is a no-op when current", () => {
    const { src, root, env } = project();
    writeFileSync(join(src, "canon-a/SKILL.md"), "a v2\n");
    const r = canon(root, env, "update");
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/updated to \w+ in chore-[0-9a-f-]+, landed/);
    expect(r.out).toContain("canon now reads JUnit test reports (D-64)"); // what a project must have in canon/config.yaml (BR-2086)
    expect(r.out).toContain("bun test {file} --reporter=junit --reporter-outfile={report}");
    expect(git(root, "show", "main:.claude/skills/canon-a/SKILL.md")).toBe("a v2");
    expect(git(root, "log", "-1", "--format=%s", "main~1")).toMatch(/^Update canon project files to \w+ \(chore-[0-9a-f-]+\)$/);
    // the chore is a light change: its file is written in its close commit, and main has no open commit (BR-2086, BR-2458)
    const chore = r.out.match(/in (chore-[0-9a-f-]+), landed/)![1]!;
    expect(git(root, "log", "-1", "--format=%s", "main")).toBe(`canon: close ${chore}`);
    expect(git(root, "show", "main:canon/changes/C-1.md")).toContain(`chore: ${chore}`);
    expect(git(root, "log", "--format=%s", "main")).not.toContain("canon: open");
    expect(canon(root, env, "update", "--check").code).toBe(0);
    expect(canon(root, env, "update").out).toContain("up to date");
  });

  test("BR-2086 BR-2410: an update that changes a SKILL.md lands where canon/config.yaml sets no review: canon's own files need no duplicate review", () => {
    const { src, root, env } = project();
    writeFileSync(join(root, "canon/config.yaml"), 'floor: "true"\ntests: []\n');
    git(root, "add", "-A");
    commitOnMain(root, "no reviewer");
    writeFileSync(join(src, "canon-a/SKILL.md"), "a v2\n");
    const r = canon(root, env, "update");
    expect([r.code, r.err]).toEqual([0, expect.any(String)]);
    expect(git(root, "show", "main:.claude/skills/canon-a/SKILL.md")).toBe("a v2");
  });

  test("BR-2086 BR-2022: an update whose landing is refused exits 1 and keeps its change and worktree; one still queued at the timeout exits 75", () => {
    const refused = project();
    writeFileSync(join(refused.root, "canon/config.yaml"), 'floor: "false"\ntests: []\nreview: none\n');
    git(refused.root, "add", "-A");
    commitOnMain(refused.root, "a floor that fails");
    writeFileSync(join(refused.src, "canon-a/SKILL.md"), "a v2\n");
    const r = canon(refused.root, refused.env, "update");
    expect([r.code, r.err]).toEqual([1, expect.stringMatching(/the update chore-[0-9a-f-]+ did not land: floor/)]);
    const change = r.err.match(/chore-[0-9a-f-]+/)![0];
    expect(git(refused.root, "branch", "--list", `chore/${change.slice(6)}*`)).toContain(`chore/${change.slice(6)}`);
    expect(existsSync(join(refused.root, "..", `${refused.root.split("/").pop()}.worktrees`, change))).toBe(true);

    const queued = project();
    writeFileSync(join(queued.root, "canon/config.yaml"), 'floor: "true"\ntests: []\nland_timeout_minutes: 0.001\nreview: none\n');
    git(queued.root, "add", "-A");
    commitOnMain(queued.root, "a short queue wait");
    const db = CoordDb.open(join(queued.root, ".git/canon/state.db"), queued.root);
    if (!db.ok) throw new Error(db.error.message);
    expect(tryTurn(db.value, enqueue(db.value, "/elsewhere", "C-99", "agent:b")).mine).toBe(true); // someone else is landing
    writeFileSync(join(queued.src, "canon-a/SKILL.md"), "a v2\n");
    const t = canon(queued.root, queued.env, "update");
    expect([t.code, t.err]).toEqual([75, expect.stringContaining("landing(s) ahead; run `canon chore land`")]);
  });

  test("BR-2086: an update that would overwrite a file edited here is refused before any change is opened", () => {
    const { src, root, env } = project();
    writeFileSync(join(root, ".claude/skills/canon-b/SKILL.md"), "b edited here\n");
    git(root, "add", "-A");
    commitOnMain(root, "local edit");
    writeFileSync(join(src, "canon-b/SKILL.md"), "b v2\n");
    const r = canon(root, env, "update");
    expect(r.code).toBe(5);
    expect(r.err).toContain(".claude/skills/canon-b/SKILL.md");
    expect(existsSync(join(root, "..", `${root.split("/").pop()}.worktrees`))).toBe(false);
  });

  test("BR-2086 BR-2083: an update that would write through a symlink, or a manifest naming a path outside canon-*, is refused with 2 before any change is opened", () => {
    const worktrees = (root: string) => join(root, "..", `${root.split("/").pop()}.worktrees`);
    const branches = (root: string) => git(root, "branch", "--list", "change/*");
    const linked = project();
    const ext = dir({ "SKILL.md": "a v1\n" });
    rmSync(join(linked.root, ".claude/skills/canon-a"), { recursive: true });
    symlinkSync(ext, join(linked.root, ".claude/skills/canon-a"));
    git(linked.root, "add", "-A");
    commitOnMain(linked.root, "link");
    writeFileSync(join(linked.src, "canon-b/SKILL.md"), "b v2\n");
    const r = canon(linked.root, linked.env, "update");
    expect([r.code, r.err]).toEqual([2, expect.stringContaining(".claude/skills/canon-a is a symbolic link")]);
    expect([branches(linked.root), existsSync(worktrees(linked.root))]).toEqual(["", false]);

    const listed = project();
    const manifest = join(listed.root, ".claude/skills/.canon-skills.json");
    const m = JSON.parse(readFileSync(manifest, "utf8"));
    m.files["../outside.txt"] = "0".repeat(64);
    writeFileSync(manifest, JSON.stringify(m));
    writeFileSync(join(listed.src, "canon-b/SKILL.md"), "b v2\n");
    const l = canon(listed.root, listed.env, "update");
    expect([l.code, l.err]).toEqual([2, expect.stringContaining("lists paths canon never writes")]);
    expect([branches(listed.root), existsSync(worktrees(listed.root))]).toEqual(["", false]);
  });

  test("BR-2087 BR-2080: an invalid or symlinked settings.json refuses install and init with 2 before any skill is written", () => {
    const src = dir({ "canon-a/SKILL.md": "a\n" });
    for (const command of ["install", "init"]) {
      const root = mkdtempSync(join(tmpdir(), "canon-update-repo-"));
      git(root, "init", "-q");
      mkdirSync(join(root, ".claude"));
      writeFileSync(join(root, ".claude/settings.json"), "{ not json");
      const r = canon(root, { CANON_SKILLS_SOURCE: src }, command, "--floor", "true");
      expect([command, r.code]).toEqual([command, 2]);
      expect(readdirSync(join(root, ".claude"))).toEqual(["settings.json"]);
      expect(readFileSync(join(root, ".claude/settings.json"), "utf8")).toBe("{ not json");
      expect(existsSync(join(root, "canon"))).toBe(false);
    }
    const root = mkdtempSync(join(tmpdir(), "canon-update-repo-"));
    git(root, "init", "-q");
    mkdirSync(join(root, ".claude"));
    symlinkSync(join(mkdtempSync(join(tmpdir(), "canon-outside-")), "settings.json"), join(root, ".claude/settings.json"));
    expect(canon(root, { CANON_SKILLS_SOURCE: src }, "install").code).toBe(2);
    expect(readdirSync(join(root, ".claude"))).toEqual(["settings.json"]);
  });

  test("BR-2124: someone else's git hook is reported before an invalid settings.json: install and update exit 5", () => {
    const { root, env } = project();
    writeFileSync(join(root, ".git/hooks/reference-transaction"), "#!/bin/sh\nexit 0\n");
    writeFileSync(join(root, ".claude/settings.json"), "{ not json");
    for (const command of ["install", "update"]) {
      const r = canon(root, env, command);
      expect([command, r.code, r.err]).toEqual([command, 5, expect.stringContaining("was not written by canon")]);
    }
  });

  test("BR-2087: init merges the session hook into existing settings and keeps every other key", () => {
    const src = dir({ "canon-a/SKILL.md": "a\n" });
    const root = mkdtempSync(join(tmpdir(), "canon-update-repo-"));
    git(root, "init", "-q");
    mkdirSync(join(root, ".claude"), { recursive: true });
    writeFileSync(join(root, ".claude/settings.json"), JSON.stringify({ permissions: { allow: ["Bash(ls)"] }, hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo hi" }] }] } }));
    expect(canon(root, { CANON_SKILLS_SOURCE: src }, "init", "--floor", "true").code).toBe(0);
    const s = JSON.parse(readFileSync(join(root, ".claude/settings.json"), "utf8"));
    expect(s.permissions).toEqual({ allow: ["Bash(ls)"] });
    expect(s.hooks.SessionStart.map((e: { hooks: { command: string }[] }) => e.hooks[0]!.command)).toEqual(["echo hi", BRIEF_COMMAND, MODEL_COMMAND]);
    expect(BRIEF_COMMAND.startsWith("canon brief || echo ")).toBe(true);
    canon(root, { CANON_SKILLS_SOURCE: src }, "install");
    expect(JSON.parse(readFileSync(join(root, ".claude/settings.json"), "utf8")).hooks.SessionStart.length).toBe(3); // added once
    writeFileSync(join(root, ".claude/settings.json"), "{ not json");
    expect(canon(root, { CANON_SKILLS_SOURCE: src }, "install").code).toBe(2);
  });

  test("BR-2087 BR-2084: the old `canon brief` hook is reported once and rewritten in place, never added a second time", () => {
    const { root, env } = project();
    const old = { permissions: { allow: [] }, hooks: { SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "canon brief" }] }, { hooks: [{ type: "command", command: "echo hi" }] }] } };
    writeFileSync(join(root, ".claude/settings.json"), JSON.stringify(old));
    const r = canon(root, env, "update", "--check");
    expect(r.code).toBe(1);
    expect(r.out).toContain("hook: canon brief at session start, older form");
    expect(canon(root, env, "install").code).toBe(0);
    const s = JSON.parse(readFileSync(join(root, ".claude/settings.json"), "utf8"));
    expect(s).toEqual({ ...old, hooks: { SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: BRIEF_COMMAND }] }, old.hooks.SessionStart[1], MODEL_ENTRY], PreToolUse: [SNAPSHOT_ENTRY, CHECK_AS_ENTRY], PostToolUse: [RECORD_ENTRY, RESTATEMENT_ENTRY], Stop: [GOAL_ENTRY], PostModelSwitch: [MODEL_ENTRY], UserPromptSubmit: [OWNER_ENTRY] }, worktree: WORKTREE });
    canon(root, env, "install");
    expect(JSON.parse(readFileSync(join(root, ".claude/settings.json"), "utf8"))).toEqual(s);
    expect(canon(root, env, "update", "--check").code).toBe(0);
  });

  test("BR-2087: the hook command still tells the session about canon when canon is not on PATH or brief fails", () => {
    const empty = mkdtempSync(join(tmpdir(), "canon-no-path-"));
    const sh = (path: string) => Bun.spawnSync(["/bin/sh", "-c", BRIEF_COMMAND], { cwd: empty, stdout: "pipe", stderr: "pipe", env: { PATH: path } });
    const missing = sh(empty);
    expect(missing.exitCode).toBe(0);
    expect(missing.stdout.toString()).toContain("canon is not on PATH");
    expect(missing.stdout.toString()).toContain("do not edit the main branch directly");
    writeFileSync(join(empty, "canon"), "#!/bin/sh\necho 'canon brief failed: broken config'\nexit 2\n", { mode: 0o755 });
    const failing = sh(empty);
    expect(failing.exitCode).toBe(0);
    const out = failing.stdout.toString();
    expect(out.indexOf("canon brief failed: broken config")).toBe(0);
    expect(out).toContain("canon is not on PATH");
  });

  test("BR-2087: a settings.json or .claude that is a symlink, even a dangling one, is refused and nothing is written through it", () => {
    const src = dir({ "canon-a/SKILL.md": "a\n" });
    const outside = mkdtempSync(join(tmpdir(), "canon-outside-"));
    const root = mkdtempSync(join(tmpdir(), "canon-update-repo-"));
    git(root, "init", "-q");
    mkdirSync(join(root, ".claude"));
    symlinkSync(join(outside, "settings.json"), join(root, ".claude/settings.json")); // target does not exist yet
    expect(canon(root, { CANON_SKILLS_SOURCE: src }, "install").code).toBe(2);
    expect(existsSync(join(outside, "settings.json"))).toBe(false);
    const root2 = mkdtempSync(join(tmpdir(), "canon-update-repo-"));
    git(root2, "init", "-q");
    symlinkSync(outside, join(root2, ".claude"));
    expect(canon(root2, { CANON_SKILLS_SOURCE: src }, "install", "--force").code).toBe(2);
    expect(existsSync(join(outside, "settings.json"))).toBe(false);
  });

  test("BR-2185: init adds the snapshot hook before Bash calls next to the user's own PreToolUse entries, once", () => {
    const src = dir({ "canon-a/SKILL.md": "a\n" });
    const root = mkdtempSync(join(tmpdir(), "canon-update-repo-"));
    git(root, "init", "-q");
    mkdirSync(join(root, ".claude"), { recursive: true });
    const theirs = { matcher: "Edit", hooks: [{ type: "command", command: "echo edit" }] };
    writeFileSync(join(root, ".claude/settings.json"), JSON.stringify({ hooks: { PreToolUse: [theirs] } }));
    expect(canon(root, { CANON_SKILLS_SOURCE: src }, "init", "--floor", "true").code).toBe(0);
    const s = JSON.parse(readFileSync(join(root, ".claude/settings.json"), "utf8"));
    expect(s.hooks.PreToolUse).toEqual([theirs, SNAPSHOT_ENTRY, CHECK_AS_ENTRY]);
    expect(s.hooks.SessionStart[0].hooks[0].command).toBe(BRIEF_COMMAND);
    expect(canon(root, { CANON_SKILLS_SOURCE: src }, "install").code).toBe(0);
    expect(JSON.parse(readFileSync(join(root, ".claude/settings.json"), "utf8"))).toEqual(s);
  });

  test("BR-2185 BR-2084: a project without the snapshot hook is out of date until install adds it", () => {
    const { root, env } = project();
    expect(canon(root, env, "update", "--check").code).toBe(0);
    const s = JSON.parse(readFileSync(join(root, ".claude/settings.json"), "utf8"));
    delete s.hooks.PreToolUse;
    writeFileSync(join(root, ".claude/settings.json"), JSON.stringify(s));
    const r = canon(root, env, "update", "--check");
    expect(r.code).toBe(1);
    expect(r.out).toContain("hook: canon snapshot take before each Bash call (.claude/settings.json)");
    expect(canon(root, env, "install").code).toBe(0);
    expect(canon(root, env, "update", "--check").code).toBe(0);
  });

  test("BR-2343 BR-2084: a project without the check-as hook is out of date until install adds it next to the snapshot entry; a second install changes nothing", () => {
    const { root, env } = project();
    expect(settingsOf(root).hooks.PreToolUse).toEqual([SNAPSHOT_ENTRY, CHECK_AS_ENTRY]);
    const s = settingsOf(root);
    s.hooks.PreToolUse = [SNAPSHOT_ENTRY];
    writeFileSync(join(root, ".claude/settings.json"), JSON.stringify(s));
    const r = canon(root, env, "update", "--check");
    expect(r.code).toBe(1);
    expect(r.out).toContain("hook: canon work check-as before each Bash call (.claude/settings.json)");
    expect(r.out).not.toContain("canon snapshot take before each Bash call");
    expect(canon(root, env, "install").code).toBe(0);
    expect(settingsOf(root).hooks.PreToolUse).toEqual([SNAPSHOT_ENTRY, CHECK_AS_ENTRY]);
    const after = readFileSync(join(root, ".claude/settings.json"), "utf8");
    expect(canon(root, env, "install").code).toBe(0);
    expect(readFileSync(join(root, ".claude/settings.json"), "utf8")).toBe(after);
    expect(canon(root, env, "update", "--check").code).toBe(0);
  });

  test("BR-2343: another Bash PreToolUse entry of the user's is kept; the check-as command is not a withdrawn pre-bash hook", () => {
    const { root, env } = project();
    const theirs = { matcher: "Bash", hooks: [{ type: "command", command: "echo mine" }] };
    const s = settingsOf(root);
    s.hooks.PreToolUse = [theirs];
    writeFileSync(join(root, ".claude/settings.json"), JSON.stringify(s));
    expect(canon(root, env, "install").code).toBe(0);
    expect(settingsOf(root).hooks.PreToolUse).toEqual([theirs, SNAPSHOT_ENTRY, CHECK_AS_ENTRY]);
    expect(CHECK_AS_COMMAND.startsWith("canon hook pre-bash")).toBe(false);
    expect(canon(root, env, "update", "--check").out).not.toContain("withdrawn");
  });

  test("BR-2343: the check-as command never blocks: without canon on PATH it exits 0 with a systemMessage for the user", () => {
    const empty = mkdtempSync(join(tmpdir(), "canon-nopath-"));
    const r = Bun.spawnSync(["/bin/sh", "-c", CHECK_AS_COMMAND], { cwd: empty, stdout: "pipe", stderr: "pipe", env: { PATH: empty } });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout.toString()).systemMessage).toContain("canon is not on PATH");
  });

  const settingsOf = (root: string) => JSON.parse(readFileSync(join(root, ".claude/settings.json"), "utf8"));
  const BASE_REF_LINE = 'setting: worktree.baseRef "head", so subagent worktrees start from local HEAD (.claude/settings.json)';

  test("BR-2264 BR-2087: init sets worktree.baseRef to head next to the session hook; --check is up to date and install leaves the file as it is", () => {
    const { root, env } = project();
    expect(settingsOf(root).worktree).toEqual({ baseRef: "head" });
    expect(canon(root, env, "update", "--check").code).toBe(0);
    const before = readFileSync(join(root, ".claude/settings.json"), "utf8");
    expect(canon(root, env, "install").code).toBe(0);
    expect(readFileSync(join(root, ".claude/settings.json"), "utf8")).toBe(before);
  });

  test("BR-2264 BR-2084: a missing or other baseRef is out of date; install sets head and keeps the rest of worktree", () => {
    const { root, env } = project();
    for (const worktree of [undefined, { baseRef: "fresh" }, { symlinkDirectories: ["node_modules"] }]) {
      const s = settingsOf(root);
      if (worktree === undefined) delete s.worktree;
      else s.worktree = worktree;
      writeFileSync(join(root, ".claude/settings.json"), JSON.stringify(s));
      const r = canon(root, env, "update", "--check");
      expect([r.code, r.out]).toEqual([1, expect.stringContaining(BASE_REF_LINE)]);
      expect(canon(root, env, "install").code).toBe(0);
      expect(settingsOf(root).worktree).toEqual({ ...(worktree ?? {}), baseRef: "head" });
      expect(settingsOf(root).hooks).toEqual(s.hooks);
      expect(canon(root, env, "update", "--check").code).toBe(0);
    }
  });

  test("BR-2264 BR-2084: a worktree setting that is not an object is refused with 2 and the file is left as it was", () => {
    const { root, env } = project();
    const s = { ...settingsOf(root), worktree: "head" };
    const text = JSON.stringify(s);
    writeFileSync(join(root, ".claude/settings.json"), text);
    for (const args of [["install"], ["update", "--check"]]) {
      const r = canon(root, env, ...args);
      expect([r.code, r.err]).toEqual([2, expect.stringContaining("`worktree` in .claude/settings.json must be a JSON object")]);
    }
    expect(readFileSync(join(root, ".claude/settings.json"), "utf8")).toBe(text);
  });

  test("BR-2274 BR-2404 BR-2087: init adds the record hook and the restatement hook next to the user's own PostToolUse entries, once", () => {
    const src = dir({ "canon-a/SKILL.md": "a\n" });
    const root = mkdtempSync(join(tmpdir(), "canon-update-repo-"));
    git(root, "init", "-q");
    mkdirSync(join(root, ".claude"), { recursive: true });
    const theirs = { matcher: "Write", hooks: [{ type: "command", command: "echo wrote" }] };
    writeFileSync(join(root, ".claude/settings.json"), JSON.stringify({ hooks: { PostToolUse: [theirs] } }));
    expect(canon(root, { CANON_SKILLS_SOURCE: src }, "init", "--floor", "true").code).toBe(0);
    const s = JSON.parse(readFileSync(join(root, ".claude/settings.json"), "utf8"));
    expect(s.hooks.PostToolUse).toEqual([theirs, RECORD_ENTRY, RESTATEMENT_ENTRY]);
    expect(canon(root, { CANON_SKILLS_SOURCE: src }, "install").code).toBe(0);
    expect(JSON.parse(readFileSync(join(root, ".claude/settings.json"), "utf8"))).toEqual(s);
  });

  test("BR-2274 BR-2084: a project without the record hook is out of date until install adds it", () => {
    const { root, env } = project();
    expect(canon(root, env, "update", "--check").code).toBe(0);
    const s = JSON.parse(readFileSync(join(root, ".claude/settings.json"), "utf8"));
    delete s.hooks.PostToolUse;
    writeFileSync(join(root, ".claude/settings.json"), JSON.stringify(s));
    const r = canon(root, env, "update", "--check");
    expect(r.code).toBe(1);
    expect(r.out).toContain("hook: canon human record after each answer to the question tool (.claude/settings.json)");
    expect(canon(root, env, "install").code).toBe(0);
    expect(canon(root, env, "update", "--check").code).toBe(0);
  });

  test("BR-2274: the record hook command never blocks: without canon on PATH it exits 0 with a systemMessage for the user", () => {
    const empty = mkdtempSync(join(tmpdir(), "canon-no-path-"));
    const r = Bun.spawnSync(["/bin/sh", "-c", RECORD_COMMAND], { cwd: empty, stdout: "pipe", stderr: "pipe", env: { PATH: empty } });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout.toString()).systemMessage).toContain("this answer was not recorded");
  });

  test("BR-2404 BR-2084: a project without the restatement hook is out of date until install adds it, keeping the other PostToolUse entries", () => {
    const { root, env } = project();
    const s = JSON.parse(readFileSync(join(root, ".claude/settings.json"), "utf8"));
    const theirs = { matcher: "Write", hooks: [{ type: "command", command: "echo wrote" }] };
    s.hooks.PostToolUse = [theirs, RECORD_ENTRY];
    writeFileSync(join(root, ".claude/settings.json"), JSON.stringify(s));
    const r = canon(root, env, "update", "--check");
    expect(r.code).toBe(1);
    expect(r.out).toContain("hook: canon restatements --hook after each Write or Edit (.claude/settings.json)");
    expect(r.out).not.toContain("hook: canon human record");
    expect(canon(root, env, "install").code).toBe(0);
    expect(JSON.parse(readFileSync(join(root, ".claude/settings.json"), "utf8")).hooks.PostToolUse).toEqual([theirs, RECORD_ENTRY, RESTATEMENT_ENTRY]);
    expect(canon(root, env, "update", "--check").code).toBe(0);
  });

  test("BR-2520 BR-2084: init adds the goal check as a Stop hook beside the user's own; without it the project is out of date until install adds it", () => {
    const src = dir({ "canon-a/SKILL.md": "a\n" });
    const root = mkdtempSync(join(tmpdir(), "canon-update-repo-"));
    git(root, "init", "-q");
    mkdirSync(join(root, ".claude"), { recursive: true });
    const theirs = { hooks: [{ type: "command", command: "echo done" }] };
    writeFileSync(join(root, ".claude/settings.json"), JSON.stringify({ hooks: { Stop: [theirs] } }));
    expect(canon(root, { CANON_SKILLS_SOURCE: src }, "init", "--floor", "true").code).toBe(0);
    const goal = { hooks: [{ type: "command", command: GOAL_COMMAND }] };
    expect(JSON.parse(readFileSync(join(root, ".claude/settings.json"), "utf8")).hooks.Stop).toEqual([theirs, goal]);
    const { root: p, env } = project();
    const s = JSON.parse(readFileSync(join(p, ".claude/settings.json"), "utf8"));
    delete s.hooks.Stop;
    writeFileSync(join(p, ".claude/settings.json"), JSON.stringify(s));
    const r = canon(p, env, "update", "--check");
    expect([r.code, r.out.includes("hook: canon goal check --hook when a session stops (.claude/settings.json)")]).toEqual([1, true]);
    expect(canon(p, env, "install").code).toBe(0);
    expect(canon(p, env, "update", "--check").code).toBe(0);
  });

  test("BR-2533 BR-2084: init adds the model record at session start and on a model switch beside the user's own entries; a missing one is out of date until install adds it; uninstall removes both", () => {
    const src = dir({ "canon-a/SKILL.md": "a\n" });
    const root = mkdtempSync(join(tmpdir(), "canon-update-repo-"));
    git(root, "init", "-q");
    mkdirSync(join(root, ".claude"), { recursive: true });
    const theirs = { hooks: [{ type: "command", command: "echo switched" }] };
    writeFileSync(join(root, ".claude/settings.json"), JSON.stringify({ hooks: { PostModelSwitch: [theirs] } }));
    expect(canon(root, { CANON_SKILLS_SOURCE: src }, "init", "--floor", "true").code).toBe(0);
    const model = { hooks: [{ type: "command", command: MODEL_COMMAND }] };
    const hooks = JSON.parse(readFileSync(join(root, ".claude/settings.json"), "utf8")).hooks;
    expect(hooks.PostModelSwitch).toEqual([theirs, model]);
    expect(hooks.SessionStart).toEqual([{ hooks: [{ type: "command", command: BRIEF_COMMAND }] }, model]);
    const { root: p, env } = project();
    const s = JSON.parse(readFileSync(join(p, ".claude/settings.json"), "utf8"));
    delete s.hooks.PostModelSwitch;
    writeFileSync(join(p, ".claude/settings.json"), JSON.stringify(s));
    const r = canon(p, env, "update", "--check");
    expect([r.code, r.out.includes("hook: canon work model --hook when the model changes (.claude/settings.json)"), r.out.includes("at session start (.claude/settings.json)")]).toEqual([1, true, false]);
    expect(canon(p, env, "install").code).toBe(0);
    expect(canon(p, env, "update", "--check").code).toBe(0);
    const after = planUnhook(p);
    expect(after.ok && JSON.stringify(after.value ?? {}).includes("canon work model")).toBe(false);
  });

  test("BR-2533: the model hook command never blocks: without canon on PATH it exits 0 with a systemMessage for the user", () => {
    const empty = mkdtempSync(join(tmpdir(), "canon-no-path-"));
    const r = Bun.spawnSync(["/bin/sh", "-c", MODEL_COMMAND], { cwd: empty, stdout: "pipe", stderr: "pipe", env: { PATH: empty } });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout.toString())).toEqual({ systemMessage: "canon work model failed or canon is not on PATH: the model of this session was not recorded" });
  });

  test("BR-2691 BR-2084: init adds the owner inbox record as a UserPromptSubmit hook beside the user's own; install leaves it alone once there; without it the project is out of date until install adds it; uninstall removes it", () => {
    expect(OWNER_RECORD_COMMAND).toBe(`canon owner record --hook || echo '{"systemMessage":"canon owner record failed or canon is not on PATH: this message was not recorded in the owner inbox"}'`);
    const src = dir({ "canon-a/SKILL.md": "a\n" });
    const root = mkdtempSync(join(tmpdir(), "canon-update-repo-"));
    git(root, "init", "-q");
    mkdirSync(join(root, ".claude"), { recursive: true });
    const theirs = { hooks: [{ type: "command", command: "echo prompt" }] };
    writeFileSync(join(root, ".claude/settings.json"), JSON.stringify({ hooks: { UserPromptSubmit: [theirs] } }));
    expect(canon(root, { CANON_SKILLS_SOURCE: src }, "init", "--floor", "true").code).toBe(0);
    const owner = { hooks: [{ type: "command", command: OWNER_RECORD_COMMAND }] };
    expect(JSON.parse(readFileSync(join(root, ".claude/settings.json"), "utf8")).hooks.UserPromptSubmit).toEqual([theirs, owner]);
    const { root: p, env } = project();
    const installed = readFileSync(join(p, ".claude/settings.json"), "utf8");
    expect(JSON.parse(installed).hooks.UserPromptSubmit).toEqual([owner]);
    expect(canon(p, env, "install").code).toBe(0);
    expect(readFileSync(join(p, ".claude/settings.json"), "utf8")).toBe(installed);
    expect(canon(p, env, "update", "--check").out).not.toContain("canon owner record");
    const s = JSON.parse(installed);
    delete s.hooks.UserPromptSubmit;
    writeFileSync(join(p, ".claude/settings.json"), JSON.stringify(s));
    const r = canon(p, env, "update", "--check");
    expect([r.code, r.out.includes("hook: canon owner record --hook when the owner sends a message (.claude/settings.json)")]).toEqual([1, true]);
    expect(canon(p, env, "install").code).toBe(0);
    expect(canon(p, env, "update", "--check").code).toBe(0);
    const after = planUnhook(p);
    expect(after.ok && JSON.stringify(after.value ?? {}).includes("canon owner record")).toBe(false);
  });

  test("BR-2691: the owner inbox hook command never blocks the message: without canon on PATH it exits 0 with a systemMessage for the owner", () => {
    const empty = mkdtempSync(join(tmpdir(), "canon-no-path-"));
    const r = Bun.spawnSync(["/bin/sh", "-c", OWNER_RECORD_COMMAND], { cwd: empty, stdout: "pipe", stderr: "pipe", env: { PATH: empty } });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout.toString())).toEqual({ systemMessage: "canon owner record failed or canon is not on PATH: this message was not recorded in the owner inbox" });
  });

  test("BR-2520: the goal hook command never traps a session: without canon on PATH it exits 0 with a JSON that lets it stop", () => {
    const empty = mkdtempSync(join(tmpdir(), "canon-no-path-"));
    const r = Bun.spawnSync(["/bin/sh", "-c", GOAL_COMMAND], { cwd: empty, stdout: "pipe", stderr: "pipe", env: { PATH: empty } });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout.toString())).toEqual({ systemMessage: "canon goal check failed or canon is not on PATH: the goal was not checked" });
  });

  test("BR-2404: the restatement hook command never blocks: without canon on PATH it exits 0 with a systemMessage for the user", () => {
    const empty = mkdtempSync(join(tmpdir(), "canon-no-path-"));
    const r = Bun.spawnSync(["/bin/sh", "-c", RESTATEMENT_COMMAND], { cwd: empty, stdout: "pipe", stderr: "pipe", env: { PATH: empty } });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout.toString()).systemMessage).toContain("was not checked for restatements");
  });

  test("BR-2185: the snapshot hook command never blocks: without canon on PATH it exits 0 with a systemMessage for the user", () => {
    const empty = mkdtempSync(join(tmpdir(), "canon-no-path-"));
    const r = Bun.spawnSync(["/bin/sh", "-c", SNAPSHOT_COMMAND], { cwd: empty, stdout: "pipe", stderr: "pipe", env: { PATH: empty } });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout.toString()).systemMessage).toContain("uncommitted work was not snapshotted");
  });

  test("BR-2130 BR-2084: the withdrawn pre-bash hook and actor allow rule are out of date and removed by install, leaving the file as it was before them", () => {
    const { root, env } = project();
    const before = { hooks: { SessionStart: [{ hooks: [{ type: "command", command: BRIEF_COMMAND }] }, MODEL_ENTRY], PreToolUse: [SNAPSHOT_ENTRY, CHECK_AS_ENTRY], PostToolUse: [RECORD_ENTRY, RESTATEMENT_ENTRY], Stop: [GOAL_ENTRY], PostModelSwitch: [MODEL_ENTRY], UserPromptSubmit: [OWNER_ENTRY] }, model: "x", worktree: WORKTREE };
    const withdrawn = {
      ...before,
      hooks: { ...before.hooks, PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "canon hook pre-bash 2>/dev/null || true" }] }, SNAPSHOT_ENTRY, CHECK_AS_ENTRY] },
      permissions: { allow: ["Bash(export CANON_ACTOR='agent:*')"] },
    };
    writeFileSync(join(root, ".claude/settings.json"), JSON.stringify(withdrawn));
    const r = canon(root, env, "update", "--check");
    expect(r.code).toBe(1);
    expect(r.out).toContain("hook: canon hook pre-bash before each Bash call, withdrawn by canon; install or update removes it (.claude/settings.json)");
    expect(r.out).toContain("permission: Bash(export CANON_ACTOR='agent:*'), withdrawn by canon; install or update removes it (.claude/settings.json)");
    expect(r.out).not.toContain("canon brief at session start");
    expect(canon(root, env, "install").code).toBe(0);
    expect(JSON.parse(readFileSync(join(root, ".claude/settings.json"), "utf8"))).toEqual(before);
    expect(canon(root, env, "update", "--check").code).toBe(0);
  });

  test("BR-2130: removing a withdrawn allow rule leaves a PreToolUse list that was already empty", () => {
    const { root, env } = project();
    const start = [{ hooks: [{ type: "command", command: BRIEF_COMMAND }] }];
    writeFileSync(join(root, ".claude/settings.json"), JSON.stringify({ hooks: { SessionStart: start, PreToolUse: [] }, permissions: { allow: ["Bash(ls)", "Bash(export CANON_ACTOR='agent:*')"] } }));
    expect(canon(root, env, "install").code).toBe(0);
    // The empty list is kept by the removal (BR-2130); the same write then adds canon's snapshot entry to it (BR-2185).
    expect(JSON.parse(readFileSync(join(root, ".claude/settings.json"), "utf8"))).toEqual({ hooks: { SessionStart: [...start, MODEL_ENTRY], PreToolUse: [SNAPSHOT_ENTRY, CHECK_AS_ENTRY], PostToolUse: [RECORD_ENTRY, RESTATEMENT_ENTRY], Stop: [GOAL_ENTRY], PostModelSwitch: [MODEL_ENTRY], UserPromptSubmit: [OWNER_ENTRY] }, permissions: { allow: ["Bash(ls)"] }, worktree: WORKTREE });
  });

  test("BR-2130: only canon's two withdrawn entries go; the user's hooks and allow rules, and containers that were already empty, stay", () => {
    const { root, env } = project();
    const mine = { type: "command", command: "echo pre" };
    const settings = {
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: BRIEF_COMMAND }] }],
        PreToolUse: [{ matcher: "Bash", hooks: [mine, { type: "command", command: "canon hook pre-bash" }] }, { matcher: "Read", hooks: [mine] }, SNAPSHOT_ENTRY],
      },
      permissions: { allow: ["Bash(ls)", "Bash(export CANON_ACTOR='agent:*')", "Bash(export CANON_ACTOR='agent:x')"], deny: [] },
    };
    writeFileSync(join(root, ".claude/settings.json"), JSON.stringify(settings));
    expect(canon(root, env, "install").code).toBe(0);
    expect(JSON.parse(readFileSync(join(root, ".claude/settings.json"), "utf8"))).toEqual({
      hooks: { SessionStart: [...settings.hooks.SessionStart, MODEL_ENTRY], PreToolUse: [{ matcher: "Bash", hooks: [mine] }, { matcher: "Read", hooks: [mine] }, SNAPSHOT_ENTRY, CHECK_AS_ENTRY], PostToolUse: [RECORD_ENTRY, RESTATEMENT_ENTRY], Stop: [GOAL_ENTRY], PostModelSwitch: [MODEL_ENTRY], UserPromptSubmit: [OWNER_ENTRY] },
      permissions: { allow: ["Bash(ls)", "Bash(export CANON_ACTOR='agent:x')"], deny: [] },
      worktree: WORKTREE,
    });
    const empty = { hooks: { SessionStart: [...settings.hooks.SessionStart, MODEL_ENTRY], PreToolUse: [SNAPSHOT_ENTRY, CHECK_AS_ENTRY], PostToolUse: [RECORD_ENTRY, RESTATEMENT_ENTRY], Stop: [GOAL_ENTRY], PostModelSwitch: [MODEL_ENTRY], UserPromptSubmit: [OWNER_ENTRY] }, permissions: { allow: [] }, worktree: WORKTREE };
    writeFileSync(join(root, ".claude/settings.json"), JSON.stringify(empty));
    expect(canon(root, env, "update", "--check").code).toBe(0);
    expect(canon(root, env, "install").code).toBe(0);
    expect(JSON.parse(readFileSync(join(root, ".claude/settings.json"), "utf8"))).toEqual(empty);
    writeFileSync(join(root, ".claude/settings.json"), JSON.stringify({ hooks: { SessionStart: [...settings.hooks.SessionStart, MODEL_ENTRY], PreToolUse: [SNAPSHOT_ENTRY, CHECK_AS_ENTRY], PostToolUse: [RECORD_ENTRY, RESTATEMENT_ENTRY], Stop: [GOAL_ENTRY], PostModelSwitch: [MODEL_ENTRY], UserPromptSubmit: [OWNER_ENTRY] }, permissions: "all", worktree: WORKTREE }));
    expect(canon(root, env, "update", "--check").code).toBe(0);
  });

  test("BR-2089: a skill edited here while canon kept its version is not out of date, is kept by install and update, and is overwritten only with --force", () => {
    const { src, root, env } = project();
    writeFileSync(join(root, ".claude/skills/canon-b/SKILL.md"), "b edited here\n");
    git(root, "add", "-A");
    commitOnMain(root, "local edit");
    expect(canon(root, env, "update", "--check").code).toBe(0);
    expect(canon(root, env, "brief").out).not.toContain("out of date");
    writeFileSync(join(src, "canon-a/SKILL.md"), "a v2\n");
    const r = canon(root, env, "update");
    expect(r.code).toBe(0);
    expect(git(root, "show", "main:.claude/skills/canon-a/SKILL.md")).toBe("a v2");
    expect(git(root, "show", "main:.claude/skills/canon-b/SKILL.md")).toBe("b edited here");
    expect(canon(root, env, "install").out).toContain("kept skill canon-b/SKILL.md");
    canon(root, env, "install", "--force");
    expect(readFileSync(join(root, ".claude/skills/canon-b/SKILL.md"), "utf8")).toBe("b v1\n");
  });
});
