import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { project, sh, startNew, waitFor, ws } from "../testkit.ts";
import { isGone, processOf, type Proc } from "../claims/liveness.ts";
import { CoordDb } from "../db.ts";
import { enqueue, finishEntry, heartbeat, tryTurn } from "./queue/queue.ts";
import { registration, startDispatcher } from "./revive.ts";
import { register, releaseIfIdle, SLOW_STEP_ENV } from "./dispatcher.ts";
import { writePark } from "./park.ts";
import { LAUNCHER_ENV } from "./detach.ts";
import { writeTier } from "../priority/store.ts";

// reason: these tests start the real CLI, its background landings and the landing dispatcher, as D-197's test plan asks.
const TIMED = 180_000;
const CLI = join(import.meta.dir, "../../invocation/main.ts");

const roots: string[] = [];
afterAll(() => {
  // reason: no dispatcher outlives the tests, whatever they left queued (D-197)
  for (const root of roots) {
    // reason: its own connection: ws() would start a dispatcher for whatever is still parked (BR-2710)
    const opened = CoordDb.open(join(root, ".git/canon/state.db"));
    if (!opened.ok) continue;
    const reg = registration(opened.value);
    if (reg && isGone({ pid: reg.pid, start: reg.pid_start }) === false) process.kill(reg.pid, "SIGKILL");
  }
});

function setup(config = "floor: 'true'\ntests: []\nreview: none\n") {
  const root = project();
  roots.push(root);
  writeFileSync(join(root, "canon/config.yaml"), config);
  sh(root, "commit", "-qam", "config");
  return root;
}

/** An entry ahead that holds the turn until the test finishes it: a live process (this test), a fresh heartbeat. */
function blocker(root: string): number {
  const db = ws(root).db;
  const id = enqueue(db, join(root, "elsewhere"), null, "agent:b", processOf(process.pid)!);
  db.db.query("UPDATE queue SET state = 'landing' WHERE id = ?").run(id);
  return id;
}

function follower(cwd: string, extra: Record<string, string> = {}, args: string[] = []) {
  const env: Record<string, string | undefined> = { ...process.env, CANON_ACTOR: "agent:a", ...extra };
  delete env["CLAUDECODE"];
  return Bun.spawn(["bun", CLI, "work", "land", ...args], { cwd, stdout: "pipe", stderr: "pipe", env });
}

async function result(p: { stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array>; exited: Promise<number> }) {
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}

type Row = { id: number; pid: number; pid_start: string; state: string; parked: string | null; result: string | null; keep_until: string | null };
const entryOf = (root: string, wt: string) => ws(root).db.db.query<Row, [string]>("SELECT id, pid, pid_start, state, parked, result, keep_until FROM queue WHERE worktree = ? ORDER BY id DESC LIMIT 1").get(wt);
const events = (root: string, kind: string): Record<string, unknown>[] => ws(root).db.db.query<{ detail: string; worktree: string | null }, [string]>("SELECT detail, worktree FROM events WHERE kind = ? ORDER BY id").all(kind).map((r) => ({ ...(JSON.parse(r.detail) as Record<string, unknown>), worktree: r.worktree }));
/** The claim names a session process, as in a real session, so the landing binds it (BR-2142): this test process. */
const sessionClaim = (root: string, wt: string) => {
  const me = processOf(process.pid)!;
  ws(root).db.db.query("UPDATE claims SET pid = ?, pid_start = ? WHERE worktree = ?").run(me.pid, me.start, wt);
};
const claimPid = (root: string, wt: string) => ws(root).db.db.query<{ pid: number | null }, [string]>("SELECT pid FROM claims WHERE worktree = ?").get(wt)?.pid ?? null;
const parkedWith = (root: string, wt: string) => {
  const e = entryOf(root, wt);
  const reg = registration(ws(root).db);
  return e !== null && e.parked !== null && reg !== undefined && e.pid === reg.pid;
};

