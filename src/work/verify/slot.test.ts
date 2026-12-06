import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ok } from "../../kernel/result.ts";
import { readConfig } from "../../invocation/config.ts";
import { slotLimit } from "./heavy-step.ts";
import { passLoadGate, type LoadDeps } from "./load-gate.ts";
import { acquireSlot, fullRuns, machineDir, type Slot, type SlotDeps, type SlotLimit, type SlotRequest } from "./slot.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "canon-slot-"));

/** Deps of one fake process `pid` sharing `dir` with others; `dead` lists the pids the process table says are gone. */
function proc(dir: string, pid: number, dead: Set<number> = new Set()): SlotDeps {
  return { dir, pollMs: 10, now: Date.now, self: () => ({ pid, start: `start-${pid}` }), gone: (p) => dead.has(p.pid), sleep: (ms) => Bun.sleep(ms) };
}

function request(subject: string | null, over: Partial<SlotRequest> = {}) {
  const lines: string[] = [];
  const events: { kind: string; detail: Record<string, unknown> }[] = [];
  const req: SlotRequest = { subject, worktree: `/wt/${subject ?? "main"}`, kind: "work-test", max: 1, say: (l) => lines.push(l), aborted: () => false, record: (kind, detail) => events.push({ kind, detail }), ...over };
  return { req, lines, events };
}

async function take(d: SlotDeps, req: SlotRequest): Promise<Slot> {
  const r = await acquireSlot(d, req);
  if (!r.ok || r.value === "aborted") throw new Error(`no slot: ${JSON.stringify(r)}`);
  return r.value;
}

