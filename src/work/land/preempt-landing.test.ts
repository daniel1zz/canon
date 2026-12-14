import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { project, sh, startNew, waitFor, ws } from "../testkit.ts";
import { isGone, processOf, selfProcess } from "../claims/liveness.ts";
import { enqueue, finishEntry, tryTurn, type Priority } from "./queue/queue.ts";
import { requestPreemption } from "./queue/preempt.ts";
import { LAUNCHER_ENV } from "./detach.ts";
import { NO_PARK_ENV } from "./park.ts";
import { writeTier } from "../priority/store.ts";

// reason: these tests start the real CLI as a background landing through a launcher script, as BR-2704's tests do
const TIMED = 120_000;
const CLI = join(import.meta.dir, "../../invocation/main.ts");

function installLauncher(path: string, body = `exec bun ${CLI} "$@"`): void {
  writeFileSync(`${path}.new`, `#!/bin/sh\n${body}\n`);
  chmodSync(`${path}.new`, 0o755);
  renameSync(`${path}.new`, path);
}

/** A project whose floor sleeps the first time it runs (it leaves `marker`) and passes at once after that. */
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "canon-preempt-"));
  const marker = join(dir, "floor-ran");
  const root = project();
  writeFileSync(join(root, "canon/config.yaml"), `floor: 'test -f ${marker} || { touch ${marker}; sleep 60; }'\ntests: []\nreview: none\n`);
  sh(root, "commit", "-qam", "floor");
  const s = startNew(root, "Interrupted");
  const launcher = join(dir, "canon");
  installLauncher(launcher);
  return { root, s, launcher, marker };
}

function follower(cwd: string, launcher: string) {
  // reason: the new process waits itself instead of parking, so the test needs no landing dispatcher (D-197)
  const env: Record<string, string | undefined> = { ...process.env, CANON_ACTOR: "agent:a", [LAUNCHER_ENV]: launcher, [NO_PARK_ENV]: "0" };
  delete env["CLAUDECODE"];
  return Bun.spawn(["bun", CLI, "work", "land"], { cwd, stdout: "pipe", stderr: "pipe", env });
}

async function result(p: { stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array>; exited: Promise<number> }) {
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}

const entryOf = (root: string, wt: string) => ws(root).db.db.query<{ id: number; pid: number; state: string; result: string | null }, [string]>("SELECT id, pid, state, result FROM queue WHERE worktree = ? ORDER BY id DESC LIMIT 1").get(wt);
const kinds = (root: string, like: string) => ws(root).db.db.query<{ kind: string }, [string]>("SELECT kind FROM events WHERE kind LIKE ? ORDER BY id").all(like).map((r) => r.kind);
const p0: Priority = { urgent: new Set(), tiers: new Map([["C-99", "P0"]]) };

/** Starts the landing, waits until its floor runs, then queues a P0 entry behind it and lets that entry ask. */
async function interrupt(h: ReturnType<typeof setup>, beforeAsking: () => void = () => {}) {
  const p = follower(h.s.worktree, h.launcher);
  await waitFor("the landing's floor to run", () => existsSync(h.marker), 60_000);
  beforeAsking();
  const before = entryOf(h.root, h.s.worktree)!;
  expect(before.state).toBe("landing");
  const db = ws(h.root).db;
  // reason: the interrupted landing's new process reads the tiers from the coordination db, as every waiter does (BR-2605)
  writeTier(db, { change: "C-99", tier: "P0", by: "owner", words: "最急", actor: "agent:b", ownerTier: "P0", ownerWords: "最急" });
  const urgent = enqueue(db, join(h.root, "elsewhere"), "C-99", "agent:b", selfProcess()!);
  const asked = requestPreemption(db, "agent:b", tryTurn(db, urgent, undefined, p0).preempt ?? [], () => {});
  expect(asked).toEqual([before.id]);
  return { p, before, urgent, db };
}

describe("a landing under way that a P0 entry interrupts (BR-2724)", () => {
  test("BR-2724 BR-2704 BR-2390: the landing stops its floor, goes back to waiting at the same entry under a new process, and the follower sees it land after the P0 entry", async () => {
    const h = setup();
    const { p, before, urgent, db } = await interrupt(h);
    const oldProc = processOf(before.pid)!;
    await waitFor("a new process to wait on the entry", () => { const e = entryOf(h.root, h.s.worktree)!; return e.pid !== before.pid && e.state === "waiting"; }, 60_000);
    expect(entryOf(h.root, h.s.worktree)!.id).toBe(before.id);
    await waitFor("the interrupted landing to exit", () => isGone(oldProc) === true, 30_000);
    expect(kinds(h.root, "land.preempt%")).toEqual(["land.preempt", "land.preempted"]);
    // the P0 entry goes first: it takes the turn while the interrupted entry waits behind it
    expect(tryTurn(db, urgent, undefined, p0).mine).toBe(true);
    finishEntry(db, urgent, "landed", "sha");
    const r = await result(p);
    expect(r.code).toBe(0);
    expect(r.out + r.err).toContain("interrupted by C-99 (P0); back in the queue at its place");
    expect(entryOf(h.root, h.s.worktree)!.state).toBe("landed");
    expect(kinds(h.root, "land.killed")).toEqual([]);
  }, TIMED);

  test("BR-2724 BR-2368 BR-2022: when no new process takes the entry, the landing keeps its place, takes its close commit back and exits 4", async () => {
    const h = setup();
    // reason: replaced before the request, so the process meant to wait on at its place ends at once; a landing in its turn
    // does not watch the launcher (BR-2704)
    const { p, before } = await interrupt(h, () => installLauncher(h.launcher, "exit 1"));
    const r = await result(p);
    expect(r.code).toBe(4);
    expect(r.out + r.err).toContain("no process took this landing's place in the queue");
    const after = entryOf(h.root, h.s.worktree)!;
    expect([after.id, after.state, after.result]).toEqual([before.id, "failed", "killed"]);
    expect(kinds(h.root, "land.killed")).toEqual(["land.killed"]);
  }, TIMED);
});