describe("a waiting background landing parks with the repository's landing dispatcher (D-197)", () => {
  test("BR-2707 BR-2708 BR-2709 BR-2390 BR-2142 BR-2122 BR-2307: the second landing parks behind a held first one, its process exits, and it lands once the first is through; its project commands see none of the handover variables", async () => {
    // reason: the floor also writes the CANON_LAND variables it sees, so the test shows what a project command of the revived landing gets (BR-2307)
    const root = setup(`floor: 'if [ -e HOLD ]; then ${"__n=0; while [ ! -e \"$(git rev-parse --git-common-dir)/release\" ] && [ $__n -lt 1200 ]; do sleep 0.05; __n=$((__n + 1)); done"}; fi; env | grep "^CANON_LAND" > "$(git rev-parse --git-common-dir)/env-$(basename "$PWD")" || true'\ntests: []\nreview: none\n`);
    const a = startNew(root, "Held");
    writeFileSync(join(a.worktree, "HOLD"), "");
    sh(a.worktree, "add", "HOLD");
    sh(a.worktree, "commit", "-qm", "hold");
    const b = startNew(root, "Parked");
    sessionClaim(root, b.worktree);
    const pa = follower(a.worktree);
    await waitFor("the first landing to take its turn", () => entryOf(root, a.worktree)?.state === "landing", 60_000);
    expect(registration(ws(root).db)).toBeUndefined(); // the first try took the turn: no dispatcher (BR-2707)
    const pb = follower(b.worktree);
    await waitFor("the second landing to queue", () => entryOf(root, b.worktree) !== null, 60_000);
    const queued = entryOf(root, b.worktree)!;
    const lander = processOf(queued.pid)!;
    await waitFor("the dispatcher to hold the second entry", () => parkedWith(root, b.worktree), 60_000);
    const reg = registration(ws(root).db)!;
    const held = entryOf(root, b.worktree)!;
    expect([held.id, held.state]).toEqual([queued.id, "waiting"]); // same entry, so the same place
    expect(claimPid(root, b.worktree)).toBe(reg.pid);
    await waitFor("its landing process to exit", () => isGone(lander) === true, 30_000);
    const [parked] = events(root, "land.park");
    expect(parked).toMatchObject({ entry: queued.id, dispatcher: reg.pid, worktree: b.worktree });
    expect(statSync(join(String(parked!["run"]), "park.json")).mode & 0o777).toBe(0o600);

    writeFileSync(join(root, ".git/release"), "");
    const [ra, rb] = await Promise.all([result(pa), result(pb)]);
    expect(ra.code).toBe(0);
    expect([rb.code, rb.err]).toEqual([0, ""]);
    expect(rb.out).toContain(`canon: parked with the repository's landing dispatcher (process ${reg.pid}); it waits there at the same place`);
    expect(rb.out).toContain("canon: its turn came; the landing dispatcher");
    expect(rb.out).toContain(`took queue entry ${queued.id} back from the landing dispatcher`);
    expect(rb.out).toContain("landed");
    const run = String(parked!["run"]);
    // the dispatcher says why it starts the landing again, then the started landing writes to the same run's out (BR-2709)
    const out = readFileSync(join(run, "out"), "utf8");
    const departs = out.indexOf(`canon: its turn came; the landing dispatcher (process ${reg.pid}) starts the landing again to go on with it`);
    const takes = out.indexOf(`canon: took queue entry ${queued.id} back from the landing dispatcher (process ${reg.pid}) to go on with it`);
    expect(departs).toBeGreaterThan(-1);
    expect(takes).toBeGreaterThan(departs);
    expect(out.indexOf("landed", takes)).toBeGreaterThan(takes);
    expect(readFileSync(join(run, "exit"), "utf8")).toBe("0");
    expect(existsSync(join(run, "park.json"))).toBe(false);
    expect(entryOf(root, b.worktree)!.state).toBe("landed");
    // the revived landing's floor runs canon-free of the handover: a canon command it ran would not take the landing over again
    const seen = readFileSync(join(root, ".git", `env-${basename(b.worktree)}`), "utf8");
    expect(seen).not.toContain("CANON_LAND_HANDOVER=");
    expect(seen).not.toContain("CANON_LAND_UNPARK=");
    expect(claimPid(root, b.worktree)).toBe(process.pid); // back on the session process once the landing ended (BR-2142)
    const turns = events(root, "land.turn").filter((t) => t["entry"] === queued.id);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ dispatcher: reg.pid });
    await waitFor("the dispatcher to leave once nothing is parked", () => registration(ws(root).db) === undefined && isGone({ pid: reg.pid, start: reg.pid_start }) === true, 30_000);
  }, TIMED);
});

/** A process that is certainly gone: a child that already exited. */
function deadProcess(): Proc {
  const p = Bun.spawnSync(["sh", "-c", "echo $$"], { stdout: "pipe" });
  return { pid: Number(p.stdout.toString().trim()), start: "Thu Jan  1 00:00:00 1970" };
}

/**
 * Parked entries without their landings: an entry per worktree held by a gone process and marked parked, with a park.json
 * as a parking landing writes it, so a dispatcher started here takes them as a gone holder's (BR-2710).
 */
function fakeParked(root: string, worktrees: { worktree: string; change: string }[], staleMs: number): { id: number; run: string }[] {
  const db = ws(root).db;
  const gone = deadProcess();
  return worktrees.map((w) => {
    const id = enqueue(db, w.worktree, w.change, "agent:a", gone);
    const run = mkdtempSync(join(tmpdir(), "canon-parked-run-"));
    const branch = sh(w.worktree, "rev-parse", "--abbrev-ref", "HEAD").trim();
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    env["CANON_ACTOR"] = "agent:a";
    writePark(join(run, "park.json"), { v: 1, entry: id, from: gone, actor: "agent:a", worktree: w.worktree, subject: w.change, branch, close: false, prior: null, deadline: Date.now() + 3_600_000, queued: Date.now(), build: "test", installed: "", park: { run, argv: [], env, main: "main", staleMs, keepMs: 600_000, leaseMs: 3_600_000, at: Date.now() } });
    db.db.query("UPDATE queue SET parked = ? WHERE id = ?").run(run, id);
    // reason: a parking landing recorded land.start under its run first (BR-2307)
    db.eventAt(w.worktree, "agent:a", "land.start", w.change, { pid: gone.pid, pid_start: gone.start, run });
    return { id, run };
  });
}

