import { enqueue, enter, tryTurn, finishEntry } from "./queue/queue.ts";
import { selfProcess } from "../claims/liveness.ts";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FAST, project, quiet, sh, startNew, waitFor, ws } from "../testkit.ts";
import { land } from "./land.ts";
import { recordFailure } from "../watch/redmain.ts";

// reason: each case lands; a loaded machine took longer than bun's 5 s default
setDefaultTimeout(60_000);

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) { rmSync(r, { recursive: true, force: true }); rmSync(`${r}.worktrees`, { recursive: true, force: true }); } });

function fixture(policies = "") {
  const root = project(); roots.push(root);
  writeFileSync(join(root, "canon/product.md"), "# Product\n\nShared work.\n");
  if (policies) appendFileSync(join(root, "canon/config.yaml"), `policies:\n${policies}`);
  sh(root, "add", "-A"); sh(root, "commit", "-qm", "fixture");
  return root;
}
/** A change with one committed line of work. */
function work(root: string, title: string) {
  const s = startNew(root, title, "agent:s1");
  writeFileSync(join(s.worktree, `${s.change}.txt`), "x\n");
  sh(s.worktree, "add", "-A"); sh(s.worktree, "commit", "-qm", "work");
  return s;
}
function red(root: string, change: string | null = null) {
  const w = ws(root);
  recordFailure(w.db, { sha: "9564c3237".padEnd(40, "0"), log: "/logs/watch.log", tail: "boom", green: null, files: ["t/door.test.ts"], reported: true, older: () => false });
  if (change) w.db.db.query("UPDATE red_main SET change = ? WHERE id = 1").run(change);
  w.db.close();
}
const landed = (root: string, change: string) => ws(root).db.db.query("SELECT 1 FROM events WHERE kind = 'land.ok' AND subject = ?").get(change) !== null;

test("BR-2644: while main fails and nobody fixes it, a landing is refused before the queue, naming the commit, the failing files and how to fix", async () => {
  const root = fixture();
  const a = work(root, "Other work");
  red(root);
  const r = await land(ws(a.worktree, "agent:s1"), FAST, quiet);
  expect(r).toMatchObject({ kind: "refused", reason: "red-main" });
  if (r.kind !== "refused") return;
  expect(r.message).toContain("since 9564c3237");
  expect(r.message).toContain("failing test files: t/door.test.ts");
  expect(r.message).toContain("canon work start --fix-main");
  expect(r.message).toContain("policies.landing.pause_on_red_main: false");
  expect(ws(root).db.db.query("SELECT 1 FROM events WHERE kind = 'land.enqueue'").get()).toBeNull();
});

test("BR-2644: the fix change lands; until it has, others wait naming it; once it has, they land again", async () => {
  const root = fixture();
  const fix = work(root, "Fix main");
  const other = work(root, "Other work");
  red(root, fix.change);
  const before = await land(ws(other.worktree, "agent:s1"), FAST, quiet);
  expect(before).toMatchObject({ kind: "refused", reason: "red-main" });
  if (before.kind === "refused") expect(before.message).toContain(`the fix is ${fix.change}, not landed yet`);
  expect(await land(ws(fix.worktree, "agent:s1"), FAST, quiet)).toMatchObject({ kind: "landed" });
  expect(await land(ws(other.worktree, "agent:s1"), FAST, quiet)).toMatchObject({ kind: "landed" });
  expect(landed(root, other.change)).toBe(true);
});

test("BR-2644: main's policies.landing.pause_on_red_main false lets landings through; a branch turning it off for itself does not", async () => {
  const off = fixture("  landing:\n    pause_on_red_main: false\n");
  const a = work(off, "Other work");
  red(off);
  expect(await land(ws(a.worktree, "agent:s1"), FAST, quiet)).toMatchObject({ kind: "landed" });
  const on = fixture();
  const b = work(on, "Turn it off for me");
  appendFileSync(join(b.worktree, "canon/config.yaml"), "policies:\n  landing:\n    pause_on_red_main: false\n");
  sh(b.worktree, "add", "-A"); sh(b.worktree, "commit", "-qm", "off");
  red(on);
  expect(await land(ws(b.worktree, "agent:s1"), FAST, quiet)).toMatchObject({ kind: "refused", reason: "red-main" });
});

