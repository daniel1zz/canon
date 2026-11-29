import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { project, sh } from "../../../work/testkit.ts";
import { behaviourHash } from "../behaviour.ts";

/** `canon rewrite <id>` (BR-2664), through the real command line in a throwaway repository. */

// reason: every case spawns canon in a temporary repository, slow on a loaded machine (C-111)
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

const D9 = `canon/decisions/${id("D", 9)}.md`;
const decision = (options: string) =>
  `---\nid: ${id("D", 9)}\ntitle: Chosen\nstatus: accepted\n---\n\n## 背景\n\nWhy.\n\n## 方案\n\n${options}\n\n## 决定\n\n采用：不动这里。\n`;
const RULE = `canon/rules/demo/${id("BR", 9)}.md`;
const rule = (examples: string, last?: number) => `---\nid: ${id("BR", 9)}\ntitle: Demo\nstatus: active\n${last === undefined ? "" : `last_example: ${last}\n`}---\n\n## 规则\n\nA.\n\n## 例子\n\n${examples}\n`;
const NEED = (n: number) => `${n} item(s) need a person: write their markers by hand`;

describe("canon rewrite on a decision", () => {
  test("BR-2664: options whose words give one verdict get [否决] or [采用] after the list marker, nothing else changes", () => {
    const root = project();
    writeDoc(root, D9, decision("1. 一次迁移：否决。猜错的标记会永久写进文档\n2. 用到时才转：采用。负责人的决定。"));
    const r = canon(root, "rewrite", id("D", 9));
    expect(r.code).toBe(0);
    expect(r.out).toBe(`${id("D", 9)}: converted 2 item(s) (${D9}; commit it with your change)\n`);
    expect(readFileSync(join(root, D9), "utf8")).toBe(decision("1. [否决] 一次迁移：否决。猜错的标记会永久写进文档\n2. [采用] 用到时才转：采用。负责人的决定。"));
  });

  test("BR-2664: an option with both words, a negation, an unhandled phrasing or neither word is listed and left as it was", () => {
    const root = project();
    const options = "1. 只做 A：否决，采用 B 的做法\n2. 暂不采用：先看数据\n3. 试过，后否决：太慢\n4. 不置可否\n5. 甲：否决";
    writeDoc(root, D9, decision(options));
    const r = canon(root, "rewrite", id("D", 9));
    expect(r.code).toBe(0);
    expect(r.out.split("\n")).toEqual([
      `${id("D", 9)}: converted 1 item(s) (${D9}; commit it with your change)`,
      '  方案 item "只做 A：否决，采用 B 的做法" both 采用 and 否决',
      '  方案 item "暂不采用：先看数据" negated',
      '  方案 item "试过，后否决：太慢" unrecognised phrasing',
      '  方案 item "不置可否" no 采用 or 否决',
      NEED(4),
      "",
    ]);
    expect(readFileSync(join(root, D9), "utf8")).toBe(decision(options.replace("5. 甲", "5. [否决] 甲")));
  });

  test("BR-2664: words in quotes do not count, an option already marked stays, and a second run converts nothing and lists the same", () => {
    const root = project();
    writeDoc(root, D9, decision("1. 由 A 引用 “这里采用了缓存” 的说法：否决\n2. [采用] 已经转过\n3. 只做 A：否决，采用 B"));
    const first = canon(root, "rewrite", id("D", 9));
    expect(first.out).toContain("converted 1 item(s)");
    expect(readFileSync(join(root, D9), "utf8")).toContain("1. [否决] 由 A 引用 “这里采用了缓存” 的说法：否决\n2. [采用] 已经转过\n");
    const again = canon(root, "rewrite", id("D", 9));
    expect(again.code).toBe(0);
    expect(again.out).toBe(`${id("D", 9)}: nothing to convert\n  方案 item "只做 A：否决，采用 B" both 采用 and 否决\n${NEED(1)}\n`);
  });

  test("BR-2664: a listed item quotes its first 40 characters", () => {
    const root = project();
    const long = `${"长".repeat(45)}：否决，采用`;
    writeDoc(root, D9, decision(`1. ${long}`));
    expect(canon(root, "rewrite", id("D", 9)).out).toContain(`  方案 item "${"长".repeat(40)}" both 采用 and 否决`);
  });
});