/** Starts a dispatcher and waits until the registered one holds `n` entries; its process. */
async function dispatcherHolding(db: CoordDb, root: string, n: number): Promise<Proc> {
  startDispatcher(db, root, { force: true });
  let reg: ReturnType<typeof registration>;
  await waitFor(`the dispatcher to hold ${n} entries`, () => {
    reg = registration(db);
    return reg !== undefined && db.db.query<{ n: number }, [number, string]>("SELECT COUNT(*) AS n FROM queue WHERE pid = ? AND pid_start = ? AND state = 'waiting'").get(reg.pid, reg.pid_start)!.n === n;
  }, 90_000);
  return { pid: reg!.pid, start: reg!.pid_start };
}

const rssKb = (pid: number) => Number(Bun.spawnSync(["ps", "-o", "rss=", "-p", String(pid)], { stdout: "pipe" }).stdout.toString().trim() || "0");

describe("an entry ahead whose holder is gone (BR-2098)", () => {
  test("BR-2098 BR-2710: a parked entry whose holder is gone is not skipped; the try says to start the dispatcher; a stale heartbeat still skips it", () => {
    const root = setup();
    const db = ws(root).db;
    const gone = deadProcess();
    const parked = enqueue(db, join(root, "p"), null, "agent:p", gone);
    db.db.query("UPDATE queue SET parked = '/run/p', heartbeat = ? WHERE id = ?").run(new Date(Date.now() - 10_000).toISOString(), parked);
    const plain = enqueue(db, join(root, "q"), null, "agent:q", gone);
    db.db.query("UPDATE queue SET heartbeat = ? WHERE id = ?").run(new Date(Date.now() - 10_000).toISOString(), plain);
    const me = enqueue(db, join(root, "me"), null, "agent:a", processOf(process.pid)!);
    const turn = tryTurn(db, me, 600_000);
    expect(turn.revive).toBe(true);
    const state = (id: number) => db.db.query<{ state: string; result: string | null }, [number]>("SELECT state, result FROM queue WHERE id = ?").get(id)!;
    expect(state(parked)).toEqual({ state: "waiting", result: null });
    expect(state(plain)).toEqual({ state: "abandoned", result: "lander process gone" });
    expect(tryTurn(db, me, 5_000).mine).toBe(true); // its heartbeat is older than the stale time: skipped as silent (BR-2044)
    expect(state(parked)).toEqual({ state: "abandoned", result: "no heartbeat" });
  });
});

describe("the landing dispatcher's registration (BR-2706)", () => {
  test("BR-2706: one dispatcher registers; a second is refused while the first lives; leaving when idle and a parking request never cross", () => {
    const root = setup();
    const db = ws(root).db;
    const me = processOf(process.pid)!;
    const other = processOf(process.ppid)!;
    expect(register(db, me)).toBe(true);
    expect(register(db, other)).toBe(false); // the first is alive
    expect(register(db, other, me)).toBe(true); // named as the one it takes over from (BR-2704)
    expect(registration(db)?.pid).toBe(other.pid);
    expect(register(db, me)).toBe(false);
    db.db.query("DELETE FROM land_dispatcher").run();
    expect(register(db, me)).toBe(true);

    // a parking request just before the release: the dispatcher stays
    const s = startNew(root, "Racing");
    const asker = other;
    const id = enqueue(db, s.worktree, s.change, "agent:a", asker);
    db.db.query("UPDATE queue SET parked = '/run/x' WHERE id = ?").run(id);
    expect(releaseIfIdle(db, me)).toBe(false);
    expect(registration(db)?.pid).toBe(me.pid);
    // and just after it: the registration is gone, so the landing asking finds none and starts one
    db.db.query("UPDATE queue SET parked = NULL WHERE id = ?").run(id);
    expect(releaseIfIdle(db, me)).toBe(true);
    expect(registration(db)).toBeUndefined();
    db.db.query("UPDATE queue SET parked = '/run/x' WHERE id = ?").run(id);
    expect(releaseIfIdle(db, me)).toBe(false); // a released dispatcher holds nothing, but the request keeps the next one
  });
});

