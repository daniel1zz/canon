import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { project, sh } from "../../../work/testkit.ts";
import { BUILTIN_ITEM_DECLARATIONS } from "./builtin.ts";
import { readSectionItems } from "./read.ts";

/** The built-in declarations of a decision's 方案 (BR-2661), a rule's 例子 (BR-2662) and a release's or feature's 成功标准 (BR-2663). */

// reason: the command-line cases spawn canon in a temporary repository, slow on a loaded machine (C-111)
setDefaultTimeout(30_000);

const MAIN = join(import.meta.dir, "..", "..", "..", "invocation", "main.ts");
const id = (prefix: string, n: number) => [prefix, n].join("-");

function canon(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["bun", MAIN, ...args], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CANON_ACTOR: "agent:test" } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

function writeDoc(root: string, path: string, text: string): void {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), text);
}

const read = (type: string, section: string, text: string) => readSectionItems(text, BUILTIN_ITEM_DECLARATIONS[type]![section]!);
const options = (text: string) => read("decision", "方案", text);
const examples = (text: string) => read("rule", "例子", text);

const DECISION = (n: number, options: string) =>
  `---\nid: ${id("D", n)}\ntitle: Chosen\nstatus: accepted\nrevised_because: requirement\namends: []\n---\n\n## 背景\n\nWhy.\n\n## 方案\n\n${options}\n\n## 决定\n\nDone.\n\n## 后果\n\nNone.\n`;

describe("a decision's 方案", () => {
  test("BR-2661: [否决] or [采用] first gives the verdict, the rest is the text", () => {
    expect(options("1. [否决] 一次迁移：猜错的标记会永久写进文档")[0]?.slots).toEqual({ verdict: "否决", text: "一次迁移：猜错的标记会永久写进文档" });
    expect(options("1. [采用] 用到时才转")[0]?.slots).toEqual({ verdict: "采用", text: "用到时才转" });
  });

  test("BR-2661: an old option without a marker, or with [不采用], reads as text only and lacks verdict", () => {
    const [old] = options("2. 用到时才转：采用。负责人的决定。");
    expect(old?.slots).toEqual({ text: "用到时才转：采用。负责人的决定。" });
    expect(old?.problem).toBe("lacks verdict");
    const [negated] = options("- [不采用] 太慢");
    expect(negated?.slots).toEqual({ text: "[不采用] 太慢" });
    expect(negated?.problem).toBe("lacks verdict");
  });

  test("BR-2661: a 来源 sub-item gives target and text; another sub-item is text only, with no problem", () => {
    const [option] = options("1. [否决] 甲\n   - 来源：src/a.ts “The state marker closing”\n   - 代价：多一次调用");
    expect(option?.children).toEqual([
      { raw: "来源：src/a.ts “The state marker closing”", slots: { target: "src/a.ts", text: "“The state marker closing”" }, children: [] },
      { raw: "代价：多一次调用", slots: { text: "代价：多一次调用" }, children: [] },
    ]);
  });

  test("BR-2661 BR-2549: an old option in a decision this work changed is a note naming lacks verdict and canon rewrite, and the exit code stays", () => {
    const root = project();
    const wt = join(mkdtempSync(join(tmpdir(), "canon-builtin-wt-")), "wt");
    sh(root, "worktree", "add", "-q", "-b", `change/${id("C", 9)}`, wt);
    writeDoc(wt, `canon/decisions/${id("D", 9)}.md`, DECISION(9, "1. [否决] 一次迁移：太险\n2. 用到时才转：采用。负责人的决定。"));
    const r = canon(wt, "check");
    expect(r.err).toContain(`note: canon/decisions/${id("D", 9)}.md: 方案 item "用到时才转：采用。负责人的决定。" lacks verdict (BR-2549)`);
    expect(r.err).not.toContain("一次迁移");
    expect(r.err).toContain(`note: canon/decisions/${id("D", 9)}.md: canon rewrite ${id("D", 9)} adds the markers canon is sure of and lists the rest (BR-2664)`);
    expect(r.code).toBe(0);
  });

  test("BR-2661 BR-2109 BR-2110: the options check reads the verdict only in decisions this work changed; only a sub-item opening with 来源： is checked as a source", () => {
    const root = project();
    writeFileSync(join(root, "canon/config.yaml"), "floor: test ! -e FAIL\ntests: []\nreview: none\npolicies:\n  checks:\n    decision-options: refuse\n");
    writeDoc(root, `canon/decisions/${id("D", 8)}.md`, DECISION(8, "1. [采用] 只有这一条"));
    sh(root, "add", "-A");
    sh(root, "commit", "-qm", "an old one-way decision");
    const run = (n: number, options: string) => {
      const wt = join(mkdtempSync(join(tmpdir(), "canon-builtin-wt-")), "wt");
      sh(root, "worktree", "add", "-q", "-b", `change/${id("C", n)}`, wt);
      writeDoc(wt, `canon/decisions/${id("D", n)}.md`, DECISION(n, options));
      return canon(wt, "check");
    };
    const oneWay = (n: number) => `${id("D", n)} has 1 option(s) under ## 方案; a choice needs at least two`;

    const fine = run(9, "1. [采用] 甲\n   - 代价：missing/nowhere.ts “never a file of this repository”\n2. [否决] 乙");
    expect(fine.out).not.toContain(oneWay(8));
    expect(fine.out).not.toContain("source-malformed");
    expect(fine.code).toBe(0);

    const weak = run(10, "1. [采用] 甲\n   - 来源：missing/nowhere.ts “never a file of this repository”");
    expect(weak.out).toContain(oneWay(10));
    expect(weak.out).not.toContain(oneWay(8));
    expect(weak.out).toContain("source-malformed");
    expect(weak.code).toBe(1);
  });
});

