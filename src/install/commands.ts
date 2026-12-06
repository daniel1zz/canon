import { AGENT_ARG, selectedTargets } from "./targets.ts";
import { defineCommand } from "citty";
import { MODELINE } from "../invocation/reference/reference.ts";
import { DEFAULT_REVIEW, DEFAULT_CODEX_REVIEW, REVIEW_NONE } from "../knowledge/review/config-keys.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { entry, fail, must, say, type DomainCommands } from "../invocation/command.ts";
import { firstCommitStep, git, mainIsUnborn, repoLocation } from "../kernel/git.ts";
import { skillsSource, type InstallReport } from "./install.ts";
import { ARCHITECTURE_TEMPLATE, installAssets, mainTip, withLinksSince, WORKTREES_EXCLUDE } from "./update.ts";

/** `canon init`, `install`, `update`: canon's own files in a project (D-9, D-10). */

const init = defineCommand({
  meta: { description: "Create the canon/ layout in this repository" },
  args: { ...AGENT_ARG, floor: { type: "string", description: "Command that must pass before anything lands, e.g. \"bun run typecheck && bun test\"" } },
  run({ args }) {
    const root = must(repoLocation(process.cwd(), "show-toplevel"));
    const targets = must(selectedTargets(root, args.agent));
    // The branch checked out now becomes main; it is only needed when init is about to write canon/config.yaml (BR-2032).
    const branch = existsSync(join(root, "canon/config.yaml")) ? undefined : currentBranch(root);
    // Skills first: a missing source (BR-2082) or an edited skill copy (BR-2081) refuses before anything else is written.
    reportInstall(must(installAssets(root, must(skillsSource()), false, branch, args.agent)));
    // reason: references already in the repository count as confirmed from main's commit now; with no commit yet there is none to name, and none is needed (BR-2032, BR-2424)
    const since = branch === undefined ? undefined : mainTip(root, branch);
    const config = `${MODELINE}\nmain: ${JSON.stringify(branch ?? "main")}\nfloor: ${JSON.stringify(args.floor ?? "")}\n${TESTS_COMMENT}\ntests: []\n${REVIEW_COMMENT}\nreview: ${JSON.stringify(targets.length === 1 && targets[0] === "codex" ? DEFAULT_CODEX_REVIEW : DEFAULT_REVIEW)}\n`;
    const files: Record<string, string> = {
      "canon/product.md": "---\ntitle: 产品\n---\n# 产品\n\n## 目的\n\n## 使用者\n\n## 承诺\n\n## 不做的事\n",
      "canon/architecture.md": ARCHITECTURE_TEMPLATE,
      "canon/config.yaml": since === undefined ? config : withLinksSince(config, since),
    };
    for (const [p, text] of Object.entries(files)) {
      const full = join(root, p);
      if (existsSync(full)) say(`exists ${p}`);
      else {
        mkdirSync(join(full, ".."), { recursive: true });
        writeFileSync(full, text);
        say(`created ${p}`);
      }
    }
    for (const dir of ["rules", "decisions", "changes", "notes"]) mkdirSync(join(root, "canon", dir), { recursive: true });
    if (!args.floor) say("set `floor` in canon/config.yaml before landing anything");
    if (branch !== undefined && since === undefined) say(`links_since is left out of canon/config.yaml: ${branch} has no commit yet; after the first commit, canon update writes it`);
    // reason: BR-2032 — until main has a commit no change can start (BR-2012); say so while the files are fresh
    const main = branch ?? configuredMain(root);
    if (main && mainIsUnborn(root, main)) say(`${main} has no commit yet: ${firstCommitStep(main)}`);
  },
});

/** The line above the reviewer init writes: what it reviews and how to turn it off on purpose (BR-2032, BR-2074). */
// reason: canon/ documents are written in Chinese, like the product.md init writes (CLAUDE.md)
// reason: canon does not guess which files are tests (BR-2046, D-64), so a new project starts with an empty list that canon check accepts and a comment that says what goes there
const TESTS_COMMENT = "# 项目的测试文件的 glob（任何语言），例如 [\"src/**/*.test.ts\"]；canon 从 test_command 写出的 JUnit 报告读出文件里有哪些测试、跑没跑（D-64）";
const REVIEW_COMMENT = `# 合入时评审规则、决策和常驻说明的改动（从标准输入读提示，在标准输出给出结论 JSON）；没有配置时这样的合入被拒，有意不评审时写 review: ${REVIEW_NONE}`;

/** The branch HEAD is on, also in a repository with no commits yet; a detached HEAD refuses with exit 4 (BR-2032). */
function currentBranch(root: string): string {
  const r = git(root, "symbolic-ref", "--short", "-q", "HEAD");
  if (r.ok && r.value) return r.value;
  return fail({ code: "io", message: "HEAD is detached: check out the branch that is to be main, then run canon init again (it becomes `main` in canon/config.yaml)" });
}

/** `main` of an existing canon/config.yaml; undefined when the file does not name one (the other commands report that). */
function configuredMain(root: string): string | undefined {
  try {
    const main = (parse(readFileSync(join(root, "canon/config.yaml"), "utf8")) as { main?: unknown } | null)?.main;
    return typeof main === "string" ? main : undefined;
  } catch {
    return undefined;
  }
}

function reportInstall(r: InstallReport & { hook: boolean; codex?: boolean; guard: boolean; exclude: boolean }) {
  for (const f of r.written) say(`skill ${f}`);
  for (const f of r.removed) say(`removed skill file ${f}`);
  for (const f of r.kept) say(`kept skill ${f} (edited in this project; canon has no newer version)`);
  if (r.hook) say("hooks: .claude/settings.json brought up to date (canon brief at session start; entries canon withdrew removed)");
  if (r.codex !== undefined) say("Codex: native skills, AGENTS.md and .codex/hooks.json installed; review and trust the hooks in Codex /hooks before they run");
  if (r.guard) say("git hook: main moves only through canon work land (reference-transaction; not tracked, nothing to commit)");
  if (r.exclude) say(`git exclude: ${WORKTREES_EXCLUDE} added to the repository's info/exclude (not tracked, nothing to commit)`);
  const tracked = r.written.length + r.removed.length > 0 || r.hook || r.codex;
  say(tracked ? "canon project files installed; commit them with the project" : r.guard || r.exclude ? "canon project files installed" : "canon project files: up to date");
}

/** Installs canon's project files (skills, session hook) into this tree, as `canon init` does (D-9, D-10). */
const install = defineCommand({
  meta: { description: "Install canon's project files (skills, session-start hook, the git hook that keeps main moving only through canon work land) into this tree; files edited here are not overwritten without --force" },
  args: { ...AGENT_ARG, force: { type: "boolean", description: "Overwrite skill files that were edited in this project" } },
  run({ args }) {
    const root = must(repoLocation(process.cwd(), "show-toplevel"));
    reportInstall(must(installAssets(root, must(skillsSource()), Boolean(args.force), undefined, args.agent)));
  },
});

export const installCommands: DomainCommands = {
  commands: [entry("init", 10, init), entry("install", 160, install)],
};
