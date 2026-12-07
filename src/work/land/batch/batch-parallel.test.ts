import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { enqueue, finishEntry } from "../queue/queue.ts";
import { land } from "../land.ts";
import { batchDirs, batchWidth } from "./batch.ts";
import { FAST, landingProcess, project, sh, startNew, ws } from "../../testkit.ts";

// reason: end-to-end batches run real landings through queue polls, and these steps sleep on purpose to show they overlap (D-188).
const TIMED = 90_000;
const CLI = join(import.meta.dir, "../../../invocation/main.ts");
/** How long each member's slow step takes, in seconds. */
const N = 4;

/**
 * A project whose before_land hook logs each run (the commit's subject, start and end second, the worktree, CANON_BASE,
 * HEAD) and, inside a batch worktree, sleeps `N` seconds for a member (subject `m…`) and fails one whose subject has
 * `fail`. Outside a batch it neither sleeps nor fails: before_land also runs before a landing queues, and a member sent
 * back lands on its own turn.
 */
function slowProject(extra: string, sleep = N) {
  const root = project();
  const dir = join(root, "..", `${root.split("/").pop()}-steps`);
  mkdirSync(dir, { recursive: true });
  const log = join(dir, "log");
  const pids = join(dir, "pids");
  writeFileSync(
    join(dir, "step.sh"),
    [
      `s=$(git log -1 --format=%s)`,
      `echo "start $s $(date +%s) $PWD $CANON_BASE $(git rev-parse HEAD)" >> ${log}`,
      `case "$PWD" in */batch/*) case "$s" in m*) echo "$$ $(ps -o pgid= -p $$ | tr -d ' ')" >> ${pids}; sleep ${sleep};; esac;; esac`,
      `echo "end $s $(date +%s)" >> ${log}`,
      `case "$PWD" in */batch/*) case "$s" in *fail*) exit 1;; esac;; esac`,
      "",
    ].join("\n"),
  );
  writeFileSync(join(root, "canon/config.yaml"), readFileSync(join(root, "canon/config.yaml"), "utf8") + `land_batch_max: all\n${extra}hooks:\n  before_land: sh ${join(dir, "step.sh")}\n`);
  sh(root, "commit", "-qam", "config");
  type Run = { subject: string; start: number; end: number; pwd: string; base: string; head: string };
  /** The hook's runs inside batch worktrees, in the order they started. */
  const batchRuns = (): Run[] => {
    const lines = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
    const runs: Run[] = [];
    const open = new Map<string, Run[]>();
    for (const l of lines) {
      const f = l.split(" ");
      if (f[0] === "start") {
        const r = { subject: f[1]!, start: Number(f[2]), end: Number.NaN, pwd: f[3]!, base: f[4]!, head: f[5]! };
        if (!r.pwd.includes("/batch/")) continue;
        runs.push(r);
        open.set(r.subject, [...(open.get(r.subject) ?? []), r]);
      } else {
        const r = open.get(f[1]!)?.shift();
        if (r) r.end = Number(f[2]);
      }
    }
    return runs;
  };
  /** The shell pid and process group of each member step that started sleeping in a batch worktree. */
  const pidsNow = () => (existsSync(pids) ? readFileSync(pids, "utf8").trim().split("\n").filter(Boolean).map((l) => l.split(" ").map(Number) as [number, number]) : []);
  return { root, batchRuns, pidsNow };
}
const commitFile = (wt: string, path: string) => {
  writeFileSync(join(wt, path), `${path}\n`);
  sh(wt, "add", path);
  sh(wt, "commit", "-qm", path);
};
const until = async (what: () => boolean, tries = 1200) => {
  for (let i = 0; i < tries && !what(); i++) await Bun.sleep(25);
  expect(what()).toBe(true);
};
const events = (root: string, kind: string) =>
  ws(root).db.db.query<{ subject: string | null; detail: string }, [string]>("SELECT subject, detail FROM events WHERE kind = ? ORDER BY id").all(kind).map((e): Record<string, unknown> => ({ subject: e.subject, ...(JSON.parse(e.detail) as Record<string, unknown>) }));
