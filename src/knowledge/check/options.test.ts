import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readCorpus } from "../documents/read.ts";
import { isPlaceholderLine, templateFor } from "../documents/templates.ts";
import { BUILTIN_TYPES } from "../documents/types.ts";
import { checkNotes } from "./check.ts";
import { optionProblems } from "./sources.ts";
import { project, sh, startNew } from "../../work/testkit.ts";

// Fixture ids are assembled at runtime so this file does not itself name decisions when canon check scans the repo.
const d = (n: number) => ["D", n].join("-");
const body = (options: string) => `## 背景\n\nB.\n\n## 方案\n\n${options}\n\n## 决定\n\nA.\n\n## 后果\n\nC.\n`;
const messages = (options: string) => optionProblems(body(options)).map((p) => p.message);

const MAIN = join(import.meta.dir, "../../invocation/main.ts");
function canon(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["bun", MAIN, ...args], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CANON_ACTOR: "agent:test" } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "canon-options-"));
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), text);
  }
  return root;
}

describe("decision options (BR-2109)", () => {
  test("BR-2109: the verdict is the [采用] or [否决] marker; `+` and `1)` items count as options like `-` and `1.`", () => {
    expect(messages("1. [采用] A\n2. [否决] B：先试过，太慢")).toEqual([]);
    expect(messages("+ [采用] A\n+ [否决] B")).toEqual([]);
    expect(messages("1) [采用] A\n2) [否决] B")).toEqual([]);
    expect(messages("1. [采用] A")).toEqual(["has 1 option(s) under ## 方案; a choice needs at least two"]);
    expect(messages("1. [采用] A\n2. [采用] B")).toEqual(["no option under ## 方案 is [否决]"]);
    expect(messages("1. [否决] A\n2. [否决] B")).toEqual(["no option under ## 方案 is [采用]"]);
  });

  test("BR-2109: an option without a marker leaves taken and rejected unjudged; words in the prose are no marker", () => {
    // reason: the unmarked option may be exactly the missing kind; BR-2549 notes it and points to canon rewrite
    expect(messages("1. [采用] A\n2. [不采用] B")).toEqual([]);
    expect(messages("1. A：采用。\n2. B：否决。")).toEqual([]);
    expect(messages("1. A：采用。\n2. B：采用。")).toEqual([]);
    expect(messages("1. A：采用。")).toEqual(["has 1 option(s) under ## 方案; a choice needs at least two"]);
  });

  test("BR-2109: a 采用 in a source sub-item marks nothing", () => {
    expect(messages("1. [采用] A\n2. [否决] B\n   - 来源：src/x.ts “we 采用 this one”")).toEqual([]);
    expect(messages("1. [采用] A\n2. [采用] B\n   - 来源：src/x.ts “we 否决 this one”")).toEqual(["no option under ## 方案 is [否决]"]);
  });

  test("BR-2109: an options section of template placeholders only is left to template-unfilled", () => {
    expect(optionProblems(templateFor("decision"))).toEqual([]);
    expect(messages("+ <方案一>：<采用或否决>\n1) <方案二>")).toEqual([]);
    expect(messages("1. [采用] A\n2. <[采用] 或 [否决]> <方案二>：<理由>")).toEqual(["has 1 option(s) under ## 方案; a choice needs at least two"]);
  });

  const decisionText = (n: number, status: string, options: string) => `---\nid: ${d(n)}\ntitle: X${n}\nstatus: ${status}\n---\n${body(options)}`;

  test("BR-2109: canon check notes a decision this work added on standard error and exits 0, whatever its status", () => {
    const root = project();
    const change = startNew(root, "weak options");
    mkdirSync(join(change.worktree, "canon/decisions"), { recursive: true });
    ["proposed", "accepted", "superseded"].forEach((status, i) => writeFileSync(join(change.worktree, `canon/decisions/${d(i + 1)}.md`), decisionText(i + 1, status, "1. [采用] A")));
    writeFileSync(join(change.worktree, `canon/decisions/${d(4)}.md`), decisionText(4, "accepted", "1. [采用] A\n2. [采用] B"));
    const r = canon(change.worktree, "check");
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("decision-options");
    for (const n of [1, 2, 3]) expect(r.err).toContain(`note: canon/decisions/${d(n)}.md: ${d(n)} has 1 option(s) under ## 方案; a choice needs at least two (BR-2109)`);
    expect(r.err).toContain(`note: canon/decisions/${d(4)}.md: ${d(4)} no option under ## 方案 is [否决] (BR-2109)`);
  });

  test("BR-2109: a decision this work did not change is not checked; once changed it is; the main checkout checks none", () => {
    const root = project();
    mkdirSync(join(root, "canon/decisions"), { recursive: true });
    const path = `canon/decisions/${d(3)}.md`;
    writeFileSync(join(root, path), decisionText(3, "accepted", "1. A：采用。"));
    sh(root, "add", "-A");
    sh(root, "commit", "-qm", "old decision");
    const note = `note: ${path}: ${d(3)} has 1 option(s) under ## 方案; a choice needs at least two (BR-2109)`;
    expect(canon(root, "check").err).not.toContain("(BR-2109)");
    const change = startNew(root, "touch it");
    expect(canon(change.worktree, "check").err).not.toContain(note);
    writeFileSync(join(change.worktree, path), decisionText(3, "accepted", "1. A：采用。理由补一句。"));
    const r = canon(change.worktree, "check");
    expect(r.code).toBe(0);
    expect(r.err).toContain(note);
  });

  test("BR-2109 BR-2549: a changed decision written the old way gets lacks-verdict notes and the canon rewrite line, no BR-2109 note", () => {
    const root = project();
    mkdirSync(join(root, "canon/decisions"), { recursive: true });
    const path = `canon/decisions/${d(2)}.md`;
    writeFileSync(join(root, path), decisionText(2, "accepted", "1. A：采用。\n2. B：否决。"));
    sh(root, "add", "-A");
    sh(root, "commit", "-qm", "old decision");
    const change = startNew(root, "touch it");
    writeFileSync(join(change.worktree, path), decisionText(2, "accepted", "1. A：采用。简单。\n2. B：否决。"));
    const r = canon(change.worktree, "check");
    expect(r.code).toBe(0);
    expect(r.err).not.toContain("(BR-2109)");
    expect(r.err).toContain(`note: ${path}: 方案 item "A：采用。简单。" lacks verdict (BR-2549)`);
    expect(r.err).toContain(`note: ${path}: canon rewrite ${d(2)} adds the markers canon is sure of and lists the rest (BR-2664)`);
  });

  test("BR-2109: a project that set decision-options to refuse gets a finding for a decision this work added; off says nothing", () => {
    const weak = (level: string) => {
      const root = project();
      writeFileSync(join(root, "canon/config.yaml"), `floor: test ! -e FAIL\ntests: []\nreview: none\npolicies:\n  checks:\n    decision-options: ${level}\n`);
      sh(root, "commit", "-qam", `${level} options`);
      const change = startNew(root, "weak options");
      mkdirSync(join(change.worktree, "canon/decisions"), { recursive: true });
      writeFileSync(join(change.worktree, `canon/decisions/${d(1)}.md`), decisionText(1, "accepted", "1. [采用] A"));
      return canon(change.worktree, "check");
    };
    const message = `${d(1)} has 1 option(s) under ## 方案; a choice needs at least two`;
    const refused = weak("refuse");
    expect(refused.code).toBe(1);
    expect(refused.out).toContain("decision-options");
    expect(refused.out).toContain(message);
    expect(refused.err).not.toContain(`note: canon/decisions/${d(1)}.md: ${message}`);
    const off = weak("off");
    expect(off.code).toBe(0);
    expect(off.out + off.err).not.toContain(message);
  });

  test("BR-2109: a decision without a 方案 section is not checked", () => {
    const types = BUILTIN_TYPES.map((t) => (t.name === "decision" ? { ...t, sections: ["背景", "决定"] } : t));
    const root = repo({ [`canon/decisions/${d(4)}.md`]: `---\nid: ${d(4)}\ntitle: X\nstatus: accepted\n---\n## 背景\n\nB.\n\n## 决定\n\nA.\n` });
    expect(checkNotes({ root, ...readCorpus(root, types), testFiles: [] }).filter((f) => f.rule === "decision-options")).toEqual([]);
    expect(optionProblems("## 背景\n\nB.\n\n## 决定\n\nA.\n")).toEqual([]);
  });
});