const SKIP = "floor_skip_paths: [canon/changes, canon/notes]\ntest_select_command: \"cat > /dev/null\"\n";
/** A change whose one commit adds `path`. */
function workOn(root: string, title: string, path: string, text = "---\nid: N-1\ntitle: 笔记\n---\n\n内容。\n") {
  const s = startNew(root, title, "agent:s1");
  mkdirSync(join(s.worktree, path, ".."), { recursive: true });
  writeFileSync(join(s.worktree, path), text);
  sh(s.worktree, "add", "-A"); sh(s.worktree, "commit", "-qm", "work");
  return s;
}
function skipFixture() {
  const root = fixture();
  appendFileSync(join(root, "canon/config.yaml"), SKIP);
  sh(root, "commit", "-qam", "skip paths");
  return root;
}

test("BR-2644: while main fails and nobody fixes it, a landing whose every changed path the floor skips lands, saying why before the queue and again after the rebase", async () => {
  const root = skipFixture();
  const a = workOn(root, "Notes only", "canon/notes/N-1.md");
  red(root);
  const said: string[] = [];
  expect(await land(ws(a.worktree, "agent:s1"), FAST, (m) => said.push(m))).toMatchObject({ kind: "landed" });
  expect(landed(root, a.change)).toBe(true);
  expect(said.some((m) => m.startsWith("note: main is failing its background floor since 9564c3237") && m.includes("are under floor_skip_paths (") && m.includes("canon/notes)") && m.includes("not paused (BR-2644)"))).toBe(true);
  expect(said.some((m) => m.startsWith("red main: ") && m.includes("canon/changes, canon/notes"))).toBe(true);
});

test("BR-2644: a landing with one path the floor does not skip is still refused before the queue, naming that path", async () => {
  const root = skipFixture();
  const s = startNew(root, "Notes and code", "agent:s1");
  mkdirSync(join(s.worktree, "canon/notes"), { recursive: true });
  writeFileSync(join(s.worktree, "canon/notes/N-1.md"), "x\n");
  writeFileSync(join(s.worktree, "app.txt"), "changed\n");
  sh(s.worktree, "add", "-A"); sh(s.worktree, "commit", "-qm", "work");
  red(root);
  const r = await land(ws(s.worktree, "agent:s1"), FAST, quiet);
  expect(r).toMatchObject({ kind: "refused", reason: "red-main" });
  if (r.kind === "refused") expect(r.message).toContain("Only a landing the floor skips goes on, and this one is not (it changes 1 path(s) outside floor_skip_paths: app.txt)");
  expect(ws(root).db.db.query("SELECT 1 FROM events WHERE kind = 'land.enqueue'").get()).toBeNull();
});

test("BR-2644: let through before the queue on the branch's own config, a landing is refused after the rebase when main's config no longer skips its paths", async () => {
  const root = skipFixture();
  const a = workOn(root, "Notes only", "canon/notes/N-1.md");
  writeFileSync(join(root, "canon/config.yaml"), readFileSync(join(root, "canon/config.yaml"), "utf8").replace("canon/changes, canon/notes", "canon/changes"));
  sh(root, "commit", "-qam", "notes are tested now");
  red(root);
  const said: string[] = [];
  const r = await land(ws(a.worktree, "agent:s1"), FAST, (m) => said.push(m));
  expect(said.some((m) => m.startsWith("note: main is failing") && m.includes("judged again after the rebase"))).toBe(true);
  expect(r).toMatchObject({ kind: "refused", reason: "red-main" });
  if (r.kind === "refused") {
    expect(r.message).toContain("after the rebase onto main");
    expect(r.message).toContain("outside floor_skip_paths: canon/notes/N-1.md");
  }
  expect(landed(root, a.change)).toBe(false);
});