const entryOf = (root: string, wt: string) => ws(root).db.db.query<{ id: number; state: string; heartbeat: string | null }, [string]>("SELECT id, state, heartbeat FROM queue WHERE worktree = ? ORDER BY id DESC LIMIT 1").get(wt);
/** Main's commits of the test changes' files (not their open commits) from the oldest: sha and subject. */
const mainLog = (root: string) => sh(root, "log", "--reverse", "--format=%H %s", "main").split("\n").map((l) => ({ sha: l.slice(0, 40), subject: l.slice(41) })).filter((c) => c.subject.endsWith(".txt"));
const spawnLand = (wt: string) => Bun.spawn(["bun", CLI, "work", "land"], { cwd: wt, stdout: "ignore", stderr: "ignore", env: { ...process.env, CANON_ACTOR: "agent:a", ...landingProcess() } });

/** Queues every lander behind a silent entry, then frees it, so the first leads and the rest join its batch. */
async function landTogether(root: string, landers: readonly (string | { spawn: string })[]) {
  const other = ws(root, "agent:b");
  const blocker = enqueue(other.db, "/elsewhere", "C-99", "agent:b");
  const said: string[][] = landers.map(() => []);
  const procs: (ReturnType<typeof spawnLand> | undefined)[] = [];
  const runs: Promise<unknown>[] = [];
  for (const [i, l] of landers.entries()) {
    const wt = typeof l === "string" ? l : l.spawn;
    if (typeof l === "string") {
      runs.push(land(ws(wt), FAST, (m) => said[i]!.push(m)));
      procs.push(undefined);
    } else {
      const p = spawnLand(wt);
      procs.push(p);
      runs.push(p.exited);
    }
    await until(() => entryOf(root, wt)?.state === "waiting");
  }
  finishEntry(other.db, blocker, "landed", "x");
  return { done: Promise.all(runs), said, procs };
}
/** A leader and members m1.., each a change with one commit named after it. */
function changes(root: string, names: readonly string[]) {
  return names.map((n) => {
    const s = startNew(root, n);
    commitFile(s.worktree, `${n}.txt`);
    return s;
  });
}
const gone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};

