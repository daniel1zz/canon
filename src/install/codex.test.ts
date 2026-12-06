import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnGit } from "../kernel/git-launch.ts";

const MAIN = join(import.meta.dir, "../invocation/main.ts");
function sh(root: string, ...args: string[]) {
  const r = spawnGit(args, { cwd: root, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "canon-codex-install-"));
  sh(root, "init", "-qb", "main");
  const source = mkdtempSync(join(tmpdir(), "canon-codex-source-"));
  mkdirSync(join(source, "canon-a"));
  writeFileSync(join(source, "canon-a/SKILL.md"), "---\nname: canon-a\ndescription: A\n---\nSkill v1\n");
  return { root, source };
}
function cli(root: string, source: string, ...args: string[]) {
  const r = Bun.spawnSync([process.execPath, MAIN, ...args], { cwd: root, env: { ...process.env, CANON_ACTOR: "agent:fixture", CANON_SKILLS_SOURCE: source }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}
const read = (root: string, path: string) => readFileSync(join(root, path), "utf8");
function commit(root: string) {
  // The fixture has no external reviewer; the real lifecycle still runs the queue, floor and checks.
  writeFileSync(join(root, "canon/config.yaml"), 'main: main\nfloor: "true"\ntests: []\nreview: none\n');
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "fixture");
}

describe("Codex project assets through the CLI", () => {
  test("BR-2459 BR-2032 BR-2264 BR-2519 BR-2531: Codex init writes native assets, a Codex reviewer and no Claude assets; repeat is current", () => {
    const { root, source } = fixture();
    const r = cli(root, source, "init", "--agent", "codex", "--floor", "true");
    expect(r.code).toBe(0);
    expect(read(root, ".agents/skills/canon-a/SKILL.md")).toContain("Skill v1");
    expect(read(root, ".codex/hooks.json")).toContain("--runtime codex");
    // The Stop hook runs the goal check with the Codex input protocol (BR-2459, BR-2519).
    expect(JSON.stringify(JSON.parse(read(root, ".codex/hooks.json")).hooks.Stop)).toContain("canon goal check --hook --runtime codex");
    // A second Stop entry records a model switched mid-session, which Codex has no hook for (BR-2459, BR-2531).
    expect(JSON.stringify(JSON.parse(read(root, ".codex/hooks.json")).hooks.Stop)).toContain("canon work model --hook --runtime codex");
    expect(read(root, ".codex/hooks.json")).not.toContain("baseRef");
    expect(read(root, "AGENTS.md")).toContain("canon brief");
    expect(read(root, "canon/config.yaml")).toContain('review: "codex exec --ephemeral --sandbox read-only -"');
    expect(existsSync(join(root, ".claude"))).toBe(false);
    expect(r.out).toContain("trust");
    expect(r.out).toContain("git add -A");
    const before = read(root, ".codex/hooks.json");
    expect(cli(root, source, "install").code).toBe(0);
    expect(read(root, ".codex/hooks.json")).toBe(before);
    expect(cli(root, source, "update", "--check").code).toBe(0);
    expect(existsSync(join(root, ".git/canon/state.db"))).toBe(false);
  });

  test("BR-2459: default stays Claude and unrelated Codex directories do not select a target", () => {
    const { root, source } = fixture();
    mkdirSync(join(root, ".codex"));
    const own = '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"echo own"}]}]}}';
    writeFileSync(join(root, ".codex/hooks.json"), own);
    expect(cli(root, source, "init", "--floor", "true").code).toBe(0);
    expect(existsSync(join(root, ".claude/skills/canon-a/SKILL.md"))).toBe(true);
    expect(existsSync(join(root, ".agents"))).toBe(false);
    expect(read(root, ".codex/hooks.json")).toBe(own);
    expect(cli(root, source, "install", "--agent", "codex").code).toBe(0);
    expect(read(root, ".codex/hooks.json")).toContain("echo own");
    expect(read(root, ".agents/skills/canon-a/SKILL.md")).toContain("Skill v1");
    expect(cli(root, source, "update", "--check").code).toBe(0);
  });

  test("BR-2459 BR-2081: all targets preflight before writes; Codex JSON and local edits cannot half-update Claude", () => {
    const { root, source } = fixture();
    mkdirSync(join(root, ".codex"));
    writeFileSync(join(root, ".codex/hooks.json"), "{broken");
    expect(cli(root, source, "init", "--agent", "all").code).toBe(2);
    expect(existsSync(join(root, ".claude"))).toBe(false);
    expect(existsSync(join(root, "canon"))).toBe(false);
    writeFileSync(join(root, ".codex/hooks.json"), "{}");
    expect(cli(root, source, "init", "--agent", "all", "--floor", "true").code).toBe(0);
    writeFileSync(join(root, ".agents/skills/canon-a/SKILL.md"), "local edit\n");
    writeFileSync(join(source, "canon-a/SKILL.md"), "upstream v2\n");
    expect(cli(root, source, "install").code).toBe(5);
    expect(read(root, ".claude/skills/canon-a/SKILL.md")).toContain("Skill v1");
    expect(read(root, ".agents/skills/canon-a/SKILL.md")).toBe("local edit\n");
    expect(cli(root, source, "install", "--force").code).toBe(0);
    expect(read(root, ".claude/skills/canon-a/SKILL.md")).toBe("upstream v2\n");
    expect(read(root, ".agents/skills/canon-a/SKILL.md")).toBe("upstream v2\n");
  });

  test("BR-2460: AGENTS merge is idempotent; malformed markers and symlinks refuse before any assets", () => {
    const { root, source } = fixture();
    writeFileSync(join(root, "AGENTS.md"), "# Team\n\nKeep these rules.\n");
    expect(cli(root, source, "init", "--agent", "codex").code).toBe(0);
    const first = read(root, "AGENTS.md");
    expect(first).toStartWith("# Team\n\nKeep these rules.\n");
    const managed = first.split("<!-- canon:begin -->\n")[1]!.split("\n<!-- canon:end -->")[0]!;
    expect(managed.split("\n")).toHaveLength(2);
    expect(managed).toBe("Run `canon brief` at the start of each session and follow the workflow it prints.\nUse the applicable canon skills in `.agents/skills/`.");
    expect(cli(root, source, "install").code).toBe(0);
    expect(read(root, "AGENTS.md")).toBe(first);
    for (const text of ["<!-- canon:begin -->", "<!-- canon:end -->\n<!-- canon:begin -->", "<!-- canon:begin --><!-- canon:begin --><!-- canon:end -->"]) {
      const f = fixture();
      writeFileSync(join(f.root, "AGENTS.md"), text);
      expect(cli(f.root, f.source, "init", "--agent", "codex").code).toBe(2);
      expect(existsSync(join(f.root, ".agents"))).toBe(false);
      expect(existsSync(join(f.root, ".codex"))).toBe(false);
    }
    const f = fixture();
    const outside = join(f.source, "outside.md");
    writeFileSync(outside, "outside");
    symlinkSync(outside, join(f.root, "AGENTS.md"));
    expect(cli(f.root, f.source, "init", "--agent", "codex").code).toBe(2);
    expect(readFileSync(outside, "utf8")).toBe("outside");
  });

  test("BR-2459 BR-2460 BR-2084 BR-2278 BR-2486: update lands Codex assets and removes its landed worktree at once; uninstall removes managed assets but keeps team instructions and tools", () => {
    const { root, source } = fixture();
    writeFileSync(join(root, "AGENTS.md"), "Team instructions.\n");
    expect(cli(root, source, "init", "--agent", "codex", "--floor", "true").code).toBe(0);
    mkdirSync(join(root, ".agents/skills/own"));
    writeFileSync(join(root, ".agents/skills/own/SKILL.md"), "own skill");
    const settings = JSON.parse(read(root, ".codex/hooks.json"));
    settings.hooks.SessionStart.push({ hooks: [{ type: "command", command: "echo own" }] });
    writeFileSync(join(root, ".codex/hooks.json"), JSON.stringify(settings));
    commit(root);
    writeFileSync(join(source, "canon-a/SKILL.md"), "upstream v2\n");
    expect(cli(root, source, "update", "--check").code).toBe(1);
    const update = cli(root, source, "update");
    expect(update.code).toBe(0);
    expect(sh(root, "show", "main:.agents/skills/canon-a/SKILL.md")).toBe("upstream v2");
    expect(sh(root, "status", "--porcelain")).toBe("");
    // BR-2486: canon update runs from the primary checkout, so it removes its landed worktree at once, leaving nothing for uninstall to wait for (BR-2283)
    // reason: the landed worktree goes into the worktree pool (BR-2703) and the worktree template (BR-2705) is registered under the git common dir; neither is in use, so only the primary checkout is left working
    expect(sh(root, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ") && !l.includes("/.pool/") && !l.endsWith("/canon/worktree-template")).length).toBe(1);
    const removed = cli(root, source, "uninstall");
    expect(removed.code).toBe(0);
    expect(existsSync(join(root, ".agents/skills/canon-a"))).toBe(false);
    expect(read(root, ".agents/skills/own/SKILL.md")).toBe("own skill");
    expect(read(root, "AGENTS.md").trim()).toBe("Team instructions.");
    expect(read(root, ".codex/hooks.json")).toContain("echo own");
    expect(read(root, ".codex/hooks.json")).not.toContain("canon brief");
  });

  test("BR-2459: an unknown target is refused without creating project assets", () => {
    const { root, source } = fixture();
    expect(cli(root, source, "init", "--agent", "typo").code).toBe(2);
    expect(existsSync(join(root, "canon"))).toBe(false);
    expect(existsSync(join(root, ".claude"))).toBe(false);
    expect(existsSync(join(root, ".agents"))).toBe(false);
  });

  test("BR-2459 BR-2124: an invalid target refuses before a foreign git hook without changing assets", () => {
    const { root, source } = fixture();
    expect(cli(root, source, "init", "--agent", "codex", "--floor", "true").code).toBe(0);
    commit(root);
    const foreign = "#!/bin/sh\nexit 0\n";
    writeFileSync(join(root, ".git/hooks/reference-transaction"), foreign);
    for (const args of [["init"], ["install"], ["update"], ["update", "--check"]]) {
      const refused = cli(root, source, ...args, "--agent", "typo");
      expect(refused.code).toBe(2);
      expect(refused.err).toContain("--agent must be claude, codex, or all");
      expect(read(root, ".git/hooks/reference-transaction")).toBe(foreign);
      expect(sh(root, "status", "--porcelain")).toBe("");
    }
    // A valid target must still preserve and refuse the foreign hook.
    expect(cli(root, source, "install", "--agent", "codex").code).toBe(5);
    expect(read(root, ".git/hooks/reference-transaction")).toBe(foreign);
  });

  test("BR-2459 BR-2032: invalid target syntax precedes detached HEAD, which still refuses a valid target", () => {
    const { root, source } = fixture();
    sh(root, "commit", "--allow-empty", "-qm", "anchor");
    sh(root, "checkout", "--detach", "-q");
    const invalid = cli(root, source, "init", "--agent", "typo");
    expect(invalid.code).toBe(2);
    expect(invalid.err).toContain("--agent must be claude, codex, or all");
    const detached = cli(root, source, "init", "--agent", "codex");
    expect(detached.code).toBe(4);
    expect(detached.err).toContain("HEAD is detached");
    expect(existsSync(join(root, "canon"))).toBe(false);
    expect(existsSync(join(root, ".agents"))).toBe(false);
  });

  test("BR-2460: moving the active instruction entry removes its old managed block and preserves user text", () => {
    const { root, source } = fixture();
    const fallback = "Fallback instructions.\n";
    const active = "Active instructions.\n";
    writeFileSync(join(root, "AGENTS.md"), fallback);
    expect(cli(root, source, "init", "--agent", "codex").code).toBe(0);
    expect(read(root, "AGENTS.md")).toContain("<!-- canon:begin -->");
    writeFileSync(join(root, "AGENTS.override.md"), active);
    expect(cli(root, source, "install").code).toBe(0);
    expect(read(root, "AGENTS.md")).toBe(fallback);
    expect(read(root, "AGENTS.override.md")).toStartWith(active);
    expect(read(root, "AGENTS.override.md")).toContain("<!-- canon:begin -->");
    writeFileSync(join(root, "AGENTS.override.md"), "");
    expect(cli(root, source, "install").code).toBe(0);
    expect(read(root, "AGENTS.md")).toStartWith(fallback);
    expect(read(root, "AGENTS.md")).toContain("<!-- canon:begin -->");
    expect(read(root, "AGENTS.override.md")).toBe("");
  });

  test("BR-2460: the active override receives the managed block and uninstall keeps both user files", () => {
    const { root, source } = fixture();
    writeFileSync(join(root, "AGENTS.md"), "Fallback instructions.\n");
    writeFileSync(join(root, "AGENTS.override.md"), "Active instructions.\n");
    expect(cli(root, source, "init", "--agent", "codex", "--floor", "true").code).toBe(0);
    expect(read(root, "AGENTS.md")).toBe("Fallback instructions.\n");
    expect(read(root, "AGENTS.override.md")).toStartWith("Active instructions.\n");
    expect(read(root, "AGENTS.override.md")).toContain("<!-- canon:begin -->");
    commit(root);
    const removed = cli(root, source, "uninstall");
    expect(removed.code).toBe(0);
    expect(read(root, "AGENTS.md")).toBe("Fallback instructions.\n");
    expect(read(root, "AGENTS.override.md")).toBe("Active instructions.\n");
  });

  test("BR-2459 BR-2083: a skill-root link to the source is not a source-repository exemption", () => {
    const { root, source } = fixture();
    mkdirSync(join(root, ".agents"));
    symlinkSync(source, join(root, ".agents/skills"));
    const r = cli(root, source, "init", "--agent", "codex");
    expect(r.code).toBe(2);
    expect(existsSync(join(root, ".codex"))).toBe(false);
    expect(existsSync(join(root, "canon"))).toBe(false);
  });

  test("BR-2459: an unrelated runtime argument does not opt user hooks into Canon updates", () => {
    const { root, source } = fixture();
    mkdirSync(join(root, ".codex"));
    const own = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "other-program --runtime codex" }] }] } });
    writeFileSync(join(root, ".codex/hooks.json"), own);
    expect(cli(root, source, "init", "--floor", "true").code).toBe(0);
    expect(existsSync(join(root, ".agents"))).toBe(false);
    expect(read(root, ".codex/hooks.json")).toBe(own);
  });
});