describe("a rule's 例子", () => {
  test("BR-2662: [e3] first is the example's number; an example without one is text only, with no problem", () => {
    expect(examples("- [e3] 第 31 天申请退款 → 拒绝")).toEqual([{ raw: "[e3] 第 31 天申请退款 → 拒绝", slots: { example: "e3", text: "第 31 天申请退款 → 拒绝" }, children: [] }]);
    expect(examples("- 第 31 天申请退款 → 拒绝")).toEqual([{ raw: "第 31 天申请退款 → 拒绝", slots: { text: "第 31 天申请退款 → 拒绝" }, children: [] }]);
  });

  test("BR-2662: [e0], [E3] and [e3] with no space after it are no number", () => {
    for (const item of ["[e0] 输入 → 结果", "[E3] 输入 → 结果", "[e3]输入 → 结果"]) expect(examples(`- ${item}`)[0]?.slots).toEqual({ text: item });
  });

  test("BR-2662 BR-2550: canon show --json lists each example as an item of 例子", () => {
    const root = project();
    writeDoc(root, `canon/rules/demo/${id("BR", 9)}.md`, `---\nid: ${id("BR", 9)}\ntitle: Demo\nstatus: active\n---\n\n## 规则\n\nA.\n\n## 例子\n\n- [e1] 甲 → 乙\n- 丙 → 丁\n`);
    const r = canon(root, "show", id("BR", 9), "--json");
    expect(r.code).toBe(0);
    expect((JSON.parse(r.out) as { items: unknown }).items).toEqual({
      例子: [
        { raw: "[e1] 甲 → 乙", slots: { example: "e1", text: "甲 → 乙" }, children: [] },
        { raw: "丙 → 丁", slots: { text: "丙 → 丁" }, children: [] },
      ],
    });
  });
});

describe("a release's or feature's 成功标准", () => {
  const criteria = (text: string, type = "release") => read(type, "成功标准", text);

  test("BR-2663: S<k> first and a full-width state at the end give id, text and state", () => {
    expect(criteria("- S1 测试证明。（已满足：C-631, C-640）")[0]?.slots).toEqual({ id: "S1", text: "测试证明。", state: "已满足：C-631, C-640" });
    expect(criteria("- S2 负责人玩通主线。（未满足）", "feature")[0]?.slots).toEqual({ id: "S2", text: "负责人玩通主线。", state: "未满足" });
  });

  test("BR-2663: a half-width marker or a bracket that is no state gives no state; an item without S<k> has no id", () => {
    expect(criteria("- S3 负责人玩通主线。(已满足: C-12)")[0]?.slots).toEqual({ id: "S3", text: "负责人玩通主线。(已满足: C-12)" });
    expect(criteria("- S4 状态读同一处计算（测试证明）。")[0]?.slots).toEqual({ id: "S4", text: "状态读同一处计算（测试证明）。" });
    const [note] = criteria("- 验收方式：自己验收。");
    expect(note?.slots).toEqual({ text: "验收方式：自己验收。" });
    expect(note?.problem).toBeUndefined();
  });

  test("BR-2663: the template reads the first line only: a continuation line or sub-item neither hides nor gives a state", () => {
    const [joined] = criteria("- S1 甲（已满足：C-1）\n  续行说明");
    expect(joined?.slots).toEqual({ id: "S1", text: "甲", state: "已满足：C-1" });
    expect(joined?.raw).toBe("S1 甲（已满足：C-1） 续行说明");
    expect(joined?.problem).toBeUndefined();
    expect(criteria("- S2 乙\n  续行（已满足：C-3）")[0]?.slots).toEqual({ id: "S2", text: "乙" });
  });

  test("BR-2663: S0 and S01 are ids like S1; half-width brackets inside the state make it no state", () => {
    expect(criteria("- S0 零（未满足）")[0]?.slots).toEqual({ id: "S0", text: "零", state: "未满足" });
    expect(criteria("- S01 前导零（未满足）")[0]?.slots).toEqual({ id: "S01", text: "前导零", state: "未满足" });
    expect(criteria("- S5 甲（已满足：C-1 (x)）")[0]?.slots).toEqual({ id: "S5", text: "甲（已满足：C-1 (x)）" });
    expect(criteria("- S8 （已满足：C-1）")[0]?.slots).toEqual({ id: "S8", text: "（已满足：C-1）" });
  });
});
