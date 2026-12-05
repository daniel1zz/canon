import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { project, sh } from "../testkit.ts";

// reason: each case spawns canon several times; a loaded machine takes longer than bun's 5 s default (as in commitments.test.ts)
setDefaultTimeout(60_000);

const MAIN = join(import.meta.dir, "../../invocation/main.ts");
const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) { rmSync(r, { recursive: true, force: true }); rmSync(`${r}.worktrees`, { recursive: true, force: true }); } });

function cli(cwd: string, actor: string, ...args: string[]) {
  const p = Bun.spawnSync(["bun", MAIN, ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, CANON_ACTOR: actor, CANON_MACHINE: "normal,1,8", CANON_MACHINE_DIR: mkdtempSync(join(tmpdir(), "canon-machine-")) } });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}

const C = (n: number) => ["C", n].join("-");
const change = (n: number, status: string, lessons: string) =>
  `---\nid: ${C(n)}\ntitle: 变更${n}\nstatus: ${status}\nrules: []\n---\n\n## 为什么\n\nx\n\n## 要改什么\n\nx\n\n## 教训\n\n${lessons}\n`;
const NEXT = (n: number) => `ask the owner whether to make each a mechanism, then write its destination in canon/changes/${C(n)}.md: → <the mechanism's id> or → 只靠文字：<reason>`;

function fixture(changes: Record<number, string>): string {
  const root = project();
  roots.push(root);
  writeFileSync(join(root, "canon/product.md"), "# Product\n\nShared work.\n");
  mkdirSync(join(root, "canon/changes"), { recursive: true });
  for (const [n, text] of Object.entries(changes)) writeFileSync(join(root, `canon/changes/${C(Number(n))}.md`), text);
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "fixture");
  return root;
}

type Item = { key: string; kind: string; since: string | null; summary: string; next: string; holds: string[] };
const owner = (root: string, actor = "agent:s1") => {
  const r = cli(root, actor, "work", "due", "--json");
  expect(r.code).toBe(0);
  const due = JSON.parse(r.out) as { owner: Item[]; yours: Item[] };
  return [...due.owner, ...due.yours].filter((i) => i.key.startsWith("lesson:"));
};

describe("lessons awaiting the owner on the agenda", () => {
  test("BR-2527 BR-2545: a change with lessons whose destination is 待负责人确认是否固化 is one owner item, counted, with the first lesson's text; mechanisms, 只靠文字 and lessons without a declared destination are not", () => {
    const root = fixture({
      901: change(901, "done", "- 评审要先看哈希 → 待负责人确认是否固化\n- 子进程拿不到环境 → BR-2101"),
      902: change(902, "open", "- 派活要先列依赖 → 待负责人确认是否固化（例如做成检查）\n- 第二条 → 待负责人确认是否固化"),
      // the phrase without the arrow is no declared destination: not listed (BR-2547)
      903: change(903, "done", "- 能做成检查；待负责人确认是否固化。"),
      904: change(904, "done", "- 环境变量会漏 → 只靠文字：一次性的坑\n- 测试要先编译 → BR-9"),
    });
    const items = owner(root);
    expect(items).toEqual([
      { key: `lesson:${C(901)}`, kind: "lesson", since: null, summary: "1 lesson(s) await the owner: 评审要先看哈希", next: NEXT(901), holds: [] },
      { key: `lesson:${C(902)}`, kind: "lesson", since: null, summary: "2 lesson(s) await the owner: 派活要先列依赖", next: NEXT(902), holds: [] },
    ]);
    const groups = JSON.parse(cli(root, "agent:s1", "work", "due", "--json").out) as { owner: Item[]; yours: Item[] };
    expect(groups.owner.filter((i) => i.key.startsWith("lesson:")).map((i) => i.key)).toEqual([`lesson:${C(901)}`, `lesson:${C(902)}`]);
    expect(groups.yours.filter((i) => i.key.startsWith("lesson:"))).toEqual([]);
    const due = cli(root, "agent:s1", "work", "due");
    expect(due.out).toContain(`\nowner: 2\n  lesson ×2 oldest -: lesson:${C(901)}, lesson:${C(902)} → `);
    const overview = cli(root, "agent:s1", "overview");
    expect(overview.code).toBe(0);
    expect(overview.out).toContain("owner: 2: lesson ×2");
  });

  test("BR-2545: a single item prints in full; a long first lesson is clipped to 119 characters and …; handled not-doing hides it; a worker sees none", () => {
    const long = "长".repeat(130);
    const root = fixture({ 905: change(905, "done", `- ${long} → 待负责人确认是否固化`) });
    const [item] = owner(root);
    expect(item!.summary).toBe(`1 lesson(s) await the owner: ${"长".repeat(119)}…`);
    expect(cli(root, "agent:s1", "work", "due").out).toContain(`  lesson:${C(905)} - 1 lesson(s) await the owner: ${"长".repeat(119)}… → ${NEXT(905)}`);
    expect(owner(root, "agent:s7:w1")).toEqual([]);
    expect(cli(root, "agent:s1", "work", "handled", `lesson:${C(905)}`, "--not-doing", "已经问过").code).toBe(0);
    expect(owner(root)).toEqual([]);
  });

  test("BR-2545: no lesson awaits the owner → no lesson item", () => {
    const root = fixture({ 906: change(906, "done", "- 子进程拿不到环境 → BR-2101"), 907: change(907, "done", "无") });
    expect(owner(root)).toEqual([]);
  });
});
