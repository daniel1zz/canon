import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { project, sh, startNew, ws } from "../testkit.ts";

// reason: each case spawns canon several times; a loaded machine took longer than bun's 5 s default
setDefaultTimeout(60_000);

const MAIN = join(import.meta.dir, "..", "..", "invocation", "main.ts");
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) { rmSync(root, { recursive: true, force: true }); rmSync(`${root}.worktrees`, { recursive: true, force: true }); } });
function canon(cwd: string, ...args: string[]) {
  const env: Record<string, string | undefined> = { ...process.env, CANON_ACTOR: "agent:s1", CANON_MACHINE: "normal,1,8" };
  delete env["CLAUDECODE"];
  const r = Bun.spawnSync(["bun", MAIN, ...args], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
}

/** A change whose branch carries `front` as its owner_gate line (main keeps startNew's none), and a second change with none. */
function fixture(front = 'owner_gate: "设计稿"\n') {
  const root = project(); roots.push(root);
  writeFileSync(join(root, "canon/product.md"), "# Product\n\nShared work.\n");
  sh(root, "add", "-A"); sh(root, "commit", "-qm", "product");
  const s = startNew(root, "Design draft", "agent:s1");
  const dir = join(s.worktree, "canon/changes");
  const path = join(dir, readdirSync(dir).find((p) => p.startsWith(`${s.change}-`) || p === `${s.change}.md`)!);
  // reason: startNew states owner_gate as none (BR-2620); the branch's copy carries the gate under test
  writeFileSync(path, readFileSync(path, "utf8").replace(/owner_gate: .*\n/, front));
  sh(s.worktree, "add", "-A"); sh(s.worktree, "commit", "-qm", "gate");
  return { root, ...s };
}
const ask = (cwd: string, text: string, ...more: string[]) => canon(cwd, "human", "ask", text, "--option", "批准,不批准", ...more);
const hints = (out: string) => out.split("\n").filter((l) => l.startsWith("owner gate:"));

test("BR-2669: human ask --change on a change whose owner_gate is not approved, with a question not in the gate's wording, prints one line with the standard command; exit 0 and the question is recorded", () => {
  const f = fixture();
  const c = f.change;
  const loose = ask(f.root, `${c} 可以合入吗？`, "--change", c);
  expect(loose.code).toBe(0);
  expect(loose.out).toContain("question #1 recorded");
  expect(hints(loose.out)).toEqual([`owner gate: ${c} needs the owner's approval of "设计稿" (BR-2616), and only an answer to "approve ${c}: 设计稿?" counts; if question #1 asks for that approval, ask this instead: canon human ask "approve ${c}: 设计稿?" --option 批准,不批准 --change ${c}, then canon human withdraw 1 --reason "asked in the owner_gate wording"`]);
  // an approve question about another text (the gate changed since) is not the gate's wording either
  expect(hints(ask(f.root, `approve ${c}: 旧的设计稿?`, "--change", c).out)).toHaveLength(1);
  // the gate's own wording: no line
  const standard = ask(f.root, `approve ${c}: 设计稿?`, "--change", c);
  expect([standard.code, hints(standard.out)]).toEqual([0, []]);
  // with that standard question waiting, a loose one is pointed at it instead of a new duplicate
  const again = ask(f.root, `${c} 行吗？`, "--change", c);
  expect(hints(again.out)).toEqual([`owner gate: ${c} needs the owner's approval of "设计稿" (BR-2616), and only an answer to "approve ${c}: 设计稿?" counts; if question #4 asks for that approval, ask question #3 instead, word for word, then canon human withdraw 4 --reason "asked in the owner_gate wording"`]);
  // without --change (the question goes to the worktree's claim): no line
  expect(hints(ask(f.worktree, `${c} 可以合入吗？`).out)).toEqual([]);
  // approved: no line, whatever the wording
  const w = ws(f.root);
  w.db.db.query("UPDATE questions SET answer = '批准', answered_by = 'human:dz', answered_at = ? WHERE id = 3").run(new Date().toISOString());
  w.db.close();
  expect(hints(ask(f.root, `${c} 可以合入吗？`, "--change", c).out)).toEqual([]);
});

test("BR-2669: a change whose owner_gate is none: <reason> gets no line", () => {
  const f = fixture('owner_gate: "none: 只改测试"\n');
  const r = ask(f.root, `${f.change} 可以合入吗？`, "--change", f.change);
  expect([r.code, hints(r.out)]).toEqual([0, []]);
});