describe("parked landings when the dispatcher is gone (BR-2710, BR-2142, BR-2308)", () => {
  test("BR-2710 BR-2390 BR-2142 BR-2308 BR-2309 BR-2392: kill -9 of the dispatcher: the follower starts a new one and follows on; the claim stays held; status says waiting; landing again follows", async () => {
    const root = setup();
    const block = blocker(root);
    const b = startNew(root, "Survives");
    sessionClaim(root, b.worktree);
    const pb = follower(b.worktree);
    await waitFor("the landing to park", () => parkedWith(root, b.worktree), 60_000);
    const first = registration(ws(root).db)!;
    const entry = entryOf(root, b.worktree)!.id;
    process.kill(first.pid, "SIGKILL");
    await waitFor("the old dispatcher to be gone", () => isGone({ pid: first.pid, start: first.pid_start }) === true, 10_000);

    // another session cannot claim the change meanwhile (BR-2142)
    const other = Bun.spawnSync(["bun", CLI, "work", "start", b.change], { cwd: root, stdout: "pipe", stderr: "pipe", env: { ...process.env, CANON_ACTOR: "agent:z" } });
    expect(other.exitCode).toBe(5);
    await waitFor("a new dispatcher to hold the entry", () => {
      const reg = registration(ws(root).db);
      return reg !== undefined && reg.pid !== first.pid && entryOf(root, b.worktree)!.pid === reg.pid;
    }, 15_000);
    const second = registration(ws(root).db)!;
    expect(entryOf(root, b.worktree)!.id).toBe(entry);
    const status = Bun.spawnSync(["bun", CLI, "work", "status"], { cwd: b.worktree, stdout: "pipe", stderr: "pipe", env: { ...process.env, CANON_ACTOR: "agent:a" } }).stdout.toString();
    expect(status).toContain(`waiting: queue entry #${entry}, parked with the landing dispatcher (process ${second.pid})`);
    expect(status).not.toContain("INTERRUPTED");

    // landing again follows the parked landing, without the BR-2309 cleanup
    const again = follower(b.worktree);
    await Bun.sleep(1_500);
    finishEntry(ws(root).db, block, "landed", "x");
    const [r1, r2] = await Promise.all([result(pb), result(again)]);
    expect([r1.code, r2.code]).toEqual([0, 0]);
    expect(r1.out).not.toContain("ended without recording a result");
    expect(r2.err).toContain("still running");
    expect(events(root, "land.interrupt")).toEqual([]);
    expect(entryOf(root, b.worktree)!.state).toBe("landed");
  }, TIMED);

  test("BR-2710 BR-2380 BR-2044: a dispatcher gone past the stale time loses the entry to another lander, keeping its place; the next dispatcher takes it back", async () => {
    const root = setup("floor: 'true'\ntests: []\nreview: none\nlander_stale_minutes: 0.05\n");
    const block = blocker(root);
    const b = startNew(root, "Kept");
    const { id, run } = fakeParked(root, [{ worktree: b.worktree, change: b.change }], 3_000)[0]!;
    const opened = CoordDb.open(join(root, ".git/canon/state.db"));
    if (!opened.ok) throw new Error(opened.error.message);
    const db = opened.value;
    // reason: the queue is read through its own connection: ws() would start a dispatcher (BR-2710)
    const row = () => db.db.query<Row, [number]>("SELECT id, pid, pid_start, state, parked, result, keep_until FROM queue WHERE id = ?").get(id)!;
    const beat = setInterval(() => heartbeat(db, block), 200);
    await Bun.sleep(3_500);
    // reason: a waiter whose own heartbeat is fresh, so it judges others (BR-2044)
    const waiter = enqueue(db, join(root, "other"), null, "agent:c", processOf(process.pid)!);
    tryTurn(db, waiter, 3_000, undefined, { ms: 600_000, actor: "agent:c" });
    expect(row()).toMatchObject({ state: "abandoned", result: "no heartbeat" });
    expect(row().keep_until).not.toBeNull();
    finishEntry(db, waiter, "failed", "test");

    const started = startDispatcher(db, root, { force: true });
    expect(started.started).toBe(true);
    await waitFor("the dispatcher to take the entry back", () => row().state === "waiting" && row().pid === started.proc!.pid, 30_000);
    expect(readFileSync(join(run, "pid"), "utf8").split("\n")[0]).toBe(String(started.proc!.pid));
    expect(events(root, "land.park").at(-1)).toMatchObject({ entry: id, reclaimed: true });
    clearInterval(beat);
    finishEntry(db, block, "landed", "x");
    await waitFor("the landing to land", () => row().state === "landed", 60_000);
    await waitFor("its run to end", () => existsSync(join(run, "exit")), 30_000);
    expect(readFileSync(join(run, "exit"), "utf8")).toBe("0");
  }, TIMED);
});