test("BR-2459 BR-2087 BR-2185 BR-2274 BR-2343 BR-2404 BR-2305: Codex installs each native hook and no Claude worktree exclusion", () => {
  const { root, source } = fixture();
  expect(cli(root, source, "init", "--agent", "codex").code).toBe(0);
  const hooks = JSON.parse(read(root, ".codex/hooks.json")).hooks;
  const commands = (event: string, matcher?: string) => hooks[event].filter((g: { matcher?: string }) => g.matcher === matcher).flatMap((g: { hooks: { command: string }[] }) => g.hooks.map(h => h.command));
  for (const event of ["SessionStart", "SubagentStart"]) expect(commands(event).join(" ")).toContain("canon brief --hook --runtime codex");
  expect(commands("PreToolUse", "Bash").join(" ")).toContain("canon snapshot take --hook --runtime codex || echo");
  expect(commands("PreToolUse", "Bash").join(" ")).toContain("canon work check-as --hook --runtime codex || echo");
  expect(commands("PostToolUse", "request_user_input").join(" ")).toContain("canon human record --runtime codex || echo");
  expect(commands("PostToolUse", "apply_patch|Write|Edit").join(" ")).toContain("canon restatements --hook --runtime codex || echo");
  expect(read(root, ".git/info/exclude")).not.toContain("/.claude/worktrees/");
  const before = read(root, ".codex/hooks.json");
  expect(cli(root, source, "install").code).toBe(0);
  expect(read(root, ".codex/hooks.json")).toBe(before);
});

test("BR-2080: a source repository keeps its skill source and Codex alias unchanged", () => {
  const { root } = fixture();
  const source = join(root, ".claude/skills");
  mkdirSync(join(source, "canon-source"), { recursive: true });
  writeFileSync(join(source, "canon-source/SKILL.md"), "Source instructions\n");
  mkdirSync(join(root, ".agents"));
  symlinkSync("../.claude/skills", join(root, ".agents/skills"));
  expect(cli(root, source, "init", "--agent", "all").code).toBe(0);
  expect(read(root, ".agents/skills/canon-source/SKILL.md")).toBe("Source instructions\n");
  expect(existsSync(join(root, ".agents/skills/.canon-skills.json"))).toBe(false);
  expect(read(root, ".codex/hooks.json")).toContain("canon brief --hook --runtime codex");
});