describe("sources outside a sub-item (BR-2110)", () => {
  const decisionText = (n: number, options: string) => `---\nid: ${d(n)}\ntitle: X${n}\nstatus: accepted\n---\n${body(options)}`;
  const inline = "1. [采用] A，来源：src/a.ts “export function check(”\n2. [否决] B";

  test("BR-2110: a 来源： outside a source sub-item in a decision this work added is a note, not a finding; an old untouched one is not", () => {
    const root = project();
    mkdirSync(join(root, "canon/decisions"), { recursive: true });
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src/a.ts"), "export function check() {}\n");
    writeFileSync(join(root, `canon/decisions/${d(1)}.md`), decisionText(1, inline));
    sh(root, "add", "-A");
    sh(root, "commit", "-qm", "old decision");
    const change = startNew(root, "new decision");
    const untouched = canon(change.worktree, "check");
    expect(untouched.err).not.toContain("outside a source sub-item");
    writeFileSync(join(change.worktree, `canon/decisions/${d(2)}.md`), decisionText(2, inline));
    writeFileSync(join(change.worktree, `canon/decisions/${d(3)}.md`), decisionText(3, "1. [采用] A：用 `来源：` 子项写\n   - 来源：src/a.ts “export function check(”\n2. [否决] B"));
    const r = canon(change.worktree, "check");
    expect(r.code).toBe(0);
    expect(r.err).toContain(`note: canon/decisions/${d(2)}.md: ${d(2)}: “来源：” outside a source sub-item is not checked: write it as an indented sub-item that starts with 来源： (BR-2110)`);
    expect(r.err).not.toContain(`${d(1)}.md: ${d(1)}: “来源：”`);
    expect(r.err).not.toContain(`${d(3)}.md: ${d(3)}: “来源：”`);
  });
});

describe("placeholder lines", () => {
  test("BR-2035 BR-2109: a placeholder written as a `+` or `1)` item is still a placeholder", () => {
    expect(isPlaceholderLine("+ <方案一>")).toBe(true);
    expect(isPlaceholderLine("1) <方案一>：<理由>")).toBe(true);
    expect(isPlaceholderLine("- [ ] <任务>")).toBe(true);
    expect(isPlaceholderLine("[ ] <任务>")).toBe(false);
    expect(isPlaceholderLine("+ 金额 <100 元时免运费")).toBe(false);
  });
});