describe("a full test run queues machine-wide", () => {
  test("BR-2576: a second run waits behind the first, says one run is ahead and names it, and starts when the first ends", async () => {
    const dir = tmp();
    const a = request("C-1");
    const b = request("C-2");
    const slotA = await take(proc(dir, 101), a.req);
    expect(a.lines).toEqual([]);
    let bStarted = false;
    const pending = take(proc(dir, 102), b.req).then((s) => ((bStarted = true), s));
    await Bun.sleep(150);
    expect(bStarted).toBe(false);
    expect(b.lines).toHaveLength(1);
    expect(b.lines[0]).toStartWith("canon: waiting for a full test run slot: 1 full run(s) ahead on this machine: C-1 (/wt/C-1, running 0 min)");
    expect(b.lines[0]).toContain("does not count toward test_timeout_minutes");
    slotA.release("passed");
    const slotB = await pending;
    expect(b.lines).toHaveLength(1);
    slotB.release("passed");
  });

  test("BR-2576: a barrier of five runs never lets two run at once, and they go in the order they queued", async () => {
    const dir = tmp();
    let running = 0;
    let peak = 0;
    const order: string[] = [];
    const runs = ["C-1", "C-2", "C-3", "C-4", "C-5"].map(async (name, i) => {
      await Bun.sleep(i * 30); // each queues after the one before it
      const slot = await take(proc(dir, 200 + i), request(name).req);
      running++;
      peak = Math.max(peak, running);
      order.push(name);
      await Bun.sleep(40);
      running--;
      slot.release("passed");
    });
    await Promise.all(runs);
    expect(peak).toBe(1);
    expect(order).toEqual(["C-1", "C-2", "C-3", "C-4", "C-5"]);
  });

  test("BR-2576: the waiting line lists every run ahead, a running one with its minutes and a waiting one as waiting; a change in the count prints another line", async () => {
    const dir = tmp();
    const a = await take(proc(dir, 301), request("C-1").req);
    const b = request("C-2");
    const c = request("C-3");
    const pb = take(proc(dir, 302), b.req);
    await Bun.sleep(60);
    const pc = take(proc(dir, 303), c.req);
    await Bun.sleep(150);
    expect(c.lines[0]).toStartWith("canon: waiting for a full test run slot: 2 full run(s) ahead on this machine: C-1 (/wt/C-1, running 0 min), C-2 (/wt/C-2, waiting);");
    a.release("passed");
    const sb = await pb;
    // reason: C-3 notices the count fall when C-1's entry goes, which can be before C-2 writes its start; wait for the line, not a fixed time (C-639)
    for (const until = Date.now() + 5000; c.lines.length < 2 && Date.now() < until; ) await Bun.sleep(20);
    expect(c.lines[1]).toContain("1 full run(s) ahead on this machine: C-2 (/wt/C-2, ");
    sb.release("passed");
    (await pc).release("passed");
  });

  test("BR-2576: a floor run is named main floor in the line of the run behind it", async () => {
    const dir = tmp();
    const floor = await take(proc(dir, 401), request(null, { kind: "floor", worktree: "/tmp/floor-wt" }).req);
    const b = request("C-9");
    const pb = take(proc(dir, 402), b.req);
    await Bun.sleep(100);
    expect(b.lines[0]).toContain("main floor (/tmp/floor-wt, running 0 min)");
    floor.release("passed");
    (await pb).release("passed");
  });

  test("BR-2576: a run stopped while it waits leaves the queue and the one behind it moves up", async () => {
    const dir = tmp();
    const a = await take(proc(dir, 501), request("C-1").req);
    let stop = false;
    const b = request("C-2", { aborted: () => stop });
    const pb = acquireSlot(proc(dir, 502), b.req);
    const pc = take(proc(dir, 503), request("C-3").req);
    await Bun.sleep(80);
    stop = true;
    const rb = await pb;
    expect(rb.ok && rb.value).toBe("aborted");
    a.release("passed");
    (await pc).release("passed");
    const left = await fullRuns(proc(dir, 999));
    expect(left.ok && left.value).toEqual([]);
  });

  test("BR-2576 BR-2579: each run starts by its own repository's full_test_slots: one allowing 2 starts beside a run allowing 1, and another allowing 1 then waits", async () => {
    const dir = tmp();
    const a = await take(proc(dir, 801), request("C-1", { max: 1 }).req);
    const b = await take(proc(dir, 802), request("C-2", { max: 2 }).req);
    const c = request("C-3", { max: 1 });
    const pc = take(proc(dir, 803), c.req);
    await Bun.sleep(100);
    expect(c.lines[0]).toContain("2 full run(s) ahead");
    a.release("passed");
    b.release("passed");
    (await pc).release("passed");
  });

  test("BR-2579: with two slots the first two run together and the third waits for one of them", async () => {
    const dir = tmp();
    const two = (name: string) => request(name, { max: 2 });
    const a = await take(proc(dir, 601), two("C-1").req);
    const b = await take(proc(dir, 602), two("C-2").req);
    const c = two("C-3");
    const pc = take(proc(dir, 603), c.req);
    await Bun.sleep(100);
    expect(c.lines[0]).toContain("2 full run(s) ahead");
    a.release("passed");
    (await pc).release("passed");
    b.release("passed");
  });
});

describe("the queue lives in a state directory and forgets runs whose process is gone", () => {
  test("BR-2577: an entry whose process is gone is dropped, and the next run starts at once", async () => {
    const dir = tmp();
    const dead = new Set<number>();
    await take(proc(dir, 701, dead), request("C-1").req); // never released: its process dies
    dead.add(701);
    const b = request("C-2");
    await take(proc(dir, 702, dead), b.req);
    expect(b.lines).toEqual([]);
    expect(readdirSync(dir).filter((f) => f.endsWith(".json"))).toHaveLength(1);
  });

  test("BR-2577: an entry whose process is alive keeps the next run waiting", async () => {
    const dir = tmp();
    await take(proc(dir, 711), request("C-1").req);
    const b = request("C-2");
    void take(proc(dir, 712), b.req);
    await Bun.sleep(100);
    expect(b.lines).toHaveLength(1);
  });

  test("BR-2577: a mutex left by a process that is gone is cleared", async () => {
    const dir = tmp();
    mkdirSync(join(dir, ".mutex"), { recursive: true });
    writeFileSync(join(dir, ".mutex", "owner"), JSON.stringify({ pid: 721, start: "start-721" }));
    const slot = await take(proc(dir, 722, new Set([721])), request("C-1").req);
    slot.release("passed");
  });

  test("BR-2577: a queue directory that cannot be made fails with an io error naming it", async () => {
    const dir = join(tmp(), "file");
    writeFileSync(dir, "x");
    const r = await acquireSlot(proc(dir, 731), request("C-1").req);
    expect(!r.ok && r.error.code).toBe("io");
    expect(!r.ok && r.error.message).toContain(dir);
  });

  test("BR-2577: the directory is CANON_MACHINE_DIR, else $XDG_STATE_HOME/canon, else ~/.local/state/canon", () => {
    expect(machineDir({ CANON_MACHINE_DIR: "/m", XDG_STATE_HOME: "/x" }, "/home/u")).toBe("/m");
    expect(machineDir({ XDG_STATE_HOME: "/x" }, "/home/u")).toBe("/x/canon");
    expect(machineDir({}, "/home/u")).toBe("/home/u/.local/state/canon");
  });
});