describe("what a parked landing's wait comes to (BR-2708, BR-2709)", () => {
  test("BR-2708 BR-2153 BR-2177: main moving to a conflicting commit while parked starts the landing again, which refuses for the conflict and keeps its place", async () => {
    const root = setup();
    writeFileSync(join(root, "shared.txt"), "base\n");
    sh(root, "add", "shared.txt");
    sh(root, "commit", "-qm", "shared");
    blocker(root);
    const b = startNew(root, "Conflicts");
    writeFileSync(join(b.worktree, "shared.txt"), "mine\n");
    sh(b.worktree, "commit", "-qam", "mine");
    const pb = follower(b.worktree);
    await waitFor("the landing to park", () => parkedWith(root, b.worktree), 60_000);
    writeFileSync(join(root, "shared.txt"), "theirs\n");
    sh(root, "commit", "-qam", "theirs");
    const r = await result(pb);
    expect(r.code).toBe(1);
    expect(r.out).toContain("conflicts in: shared.txt");
    expect(r.err).toContain("land refused (conflict)");
    expect(r.err).toContain("keeps its place in the queue until");
    expect(entryOf(root, b.worktree)).toMatchObject({ state: "failed", parked: null });
  }, TIMED);

  test("BR-2708 BR-2048 BR-2368: the deadline passing while parked starts the landing again, which exits 75 and keeps its place", async () => {
    const root = setup();
    blocker(root);
    const b = startNew(root, "Late");
    const pb = follower(b.worktree, {}, ["--timeout", "0.15"]);
    await waitFor("the landing to park", () => parkedWith(root, b.worktree), 60_000);
    const r = await result(pb);
    expect(r.code).toBe(75);
    expect(r.out).toContain("its time to wait in the queue ran out");
    expect(r.err).toContain("keeps its place in the queue until");
    expect(entryOf(root, b.worktree)).toMatchObject({ state: "failed", result: "timeout" });
  }, TIMED);

  test("BR-2709 BR-2704 BR-2022: a parked landing started again as another actor is refused by the claim renewal with 5, before the take-over check", async () => {
    const root = setup();
    blocker(root);
    const b = startNew(root, "Other actor");
    // reason: the actor can differ only when what starts the landing again changes it, as a newly installed launcher can (BR-2704)
    const launcher = join(mkdtempSync(join(tmpdir(), "canon-launcher-")), "canon");
    const install = (body: string) => {
      writeFileSync(`${launcher}.new`, `#!/bin/sh\n${body}\n`);
      chmodSync(`${launcher}.new`, 0o755);
      renameSync(`${launcher}.new`, launcher);
    };
    install(`exec bun ${CLI} "$@"`);
    const pb = follower(b.worktree, { [LAUNCHER_ENV]: launcher }, ["--timeout", "0.15"]);
    await waitFor("the landing to park", () => parkedWith(root, b.worktree), 60_000);
    const runDir = entryOf(root, b.worktree)!.parked!;
    install(`CANON_ACTOR=agent:z exec bun ${CLI} "$@"`);
    const said = () => readFileSync(join(runDir, "out"), "utf8");
    await waitFor("the landing started again to exit", () => said().includes("before taking queue entry"), 90_000);
    expect(said()).toMatch(/the landing process \d+ exited 5 before taking queue entry \d+; it stays parked/);
    const err = readFileSync(join(runDir, "err"), "utf8");
    expect(err).toContain("canon: land refused (claimed): ");
    expect(err).not.toContain("the handover is for agent:a"); // it never reached the take-over check (exit 4)
    expect(events(root, "land.start").filter((e) => e["unpark_of"] !== undefined)).toEqual([]);
    expect(entryOf(root, b.worktree)).toMatchObject({ state: "waiting", result: null });
    expect(entryOf(root, b.worktree)!.parked).toBe(runDir);
    pb.kill(); // the entry stays parked; afterAll ends its dispatcher
  }, TIMED);

  test("BR-2709: a landing started again whose take-over check fails says why, exits 4 without writing exit, and changes nothing", async () => {
    const root = setup();
    blocker(root);
    const b = startNew(root, "Bad handover");
    const pb = follower(b.worktree, {}, ["--timeout", "0.15"]);
    await waitFor("the landing to park", () => parkedWith(root, b.worktree), 60_000);
    const runDir = entryOf(root, b.worktree)!.parked!;
    const before = entryOf(root, b.worktree)!;
    const claim = () => ws(root).db.db.query<{ pid: number | null; pid_start: string | null; holder: string }, [string]>("SELECT pid, pid_start, holder FROM claims WHERE worktree = ?").get(b.worktree);
    const heldBefore = claim();
    // reason: the started landing reads park.json for its check (BR-2704 step 2); a branch it does not hold fails that check
    const file = join(runDir, "park.json");
    const kept = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    kept["branch"] = "change/not-this-one";
    writeFileSync(file, JSON.stringify(kept));
    const said = () => readFileSync(join(runDir, "out"), "utf8");
    await waitFor("the landing started again to exit", () => said().includes("before taking queue entry"), 90_000);
    expect(said()).toMatch(/the landing process \d+ exited 4 before taking queue entry \d+; it stays parked/);
    const err = readFileSync(join(runDir, "err"), "utf8");
    expect(err).toContain("did not take queue entry");
    expect(err).toContain("the parked landing is for branch change/not-this-one");
    expect(existsSync(join(runDir, "exit"))).toBe(false);
    expect(events(root, "land.start").filter((e) => e["unpark_of"] !== undefined)).toEqual([]);
    const after = entryOf(root, b.worktree)!;
    expect([after.id, after.state, after.parked, after.result]).toEqual([before.id, "waiting", runDir, null]);
    expect(claim()).toEqual(heldBefore);
    pb.kill(); // the entry stays parked; afterAll ends its dispatcher
  }, TIMED);

  test("BR-2708 BR-2605: of two parked landings the one set to P0 takes the turn first", async () => {
    const root = setup();
    const block = blocker(root);
    const b = startNew(root, "Second tier");
    const c = startNew(root, "Urgent tier");
    const pb = follower(b.worktree);
    await waitFor("the first to park", () => parkedWith(root, b.worktree), 60_000);
    const pc = follower(c.worktree);
    await waitFor("the second to park", () => parkedWith(root, c.worktree), 60_000);
    writeTier(ws(root).db, { change: c.change, tier: "P0", by: "owner", words: "now", actor: "agent:a", ownerTier: "P0", ownerWords: "now" });
    finishEntry(ws(root).db, block, "landed", "x");
    const [rb, rc] = await Promise.all([result(pb), result(pc)]);
    expect([rb.code, rc.code]).toEqual([0, 0]);
    const turns = events(root, "land.turn").map((t) => t["entry"]);
    expect(turns).toEqual([entryOf(root, c.worktree)!.id, entryOf(root, b.worktree)!.id]);
  }, TIMED);

  test("BR-2708 BR-2674: two parked entries in different lanes both take their turns while the other is still landing", async () => {
    const root = setup(`floor: '__n=0; while [ ! -e "$(git rev-parse --git-common-dir)/release" ] && [ $__n -lt 1200 ]; do sleep 0.05; __n=$((__n + 1)); done'\ntests: []\nreview: none\n`);
    const block = blocker(root);
    const [x, y] = [startNew(root, "Lane a"), startNew(root, "Lane b")];
    const db = ws(root).db;
    const parked = fakeParked(root, [x, y].map((s) => ({ worktree: s.worktree, change: s.change })), 600_000);
    db.db.query("UPDATE queue SET lanes = ? WHERE id = ?").run('["a"]', parked[0]!.id);
    db.db.query("UPDATE queue SET lanes = ? WHERE id = ?").run('["b"]', parked[1]!.id);
    await dispatcherHolding(db, root, 2);
    finishEntry(db, block, "landed", "x");
    // reason: each landing holds in its floor until released, so the second turn cannot wait for the first landing to end
    await waitFor("both to take their turns", () => events(root, "land.turn").length === 2, 60_000);
    expect(events(root, "land.ok")).toEqual([]);
    writeFileSync(join(root, ".git/release"), "");
    await waitFor("both runs to end", () => parked.every((p) => existsSync(join(p.run, "exit"))), 90_000);
  }, TIMED);

  test("BR-2708 BR-2172: an entry a leader landed in its batch while parked is started again and finishes as landed by the batch", async () => {
    const root = setup("floor: 'true'\ntests: []\nreview: none\nland_batch_max: 2\n");
    const block = blocker(root);
    const a = startNew(root, "Leader");
    const b = startNew(root, "Member");
    const pa = follower(a.worktree);
    await waitFor("the leader to park", () => parkedWith(root, a.worktree), 60_000);
    const pb = follower(b.worktree);
    await waitFor("the member to park", () => parkedWith(root, b.worktree), 60_000);
    finishEntry(ws(root).db, block, "landed", "x");
    const [ra, rb] = await Promise.all([result(pa), result(pb)]);
    expect([ra.code, rb.code]).toEqual([0, 0]);
    expect(rb.out).toContain(`the batch of queue entry ${entryOf(root, a.worktree)!.id} landed it`);
    expect(entryOf(root, b.worktree)!.state).toBe("landed");
    expect(sh(root, "log", "--format=%s", "main").split("\n").slice(0, 2).sort()).toEqual(["Leader", "Member"].map((t) => sh(t === "Leader" ? a.worktree : b.worktree, "log", "-1", "--format=%s").trim()).sort());
  }, TIMED);

  test("BR-2708: an entry whose wait step throws goes on in its own landing; the other parked entry and the dispatcher carry on", async () => {
    const root = setup();
    const block = blocker(root); // entry 1
    const b = startNew(root, "Throws");
    const c = startNew(root, "Fine");
    // reason: whichever process starts the dispatcher (the parking landing, a command reviving it), it carries the hook
    process.env["CANON_DISPATCH_FAIL_ENTRY"] = "2";
    try {
      const pb = follower(b.worktree); // entry 2
      await waitFor("the failing entry to leave the dispatcher", () => events(root, "land.park").length >= 1 && entryOf(root, b.worktree)!.parked === null && entryOf(root, b.worktree)!.state === "waiting", 60_000);
      expect(entryOf(root, b.worktree)!.id).toBe(2);
      const pc = follower(c.worktree);
      await waitFor("the other to park", () => parkedWith(root, c.worktree), 60_000);
      const reg = registration(ws(root).db)!;
      finishEntry(ws(root).db, block, "landed", "x");
      const [rb, rc] = await Promise.all([result(pb), result(pc)]);
      expect([rb.code, rc.code]).toEqual([0, 0]);
      expect(rb.out).toContain("the landing dispatcher's wait step failed");
      expect(rc.out).toContain(`parked with the repository's landing dispatcher (process ${reg.pid})`);
      expect(readFileSync(join(root, ".git/canon/logs/land-dispatcher.log"), "utf8")).toContain("entry 2: its wait step failed");
    } finally {
      delete process.env["CANON_DISPATCH_FAIL_ENTRY"];
    }
  }, TIMED);

  test("BR-2708 BR-2020 BR-2108: an entry queued by a canon that does not park waits among parked ones in queue order; the dispatcher keeps the parked one's claim renewed", async () => {
    const root = setup("floor: 'true'\ntests: []\nreview: none\nclaim_lease_hours: 0.0005\n");
    const block = blocker(root);
    const b = startNew(root, "Parked first");
    const pb = follower(b.worktree);
    await waitFor("the landing to park", () => parkedWith(root, b.worktree), 60_000);
    // reason: the round comes every third of the 1.8 s lease, shorter than the 2 s stale-time interval, so the claim never
    // lapses: sample it for more than two leases since the landing itself last renewed it (BR-2708, BR-2108)
    const lapsed: number[] = [];
    for (const end = Date.now() + 4_000; Date.now() < end; await Bun.sleep(150)) {
      const expires = ws(root).db.db.query<{ expires_at: string }, [string]>("SELECT expires_at FROM claims WHERE worktree = ?").get(b.worktree)!.expires_at;
      if (Date.parse(expires) <= Date.now()) lapsed.push(Date.now());
    }
    expect(lapsed).toEqual([]);
    const db = ws(root).db;
    const old = enqueue(db, join(root, "old"), null, "agent:old", processOf(process.pid)!); // no parked column written
    expect(tryTurn(db, old).ahead).toBe(2);
    finishEntry(db, block, "landed", "x");
    await waitFor("the parked one to take the turn", () => events(root, "land.turn").length === 1, 30_000);
    expect(tryTurn(db, old).mine).toBe(false);
    const r = await result(pb);
    expect(r.code).toBe(0);
    expect(tryTurn(db, old).mine).toBe(true);
    finishEntry(db, old, "landed", "y");
  }, TIMED);
});