describe("canon rewrite on a rule", () => {
  test("BR-2664: unnumbered examples get [e<k>] after the largest number there, and the behaviour hash does not change", () => {
    const root = project();
    const before = rule("- [e2] 甲 → 乙\n- 丙 → 丁\n  接着说\n- 戊 → 己");
    writeDoc(root, RULE, before);
    const r = canon(root, "rewrite", id("BR", 9));
    expect(r.code).toBe(0);
    expect(r.out).toBe(`${id("BR", 9)}: converted 2 item(s) (${RULE}; commit it with your change)\n`);
    const after = readFileSync(join(root, RULE), "utf8");
    expect(after).toBe(rule("- [e2] 甲 → 乙\n- [e3] 丙 → 丁\n  接着说\n- [e4] 戊 → 己", 4));
    const body = (t: string) => t.slice(t.indexOf("\n---\n") + 5);
    expect(behaviourHash(body(after))).toBe(behaviourHash(body(before)));
  });

  test("BR-2664: a line before the first list item is listed as not a list item and gets no number", () => {
    const root = project();
    writeDoc(root, RULE, rule("同上面的配置：\n\n- 甲 → 乙"));
    const r = canon(root, "rewrite", id("BR", 9));
    expect(r.out).toBe(`${id("BR", 9)}: converted 1 item(s) (${RULE}; commit it with your change)\n  例子 item "同上面的配置：" not a list item\n${NEED(1)}\n`);
    expect(readFileSync(join(root, RULE), "utf8")).toBe(rule("同上面的配置：\n\n- [e1] 甲 → 乙", 1));
  });

  test("BR-2664: a deleted example's number is never given again: numbering starts after last_example, which then moves up", () => {
    const root = project();
    const before = rule("- [e1] 甲 → 乙\n- [e3] 丙 → 丁\n- 庚 → 辛", 4);
    writeDoc(root, RULE, before);
    const r = canon(root, "rewrite", id("BR", 9));
    expect(r.code).toBe(0);
    expect(readFileSync(join(root, RULE), "utf8")).toBe(rule("- [e1] 甲 → 乙\n- [e3] 丙 → 丁\n- [e5] 庚 → 辛", 5));
    expect(canon(root, "rewrite", id("BR", 9)).out).toBe(`${id("BR", 9)}: nothing to convert\n`);
  });

  test("BR-2664: numbers written above last_example raise it to the largest; a smaller last_example is never lowered", () => {
    const root = project();
    writeDoc(root, RULE, rule("- [e7] 甲 → 乙\n- 丙 → 丁", 2));
    canon(root, "rewrite", id("BR", 9));
    expect(readFileSync(join(root, RULE), "utf8")).toBe(rule("- [e7] 甲 → 乙\n- [e8] 丙 → 丁", 8));
    const two = project();
    writeDoc(two, RULE, rule("- [e1] 甲 → 乙", 6));
    expect(canon(two, "rewrite", id("BR", 9)).out).toBe(`${id("BR", 9)}: nothing to convert\n`);
    expect(readFileSync(join(two, RULE), "utf8")).toBe(rule("- [e1] 甲 → 乙", 6));
  });

  test("BR-2664: last_example that is not a positive integer is file-invalid, and canon doc set refuses to write it", () => {
    for (const bad of ["0", "x", "-1"]) {
      const root = project();
      writeDoc(root, RULE, rule("- [e1] 甲 → 乙").replace("status: active\n", `status: active\nlast_example: ${bad}\n`));
      const r = canon(root, "check");
      expect(r.out + r.err).toContain("last_example");
      expect(r.out).toContain("file-invalid");
    }
    const root = project();
    writeDoc(root, RULE, rule("- [e1] 甲 → 乙", 1));
    const set = canon(root, "doc", "set", id("BR", 9), "last_example", "9");
    expect(set.code).not.toBe(0);
    expect(set.err).toContain("canon rewrite");
    expect(readFileSync(join(root, RULE), "utf8")).toBe(rule("- [e1] 甲 → 乙", 1));
  });
});