test("BR-2644: a landing under floor_skip_paths whose test_select_command fails is not one the floor skips, so it is refused saying why", async () => {
  const root = fixture();
  appendFileSync(join(root, "canon/config.yaml"), SKIP.replace("cat > /dev/null", "exit 3"));
  sh(root, "commit", "-qam", "skip paths");
  const a = workOn(root, "Notes only", "canon/notes/N-1.md");
  red(root);
  const r = await land(ws(a.worktree, "agent:s1"), FAST, quiet);
  expect(r).toMatchObject({ kind: "refused", reason: "red-main" });
  if (r.kind === "refused") expect(r.message).toContain("floor not skipped: test_select_command exited 3");
});

test("BR-2644: a single-queue landing sees main turn red after enqueue and refuses before advancing main", async () => {
  const root = fixture();
  const a = work(root, "Waiting change");
  const before = sh(root, "rev-parse", "main");
  const db = ws(root).db;
  const holder = enter(db, "/wt/ahead", null, "agent:other", selfProcess() ?? undefined).id;
  expect(tryTurn(db, holder).mine).toBe(true);
  const result = land(ws(a.worktree, "agent:s1"), FAST, quiet);
  await waitFor("change to enter the queue", () => !!db.db.query("SELECT id FROM queue WHERE subject=?").get(a.change));
  red(root);
  finishEntry(db, holder, "landed", "x");
  expect(await result).toMatchObject({ kind: "refused", reason: "red-main" });
  expect(sh(root, "rev-parse", "main")).toBe(before);
});

/**
 * Main's floor becomes a script that says it started and then holds until the test lets it go, so a test can record main
 * as failing while a landing (or a batch) is testing. `extra` adds config lines.
 */
function holdingFloor(root: string, extra = "") {
  const sync = `${root}-sync`;
  mkdirSync(sync, { recursive: true });
  roots.push(sync);
  writeFileSync(join(sync, "floor.sh"), `touch ${sync}/started\ni=0; while [ ! -e ${sync}/go ] && [ $i -lt 1200 ]; do sleep 0.05; i=$((i+1)); done\n`);
  writeFileSync(join(root, "canon/config.yaml"), readFileSync(join(root, "canon/config.yaml"), "utf8").replace("floor: test ! -e FAIL", `floor: "sh ${join(sync, "floor.sh")}"`) + extra);
  sh(root, "commit", "-qam", "holding floor");
  return { started: () => existsSync(join(sync, "started")), go: () => writeFileSync(join(sync, "go"), "") };
}
const queueState = (root: string, wt: string) => ws(root).db.db.query<{ state: string }, [string]>("SELECT state FROM queue WHERE worktree = ? ORDER BY id DESC LIMIT 1").get(wt)?.state;

test("BR-2644: main recorded failing while the landing tests: the landing is refused red-main as main would move, and main stays where it was (#348)", async () => {
  const root = fixture();
  const floor = holdingFloor(root);
  const a = work(root, "Lands onto a main that turns red");
  const before = sh(root, "rev-parse", "main");
  const result = land(ws(a.worktree, "agent:s1"), FAST, quiet);
  await waitFor("the landing's floor to start", floor.started);
  red(root);
  floor.go();
  const r = await result;
  expect(r).toMatchObject({ kind: "refused", reason: "red-main" });
  if (r.kind === "refused") {
    expect(r.message).toContain("just before main moved: main is failing its background floor since 9564c3237");
    expect(r.message).toContain("canon work start --fix-main");
  }
  expect(sh(root, "rev-parse", "main")).toBe(before);
  expect(landed(root, a.change)).toBe(false);
});

/** Queues each landing behind a held entry, then frees it, so the first leads a batch with the others. */
async function landBatched(root: string, wts: readonly string[], said: string[][]) {
  const blocker = enqueue(ws(root, "agent:b").db, "/elsewhere", "C-99", "agent:b");
  const runs: Promise<Awaited<ReturnType<typeof land>>>[] = [];
  for (const [i, wt] of wts.entries()) {
    said.push([]);
    runs.push(land(ws(wt, "agent:s1"), FAST, (m) => said[i]!.push(m)));
    await waitFor("the landing to wait in the queue", () => queueState(root, wt) === "waiting");
  }
  finishEntry(ws(root).db, blocker, "landed", "x");
  return runs;
}
const batchEnds = (root: string) => ws(root).db.db.query<{ detail: string }, []>("SELECT detail FROM events WHERE kind = 'batch.end' ORDER BY id").all().map((e) => JSON.parse(e.detail) as Record<string, unknown>);