describe("--stop of a parked landing (BR-2393)", () => {
  test("BR-2393 BR-2099 BR-2368 BR-2142: --stop gives a parked landing up itself: killed, place kept, close commit taken back, claim back, exit 143; the dispatcher and the other entry go on", async () => {
    const root = setup();
    blocker(root);
    const b = startNew(root, "Stopped");
    const c = startNew(root, "Stays");
    sessionClaim(root, b.worktree);
    const pb = follower(b.worktree, {}, ["--finish"]);
    await waitFor("the landing to park", () => parkedWith(root, b.worktree), 60_000);
    const pc = follower(c.worktree);
    await waitFor("the other to park", () => parkedWith(root, c.worktree), 60_000);
    const reg = registration(ws(root).db)!;
    expect(sh(b.worktree, "log", "-1", "--format=%s").trim()).toContain(b.change); // the close commit is on top
    const stop = Bun.spawnSync(["bun", CLI, "work", "land", "--stop"], { cwd: b.worktree, stdout: "pipe", stderr: "pipe", env: { ...process.env, CANON_ACTOR: "agent:a" } });
    expect(stop.exitCode).toBe(0);
    expect(stop.stdout.toString()).toContain("parked with the landing dispatcher");
    const r = await result(pb);
    expect(r.code).toBe(143);
    expect(entryOf(root, b.worktree)).toMatchObject({ state: "failed", result: "killed", parked: null });
    expect(entryOf(root, b.worktree)!.keep_until).not.toBeNull();
    expect(sh(b.worktree, "log", "-1", "--format=%s").trim()).not.toContain(`close ${b.change}`);
    expect(claimPid(root, b.worktree)).toBe(process.pid);
    expect(events(root, "land.killed").at(-1)).toMatchObject({ parked: true });
    expect(isGone({ pid: reg.pid, start: reg.pid_start })).toBe(false);
    expect(parkedWith(root, c.worktree)).toBe(true);
    pc.kill("SIGTERM"); // detaches; its landing stays parked until the test's dispatcher is killed
    await pc.exited;
  }, TIMED);
});

