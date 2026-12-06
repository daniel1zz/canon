import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { clean, start, stop, worktreesDir } from "./session.ts";
import { cleanAfterLanding } from "./clean-after-land.ts";
import { pooledCount } from "./pool.ts";
import { land } from "../land/land.ts";
import { readConfig } from "../../invocation/config.ts";
import { templateDir } from "../../kernel/worktree-template.ts";
import { FAST, project, quiet, sh, startNew, ws } from "../testkit.ts";

const MAIN = join(import.meta.dir, "..", "..", "invocation", "main.ts");

/** A project that ignores node_modules/ (regenerable) and .env (not), with `extra` config lines; frames/ and src/ for sparse tests. */
function poolProject(extra = ""): string {
  const root = project();
  mkdirSync(join(root, "frames"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "frames/f1.png"), "frame\n");
  writeFileSync(join(root, "src/main.ts"), "code\n");
  writeFileSync(join(root, ".gitignore"), "node_modules/\n.env\n");
  writeFileSync(join(root, "canon/config.yaml"), `floor: test ! -e FAIL\ntests: []\nreview: none\n${extra}`);
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "layout");
  return root;
}

async function landed(root: string, title: string) {
  const s = startNew(root, title);
  const out = await land(ws(s.worktree), { ...FAST, finish: true }, quiet);
  if (out.kind !== "landed") throw new Error(`expected landed, got ${out.kind}`);
  return s;
}

/** Leaves an ignored, regenerable file in `wt`, as `setup` installing dependencies would. */
function deps(wt: string): string {
  mkdirSync(join(wt, "node_modules/x"), { recursive: true });
  const file = join(wt, "node_modules/x/i.js");
  writeFileSync(file, "1\n");
  return file;
}

interface Listed { path: string; head: string; branch?: string; detached: boolean }
/** The registered worktrees but the worktree template, which macOS keeps under the git common dir (BR-2705). */
function worktrees(root: string): Listed[] {
  return sh(root, "worktree", "list", "--porcelain").split("\n\n").filter((block) => !block.startsWith(`worktree ${templateDir(sh(root, "rev-parse", "--path-format=absolute", "--git-common-dir"))}\n`)).map((block) => {
    const lines = block.split("\n");
    const branch = lines.find((l) => l.startsWith("branch "))?.slice(7).replace(/^refs\/heads\//, "");
    return { path: lines.find((l) => l.startsWith("worktree "))!.slice(9), head: lines.find((l) => l.startsWith("HEAD "))!.slice(5), ...(branch ? { branch } : {}), detached: lines.includes("detached") };
  });
}

const poolOf = (root: string): string => join(worktreesDir(ws(root)), ".pool");

function status(root: string): string {
  const r = Bun.spawnSync(["bun", MAIN, "work", "status"], { cwd: root, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CANON_ACTOR: "agent:test" } });
  return r.stdout.toString() + r.stderr.toString();
}

