import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { previewReview } from "./preview.ts";
import { land } from "../../work/land/land.ts";
import { runLandedReviews } from "./landed-queue.ts";
import { openFindings } from "./findings/findings.ts";
import { FAST, project, sh, startNew, ws } from "../../work/testkit.ts";
import { spawnGit } from "../../kernel/git-launch.ts";

const CLI = join(import.meta.dir, "../../invocation/main.ts");
const id = ["BR", 1].join("-");
const other = ["BR", 2].join("-");
const CRITERIA = "docs/review-criteria.md";
const DESIGN = "## design-reference\n\n每个新增或改动的决策、规则和 skill 都要建立在相关的成熟产品参考上。\n";
const ADVISORY = "## design-reference\n\n每个新增或改动的决策、规则和 skill 都要建立在相关的成熟产品参考上。\n\n只给建议\n";
const blocking = (text: string) => JSON.stringify({ findings: [{ criterion: "project:design-reference", text }] });
const QUOTED = `${id} 「Refunds are paid in 30 days.」 没有参考成熟产品`;

/** A project whose main has a billing domain, CLAUDE.md, a reviewer script and, unless `criteria` is undefined, review_criteria pointing at a file with that text. */
function reviewed(criteria: string | undefined) {
  const root = project();
  const log = join(root, "..", `${root.split("/").pop()}-reviews.log`);
  const script = join(root, "..", `${root.split("/").pop()}-reviewer.sh`);
  const reviewer = (answer: string) => {
    writeFileSync(script, `#!/bin/sh\ncat > ${log}.last\necho run >> ${log}\necho '${answer}'\n`);
    chmodSync(script, 0o755);
  };
  reviewer('{"findings":[]}');
  writeFileSync(join(root, "canon/config.yaml"), `floor: "true"\ntests: []\ninstructions: [CLAUDE.md]\nreview: ${JSON.stringify(script)}\n${criteria === undefined ? "" : `review_criteria: ${CRITERIA}\n`}`);
  if (criteria !== undefined) {
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(join(root, CRITERIA), `# 项目的评审标准\n\n${criteria}`);
  }
  writeFileSync(join(root, "CLAUDE.md"), "# Project\n\nRun the tests.\n");
  mkdirSync(join(root, "canon/rules/billing"), { recursive: true });
  writeFileSync(join(root, "canon/rules/billing/README.md"), "---\ncode: [src/billing]\n---\n# billing\n\n## 术语\n\n- **退款**：钱退回\n\n## 业务\n\n- **x**：y\n");
  writeFileSync(join(root, `canon/rules/billing/${other}.md`), `---\nid: ${other}\ntitle: Refund log\nuntested: demo\nbusiness: x\n---\n## 规则\n\nEvery refund is logged.\n\n## 例子\n\n- a → b\n`);
  mkdirSync(join(root, "src/billing"), { recursive: true });
  writeFileSync(join(root, "src/billing/.keep"), "");
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "domain");
  return { root, reviewer, runs: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").length : 0), lastPrompt: () => readFileSync(`${log}.last`, "utf8") };
}
const ruleText = (text: string) => `---\nid: ${id}\ntitle: Refunds\nuntested: demo\nbusiness: x\n---\n## 规则\n\n${text}\n\n## 例子\n\n- a → b\n`;
const guide = "guide text";
const cli = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["bun", CLI, ...args], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CANON_ACTOR: "agent:a" } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};

describe("review_criteria configuration errors (C-814)", () => {
  function repo(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), "canon-criteria-"));
    spawnGit(["init", "-q", "-b", "main"], { cwd: root });
    for (const [p, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, p)), { recursive: true });
      writeFileSync(join(root, p), text);
    }
    return root;
  }
  const config = { "canon/config.yaml": `review_criteria: ${CRITERIA}\n` };
  const cases: [string, Record<string, string>, readonly string[]][] = [
    ["a file that does not exist", { "canon/config.yaml": "review_criteria: docs/missing.md\n" }, ["review_criteria", "docs/missing.md", "does not exist"]],
    ["a file with no ## section", { ...config, [CRITERIA]: "# 标准\n\n只有一段说明。\n" }, ["review_criteria", CRITERIA, "no `## <key>` section"]],
    ["a key that is a built-in criterion", { ...config, [CRITERIA]: `${DESIGN}\n## contradiction\n\n别的。\n` }, ["review_criteria", CRITERIA, "`contradiction`", "built-in criterion"]],
    ["note as a key", { ...config, [CRITERIA]: "## note\n\n别的。\n" }, ["review_criteria", CRITERIA, "`note`", "built-in criterion"]],
    ["the same key twice", { ...config, [CRITERIA]: `${DESIGN}\n${DESIGN}` }, ["review_criteria", CRITERIA, "`design-reference`", "twice"]],
    ["a heading that is not a key", { ...config, [CRITERIA]: "## Design Reference\n\n别的。\n" }, ["review_criteria", CRITERIA, "`Design Reference`", "lower-case letters, digits and -"]],
    ["a section with no text", { ...config, [CRITERIA]: `## empty\n\n只给建议\n\n${DESIGN}` }, ["review_criteria", CRITERIA, "`empty`", "no text"]],
    ["a path outside the repository", { "canon/config.yaml": "review_criteria: ../criteria.md\n" }, ["review_criteria", "relative to the repository root"]],
  ];
  for (const [what, files, says] of cases) {
    test(`BR-2045 BR-2022: review_criteria with ${what} makes every command fail with exit 2 naming the file and the key`, () => {
      const r = cli(repo(files), "show", ["C", 1].join("-"));
      expect(r.code).toBe(2);
      expect(r.err).toContain("canon/config.yaml: ");
      for (const s of says) expect(r.err).toContain(s);
    });
  }

  test("BR-2690 BR-2045: a valid criteria file, review_criteria: null and no review_criteria are not configuration errors", () => {
    for (const files of [{ ...config, [CRITERIA]: `intro\n\n${DESIGN}\n## second-key\n\n别的。\n只给建议\n` }, { "canon/config.yaml": "review_criteria: null\n" }, { "canon/config.yaml": "floor: x\n" }]) {
      const r = cli(repo(files), "show", ["C", 1].join("-"));
      expect([r.code, r.err.includes("review_criteria")]).toEqual([3, false]);
    }
  });
});