describe("a new canon installed while landings are parked (BR-2704)", () => {
  function launcherAt(dir: string, log: string, tag: string, body: string) {
    const path = join(dir, "canon");
    writeFileSync(`${path}.new`, `#!/bin/sh\necho "${tag} $$ $*" >> ${log}\n${body}\n`);
    chmodSync(`${path}.new`, 0o755);
    renameSync(`${path}.new`, path);
    return path;
  }
  const launches = (log: string) => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);

  test("BR-2704 BR-2706: replacing the launcher hands the dispatcher over: the entries and run pids move to the new one; a launcher that exits at once leaves the old one working and is not tried again; landings go on with the new one", async () => {
    const root = setup();
    const block = blocker(root);
    const dir = mkdtempSync(join(tmpdir(), "canon-launcher-"));
    const log = join(dir, "launches");
    const launcher = launcherAt(dir, log, "v1", `exec bun ${CLI} "$@"`);
    const b = startNew(root, "Upgraded");
    const pb = follower(b.worktree, { [LAUNCHER_ENV]: launcher });
    await waitFor("the landing to park", () => parkedWith(root, b.worktree), 60_000);
    const first = registration(ws(root).db)!;
    const run = String(events(root, "land.park")[0]!["run"]);

    launcherAt(dir, log, "bad", "exit 9");
    await waitFor("the failed handover to be logged", () => readFileSync(join(root, ".git/canon/logs/land-dispatcher.log"), "utf8").includes("did not take the parked landings over"), 60_000);
    await Bun.sleep(5_000);
    expect(launches(log).filter((l) => l.startsWith("bad")).length).toBe(1);
    expect(registration(ws(root).db)?.pid).toBe(first.pid);
    expect(entryOf(root, b.worktree)!.pid).toBe(first.pid);

    launcherAt(dir, log, "v2", `exec bun ${CLI} "$@"`);
    await waitFor("a new dispatcher to hold the entry", () => {
      const reg = registration(ws(root).db);
      return reg !== undefined && reg.pid !== first.pid && entryOf(root, b.worktree)!.pid === reg.pid;
    }, 60_000);
    const second = registration(ws(root).db)!;
    expect(launches(log).some((l) => l.startsWith(`v2 ${second.pid} work land --dispatch`))).toBe(true);
    await waitFor("the old dispatcher to exit", () => isGone({ pid: first.pid, start: first.pid_start }) === true, 30_000);
    expect(readFileSync(join(run, "pid"), "utf8").split("\n")[0]).toBe(String(second.pid));

    finishEntry(ws(root).db, block, "landed", "x");
    const r = await result(pb);
    expect(r.code).toBe(0);
    expect(launches(log).some((l) => l.startsWith("v2 ") && l.endsWith("work land"))).toBe(true); // the landing started again with the new launcher
  }, TIMED);
});