describe("a full run is recorded as events", () => {
  test("BR-2578: an immediate run records start and end only, the end with its duration and outcome", async () => {
    const dir = tmp();
    const a = request("C-1");
    const slot = await take(proc(dir, 801), a.req);
    slot.release("failed");
    slot.release("passed"); // once only
    expect(a.events.map((e) => e.kind)).toEqual(["test.full.start", "test.full.end"]);
    expect(a.events[0]!.detail).toEqual({ subject: "C-1", pid: 801, pid_start: "start-801" });
    expect(a.events[1]!.detail).toMatchObject({ subject: "C-1", pid: 801, pid_start: "start-801", outcome: "failed" });
    expect(typeof a.events[1]!.detail["duration_ms"]).toBe("number");
  });

  test("BR-2578: a queued run records wait with the runs ahead, then start, then end; the duration starts at start", async () => {
    const dir = tmp();
    const a = await take(proc(dir, 811), request("C-1").req);
    const b = request("C-2");
    const pb = take(proc(dir, 812), b.req);
    await Bun.sleep(120);
    a.release("passed");
    const sb = await pb;
    sb.release("stopped");
    expect(b.events.map((e) => e.kind)).toEqual(["test.full.wait", "test.full.start", "test.full.end"]);
    expect(b.events[0]!.detail).toEqual({ subject: "C-2", pid: 812, pid_start: "start-812", ahead: 1 });
    expect(b.events[2]!.detail["outcome"]).toBe("stopped");
    expect(b.events[2]!.detail["duration_ms"] as number).toBeLessThan(100);
  });

  test("BR-2578: the floor of main has no subject in its events", async () => {
    const dir = tmp();
    const f = request(null, { kind: "floor" });
    (await take(proc(dir, 821), f.req)).release("passed");
    expect(f.events.map((e) => e.detail["subject"])).toEqual([null, null]);
  });
});

/**
 * Processes sharing a slot queue and a load queue on a clock that moves only when one of them sleeps, so the load gate's
 * 60-second interval passes at once, with a 5-minute load the test sets on 8 CPUs (limit 16 at 2 per CPU).
 */
function machine() {
  const slotDir = tmp();
  const loadDir = mkdtempSync(join(tmpdir(), "canon-slot-load-"));
  const w = { now: 5_000_000, load: 1 };
  const common = (pid: number) => ({
    pollMs: 1000, now: () => w.now, self: () => ({ pid, start: `start-${pid}` }), gone: () => false,
    sleep: async (ms: number) => { w.now += ms; await Bun.sleep(1); },
  });
  const slots = (pid: number): SlotDeps => ({ dir: slotDir, ...common(pid) });
  const load = (pid: number): LoadDeps => ({ dir: loadDir, ...common(pid), intervalMs: 60_000, quietMs: 300_000, read: () => ({ load5: w.load, cpus: 8 }), idle: async () => undefined });
  /** A full run as takeTurn makes it: a slot first, then the load gate (BR-2576, BR-2630). */
  const fullRun = async (pid: number, name: string, max: SlotRequest["max"]) => {
    const r = request(name, { max });
    const slot = await take(slots(pid), r.req);
    const loadLines: string[] = [];
    const passed = await passLoadGate(load(pid), { kind: "test", subject: name, worktree: `/wt/${name}`, perCpu: 2, minIdle: 0, say: (l) => loadLines.push(l), aborted: () => false, record: () => {} });
    if (!passed.ok || passed.value !== "go") throw new Error(`gate: ${JSON.stringify(passed)}`);
    slot.began();
    return { slot, lines: r.lines, loadLines, at: w.now };
  };
  return { w, slots, fullRun };
}

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  for (const end = Date.now() + ms; !cond(); ) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(5);
  }
}