test("BR-2644: main recorded failing while a batch tests: the batch is refused red-main as main would move, main stays where it was, and its member is refused on its own turn (#348)", async () => {
  const root = fixture();
  const floor = holdingFloor(root, "land_batch_max: 2\n");
  const a = work(root, "Leader");
  const b = work(root, "Member");
  const before = sh(root, "rev-parse", "main");
  const said: string[][] = [];
  const [ra, rb] = await landBatched(root, [a.worktree, b.worktree], said);
  await waitFor("the batch floor to start", floor.started);
  red(root);
  floor.go();
  const leader = await ra!;
  expect(leader).toMatchObject({ kind: "refused", reason: "red-main" });
  if (leader.kind === "refused") expect(leader.message).toContain("just before main moved: main is failing its background floor since 9564c3237");
  expect(await rb!).toMatchObject({ kind: "refused", reason: "red-main" });
  expect(batchEnds(root)).toMatchObject([{ leader: "refused", reason: "red-main", landed: [] }]);
  expect(sh(root, "rev-parse", "main")).toBe(before);
  expect(landed(root, a.change) || landed(root, b.change)).toBe(false);
});

test("BR-2644: main recorded failing while a batch led by the fix change tests: the member goes back and the fix lands alone (#348)", async () => {
  const root = fixture();
  const floor = holdingFloor(root, "land_batch_max: 2\n");
  const fix = work(root, "Fix main");
  const b = work(root, "Member");
  const said: string[][] = [];
  const [rf, rb] = await landBatched(root, [fix.worktree, b.worktree], said);
  await waitFor("the batch floor to start", floor.started);
  red(root, fix.change);
  floor.go();
  expect(await rf!).toMatchObject({ kind: "landed" });
  expect(said[0]!.some((m) => m.includes(`${b.change} waits for the failing main`))).toBe(true);
  expect(batchEnds(root)).toMatchObject([{ leader: "alone", reason: "red-main", landed: [] }]);
  // once the fix is on main the member is no longer paused, and lands on its own turn, not in the batch
  expect(await rb!).toMatchObject({ kind: "landed" });
  const ok = ws(root).db.db.query<{ detail: string }, [string]>("SELECT detail FROM events WHERE kind = 'land.ok' AND subject = ?").get(b.change);
  expect(JSON.parse(ok!.detail)).not.toHaveProperty("batched_by");
});

test("BR-2644: main recorded failing while a batch tests: each member is judged on its own identity and paths, so the fix leader and a member whose every path the floor skips land together, while a member with other paths goes back", async () => {
  for (const memberSkips of [true, false]) {
    const root = skipFixture();
    const floor = holdingFloor(root, "land_batch_max: 2\n");
    const fix = work(root, "Fix main");
    const b = memberSkips ? workOn(root, "Notes only", "canon/notes/N-1.md") : work(root, "Member");
    const said: string[][] = [];
    const [rf, rb] = await landBatched(root, [fix.worktree, b.worktree], said);
    await waitFor("the batch floor to start", floor.started);
    red(root, fix.change);
    floor.go();
    expect(await rf!).toMatchObject({ kind: "landed" });
    expect(await rb!).toMatchObject({ kind: "landed" });
    const ok = JSON.parse(ws(root).db.db.query<{ detail: string }, [string]>("SELECT detail FROM events WHERE kind = 'land.ok' AND subject = ?").get(b.change)!.detail) as Record<string, unknown>;
    if (memberSkips) {
      // the member is not paused by its own paths: it stays in the batch and lands in it
      expect(ok).toHaveProperty("batched_by");
      expect(batchEnds(root)).toMatchObject([{ leader: "landed", landed: [expect.any(Number)], sent_back: [] }]);
      expect(said[0]!.some((m) => m.includes(`${b.change} waits for the failing main`))).toBe(false);
    } else {
      expect(ok).not.toHaveProperty("batched_by");
      expect(batchEnds(root)).toMatchObject([{ leader: "alone", reason: "red-main" }]);
    }
  }
});