describe("canon rewrite on other documents", () => {
  test("BR-2664: a numbered criterion's half-width marker turns full-width; an unnumbered item and a canonical one stay", () => {
    const root = project();
    const path = `canon/releases/${id("R", 2)}.md`;
    const release = (items: string) => `---\nid: ${id("R", 2)}\ntitle: MVP\nstatus: active\nfeatures: []\n---\n\n## 成功标准\n\n${items}\n`;
    writeDoc(root, path, release("- S1 甲。（已满足：C-1）\n- S2 玩通主线。(已满足: C-12)\n- S3 乙。( 未满足 )\n- 验收方式：自己验收。(未满足)"));
    const r = canon(root, "rewrite", id("R", 2));
    expect(r.code).toBe(0);
    expect(r.out).toBe(`${id("R", 2)}: converted 2 item(s) (${path}; commit it with your change)\n`);
    expect(readFileSync(join(root, path), "utf8")).toBe(release("- S1 甲。（已满足：C-1）\n- S2 玩通主线。（已满足：C-12）\n- S3 乙。（未满足）\n- 验收方式：自己验收。(未满足)"));
  });

  test("BR-2664 BR-2663: S0 counts as a criterion's id, so its half-width marker turns full-width; S1 followed by a tab is no id and stays", () => {
    const root = project();
    const path = `canon/releases/${id("R", 3)}.md`;
    const release = (items: string) => `---\nid: ${id("R", 3)}\ntitle: MVP\nstatus: active\nfeatures: []\n---\n\n## 成功标准\n\n${items}\n`;
    writeDoc(root, path, release("- S0 甲。(未满足)\n- S1\t乙。(未满足)"));
    const r = canon(root, "rewrite", id("R", 3));
    expect(r.code).toBe(0);
    expect(r.out).toBe(`${id("R", 3)}: converted 1 item(s) (${path}; commit it with your change)\n`);
    expect(readFileSync(join(root, path), "utf8")).toBe(release("- S0 甲。（未满足）\n- S1\t乙。(未满足)"));
  });

  test("BR-2664: a document whose type declares nothing is nothing to convert; a change's unreadable lesson is listed, not changed", () => {
    const root = project();
    writeDoc(root, `canon/notes/${id("N", 3)}.md`, `---\nid: ${id("N", 3)}\ntitle: A note\n---\n\n## 方案\n\n1. 甲：否决\n`);
    expect(canon(root, "rewrite", id("N", 3)).out).toBe(`${id("N", 3)}: nothing to convert\n`);
    const change = `---\nid: ${id("C", 9)}\ntitle: T\nrules: []\n---\n\n## 为什么\n\nW.\n\n## 要改什么\n\nW.\n\n## 教训\n\n- 只写了一句话\n`;
    writeDoc(root, `canon/changes/${id("C", 9)}.md`, change);
    const r = canon(root, "rewrite", id("C", 9));
    expect(r.out).toBe(`${id("C", 9)}: nothing to convert\n  教训 item "只写了一句话" lacks dest\n${NEED(1)}\n`);
    expect(readFileSync(join(root, `canon/changes/${id("C", 9)}.md`), "utf8")).toBe(change);
  });

  test("BR-2664: an id that does not exist exits 3, and no id is a usage error, exit 2", () => {
    const root = project();
    expect(canon(root, "rewrite", id("BR", 99999)).code).toBe(3);
    expect(canon(root, "rewrite").code).toBe(2);
  });

  test("BR-2664: in a main checkout whose main moves only by landing, rewrite exits 1 and writes nothing", () => {
    const root = mkdtempSync(join(tmpdir(), "canon-rewrite-guarded-"));
    for (const args of [["init", "-q", "-b", "main"], ["config", "user.email", "t@t"], ["config", "user.name", "t"]]) sh(root, ...args);
    writeFileSync(join(root, "app.txt"), "one\n");
    sh(root, "add", "-A");
    sh(root, "commit", "-qm", "first");
    expect(canon(root, "init", "--floor", "true").code).toBe(0);
    sh(root, "add", "-A");
    sh(root, "commit", "-qm", "adopt canon");
    const text = decision("1. 甲：否决\n2. 乙：采用");
    writeDoc(root, D9, text);
    const r = canon(root, "rewrite", id("D", 9));
    expect(r.code).toBe(1);
    expect(readFileSync(join(root, D9), "utf8")).toBe(text);
  });
});