describe("full_test_slots: auto lets the load gate decide (BR-2579)", () => {
  test("BR-2579 BR-2630 D-194: with auto and the load under the limit a full run starts though another full run is running, and says it did not wait for a slot", async () => {
    const m = machine();
    const a = await take(m.slots(901), request("C-1", { max: 1 }).req);
    const b = await m.fullRun(902, "C-2", "auto");
    expect(b.lines).toEqual(["canon: full_test_slots: auto: this full run does not wait for a slot behind the 1 full run(s) on this machine (C-1 (/wt/C-1, running 0 min)); the machine load gate decides when it starts"]);
    expect(b.loadLines).toEqual([]);
    const runs = await fullRuns(m.slots(999));
    expect(runs.ok && runs.value.map((e) => [e.subject, e.startedAt !== undefined, e.auto === true])).toEqual([["C-1", true, false], ["C-2", true, true]]);
    a.release("passed");
    b.slot.release("passed");
  });

  test("BR-2579 BR-2630 D-194: with auto and the load at its limit the run waits at the load gate and starts when the load falls", async () => {
    const m = machine();
    m.w.load = 17;
    let started = false;
    const pb = m.fullRun(911, "C-2", "auto").then((r) => ((started = true), r));
    await until(() => m.w.now >= 5_003_000);
    expect(started).toBe(false);
    m.w.load = 12;
    const b = await pb;
    expect(b.loadLines[0]).toStartWith("canon: waiting for the machine load: 5-minute load 17.0 on 8 CPUs (limit 16)");
    b.slot.release("passed");
  });

  test("BR-2579 BR-2630 D-194: two auto runs waiting go one at a time in queue order, the second at least the load gate's 60-second interval after the first", async () => {
    const m = machine();
    m.w.load = 17;
    const order: string[] = [];
    const p1 = m.fullRun(921, "C-1", "auto").then((r) => (order.push("C-1"), r));
    await until(() => m.w.now >= 5_002_000);
    const p2 = m.fullRun(922, "C-2", "auto").then((r) => (order.push("C-2"), r));
    await until(() => m.w.now >= 5_006_000);
    expect(order).toEqual([]);
    m.w.load = 12;
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(order).toEqual(["C-1", "C-2"]);
    expect(r2.at - r1.at).toBeGreaterThanOrEqual(60_000);
    r1.slot.release("passed");
    r2.slot.release("passed");
  });

  test("BR-2576 BR-2579: an auto run stays in the queue and a numbered run behind it counts it ahead, waits for it, and starts when it ends", async () => {
    const m = machine();
    const a = await m.fullRun(951, "C-1", "auto");
    const b = request("C-2", { max: 1 });
    const pb = take(m.slots(952), b.req);
    await until(() => b.lines.length >= 1);
    expect(b.lines[0]).toStartWith("canon: waiting for a full test run slot: 1 full run(s) ahead on this machine: C-1 (");
    a.slot.release("passed");
    (await pb).release("passed");
  });

  test("BR-2579: with a number the place decides, as before auto", async () => {
    const m = machine();
    const a = await take(m.slots(941), request("C-1", { max: 1 }).req);
    const b = request("C-2", { max: 1 });
    const pb = take(m.slots(942), b.req);
    await until(() => b.lines.length >= 1);
    expect(b.lines[0]).toStartWith("canon: waiting for a full test run slot: 1 full run(s) ahead on this machine: C-1 (");
    a.release("passed");
    (await pb).release("passed");
  });
});

