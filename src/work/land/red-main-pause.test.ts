import { enter, tryTurn, finishEntry } from "./queue/queue.ts";
import { selfProcess } from "../claims/liveness.ts";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  recordFailure(w.db, { sha: "9564c3237".padEnd(40, "0"), log: "/logs/watch.log", tail: "boom", green: null, files: ["t/door.test.ts"], reported: true });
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