describe("a batch verifies its members at once (D-188)", () => {
  test("BR-2172: members whose steps each take N seconds are verified at once, in about N seconds and not 3N, and the chain that lands is the serial one", async () => {
    const { root, batchRuns } = slowProject("");
    const [a, m1, m2, m3] = changes(root, ["a", "m1", "m2", "m3"]);
    const run = await landTogether(root, [a!.worktree, m1!.worktree, m2!.worktree, m3!.worktree]);
    const out = (await run.done) as { kind: string }[];
    expect(out.map((o) => o.kind)).toEqual(["landed", "landed", "landed", "landed"]);
    const members = batchRuns().filter((r) => r.subject.startsWith("m"));
    expect(members.map((r) => r.subject).sort()).toEqual(["m1.txt", "m2.txt", "m3.txt"]); // each verified once
    const span = Math.max(...members.map((r) => r.end)) - Math.min(...members.map((r) => r.start));
    expect(span).toBeLessThan(2 * N); // one after another would take at least 3N
    // The serial chain: on main in queue order, each member verified on the one before it, and landed as verified.
    const landed = mainLog(root).slice(-4);
    expect(landed.map((c) => c.subject)).toEqual(["a.txt", "m1.txt", "m2.txt", "m3.txt"]);
    for (const [i, name] of ["m1.txt", "m2.txt", "m3.txt"].entries()) {
      const r = members.find((x) => x.subject === name)!;
      expect([r.base, r.head]).toEqual([landed[i]!.sha, landed[i + 1]!.sha]);
    }
    expect(new Set(members.map((r) => r.pwd)).size).toBe(3); // each in its own worktree
    expect(run.said[0]!).toContain("batch: verified 3 member(s) on the chain, up to 3 at once; 0 re-verified after a member ahead of them was refused");
    expect(batchDirs(ws(root), entryOf(root, a!.worktree)!.id)).toEqual([]); // every batch worktree removed
  }, TIMED);

  test("BR-2173: a member refused in the middle goes back; the one after it is verified again on the chain without it and lands, and the one before it is not verified again", async () => {
    const { root, batchRuns } = slowProject("");
    const [a, m1, bad, m3] = changes(root, ["a", "m1", "m2-fail", "m3"]);
    const run = await landTogether(root, [a!.worktree, m1!.worktree, bad!.worktree, m3!.worktree]);
    const out = (await run.done) as { kind: string; reason?: string }[];
    expect(out.map((o) => (o.kind === "refused" ? o.reason : o.kind))).toEqual(["landed", "landed", "landed", "landed"]);
    const runs = batchRuns();
    expect(runs.filter((r) => r.subject === "m1.txt").length).toBe(1);
    const third = runs.filter((r) => r.subject === "m3.txt");
    expect(third.length).toBe(2);
    const landed = mainLog(root).slice(-4);
    expect(landed.map((c) => c.subject)).toEqual(["a.txt", "m1.txt", "m3.txt", "m2-fail.txt"]); // the batch, then m2-fail on its own turn
    expect([third[1]!.base, third[1]!.head]).toEqual([landed[1]!.sha, landed[2]!.sha]); // verified again on a, m1
    expect(third[0]!.base).not.toBe(landed[1]!.sha); // the first time on the chain holding m2-fail
    const leader = entryOf(root, a!.worktree)!.id;
    expect(events(root, "batch.drop")).toEqual([{ subject: bad!.change, entry: entryOf(root, bad!.worktree)!.id, leader, reason: "steps", step: "hook" }]);
    expect(run.said[0]!).toContain("batch: verified 3 member(s) on the chain, up to 3 at once; 1 re-verified after a member ahead of them was refused");
  }, TIMED);

  test("BR-2172: when the load gate has room for one heavy step, the members are verified one at a time in the batch worktree, as before", async () => {
    const { root, batchRuns } = slowProject("", 1);
    const [a, m1, m2, m3] = changes(root, ["a", "m1", "m2", "m3"]);
    // reason: the width is read from the machine when the batch starts; 8 CPUs × 2 less a load of 15.5 leaves room for one (BR-2630)
    const calm = process.env["CANON_MACHINE"];
    process.env["CANON_MACHINE"] = "normal,15.5,8";
    let run: Awaited<ReturnType<typeof landTogether>>;
    try {
      run = await landTogether(root, [a!.worktree, m1!.worktree, m2!.worktree, m3!.worktree]);
      await run.done;
    } finally {
      process.env["CANON_MACHINE"] = calm;
    }
    expect(((await run.done) as { kind: string }[]).map((o) => o.kind)).toEqual(["landed", "landed", "landed", "landed"]);
    const runs = batchRuns();
    expect(runs.map((r) => r.subject)).toEqual(["a.txt", "m1.txt", "m2.txt", "m3.txt"]);
    for (let i = 1; i < runs.length; i++) expect(runs[i]!.start).toBeGreaterThanOrEqual(runs[i - 1]!.end);
    expect(new Set(runs.map((r) => r.pwd)).size).toBe(1); // only the batch worktree
    expect(mainLog(root).slice(-4).map((c) => c.subject)).toEqual(["a.txt", "m1.txt", "m2.txt", "m3.txt"]);
    expect(run.said[0]!).toContain("batch: verified 3 member(s) on the chain, up to 1 at once; 0 re-verified after a member ahead of them was refused");
  }, TIMED);

  test("BR-2173 BR-2099: a signal to the leader stops every member step running at once, and its heartbeat goes on while they run", async () => {
    const { root, pidsNow } = slowProject("lander_stale_minutes: 0.2\n", 60);
    const wts = changes(root, ["a", "m1", "m2", "m3"]).map((s) => s.worktree);
    const run = await landTogether(root, wts.map((w) => ({ spawn: w })));
    try {
      await until(() => pidsNow().length === 3);
      const beat = entryOf(root, wts[0]!)!.heartbeat;
      await Bun.sleep(5000); // beats every 4 s
      expect(entryOf(root, wts[0]!)!.heartbeat).not.toBe(beat);
      const pids = pidsNow();
      for (const [pid, group] of pids) expect([gone(pid), gone(-group)]).toEqual([false, false]); // all three still sleeping
      run.procs[0]!.kill("SIGTERM");
      expect(await run.procs[0]!.exited).toBe(143);
      for (const [pid, group] of pids) expect([gone(pid), gone(-group)]).toEqual([true, true]);
      expect(batchDirs(ws(root), entryOf(root, wts[0]!)!.id)).toEqual([]);
    } finally {
      for (const p of run.procs) p?.kill("SIGTERM");
      await run.done;
    }
  }, TIMED);

  test("BR-2049 BR-2172: the leader beats between the synchronous steps of stacking the members and creating the batch worktrees, so members in other processes never give it up", async () => {
    // reason: lander_stale_minutes 0.05 is 3 s; every checkout in a batch worktree takes 0.6 s, so stacking four members
    // (a checkout and a rebase each) and creating the chain worktree take well over 3 s of synchronous git work in the leader,
    // while one member's step stays well under it
    const root = project();
    writeFileSync(join(root, "canon/config.yaml"), readFileSync(join(root, "canon/config.yaml"), "utf8") + "land_batch_max: all\nlander_stale_minutes: 0.05\n");
    sh(root, "commit", "-qam", "config");
    const hooks = sh(root, "rev-parse", "--path-format=absolute", "--git-path", "hooks");
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, "post-checkout"), '#!/bin/sh\ncase "$PWD" in */batch/*) sleep 0.6;; esac\n', { mode: 0o755 });
    const [lead, ...members] = changes(root, ["lead", "m1", "m2", "m3", "m4"]);
    // reason: the members land in processes of their own, so they poll and judge the leader's heartbeat while its process is busy;
    // the entry they all queue behind beats until it is freed, since a process start can take longer than the 3 s stale time
    const other = ws(root, "agent:b");
    const blocker = enqueue(other.db, "/elsewhere", "C-99", "agent:b");
    const beating = setInterval(() => other.db.db.query("UPDATE queue SET heartbeat = ? WHERE id = ?").run(new Date().toISOString(), blocker), 100);
    try {
      const runs: Promise<unknown>[] = [land(ws(lead!.worktree), FAST, () => {})];
      await until(() => entryOf(root, lead!.worktree)?.state === "waiting");
      for (const m of members) {
        runs.push(spawnLand(m.worktree).exited);
        await until(() => entryOf(root, m.worktree)?.state === "waiting");
      }
      clearInterval(beating);
      finishEntry(other.db, blocker, "landed", "x");
      await Promise.all(runs);
    } finally {
      clearInterval(beating);
    }
    expect(events(root, "queue.abandon")).toEqual([]);
    expect(events(root, "batch.end").map((e) => e.landed)).toEqual([members.map((m) => entryOf(root, m.worktree)!.id)]);
    expect(mainLog(root).map((c) => c.subject)).toEqual(["lead.txt", "m1.txt", "m2.txt", "m3.txt", "m4.txt"]);
  }, TIMED);

  test("BR-2049 BR-2172: a single synchronous git step longer than the stale time does not make members give the leader up (#380)", async () => {
    // reason: lander_stale_minutes 0.05 is 3 s; one checkout in a batch worktree takes 4 s, so no beat between steps can cover it
    const root = project();
    writeFileSync(join(root, "canon/config.yaml"), readFileSync(join(root, "canon/config.yaml"), "utf8") + "land_batch_max: all\nlander_stale_minutes: 0.05\n");
    sh(root, "commit", "-qam", "config");
    const hooks = sh(root, "rev-parse", "--path-format=absolute", "--git-path", "hooks");
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, "post-checkout"), '#!/bin/sh\ncase "$PWD" in */batch/*) sleep 4;; esac\n', { mode: 0o755 });
    const [lead, ...members] = changes(root, ["lead", "m1", "m2"]);
    const other = ws(root, "agent:b");
    const blocker = enqueue(other.db, "/elsewhere", "C-99", "agent:b");
    const beating = setInterval(() => other.db.db.query("UPDATE queue SET heartbeat = ? WHERE id = ?").run(new Date().toISOString(), blocker), 100);
    try {
      const runs: Promise<unknown>[] = [land(ws(lead!.worktree), FAST, () => {})];
      await until(() => entryOf(root, lead!.worktree)?.state === "waiting");
      for (const m of members) {
        runs.push(spawnLand(m.worktree).exited);
        await until(() => entryOf(root, m.worktree)?.state === "waiting");
      }
      clearInterval(beating);
      finishEntry(other.db, blocker, "landed", "x");
      await Promise.all(runs);
    } finally {
      clearInterval(beating);
    }
    expect(events(root, "queue.abandon")).toEqual([]);
    expect(events(root, "batch.end").map((e) => e.landed)).toEqual([members.map((m) => entryOf(root, m.worktree)!.id)]);
    expect(mainLog(root).map((c) => c.subject)).toEqual(["lead.txt", "m1.txt", "m2.txt"]);
  }, TIMED);
});