describe("a waiting full run reads full_test_slots again on every poll (BR-2579, BR-2688)", () => {
  test("BR-2579: a reader that turns from 1 to 3 lets the run waiting third go at the next poll", async () => {
    const m = machine();
    const a = await take(m.slots(961), request("C-1", { max: 2 }).req);
    const b = await take(m.slots(962), request("C-2", { max: 2 }).req);
    let limit: SlotLimit = 1;
    let reads = 0;
    const c = request("C-3", { max: () => ((reads++), ok(limit)) });
    let started = false;
    const pc = take(m.slots(963), c.req).then((s) => ((started = true), s));
    await until(() => reads >= 3);
    expect(started).toBe(false);
    limit = 3;
    const sc = await pc;
    expect(c.lines).toHaveLength(1);
    for (const s of [a, b, sc]) s.release("passed");
  });

  test("BR-2579 BR-2045: a reader that turns into a configuration error makes the waiting run leave the queue and fail with that error", async () => {
    const m = machine();
    const a = await take(m.slots(966), request("C-1", { max: 1 }).req);
    let bad = false;
    const c = request("C-3", { max: () => (bad ? { ok: false as const, error: { code: "invalid" as const, message: "local.yaml: `full_test_slots` must be `auto` or a whole number of at least 1" } } : ok(1)) });
    const pc = acquireSlot(m.slots(967), c.req);
    await until(() => c.lines.length >= 1);
    bad = true;
    const r = await pc;
    expect(!r.ok && [r.error.code, r.error.message]).toEqual(["invalid", "local.yaml: `full_test_slots` must be `auto` or a whole number of at least 1"]);
    const runs = await fullRuns(m.slots(999));
    expect(runs.ok && runs.value.map((e) => e.subject)).toEqual(["C-1"]);
    a.release("passed");
  });

  /** A git repository whose canon/config.yaml says `config`; returns it and the path of its local.yaml. */
  function repo(config: string) {
    const root = mkdtempSync(join(tmpdir(), "canon-slot-repo-"));
    Bun.spawnSync(["git", "init", "-q"], { cwd: root });
    mkdirSync(join(root, "canon"), { recursive: true });
    writeFileSync(join(root, "canon", "config.yaml"), config);
    mkdirSync(join(root, ".git", "canon"), { recursive: true });
    return { root, local: join(root, ".git", "canon", "local.yaml") };
  }

  test("BR-2579 BR-2688: changing this clone's local.yaml from 1 to 3 while a run waits lets it go at the next poll", async () => {
    const { root, local } = repo("full_test_slots: 2\n");
    writeFileSync(local, "full_test_slots: 1\n");
    const m = machine();
    const a = await take(m.slots(971), request("C-1", { max: 3 }).req);
    const b = await take(m.slots(972), request("C-2", { max: 3 }).req);
    const c = request("C-3", { max: slotLimit(() => readConfig(root)) });
    let started = false;
    const pc = take(m.slots(973), c.req).then((s) => ((started = true), s));
    await until(() => c.lines.length >= 1);
    expect(c.lines[0]).toContain("2 full run(s) ahead");
    await Bun.sleep(30);
    expect(started).toBe(false);
    writeFileSync(local, "full_test_slots: 3\n");
    const sc = await pc;
    for (const s of [a, b, sc]) s.release("passed");
  });

  test("BR-2579 BR-2688 D-194: local.yaml may write auto over a number in canon/config.yaml, and a waiting run then takes its slot at the next poll", async () => {
    const { root, local } = repo("full_test_slots: 1\n");
    const m = machine();
    const a = await take(m.slots(976), request("C-1", { max: 1 }).req);
    const c = request("C-3", { max: slotLimit(() => readConfig(root)) });
    let started = false;
    const pc = take(m.slots(977), c.req).then((s) => ((started = true), s));
    await until(() => c.lines.length >= 1);
    expect(started).toBe(false);
    writeFileSync(local, "full_test_slots: auto\n");
    const sc = await pc;
    expect(c.lines[1]).toStartWith("canon: full_test_slots: auto:");
    a.release("passed");
    sc.release("passed");
  });

  test("BR-2579 D-194: with full_test_slots unset the project is auto: its run takes a slot beside a running full run", async () => {
    const { root } = repo("tests: []\n");
    const cfg = readConfig(root);
    expect(cfg.ok && cfg.value.fullTestSlots).toBe("auto");
    const m = machine();
    const a = await take(m.slots(981), request("C-1", { max: 1 }).req);
    const c = request("C-3", { max: slotLimit(() => readConfig(root)) });
    const sc = await take(m.slots(982), c.req);
    expect(c.lines).toHaveLength(1);
    expect(c.lines[0]).toStartWith("canon: full_test_slots: auto:");
    a.release("passed");
    sc.release("passed");
  });
});