describe("project criteria in the rule review (C-814, BR-2367, BR-2009)", () => {
  test("BR-2690 BR-2367 BR-2009: the rule review's prompt lists project:design-reference with its text, and a finding under it blocks as [project:design-reference]", async () => {
    const t = reviewed(DESIGN);
    t.reviewer(blocking(QUOTED));
    const s = startNew(t.root, "New rule");
    writeFileSync(join(s.worktree, `canon/rules/billing/${id}.md`), ruleText("Refunds are paid in 30 days."));
    const out = await previewReview(ws(s.worktree), guide);
    expect(out).toMatchObject({ kind: "block", findings: [{ review: "rule", text: `[project:design-reference] ${QUOTED}` }] });
    const prompt = t.lastPrompt();
    expect(prompt).toContain("`project:design-reference`");
    expect(prompt).toContain("每个新增或改动的决策、规则和 skill 都要建立在相关的成熟产品参考上。");
    expect(prompt).toContain('"project:design-reference"');
    expect(prompt).not.toContain("项目的评审标准"); // the text before the first ## is no criterion
  });

  test("BR-2690 BR-2367: a criterion marked 只给建议 makes its findings notes saying why; the prompt says it only gives advice", async () => {
    const t = reviewed(ADVISORY);
    t.reviewer(blocking(QUOTED));
    const s = startNew(t.root, "New rule");
    writeFileSync(join(s.worktree, `canon/rules/billing/${id}.md`), ruleText("Refunds are paid in 30 days."));
    const out = await previewReview(ws(s.worktree), guide);
    expect(out).toMatchObject({ kind: "ok", findings: [{ review: "rule", text: `${QUOTED} (canon: [project:design-reference] only gives advice, so taken as a note)` }] });
    expect(t.lastPrompt()).toContain("`project:design-reference` (advice only");
    expect(t.lastPrompt()).not.toContain("只给建议");
  });

  test("BR-2690 BR-2481 BR-2485: a project finding that quotes no text, or names only a document this change did not touch, is a note saying why; one that quotes a changed document blocks", async () => {
    const t = reviewed(DESIGN);
    t.reviewer(JSON.stringify({ findings: [
      { criterion: "project:design-reference", text: `${id} has no reference` },
      { criterion: "project:design-reference", text: `${other} 「Every refund is logged.」 has no reference` },
      { criterion: "project:design-reference", text: QUOTED },
    ] }));
    const s = startNew(t.root, "New rule");
    writeFileSync(join(s.worktree, `canon/rules/billing/${id}.md`), ruleText("Refunds are paid in 30 days."));
    const out = await previewReview(ws(s.worktree), guide);
    expect(out).toMatchObject({ kind: "block", findings: [
      { text: `${id} has no reference (canon: given as [project:design-reference] but quotes no text, so taken as a note)` },
      { text: `${other} 「Every refund is logged.」 has no reference (canon: given as [project:design-reference] but names no document this landing changed or deleted, so taken as a note)` },
      { text: `[project:design-reference] ${QUOTED}` },
    ] });
  });

  test("BR-2690 BR-2367: project:<key> not declared in the file, or with no review_criteria at all, is an invalid answer naming the usable criteria; without review_criteria the prompt has no project criterion", async () => {
    const t = reviewed(DESIGN);
    t.reviewer(JSON.stringify({ findings: [{ criterion: "project:other", text: QUOTED }] }));
    const s = startNew(t.root, "New rule");
    writeFileSync(join(s.worktree, `canon/rules/billing/${id}.md`), ruleText("Refunds are paid in 30 days."));
    const out = await previewReview(ws(s.worktree), guide);
    expect(out.kind).toBe("failed");
    expect(out.kind === "failed" && out.message).toContain('has criterion "project:other", not a criterion name or "note"');
    expect(out.kind === "failed" && out.message).toContain("project:design-reference");

    const none = reviewed(undefined);
    none.reviewer(blocking(QUOTED));
    const s2 = startNew(none.root, "New rule");
    writeFileSync(join(s2.worktree, `canon/rules/billing/${id}.md`), ruleText("Refunds are paid in 30 days."));
    const plain = await previewReview(ws(s2.worktree), guide);
    expect(plain.kind).toBe("failed");
    expect(plain.kind === "failed" && plain.message).toContain('has criterion "project:design-reference", not a criterion name or "note"');
    expect(none.lastPrompt()).not.toContain("project:");
  });

  test("BR-2690 D-180: a change that loosens the criteria file in its own tree is still reviewed with main's version", async () => {
    const t = reviewed(DESIGN);
    t.reviewer(blocking(QUOTED));
    const s = startNew(t.root, "Loosen");
    writeFileSync(join(s.worktree, CRITERIA), `# 项目的评审标准\n\n${ADVISORY.replace("相关的成熟产品参考上", "随便什么参考上")}`);
    writeFileSync(join(s.worktree, `canon/rules/billing/${id}.md`), ruleText("Refunds are paid in 30 days."));
    sh(s.worktree, "add", "-A");
    sh(s.worktree, "commit", "-qm", "loosen");
    const out = await previewReview(ws(s.worktree), guide);
    expect(out).toMatchObject({ kind: "block", findings: [{ text: `[project:design-reference] ${QUOTED}` }] });
    expect(t.lastPrompt()).toContain("相关的成熟产品参考上");
    expect(t.lastPrompt()).not.toContain("随便什么参考上");

    // after the landing, the review queued for it reads the criteria at the landing's base too
    const lines: string[] = [];
    expect((await land(ws(s.worktree), FAST, (l) => lines.push(l))).kind).toBe("landed");
    const said: string[] = [];
    const r = await runLandedReviews(ws(t.root), (l) => said.push(l), guide);
    expect(r.ok).toBe(true);
    expect(said.join("\n")).toContain(`review finding: [project:design-reference] ${QUOTED}`);
    expect(t.lastPrompt()).not.toContain("随便什么参考上");
  }, 60_000);

  test("BR-2690 BR-2442 BR-2433: after landing, a project finding is recorded as an open finding on the document it names under its project:<key> criterion", async () => {
    const t = reviewed(DESIGN);
    t.reviewer(blocking(QUOTED));
    const s = startNew(t.root, "New rule");
    writeFileSync(join(s.worktree, `canon/rules/billing/${id}.md`), ruleText("Refunds are paid in 30 days."));
    sh(s.worktree, "add", "-A");
    sh(s.worktree, "commit", "-qm", "rule");
    expect((await land(ws(s.worktree), FAST, () => {})).kind).toBe("landed");
    const said: string[] = [];
    expect((await runLandedReviews(ws(t.root), (l) => said.push(l), guide)).ok).toBe(true);
    expect(said.join("\n")).toContain("1 blocking finding(s) recorded as open review findings");
    const open = openFindings(ws(t.root).db);
    expect(open.map((f) => [f.criterion, f.docs, f.text])).toEqual([["project:design-reference", [id], QUOTED]]);
  }, 60_000);

  test("BR-2690 BR-2022: canon work review exits 2 without running the reviewer when the criteria file named on main is missing there", () => {
    const t = reviewed(undefined);
    const s = startNew(t.root, "A rule");
    // reason: canon's own commands refuse a config naming a missing file; main gets one through plain git, as a hand edit would
    writeFileSync(join(t.root, "canon/config.yaml"), `${readFileSync(join(t.root, "canon/config.yaml"), "utf8")}review_criteria: ${CRITERIA}\n`);
    sh(t.root, "add", "-A");
    sh(t.root, "commit", "-qm", "criteria on main without the file");
    writeFileSync(join(s.worktree, `canon/rules/billing/${id}.md`), ruleText("Refunds are paid in 30 days."));
    const r = cli(s.worktree, "work", "review");
    expect(r.code).toBe(2);
    expect(r.err).toContain("review_criteria");
    expect(r.err).toContain(CRITERIA);
    expect(t.runs()).toBe(0);
  }, 60_000);
});

describe("project criteria in the duplicate review (C-814, BR-2143)", () => {
  test("BR-2690 BR-2143 BR-2367: the duplicate review's prompt lists project:design-reference among the usable criteria, and a quoting finding under it blocks", async () => {
    const t = reviewed(DESIGN);
    const text = "CLAUDE.md 「Always ask first.」 没有参考成熟产品";
    t.reviewer(blocking(text));
    const s = startNew(t.root, "Instruction");
    writeFileSync(join(s.worktree, "CLAUDE.md"), "# Project\n\nRun the tests.\n\nAlways ask first.\n");
    const out = await previewReview(ws(s.worktree), guide);
    expect(out).toMatchObject({ kind: "block", findings: [{ review: "duplicate", text: `[project:design-reference] ${text}` }] });
    const prompt = t.lastPrompt();
    expect(prompt).toContain("`project:design-reference`");
    expect(prompt).toContain('"duplication"|"project:design-reference"|"note"');
  });
});