describe("batch worktrees follow the project's worktree declaration", () => {
  test("BR-2702 BR-2172: with `worktree.sparse.exclude: [frames]` the batch, chain and member worktrees are sparse: frames/ is missing there, the rest is checked out", async () => {
    const root = project();
    const dir = join(root, "..", `${root.split("/").pop()}-sparse`);
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(root, "frames"), { recursive: true });
    writeFileSync(join(root, "frames/f1.png"), "frame\n");
    const log = join(dir, "log");
    writeFileSync(join(dir, "step.sh"), `echo "$PWD $(test -e frames && echo frames || echo no-frames) $(test -e app.txt && echo app || echo no-app) $(git status --porcelain | wc -l | tr -d ' ')" >> ${log}\n`);
    writeFileSync(join(root, "canon/config.yaml"), readFileSync(join(root, "canon/config.yaml"), "utf8") + `land_batch_max: all\nworktree:\n  sparse:\n    exclude: [frames]\nhooks:\n  before_land: sh ${join(dir, "step.sh")}\n`);
    sh(root, "add", "-A");
    sh(root, "commit", "-qm", "config");
    const [a, m1, m2] = changes(root, ["a", "m1", "m2"]);
    const run = await landTogether(root, [a!.worktree, m1!.worktree, m2!.worktree]);
    const out = (await run.done) as { kind: string }[];
    expect(out.map((o) => o.kind)).toEqual(["landed", "landed", "landed"]);
    const inBatch = readFileSync(log, "utf8").trim().split("\n").map((l) => l.split(" ")).filter((f) => f[0]!.includes("/batch/"));
    expect(new Set(inBatch.map((f) => f[0])).size).toBeGreaterThanOrEqual(2); // member worktrees of their own
    expect(inBatch.map((f) => f.slice(1))).toEqual(inBatch.map(() => ["no-frames", "app", "0"]));
    expect(existsSync(join(root, "frames/f1.png"))).toBe(true);
  }, TIMED);
});

describe("how many members a batch verifies at once (D-188)", () => {
  test("BR-2172: the room under the load gate's limit as the machine reads now, no more than the members; at least one", () => {
    const config = { heavyMaxLoadPerCpu: 2 };
    expect(batchWidth(config, 20, { load5: 0.5, cpus: 8 })).toBe(15); // 16 - 0.5
    expect(batchWidth(config, 3, { load5: 0.5, cpus: 8 })).toBe(3);
    expect(batchWidth(config, 5, { load5: 12.5, cpus: 8 })).toBe(3); // 16 - 12.5 leaves room for 3
    expect(batchWidth(config, 5, { load5: 15.5, cpus: 8 })).toBe(1);
    expect(batchWidth(config, 5, { load5: 20, cpus: 8 })).toBe(1); // over the limit: one at a time
    expect(batchWidth({ heavyMaxLoadPerCpu: 3 }, 50, { load5: 30, cpus: 18 })).toBe(24);
    expect(batchWidth(config, 5, undefined)).toBe(5); // an unmeasured load limits nothing (BR-2630)
  });
});
