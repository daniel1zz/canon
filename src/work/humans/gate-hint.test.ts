import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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

const line = (c: string, n: number, how: string) => `owner gate: ${c} needs the owner's approval of "设计稿" (BR-2616), and only an answer to "approve ${c}: 设计稿?" counts; if question #${n} asks for that approval, ${how}, then canon human withdraw ${n} --reason "asked in the owner_gate wording"`;
const fresh = (c: string) => `ask this instead: canon human ask "approve ${c}: 设计稿?" --option 批准,不批准 --change ${c}`;
const answerAs = (root: string, id: number, answer: string) => {
  const w = ws(root);
  w.db.db.query("UPDATE questions SET answer = ?, answered_by = 'human:dz', answered_at = ? WHERE id = ?").run(answer, new Date().toISOString(), id);
  w.db.close();
};

test("BR-2669: human ask --change on a change whose owner_gate is not approved, with a question not in the gate's wording, prints one line with the standard command; exit 0 and the question is recorded", () => {
  const f = fixture();
  const c = f.change;
  const loose = ask(f.root, `${c} 可以合入吗？`, "--change", c);
  expect(loose.code).toBe(0);
  expect(loose.out).toContain("question #1 recorded");
  expect(hints(loose.out)).toEqual([line(c, 1, fresh(c))]);
});

test("BR-2669: an approve question about another text (the gate changed since) is not the gate's wording and gets the line", () => {
  const f = fixture();
  expect(hints(ask(f.root, `approve ${f.change}: 旧的设计稿?`, "--change", f.change).out)).toEqual([line(f.change, 1, fresh(f.change))]);
});

test("BR-2669: a question in the gate's standard wording gets no line", () => {
  const f = fixture();
  const standard = ask(f.root, `approve ${f.change}: 设计稿?`, "--change", f.change);
  expect([standard.code, hints(standard.out)]).toEqual([0, []]);
});

test("BR-2669: with an unanswered, not withdrawn standard question #m waiting, the line says ask question #m instead of a new duplicate", () => {
  const f = fixture();
  const c = f.change;
  expect(ask(f.root, `approve ${c}: 设计稿?`, "--change", c).code).toBe(0);
  expect(hints(ask(f.root, `${c} 行吗？`, "--change", c).out)).toEqual([line(c, 2, "ask question #1 instead, word for word")]);
});

test("BR-2669: a withdrawn standard question is not pointed at; the line gives the standard command", () => {
  const f = fixture();
  const c = f.change;
  expect(ask(f.root, `approve ${c}: 设计稿?`, "--change", c).code).toBe(0);
  expect(canon(f.root, "human", "withdraw", "1", "--reason", "asked too early").code).toBe(0);
  expect(hints(ask(f.root, `${c} 行吗？`, "--change", c).out)).toEqual([line(c, 2, fresh(c))]);
});

test("BR-2669: a standard question the owner answered 不批准 is not waiting and the gate is not approved; the line gives the standard command", () => {
  const f = fixture();
  const c = f.change;
  expect(ask(f.root, `approve ${c}: 设计稿?`, "--change", c).code).toBe(0);
  answerAs(f.root, 1, "不批准");
  expect(hints(ask(f.root, `${c} 行吗？`, "--change", c).out)).toEqual([line(c, 2, fresh(c))]);
});

test("BR-2669: once the gate is approved no question gets the line, whatever its wording", () => {
  const f = fixture();
  const c = f.change;
  expect(ask(f.root, `approve ${c}: 设计稿?`, "--change", c).code).toBe(0);
  answerAs(f.root, 1, "批准");
  const r = ask(f.root, `${c} 可以合入吗？`, "--change", c);
  expect([r.code, hints(r.out)]).toEqual([0, []]);
});

test("BR-2669: without --change (the question goes to the worktree's claim) no line", () => {
  const f = fixture();
  const r = ask(f.worktree, `${f.change} 可以合入吗？`);
  expect(r.out).toContain("question #1 recorded");
  expect([r.code, hints(r.out)]).toEqual([0, []]);
});

test("BR-2669: a change whose owner_gate is none: <reason> gets no line", () => {
  const f = fixture('owner_gate: "none: 只改测试"\n');
  const r = ask(f.root, `${f.change} 可以合入吗？`, "--change", f.change);
  expect([r.code, hints(r.out)]).toEqual([0, []]);
});

test("BR-2669: a gate question recorded outside its change explains --change without asking the owner twice", () => {
  const f = fixture();
  const r = ask(f.root, `approve ${f.change}: 设计稿?`);
  expect(r.code).toBe(0);
  expect(r.out).toContain(`can be answered as recorded; use --change ${f.change}`);
});

test("BR-2669: the owner_gate is read from the change branch when there is one, else from main: a gate only on main gives no line while the branch says none, and gives the line once the branch is gone", () => {
  const f = fixture('owner_gate: "none: 分支上不需要批准"\n');
  const c = f.change;
  // reason: a started change's file lives on its branch only; main gets its own copy, differing in owner_gate alone
  const dir = join(f.worktree, "canon/changes");
  const name = readdirSync(dir).find((p) => p.startsWith(`${c}-`) || p === `${c}.md`)!;
  mkdirSync(join(f.root, "canon/changes"), { recursive: true });
  writeFileSync(join(f.root, "canon/changes", name), readFileSync(join(dir, name), "utf8").replace(/owner_gate: .*\n/, 'owner_gate: "设计稿"\n'));
  sh(f.root, "add", "-A"); sh(f.root, "commit", "-qm", "gate on main");
  const branchSaysNone = ask(f.root, `${c} 可以合入吗？`, "--change", c);
  expect([branchSaysNone.code, hints(branchSaysNone.out)]).toEqual([0, []]);
  const branch = sh(f.worktree, "rev-parse", "--abbrev-ref", "HEAD").trim();
  sh(f.root, "worktree", "remove", "--force", f.worktree);
  sh(f.root, "branch", "-D", branch);
  const mainOnly = ask(f.root, `${c} 行吗？`, "--change", c);
  expect(mainOnly.code).toBe(0);
  expect(hints(mainOnly.out)).toEqual([line(c, 2, fresh(c))]);
});