describe("worktree pool", () => {
  test("BR-2703 BR-2486 BR-2192: the removal after landing moves the worktree into the pool: under .pool/, detached at main, branch deleted, status counts it", async () => {
    const root = poolProject();
    const s = await landed(root, "One");
    const marker = deps(s.worktree);
    const said: string[] = [];
    const r = await cleanAfterLanding(ws(root), (l) => said.push(l), s.change, []);
    if (!r.ok) throw new Error(r.error.message);
    expect(r.value.removed).toEqual([s.worktree]);
    expect(r.value.pooled).toEqual([s.worktree]);
    expect(said.join("\n")).toContain(`removed ${s.worktree} (into the worktree pool, for the next start to reuse)`);
    expect(existsSync(s.worktree)).toBe(false);
    const slot = join(poolOf(root), "1");
    expect(existsSync(join(slot, marker.slice(s.worktree.length)))).toBe(true);
    const listed = worktrees(root).find((w) => w.path === slot);
    expect(listed).toEqual({ path: slot, head: sh(root, "rev-parse", "main"), detached: true });
    expect(sh(root, "branch", "--list", s.branch)).toBe("");
    expect(pooledCount(ws(root))).toBe(1);
    expect(status(root)).toContain("Worktree pool: 1 of 4 (worktree.pool) ready for the next start");
  }, 60_000);

  test("BR-2703: the next start takes the pooled worktree: its own path and branch, main's content, unchanged files untouched and the ignored file kept", async () => {
    const root = poolProject();
    const first = await landed(root, "First");
    const marker = deps(first.worktree);
    expect(clean(ws(root), quiet).ok).toBe(true);
    const slot = join(poolOf(root), "1");
    const before = statSync(join(slot, "src/main.ts")).ino;
    // main moves on after the worktree entered the pool: the take must bring that in
    writeFileSync(join(root, "later.txt"), "later\n");
    sh(root, "add", "later.txt");
    sh(root, "commit", "-qm", "later");
    const next = startNew(root, "Second");
    expect(next.worktree).toBe(join(worktreesDir(ws(root)), next.change));
    expect(sh(next.worktree, "symbolic-ref", "--short", "HEAD")).toBe(next.branch);
    expect(sh(next.worktree, "rev-parse", "HEAD^")).toBe(sh(root, "rev-parse", "main"));
    expect(sh(next.worktree, "status", "--porcelain")).toBe("");
    expect(existsSync(join(next.worktree, "later.txt"))).toBe(true);
    // not a fresh checkout: the ignored file survived and a file main did not change was never rewritten
    expect(existsSync(join(next.worktree, marker.slice(first.worktree.length)))).toBe(true);
    expect(statSync(join(next.worktree, "src/main.ts")).ino).toBe(before);
    expect(existsSync(poolOf(root))).toBe(false);
    expect(pooledCount(ws(root))).toBe(0);
    expect(worktrees(root).map((w) => w.path).sort()).toEqual([sh(root, "rev-parse", "--show-toplevel"), next.worktree].sort());
    expect(status(root)).not.toContain("Worktree pool");
  }, 60_000);

  test("BR-2703: with the pool full, a cleaned worktree is deleted as before", async () => {
    const root = poolProject("worktree:\n  pool: 1\n");
    const a = await landed(root, "A");
    const b = await landed(root, "B");
    const r = clean(ws(root), quiet);
    if (!r.ok) throw new Error(r.error.message);
    expect([...r.value.removed].sort()).toEqual([a.worktree, b.worktree].sort());
    expect(r.value.pooled).toHaveLength(1);
    expect(readdirSync(poolOf(root))).toEqual(["1"]);
    expect(worktrees(root).filter((w) => w.path.startsWith(dirname(a.worktree)))).toHaveLength(1);
  }, 60_000);

  test("BR-2703: with `worktree.pool: 0` clean deletes the worktree and start adds a new one, as without a pool", async () => {
    const root = poolProject("worktree:\n  pool: 0\n");
    const a = await landed(root, "A");
    const marker = deps(a.worktree);
    const r = clean(ws(root), quiet);
    if (!r.ok) throw new Error(r.error.message);
    expect(r.value.removed).toEqual([a.worktree]);
    expect(r.value.pooled).toEqual([]);
    expect(existsSync(poolOf(root))).toBe(false);
    expect(worktrees(root)).toHaveLength(1);
    const b = startNew(root, "B");
    expect(existsSync(join(b.worktree, marker.slice(a.worktree.length)))).toBe(false);
    expect(pooledCount(ws(root))).toBe(0);
  }, 60_000);

  test("BR-2703 BR-2019: a worktree with uncommitted changes or a commit not on main never enters the pool", async () => {
    const root = poolProject();
    const dirty = await landed(root, "Dirty");
    writeFileSync(join(dirty.worktree, "app.txt"), "changed\n");
    const open = startNew(root, "Open");
    stop(ws(open.worktree), "later", undefined, true, { reason: "partial" });
    const r = clean(ws(root), quiet);
    if (!r.ok) throw new Error(r.error.message);
    expect(r.value.removed).toEqual([]);
    expect(r.value.kept.join("\n")).toContain(`${dirty.worktree}: uncommitted changes`);
    expect(r.value.kept.join("\n")).toContain(`${open.worktree}: 1 commit(s) not on main`);
    expect(existsSync(poolOf(root))).toBe(false);
  }, 60_000);

  test("BR-2703: a pooled directory that vanished is dropped from the pool and the start adds a worktree as before", async () => {
    const root = poolProject();
    const a = await landed(root, "A");
    deps(a.worktree);
    expect(clean(ws(root), quiet).ok).toBe(true);
    rmSync(join(poolOf(root), "1"), { recursive: true, force: true });
    const b = startNew(root, "B");
    expect(sh(b.worktree, "symbolic-ref", "--short", "HEAD")).toBe(b.branch);
    expect(existsSync(join(b.worktree, "node_modules"))).toBe(false);
    expect(pooledCount(ws(root))).toBe(0);
    expect(worktrees(root).map((w) => w.path).sort()).toEqual([sh(root, "rev-parse", "--show-toplevel"), b.worktree].sort());
  }, 60_000);

  test.skipIf(process.platform !== "darwin")("BR-2703 BR-2705: with no pooled worktree to use, the start on macOS clones the new worktree from the worktree template", async () => {
    const root = poolProject();
    // the primary checkout's regenerable ignored file reaches a new worktree only through the template, made at the first start (BR-2705)
    const primaryDeps = deps(root);
    const a = await landed(root, "A");
    expect(clean(ws(root), quiet).ok).toBe(true);
    rmSync(join(poolOf(root), "1"), { recursive: true, force: true });
    const said: string[] = [];
    const r = start(ws(root), { title: "B", fields: { owner_gate: "none: test fixture", advances: "none: test fixture" } }, (l) => said.push(l));
    if (!r.ok) throw new Error(r.error.message);
    const b = r.value;
    expect(b.worktree).not.toBe(a.worktree);
    expect(pooledCount(ws(root))).toBe(0);
    expect(said.filter((l) => l.includes("not cloned from the worktree template"))).toEqual([]);
    expect(existsSync(templateDir(sh(root, "rev-parse", "--path-format=absolute", "--git-common-dir")))).toBe(true);
    expect(existsSync(join(b.worktree, primaryDeps.slice(root.length)))).toBe(true);
    expect(sh(b.worktree, "symbolic-ref", "--short", "HEAD")).toBe(b.branch);
    expect(sh(b.worktree, "status", "--porcelain")).toBe("");
  }, 60_000);

  test("BR-2703 BR-2702: a worktree pooled before `worktree.sparse` was declared is taken out with the new declaration applied", async () => {
    const root = poolProject();
    const a = await landed(root, "A");
    expect(clean(ws(root), quiet).ok).toBe(true);
    expect(existsSync(join(poolOf(root), "1/frames/f1.png"))).toBe(true);
    writeFileSync(join(root, "canon/config.yaml"), "floor: test ! -e FAIL\ntests: []\nreview: none\nworktree:\n  sparse:\n    exclude: [frames]\n");
    sh(root, "commit", "-qam", "sparse");
    const b = startNew(root, "B");
    expect(b.worktree).not.toBe(a.worktree);
    expect(existsSync(join(b.worktree, "frames"))).toBe(false);
    expect(existsSync(join(b.worktree, "src/main.ts"))).toBe(true);
    expect(sh(b.worktree, "status", "--porcelain")).toBe("");
    expect(sh(b.worktree, "sparse-checkout", "list").split("\n")).toEqual(["/*", "!/frames/"]);
    expect(pooledCount(ws(root))).toBe(0);
  }, 60_000);

  test("BR-2703: lowering `worktree.pool` makes the next clean delete the pooled worktrees beyond it", async () => {
    const root = poolProject();
    await landed(root, "A");
    expect(clean(ws(root), quiet).ok).toBe(true);
    expect(pooledCount(ws(root))).toBe(1);
    writeFileSync(join(root, "canon/config.yaml"), "floor: test ! -e FAIL\ntests: []\nreview: none\nworktree:\n  pool: 0\n");
    sh(root, "commit", "-qam", "no pool");
    const r = clean(ws(root), quiet);
    if (!r.ok) throw new Error(r.error.message);
    expect(r.value.removed).toEqual([join(poolOf(root), "1")]);
    expect(pooledCount(ws(root))).toBe(0);
    expect(existsSync(poolOf(root))).toBe(false);
    expect(worktrees(root)).toHaveLength(1);
  }, 60_000);

  test("BR-2703 BR-2223: concurrent CLI starts while the pool holds worktrees all succeed, each in its own worktree on its own branch", async () => {
    const root = poolProject();
    await landed(root, "A");
    await landed(root, "B");
    expect(clean(ws(root), quiet).ok).toBe(true);
    expect(pooledCount(ws(root))).toBe(2);
    const procs = Array.from({ length: 4 }, (_, i) =>
      Bun.spawn(["bun", MAIN, "work", "start", "--owner-gate", "none: test", "--advances", "none: test", "--title", `Parallel ${i}`], { cwd: root, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CANON_ACTOR: `agent:p${i}` } }),
    );
    const results = await Promise.all(procs.map(async (p) => ({ code: await p.exited, err: await new Response(p.stderr).text() })));
    expect(results.filter((r) => r.code !== 0)).toEqual([]);
    const dir = worktreesDir(ws(root));
    const changes = worktrees(root).filter((w) => w.path.startsWith(`${dir}/`));
    expect(changes).toHaveLength(4);
    expect(changes.every((w) => w.branch?.startsWith("change/") && !w.path.includes("/.pool/"))).toBe(true);
    expect(new Set(changes.map((w) => w.branch)).size).toBe(4);
    for (const w of changes) expect(sh(w.path, "status", "--porcelain")).toBe("");
    expect(pooledCount(ws(root))).toBe(0);
  }, 90_000);

  test("BR-2703 BR-2045: `worktree.pool` defaults to 4, takes a whole number of 0 or more, and alone declares no checkout", () => {
    const at = (yaml: string) => {
      const root = project();
      writeFileSync(join(root, "canon/config.yaml"), `floor: "true"\ntests: []\n${yaml}`);
      return readConfig(root);
    };
    const unset = at("");
    expect(unset.ok && unset.value.worktreePool).toBe(4);
    const two = at("worktree:\n  pool: 2\n");
    expect(two.ok && [two.value.worktreePool, two.value.worktree]).toEqual([2, undefined]);
    for (const bad of ["-1", "1.5", '"3"']) {
      const r = at(`worktree:\n  pool: ${bad}\n`);
      expect(r.ok ? "ok" : r.error.message).toContain("`worktree.pool` must be a whole number of 0 or more");
    }
  });
});
