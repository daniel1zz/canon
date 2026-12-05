import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkDispatch } from "../goal/dispatch.ts";
import { project, sh, ws } from "../testkit.ts";
import { agenda, agendaJson, dueList, type Readings } from "./agenda.ts";
import type { Slots } from "./heavy.ts";

// reason: each case spawns canon or git several times; a loaded machine took longer than bun's 5 s default
setDefaultTimeout(60_000);

const MAIN = join(import.meta.dir, "../../invocation/main.ts");
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) { rmSync(root, { recursive: true, force: true }); rmSync(`${root}.worktrees`, { recursive: true, force: true }); } });
const emptyQueue = () => mkdtempSync(join(tmpdir(), "canon-machine-"));
function cli(cwd: string, args: readonly string[]) {
  const p = Bun.spawnSync(["bun", MAIN, ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, CANON_ACTOR: "agent:s1", CANON_MACHINE: "normal,1,8", CANON_MACHINE_DIR: emptyQueue() } });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}
const CALM: Readings = () => ({ memory: { tight: false, text: "memory pressure normal" }, machine: { load5: 1, cpus: 8 } });
const NONE = (): Slots => ({ dir: emptyQueue(), gone: () => false });
const must = <T>(r: { ok: true; value: T } | { ok: false; error: { message: string } }): T => { if (!r.ok) throw new Error(r.error.message); return r.value; };

const release = (n: number, status: string) => `---\nid: R-${n}\ntitle: Release ${n}\nstatus: ${status}\n---\n\n## 范围\n\nx\n\n## 不做\n\nnone\n`;
const change = (n: number, front = "") => `---\nid: C-${n}\ntitle: Work ${n}\nstatus: open\nrules: [BR-9]\n${front}---\n\n## 为什么\n\nx\n\n## 要改什么\n\nx\n`;

/** R-13 in progress (or planned with `current` planned), R-6 planned; C-1 in R-13, C-2 in R-6, C-3 in no release, all ready to delegate. */
function fixture(current = "active"): string {
  const root = project(); roots.push(root);
  mkdirSync(join(root, "canon/rules/x"), { recursive: true }); mkdirSync(join(root, "src/x"), { recursive: true }); mkdirSync(join(root, "canon/releases"), { recursive: true }); mkdirSync(join(root, "canon/changes"), { recursive: true });
  writeFileSync(join(root, "canon/product.md"), "# Product\n\nShared work.\n");
  writeFileSync(join(root, "src/x/.keep"), "");
  writeFileSync(join(root, "canon/rules/x/README.md"), "---\ncode: [src/x]\n---\n# x\n\n## 术语\n\n- **x**：y\n\n## 业务\n\n- **x**：y\n");
  // reason: a change with no rules is not delegatable (BR-2571)
  writeFileSync(join(root, "canon/rules/x/BR-9.md"), "---\nid: BR-9\ntitle: BR-9\nstatus: planned\nbusiness: x\n---\n\n## 规则\n\nDo it.\n\n## 例子\n\n- Works.\n");
  writeFileSync(join(root, "canon/releases/R-6.md"), release(6, "planned"));
  writeFileSync(join(root, "canon/releases/R-13.md"), release(13, current));
  writeFileSync(join(root, "canon/changes/C-1.md"), change(1, "release: R-13\n"));
  writeFileSync(join(root, "canon/changes/C-2.md"), change(2, "release: R-6\n"));
  writeFileSync(join(root, "canon/changes/C-3.md"), change(3));
  sh(root, "add", "-A"); sh(root, "commit", "-qm", "releases and changes");
  return root;
}

test("C-802 BR-2607 BR-2572 BR-2604 BR-2684 BR-2505: with R-13 in progress, the agenda, canon work due, workers-low and the dispatch check list only R-13's change and the one in no release; canon change list marks R-6's", () => {
  const root = fixture();
  const w = ws(root);
  const a = must(agenda(w, { read: CALM, slots: NONE() }));
  expect(a.delegate?.ready.map((r) => r.id)).toEqual(["C-1", "C-3"]);
  expect(a.startable).toEqual(["C-1", "C-3"]);
  expect((agendaJson(a).delegate as { changes: string[] }).changes).toEqual(["C-1", "C-3"]);
  expect(a.alerts?.find((x) => x.kind === "workers-low")?.message).toContain("dispatchable: C-1, C-3 →");

  const due = cli(root, ["work", "due"]);
  expect(due.code).toBe(0);
  expect(due.out).toContain("  ready:C-1 ");
  expect(due.out).toContain("  ready:C-3 ");
  expect(due.out).not.toContain("C-2");

  const hold = must(checkDispatch(w, w.actor, w.actor, root, { slots: NONE(), read: CALM }));
  expect(hold?.reason).toContain("ready:C-1 ");
  expect(hold?.reason).not.toContain("C-2");

  const list = cli(root, ["change", "list"]);
  expect(list.code).toBe(0);
  expect(list.out.split("\n").find((l) => l.startsWith("C-2 "))).toContain("release R-6 not started");
  expect(list.out.split("\n").find((l) => l.startsWith("C-1 "))).not.toContain("not started");
  expect(list.out.split("\n").find((l) => l.startsWith("C-3 "))).not.toContain("not started");

  const brief = cli(root, ["brief"]).out;
  expect(brief).toMatch(/take the first unclaimed, not ambiguous one: C-1, C-3\n/);
  expect(brief).toContain("In a release not started yet, not ready to start: C-2 (release R-6 not started)");
});

test("C-802 BR-2505: with no release active, the lowest planned one is in progress, so R-6's change starts and R-13's waits", () => {
  const root = fixture("planned");
  const a = must(agenda(ws(root), { read: CALM, slots: NONE() }));
  expect(a.delegate?.ready.map((r) => r.id)).toEqual(["C-2", "C-3"]);
  expect(cli(root, ["change", "list"]).out.split("\n").find((l) => l.startsWith("C-1 "))).toContain("release R-13 not started");
});

test("BR-2606 BR-2607 BR-2571: a P0 or P1 change that only belongs to a release whose turn has not come is no interrupt item, though it could start; one in the release in progress or in none is", () => {
  const root = fixture();
  for (const c of ["C-1", "C-2", "C-3"]) expect(cli(root, ["priority", "set", c, "P1", "--reason", "soon"]).code).toBe(0);
  expect(cli(root, ["priority", "set", "C-2", "P0", "--relayed", "这个最急"]).code).toBe(0);
  const keys = dueList(must(agenda(ws(root), { read: CALM, slots: NONE() }))).map((i) => i.key).filter((k) => k.startsWith("interrupt:")).sort();
  expect(keys).toEqual(["interrupt:C-1", "interrupt:C-3"]);
  expect(cli(root, ["change", "list"]).out).toContain("Work 2  (ready-delegatable; release R-6 not started)");
});