/** The stale time of the beat test's parked entries and of the lander judging them. */
const STALE_BEAT_MS = 3_000;

describe("the dispatcher's beat and size (BR-2708, BR-2044, D-197)", () => {
  test("BR-2708 BR-2044: a round of 20 parked entries that outlasts the stale time several times over still beats each of them in time, so no entry is skipped as silent", async () => {
    const root = setup();
    const block = blocker(root);
    const changes = Array.from({ length: 20 }, (_, i) => startNew(root, `Beat ${i}`));
    const db = ws(root).db;
    // reason: the entry ahead stays alive throughout, so only the parked entries' own beats are on trial
    const beat = setInterval(() => heartbeat(db, block), 200);
    const parked = fakeParked(root, changes.map((s) => ({ worktree: s.worktree, change: s.change })), STALE_BEAT_MS);
    // reason: each step takes 600 ms, so one round of 20 takes 12 s, four times the stale time, on any machine; only the
    // beats inside the round keep the entries fresh (#403: a quiet machine finished a round inside the stale time, so the
    // test passed with those beats removed)
    process.env[SLOW_STEP_ENV] = "600";
    try {
      await dispatcherHolding(db, root, 20);
    } finally {
      delete process.env[SLOW_STEP_ENV];
    }
    const disp = registration(db)!;
    const waiter = enqueue(db, join(root, "watcher"), null, "agent:c", processOf(process.pid)!);
    for (const until = Date.now() + 15_000; Date.now() < until; ) {
      tryTurn(db, waiter, STALE_BEAT_MS, undefined, { ms: 600_000, actor: "agent:c" });
      await Bun.sleep(200);
    }
    clearInterval(beat);
    const states = parked.map((p) => db.db.query<{ state: string }, [number]>("SELECT state FROM queue WHERE id = ?").get(p.id)!.state);
    expect(states).toEqual(states.map(() => "waiting"));
    expect(events(root, "queue.abandon")).toEqual([]);
    process.kill(disp.pid, "SIGKILL");
  }, TIMED);

  test("D-197: the dispatcher holding 40 parked entries stays under 150 MB, with no background landing process of its own per entry", async () => {
    const root = setup();
    blocker(root);
    const changes = Array.from({ length: 40 }, (_, i) => startNew(root, `Size ${i}`));
    const db = ws(root).db;
    fakeParked(root, changes.map((s) => ({ worktree: s.worktree, change: s.change })), 600_000);
    const pid = (await dispatcherHolding(db, root, 40)).pid;
    writeFileSync(join(root, "moved.txt"), "x\n");
    sh(root, "add", "moved.txt");
    sh(root, "commit", "-qm", "main moves");
    await Bun.sleep(8_000); // rounds with the conflict prediction for every entry
    const kb = rssKb(pid);
    console.log(`dispatcher RSS with 40 parked entries: ${(kb / 1024).toFixed(1)} MB`);
    expect(kb).toBeGreaterThan(0);
    expect(kb).toBeLessThan(150 * 1024);
    const landers = Bun.spawnSync(["pgrep", "-f", "work land$"], { stdout: "pipe" }).stdout.toString().trim().split("\n").filter((l) => l !== "").map(Number).filter((p) => p !== pid);
    const here = landers.filter((p) => Bun.spawnSync(["lsof", "-a", "-p", String(p), "-d", "cwd", "-Fn"], { stdout: "pipe" }).stdout.toString().includes(root));
    expect(here).toEqual([]);
    process.kill(pid, "SIGKILL");
  }, TIMED);
});
