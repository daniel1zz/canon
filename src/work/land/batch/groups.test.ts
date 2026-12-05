import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { processOf } from "../../claims/liveness.ts";
import { enqueue } from "../queue/queue.ts";
import { project, sh, startNew, ws } from "../../testkit.ts";

// reason: each case spawns canon and git several times; a loaded machine took longer than bun's 5 s default
setDefaultTimeout(60_000);

const MAIN = join(import.meta.dir, "../../../invocation/main.ts");
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) { rmSync(root, { recursive: true, force: true }); rmSync(`${root}.worktrees`, { recursive: true, force: true }); } });

function cli(cwd: string, actor: string, args: readonly string[]) {
  const p = Bun.spawnSync(["bun", MAIN, ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, CANON_ACTOR: actor } });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}

/** A project with `land_batch_max` set to `max` and open changes C-1 … C-n on main. */
function withChanges(max: string, n: number) {
  const root = project(); roots.push(root);
  writeFileSync(join(root, "canon/config.yaml"), `floor: test ! -e FAIL\ntests: []\nreview: none\nland_batch_max: ${max}\n`);
  sh(root, "commit", "-qam", "config");
  const changes = Array.from({ length: n }, (_, i) => startNew(root, `Work ${i + 1}`));
  return { root, changes };
}
const events = (root: string, kind: string) =>
  ws(root).db.db.query<{ actor: string; detail: string }, [string]>("SELECT actor, detail FROM events WHERE kind = ? ORDER BY id").all(kind).map((e): Record<string, unknown> => ({ actor: e.actor, ...(JSON.parse(e.detail) as Record<string, unknown>) }));
const listed = (root: string) => cli(root, "agent:s1", ["work", "batch"]).out.trim().split("\n");

test("BR-2695: land_batch_max agent: the main session's canon work batch C-3 C-5 prints group 1 and records land.group with the group and its members", () => {
  const { root, changes } = withChanges("agent", 3);
  const [a, , c] = changes.map((s) => s.change);
  const r = cli(root, "agent:s1", ["work", "batch", a!, c!]);
  expect([r.code, r.out.trim()]).toEqual([0, `group 1: ${a}, ${c}`]);
  expect(events(root, "land.group")).toEqual([{ actor: "agent:s1", group: 1, members: [a, c] }]);
  expect(listed(root)).toContain(`group 1: ${a}, ${c}`);
});

test("BR-2695: a change grouped again leaves its old group, and a group left with one member is gone; --clear takes changes out of their groups", () => {
  const { root, changes } = withChanges("agent", 4);
  const [c3, c5, c7, c9] = changes.map((s) => s.change);
  expect(cli(root, "agent:s1", ["work", "batch", c3!, c5!]).out.trim()).toBe(`group 1: ${c3}, ${c5}`);
  const again = cli(root, "agent:s1", ["work", "batch", c3!, c7!]);
  expect([again.code, again.out.trim()]).toEqual([0, `group 2: ${c3}, ${c7}`]);
  expect(listed(root).filter((l) => l.startsWith("group "))).toEqual([`group 2: ${c3}, ${c7}`]);
  expect(cli(root, "agent:s1", ["work", "batch", c5!, c9!]).out.trim()).toBe(`group 3: ${c5}, ${c9}`);
  const cleared = cli(root, "agent:s1", ["work", "batch", "--clear", c7!, c9!]);
  expect(cleared.code).toBe(0);
  expect(listed(root).filter((l) => l.startsWith("group "))).toEqual([]);
});

test("BR-2695: bare canon work batch lists the groups and the queued changes in no group", () => {
  const { root, changes } = withChanges("agent", 3);
  const [a, b, c] = changes;
  const db = ws(root).db;
  for (const s of [a!, b!, c!]) enqueue(db, s.worktree, s.change, "agent:s1", processOf(process.pid)!);
  expect(cli(root, "agent:s1", ["work", "batch", a!.change, c!.change]).code).toBe(0);
  expect(listed(root)).toEqual([`group 1: ${a!.change}, ${c!.change}`, `queued in no group: ${b!.change}`]);
  expect(cli(root, "agent:s1", ["work", "batch", "--clear", a!.change]).code).toBe(0);
  expect(listed(root)).toEqual([`queued in no group: ${a!.change}, ${b!.change}, ${c!.change}`]);
});

test("BR-2695: fewer than two changes or one change twice is a usage error (2), a change that does not exist is 3, a closed one 5; none of them groups anything", () => {
  const { root, changes } = withChanges("agent", 2);
  const [a, b] = changes.map((s) => s.change);
  mkdirSync(join(root, "canon/changes"), { recursive: true });
  writeFileSync(join(root, "canon/changes/C-50.md"), "---\nid: C-50\ntitle: Done work\nstatus: done\n---\n\n## 为什么\n\nx\n\n## 要改什么\n\nx\n");
  sh(root, "add", "-A"); sh(root, "commit", "-qm", "a closed change");
  expect(cli(root, "agent:s1", ["work", "batch", a!]).code).toBe(2);
  expect(cli(root, "agent:s1", ["work", "batch", a!, a!]).code).toBe(2);
  expect(cli(root, "agent:s1", ["work", "batch", a!, "C-404"]).code).toBe(3);
  const closed = cli(root, "agent:s1", ["work", "batch", a!, "C-50"]);
  expect([closed.code, closed.err.includes("C-50")]).toEqual([5, true]);
  expect(cli(root, "agent:s1", ["work", "batch", "--clear"]).code).toBe(2);
  expect(events(root, "land.group")).toEqual([]);
  // the true acceptance still holds next to the refusals
  expect(cli(root, "agent:s1", ["work", "batch", a!, b!]).code).toBe(0);
});

test("BR-2695: a worker agent:s1:w1 cannot group (1); the main session can", () => {
  const { root, changes } = withChanges("agent", 2);
  const [a, b] = changes.map((s) => s.change);
  const worker = cli(root, "agent:s1:w1", ["work", "batch", a!, b!]);
  expect([worker.code, worker.err.includes("main session")]).toEqual([1, true]);
  expect(cli(root, "agent:s1:w1", ["work", "batch", "--clear", a!]).code).toBe(1);
  expect(events(root, "land.group")).toEqual([]);
  expect(cli(root, "agent:s1", ["work", "batch", a!, b!]).code).toBe(0);
});

for (const [max, said] of [["4", "land_batch_max is 4"], ["all", "land_batch_max is all"]] as const) {
  test(`BR-2695: with land_batch_max ${max}, canon work batch is refused (1) and says ${said} and that groups count only under agent`, () => {
    const { root, changes } = withChanges(max, 2);
    const [a, b] = changes.map((s) => s.change);
    const r = cli(root, "agent:s1", ["work", "batch", a!, b!]);
    expect([r.code, r.err.includes(said), r.err.includes("agent")]).toEqual([1, true, true]);
    expect(events(root, "land.group")).toEqual([]);
  });
}
