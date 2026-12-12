import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { claims } from "../../claims/claims.ts";
import { enqueue, finishEntry, joinBatch, landBatched, refuseInBatch, unlockBatch } from "../queue/queue.ts";
import { land } from "../land.ts";
import { liveWatcher } from "../../watch/watch.ts";
import { reopenForGoneLander } from "./batch.ts";
import { formGroup, landGroups } from "./groups.ts";
import { rmSync } from "node:fs";
import { processOf } from "../../claims/liveness.ts";
import { readCorpus } from "../../../knowledge/documents/read.ts";
import { FAST, boundedLoop, project, quiet, sh, startNew, waitFor, ws, landingProcess } from "../../testkit.ts";

// reason: these tests wait out real time on purpose (sleeps, leases, stale times) or drive a spawned `canon work land`;
// under load that alone came within 0.4 s of the 5 s default (C-111), so they get room, not the rest of the file.
const TIMED = 30_000;
/** How long the slow-setup case may wait for each of its preconditions under load (#362). */
const SLOW_SETUP_MS = 150_000;
const CLI = join(import.meta.dir, "../../../invocation/main.ts");
const until = async (what: () => boolean, tries = 400) => {
  for (let i = 0; i < tries && !what(); i++) await Bun.sleep(25);
  expect(what()).toBe(true);
};
/** Everything a stream has said so far, read in the background. */
function collect(stream: ReadableStream<Uint8Array>): { text: string } {
  const seen = { text: "" };
  void (async () => {
    const dec = new TextDecoder();
    for await (const chunk of stream) seen.text += dec.decode(chunk, { stream: true });
  })();
  return seen;
}

describe("batched landings", () => {
  function batchProject(extra = "land_batch_max: 3\n") {
    const root = project();
    const dir = join(root, "..", `${root.split("/").pop()}-floor`);
    mkdirSync(dir, { recursive: true });
    const runs = join(dir, "runs");
    const sneak = join(dir, "sneak");
    const dirty = join(dir, "dirty");
    writeFileSync(join(dir, "floor.sh"), `echo run >> ${runs}\nif [ -f ${sneak} ]; then git -C "$(cat ${sneak})" commit -q --allow-empty -m sneaky; rm ${sneak}; fi\nif [ -f ${dirty} ]; then echo dirty >> "$(cat ${dirty})/app.txt"; rm ${dirty}; fi\ntest ! -e FAIL\n`);
    writeFileSync(join(root, "canon/config.yaml"), `floor: "sh ${join(dir, "floor.sh")}"\ntests: []\n${extra}`);
    sh(root, "commit", "-qam", "config");
    const floorRuns = () => (existsSync(runs) ? readFileSync(runs, "utf8").trim().split("\n").length : 0);
    return { root, floorRuns, sneak, dirty };
  }
  const commitFile = (wt: string, path: string, text: string) => {
    writeFileSync(join(wt, path), text);
    sh(wt, "add", path);
    sh(wt, "commit", "-qm", path);
  };
  /** Lands the worktrees together: all queue behind a silent entry, which then finishes, so the first leads. */
  async function landTogether(root: string, worktrees: readonly string[], opts = FAST, queued: () => void = () => {}) {
    const other = ws(root, "agent:b");
    const blocker = enqueue(other.db, "/elsewhere", "C-99", "agent:b");
    const said: string[][] = worktrees.map(() => []);
    const runs: Promise<Awaited<ReturnType<typeof land>>>[] = [];
    for (const [i, wt] of worktrees.entries()) {
      runs.push(land(ws(wt), opts, (m) => said[i]!.push(m)));
      for (let n = 0; n < 200 && !other.db.db.query("SELECT 1 FROM queue WHERE worktree = ? AND state = 'waiting'").get(wt); n++) await Bun.sleep(10);
    }
    queued();
    finishEntry(other.db, blocker, "landed", "x");
    return { out: await Promise.all(runs), said };
  }
  const evs = (root: string, kind: string) =>
    ws(root).db.db.query<{ subject: string | null; detail: string }, [string]>("SELECT subject, detail FROM events WHERE kind = ? ORDER BY id").all(kind).map((e): Record<string, unknown> => ({ subject: e.subject, ...(JSON.parse(e.detail) as Record<string, unknown>) }));
  const entryId = (root: string, wt: string) => ws(root).db.db.query<{ id: number }, [string]>("SELECT id FROM queue WHERE worktree = ? ORDER BY id DESC LIMIT 1").get(wt)!.id;
  const landOks = (root: string) =>
    ws(root).db.db.query<{ subject: string; detail: string }, []>("SELECT subject, detail FROM events WHERE kind = 'land.ok' ORDER BY id").all().map((r) => ({ ...(JSON.parse(r.detail) as Record<string, unknown>), subject: r.subject }) as Record<string, unknown>);

  for (const clash of [false, true]) {
    test(`BR-2218 BR-2172 BR-2645 BR-2678: with floor_timing after and no lanes, two queued changes in the one queue share cross tests run once on the tip; combination failure ${clash} admits only a verified prefix`, async () => {
      const { root } = batchProject("floor_timing: after\nfloor_quiet_minutes: 0\nland_batch_max: 2\n");
      const counter = join(dirname(root), basename(root) + "-cross-runs");
      writeFileSync(join(root, "canon/config.yaml"), [
        "floor: 'true'", "floor_timing: after", "floor_quiet_minutes: 0", "land_batch_max: 2", 'tests: ["shared.sh"]',
        'test_select_command: "sh select.sh"', 'test_command: "sh {file} {report}"', "review: none",
      ].join("\n") + "\n");
      writeFileSync(join(root, "select.sh"), "cat >/dev/null\nprintf 'shared.sh\\tshared dependency\\n'\n");
      writeFileSync(join(root, "shared.sh"), [
        `echo run >> "${counter}"`,
        `echo '<testsuites><testsuite name="s"><testcase name="works" classname="" /></testsuite></testsuites>' > "$1"`,
        clash ? "test ! -f a.txt || test ! -f b.txt" : "exit 0",
      ].join("\n") + "\n");
      sh(root, "add", ".");
      sh(root, "commit", "-qm", "configure shared cross tests");
      const a = startNew(root, "First change");
      const b = startNew(root, "Second change");
      commitFile(a.worktree, "a.txt", "a");
      commitFile(b.worktree, "b.txt", "b");
      commitFile(root, "base.txt", "advance main");
      const { out } = await landTogether(root, [a.worktree, b.worktree], { ...FAST, finish: true });
      expect(out.map((o) => o.kind === "refused" ? o.reason : o.kind)).toEqual(["landed", clash ? "check" : "landed"]);
      expect(readFileSync(counter, "utf8").trim().split("\n")).toHaveLength(clash ? 2 : 1);
      expect(existsSync(join(root, "a.txt"))).toBe(true);
      expect(existsSync(join(root, "b.txt"))).toBe(!clash);
      expect(landOks(root).every((e) => e.floor_deferred === true)).toBe(true);
      // reason: no lanes are configured, so this is the one queue's batch (BR-2678): one batch.start, no lane fields
      expect(evs(root, "batch.start").map((e) => e.subject)).toEqual([a.change]);
      expect(landOks(root).map((e) => [e.lanes, e.lane_runs])).toEqual(landOks(root).map(() => [undefined, undefined]));
      const head = sh(root, "rev-parse", "main");
      await until(() => evs(root, "floor.pass").some((event) => event.sha === head) && !liveWatcher(ws(root).db));
    }, TIMED);
  }

  test("BR-2645 BR-2173: a batch's failed cross run is bisected with only the files that failed on its top, then the prefix that lands runs its full cross tests once", async () => {
    const { root } = batchProject("");
    const dir = dirname(root);
    const runs = (name: string) => { const f = join(dir, `${basename(root)}-${name}`); return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").length : 0; };
    writeFileSync(join(root, "canon/config.yaml"), [
      "floor: 'true'", "floor_timing: after", "floor_quiet_minutes: 0", "land_batch_max: 3", 'tests: ["shared.sh", "other.sh"]',
      'test_select_command: "sh select.sh"', 'test_command: "sh {file} {report}"', "review: none",
    ].join("\n") + "\n");
    writeFileSync(join(root, "select.sh"), "cat >/dev/null\nprintf 'shared.sh\\tshared dependency\\nother.sh\\tshared dependency\\n'\n");
    const report = `echo '<testsuites><testsuite name="s"><testcase name="works" classname="" /></testsuite></testsuites>' > "$1"`;
    // reason: shared.sh fails only once the third change joins the first; other.sh always passes and counts its runs
    writeFileSync(join(root, "shared.sh"), [`echo run >> "${join(dir, `${basename(root)}-shared`)}"`, report, "test ! -f a.txt || test ! -f c.txt"].join("\n") + "\n");
    writeFileSync(join(root, "other.sh"), [`echo run >> "${join(dir, `${basename(root)}-other`)}"`, report].join("\n") + "\n");
    sh(root, "add", ".");
    sh(root, "commit", "-qm", "configure shared cross tests");
    const a = startNew(root, "First");
    const b = startNew(root, "Second");
    const c = startNew(root, "Third");
    commitFile(a.worktree, "a.txt", "a");
    commitFile(b.worktree, "b.txt", "b");
    commitFile(c.worktree, "c.txt", "c");
    commitFile(root, "base.txt", "advance main");
    const { out, said } = await landTogether(root, [a.worktree, b.worktree, c.worktree], { ...FAST, finish: true });
    expect(out.map((o) => (o.kind === "refused" ? o.reason : o.kind))).toEqual(["landed", "landed", "check"]);
    // the top (3 changes) fails; prefixes of 1 and 2 run shared.sh alone; the prefix of 2 that lands then runs both
    expect(runs("shared")).toBe(4);
    expect(runs("other")).toBe(2);
    expect(said[0]!.filter((l) => l.includes("only the ones that failed on the batch's top"))).toHaveLength(2);
    expect(evs(root, "batch.fail").map((e) => e.culprit)).toEqual([entryId(root, c.worktree)]);
    expect(existsSync(join(root, "b.txt")) && !existsSync(join(root, "c.txt"))).toBe(true);
    const head = sh(root, "rev-parse", "main");
    await until(() => evs(root, "floor.pass").some((event) => event.sha === head) && !liveWatcher(ws(root).db));
  }, TIMED);

  test("BR-2645 BR-2218: a config-changing member keeps its own turn and test command", async () => {
    const { root } = batchProject("floor_timing: after\nfloor_quiet_minutes: 0\nland_batch_max: 2\ntest_select_command: 'cat >/dev/null'\ntest_command: 'sh {file} {report}'\n");
    const a = startNew(root, "Regular");
    const b = startNew(root, "New test command");
    commitFile(a.worktree, "a.txt", "a");
    const path = "canon/config.yaml";
    const config = readFileSync(join(b.worktree, path), "utf8");
    commitFile(b.worktree, path, config.replace("test_command: 'sh {file} {report}'", "test_command: 'sh -e {file} {report}'"));
    const { out } = await landTogether(root, [a.worktree, b.worktree]);
    expect(out.map((o) => o.kind)).toEqual(["landed", "landed"]);
    expect(evs(root, "batch.start")).toHaveLength(0);
    const head = sh(root, "rev-parse", "main");
    await until(() => evs(root, "floor.pass").some((event) => event.sha === head) && !liveWatcher(ws(root).db));
  }, TIMED);

  test("BR-2172: landings waiting behind the leader are tested with it under one floor run, keep their own commits and land in order", async () => {
    const { root, floorRuns } = batchProject();
    const a = startNew(root, "A");
    commitFile(a.worktree, "a.txt", "a\n");
    const b = startNew(root, "B");
    commitFile(b.worktree, "b.txt", "b\n");
    const { out, said } = await landTogether(root, [a.worktree, b.worktree], { ...FAST, finish: true });
    expect(out.map((o) => o.kind === "landed" && o.finished)).toEqual([true, true]);
    expect(floorRuns()).toBe(1);
    for (const c of [a.change, b.change]) expect(sh(root, "show", `main:canon/changes/${c}-${c === a.change ? "a" : "b"}.md`)).toContain("status: done");
    expect(claims(ws(root).db).filter((c) => c.subject === a.change || c.subject === b.change)).toEqual([]);
    const main = sh(root, "rev-parse", "main");
    expect(out[1]!.kind === "landed" && out[1]!.sha).toBe(main);
    expect(out[0]!.kind === "landed" && sh(root, "merge-base", "--is-ancestor", out[0]!.sha, main)).toBe("");
    expect(sh(root, "log", "--format=%s", "main").split("\n").slice(0, 3)).toEqual([`canon: close ${b.change}`, "b.txt", `canon: open ${b.change} B`]);
    expect(sh(b.worktree, "rev-parse", "HEAD")).toBe(main); // the member's branch follows its landed commit
    expect(existsSync(join(b.worktree, "a.txt"))).toBe(true);
    expect(said[0]!.some((m) => m.startsWith(`batch: testing ${b.change} together with ${a.change}`))).toBe(true);
    const oks = landOks(root);
    expect(oks.map((o) => o.subject)).toEqual([a.change, b.change]);
    expect(oks[1]!["batched_by"]).toBeNumber();
    const { computeStats } = await import("../../stats/stats.ts");
    expect(computeStats(ws(root).db, {}, "2026-11-03").find((x) => x.check === "floor")!.runs).toBe(1);
  }, TIMED);

  test("BR-2173 BR-2377 BR-2378: a batch whose floor fails finds the change that makes it fail: the one before it lands, that one is refused for the floor", async () => {
    const { root, floorRuns } = batchProject();
    const a = startNew(root, "Good");
    commitFile(a.worktree, "a.txt", "a\n");
    const b = startNew(root, "Bad");
    commitFile(b.worktree, "FAIL", "x\n");
    const { out, said } = await landTogether(root, [a.worktree, b.worktree]);
    expect(out[0]!.kind).toBe("landed");
    expect(out[1]!.kind === "refused" && out[1]!.reason).toBe("floor");
    expect(out[1]!.kind === "refused" && out[1]!.message).toContain(`the floor failed once ${b.change} joined the batch of ${a.change}`);
    expect(floorRuns()).toBe(2); // the whole batch, then the leader alone
    expect(existsSync(join(root, "FAIL"))).toBe(false);
    expect(sh(root, "show", "main:a.txt")).toBe("a");
    expect(said[0]!.some((m) => m.startsWith(`batch: the floor fails once ${b.change} joins; it is refused`))).toBe(true);
    const fails = ws(root).db.db.query<{ detail: string }, []>("SELECT detail FROM events WHERE kind = 'batch.fail'").all().map((r) => JSON.parse(r.detail) as Record<string, unknown>);
    expect(fails.length).toBe(1);
    expect(fails[0]!["floors"]).toBe(2);
    const bid = entryId(root, b.worktree);
    expect(evs(root, "batch.drop")).toEqual([{ subject: b.change, entry: bid, leader: entryId(root, a.worktree), reason: "floor" }]);
    expect(evs(root, "batch.end")).toMatchObject([{ leader: "landed", landed: [], sent_back: [{ entry: bid, reason: "floor" }], floors: 2 }]);
  }, TIMED);

  test("BR-2173 BR-2378: with the failing change in the middle, the ones ahead of it land together, it is refused, and the one after it goes back to the queue and lands", async () => {
    const { root, floorRuns } = batchProject();
    const a = startNew(root, "A");
    commitFile(a.worktree, "a.txt", "a\n");
    const b = startNew(root, "Bad");
    commitFile(b.worktree, "FAIL", "x\n");
    const c = startNew(root, "C");
    commitFile(c.worktree, "c.txt", "c\n");
    const { out } = await landTogether(root, [a.worktree, b.worktree, c.worktree]);
    expect(out.map((o) => (o.kind === "refused" ? o.reason : o.kind))).toEqual(["landed", "floor", "landed"]);
    // the batch of 3, prefix 1 passes, prefix 2 fails; then C on its own turn
    expect(floorRuns()).toBe(4);
    expect(existsSync(join(root, "FAIL"))).toBe(false);
    expect(sh(root, "show", "main:c.txt")).toBe("c");
    const [bid, cid] = [entryId(root, b.worktree), entryId(root, c.worktree)];
    expect(evs(root, "batch.drop").map((d) => [d["entry"], d["reason"], d["culprit"]])).toEqual([[cid, "behind", bid], [bid, "floor", undefined]]);
    expect(evs(root, "batch.end")[0]).toMatchObject({ leader: "landed", landed: [], floors: 3 });
  }, TIMED);

  test("BR-2173 BR-2378: when the leader alone already fails the floor, the leader is refused for the floor and the member goes back to the queue and lands", async () => {
    const { root, floorRuns } = batchProject();
    const a = startNew(root, "Bad leader");
    // the leader's own steps (BR-2014) pass here; it is the floor of the leader alone that fails
    commitFile(a.worktree, "FAIL", "x\n");
    const b = startNew(root, "Good");
    commitFile(b.worktree, "b.txt", "b\n");
    const { out } = await landTogether(root, [a.worktree, b.worktree]);
    expect(out.map((o) => (o.kind === "refused" ? o.reason : o.kind))).toEqual(["floor", "landed"]);
    expect(floorRuns()).toBe(3); // the batch, the leader alone, then B
    expect(existsSync(join(root, "FAIL"))).toBe(false);
    expect(evs(root, "batch.drop").map((d) => [d["entry"], d["reason"]])).toEqual([[entryId(root, b.worktree), "leader-refused"]]);
    expect(evs(root, "batch.end")).toMatchObject([{ leader: "refused", reason: "floor", landed: [], floors: 2 }]);
  }, TIMED);

  test("BR-2014 BR-2173 BR-2378: a leader with a document finding refuses before forming a batch and the next entry lands", async () => {
    const { root } = batchProject();
    const a = startNew(root, "Dangling leader");
    const file = sh(a.worktree, "ls-files", "canon/changes").split("\n").find((f) => f.includes(a.change))!;
    writeFileSync(join(a.worktree, file), `${readFileSync(join(a.worktree, file), "utf8")}\nSee D-99.\n`);
    sh(a.worktree, "commit", "-qam", "dangling");
    const b = startNew(root, "B");
    commitFile(b.worktree, "b.txt", "b\n");
    const { out } = await landTogether(root, [a.worktree, b.worktree]);
    expect(out.map((o) => (o.kind === "refused" ? o.reason : o.kind))).toEqual(["check", "landed"]);
    expect(evs(root, "batch.drop")).toEqual([]);
    expect(evs(root, "batch.start")).toEqual([]);
  }, TIMED);

  test("BR-2173 BR-2378 BR-2377: a leader whose worktree changes during the batch is refused as moved-during-land, and the member is leader-refused, not main-not-moved", async () => {
    const { root, sneak } = batchProject();
    const a = startNew(root, "A");
    commitFile(a.worktree, "a.txt", "a\n");
    const b = startNew(root, "B");
    commitFile(b.worktree, "b.txt", "b\n");
    writeFileSync(sneak, a.worktree);
    const { out } = await landTogether(root, [a.worktree, b.worktree]);
    expect(out[0]!.kind === "refused" && out[0]!.reason).toBe("moved-during-land");
    expect(evs(root, "batch.drop").map((d) => [d["entry"], d["reason"]])).toEqual([[entryId(root, b.worktree), "leader-refused"]]);
    expect(evs(root, "batch.end")).toMatchObject([{ leader: "refused", reason: "moved-during-land", landed: [] }]);
  }, TIMED);

  test("BR-2172 BR-2378 BR-2377: when main cannot move because the primary checkout is dirty, the member is recorded as main-not-moved and the batch ends refused with that reason", async () => {
    const { root, dirty } = batchProject();
    const a = startNew(root, "A");
    commitFile(a.worktree, "a.txt", "a\n");
    const b = startNew(root, "B");
    commitFile(b.worktree, "b.txt", "b\n");
    writeFileSync(dirty, root); // the batch floor leaves the primary checkout dirty
    const { out } = await landTogether(root, [a.worktree, b.worktree]);
    expect(out[0]!.kind === "refused" && out[0]!.reason).toBe("main-dirty");
    expect(evs(root, "batch.drop").map((d) => [d["entry"], d["reason"]])).toEqual([[entryId(root, b.worktree), "main-not-moved"]]);
    expect(evs(root, "batch.end")).toMatchObject([{ leader: "refused", reason: "main-dirty", landed: [], sent_back: [{ entry: entryId(root, b.worktree), reason: "main-not-moved" }] }]);
  }, TIMED);

  const queueOrder = (root: string) => ws(root).db.db.query<{ subject: string }, []>("SELECT subject FROM events WHERE kind = 'land.ok' ORDER BY id").all().map((r) => r.subject);
  const batchMembers = (root: string) => evs(root, "batch.start").map((e) => [e.subject, (e["members"] as { change: string }[]).map((m) => m.change)]);
  /** Makes `wt` dirty while it waits in the queue, and clean again once `first` has landed, before its own turn. */
  function dirtyUntil(root: string, wt: string, first: string) {
    const junk = join(wt, "junk.txt");
    return () => {
      writeFileSync(junk, "x\n");
      void (async () => {
        for (let i = 0; i < 2400 && !queueOrder(root).includes(first); i++) await Bun.sleep(25);
        rmSync(junk, { force: true });
      })();
    };
  }

  test("BR-2695: land_batch_max agent, queue C-3, C-4, C-5 with C-3 and C-5 in one group: C-3 takes C-5 past C-4, C-4 lands alone, and landed members leave their group", async () => {
    const { root, floorRuns } = batchProject("land_batch_max: agent\n");
    const [a, b, c] = ["A", "B", "C"].map((n) => {
      const s = startNew(root, n);
      commitFile(s.worktree, `${n}.txt`, `${n}\n`);
      return s;
    });
    formGroup(ws(root).db, "agent:s1", [a!.change, c!.change]);
    const { out } = await landTogether(root, [a!.worktree, b!.worktree, c!.worktree]);
    expect(out.map((o) => o.kind)).toEqual(["landed", "landed", "landed"]);
    expect(batchMembers(root)).toEqual([[a!.change, [c!.change]]]);
    expect(floorRuns()).toBe(2);
    expect(queueOrder(root)).toEqual([a!.change, c!.change, b!.change]);
    expect(landOks(root).map((o) => [o.subject, typeof o["batched_by"]])).toEqual([[a!.change, "undefined"], [c!.change, "number"], [b!.change, "undefined"]]);
    expect(landGroups(ws(root).db)).toEqual([]);
  }, TIMED);

  test("BR-2695: as above with C-5's worktree not clean: C-3 lands alone and C-5 waits for its own turn", async () => {
    const { root, floorRuns } = batchProject("land_batch_max: agent\n");
    const [a, b, c] = ["A", "B", "C"].map((n) => {
      const s = startNew(root, n);
      commitFile(s.worktree, `${n}.txt`, `${n}\n`);
      return s;
    });
    formGroup(ws(root).db, "agent:s1", [a!.change, c!.change]);
    const { out } = await landTogether(root, [a!.worktree, b!.worktree, c!.worktree], FAST, dirtyUntil(root, c!.worktree, a!.change));
    expect(out.map((o) => o.kind)).toEqual(["landed", "landed", "landed"]);
    expect(evs(root, "batch.start")).toEqual([]);
    expect(floorRuns()).toBe(3);
    expect(queueOrder(root)).toEqual([a!.change, b!.change, c!.change]);
  }, TIMED);

  test("BR-2695: a group member that does not meet BR-2172's conditions is passed over and the next member is still taken", async () => {
    const { root, floorRuns } = batchProject("land_batch_max: agent\n");
    const [a, b, c, d] = ["A", "B", "C", "D"].map((n) => {
      const s = startNew(root, n);
      commitFile(s.worktree, `${n}.txt`, `${n}\n`);
      return s;
    });
    formGroup(ws(root).db, "agent:s1", [a!.change, c!.change, d!.change]);
    const { out } = await landTogether(root, [a!.worktree, b!.worktree, c!.worktree, d!.worktree], FAST, dirtyUntil(root, c!.worktree, a!.change));
    expect(out.map((o) => o.kind)).toEqual(["landed", "landed", "landed", "landed"]);
    expect(batchMembers(root)).toEqual([[a!.change, [d!.change]]]);
    expect(floorRuns()).toBe(3);
    expect(queueOrder(root)).toEqual([a!.change, d!.change, b!.change, c!.change]);
  }, TIMED);

  test("BR-2695: land_batch_max agent with no group ever set: each change lands on its own, as with land_batch_max 1", async () => {
    const { root, floorRuns } = batchProject("land_batch_max: agent\n");
    const [a, b] = ["A", "B"].map((n) => {
      const s = startNew(root, n);
      commitFile(s.worktree, `${n}.txt`, `${n}\n`);
      return s;
    });
    const { out } = await landTogether(root, [a!.worktree, b!.worktree]);
    expect(out.map((o) => o.kind)).toEqual(["landed", "landed"]);
    expect(evs(root, "batch.start")).toEqual([]);
    expect(floorRuns()).toBe(2);
  }, TIMED);

  test("BR-2172: land_batch_max all takes every landing waiting in the queue into one batch under one floor run", async () => {
    const { root, floorRuns } = batchProject("land_batch_max: all\n");
    const wts = ["A", "B", "C", "D", "E"].map((n) => {
      const s = startNew(root, n);
      commitFile(s.worktree, `${n}.txt`, `${n}\n`);
      return s.worktree;
    });
    const { out } = await landTogether(root, wts);
    expect(out.map((o) => o.kind)).toEqual(["landed", "landed", "landed", "landed", "landed"]);
    expect(floorRuns()).toBe(1);
  }, TIMED);

  test("BR-2172 BR-2014: a change landing on its own is judged by its own steps before the floor, as a batch member is: a canon check refusal runs no floor", async () => {
    const { root, floorRuns } = batchProject("land_batch_max: 1\n");
    const b = startNew(root, "Dangling");
    const file = sh(b.worktree, "ls-files", "canon/changes").split("\n").find((f) => f.includes(b.change))!;
    writeFileSync(join(b.worktree, file), `${readFileSync(join(b.worktree, file), "utf8")}\nSee D-99.\n`);
    sh(b.worktree, "commit", "-qam", "dangling");
    const out = await land(ws(b.worktree), FAST, quiet);
    expect(out.kind === "refused" && out.reason).toBe("check");
    expect(floorRuns()).toBe(0);
  }, TIMED);

  test("BR-2014 BR-2173 BR-2377: a member with a document finding refuses before queueing and the valid changes share one floor", async () => {
    const { root, floorRuns } = batchProject();
    const a = startNew(root, "A");
    commitFile(a.worktree, "a.txt", "a\n");
    const b = startNew(root, "Dangling");
    const file = sh(b.worktree, "ls-files", "canon/changes").split("\n").find((f) => f.includes(b.change))!;
    writeFileSync(join(b.worktree, file), `${readFileSync(join(b.worktree, file), "utf8")}\nSee D-99.\n`);
    sh(b.worktree, "commit", "-qam", "dangling");
    const c = startNew(root, "C");
    commitFile(c.worktree, "c.txt", "c\n");
    const { out } = await landTogether(root, [a.worktree, b.worktree, c.worktree]);
    expect(out.map((o) => (o.kind === "refused" ? o.reason : o.kind))).toEqual(["landed", "check", "landed"]);
    expect(evs(root, "queue.enter").some((e) => e.subject === b.change)).toBe(false);
    const oks = landOks(root);
    expect(oks.find((o) => o["subject"] === c.change)!["batched_by"]).toBeDefined();
    expect(floorRuns()).toBe(1); // A and C together; B's own landing is refused by canon check before its floor (BR-2014)
    expect(ws(root).db.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM events WHERE kind = 'batch.fail'").get()?.n).toBe(0);
    expect(ws(root).db.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM events WHERE kind = 'batch.drop'").get()?.n).toBe(0);
    expect(evs(root, "batch.drop")).toEqual([]);
    expect(evs(root, "batch.end")).toEqual([{ subject: a.change, entry: entryId(root, a.worktree), leader: "landed", landed: [entryId(root, c.worktree)], sent_back: [], floors: 1 }]);
  }, TIMED);

  test("BR-2173 BR-2106 BR-2378: a member whose worktree changes during the batch goes back to the queue; the leader is tested again without it and lands", async () => {
    const { root, floorRuns, sneak } = batchProject();
    const a = startNew(root, "A");
    commitFile(a.worktree, "a.txt", "a\n");
    const b = startNew(root, "B");
    commitFile(b.worktree, "b.txt", "b\n");
    writeFileSync(sneak, b.worktree);
    const { out } = await landTogether(root, [a.worktree, b.worktree]);
    expect(out.map((o) => o.kind)).toEqual(["landed", "landed"]);
    expect(floorRuns()).toBe(3);
    expect(sh(root, "log", "-1", "--format=%s", "main")).toBe("sneaky");
    expect(evs(root, "batch.drop").map((d) => [d["entry"], d["reason"]])).toEqual([[entryId(root, b.worktree), "changed"]]);
  }, TIMED);

  test("BR-2172 BR-2378: a member that does not rebase onto the batch is left out and lands on its own turn; land_batch_max 1 never batches", async () => {
    const { root, floorRuns } = batchProject();
    const a = startNew(root, "One");
    commitFile(a.worktree, "app.txt", "one\nTWO\nthree\n");
    const b = startNew(root, "Two");
    commitFile(b.worktree, "app.txt", "one\n2\nthree\n");
    const { out } = await landTogether(root, [a.worktree, b.worktree]);
    expect(out[0]!.kind).toBe("landed");
    expect(out[1]!.kind === "refused" && out[1]!.reason).toBe("conflict");
    expect(floorRuns()).toBe(1);
    expect(evs(root, "batch.drop").map((d) => [d["entry"], d["reason"]])).toEqual([[entryId(root, b.worktree), "rebase"]]);

    const single = batchProject("");
    const c = startNew(single.root, "C");
    commitFile(c.worktree, "c.txt", "c\n");
    const d = startNew(single.root, "D");
    commitFile(d.worktree, "d.txt", "d\n");
    const both = await landTogether(single.root, [c.worktree, d.worktree]);
    expect(both.out.map((o) => o.kind)).toEqual(["landed", "landed"]);
    expect(single.floorRuns()).toBe(2);
  }, TIMED);

  test("BR-2049 BR-2172: a slow setup in the batch worktree keeps the leader's heartbeat, so the batch lands (issue #60)", async () => {
    // reason: setup runs only in the batch worktree (its path has /batch/), so starting the changes stays fast.
    // the setup holds until the test has seen the leader beat for longer than the 1.2 s stale time, so it lasts as long as the test needs
    const hold = join(tmpdir(), `canon-setup-hold-${process.pid}-${Date.now()}`);
    writeFileSync(`${hold}.sh`, `touch ${hold}.started\n${boundedLoop(`[ ! -e ${hold}.release ]`)}\n`);
    const { root, floorRuns } = batchProject(`land_batch_max: 2\nlander_stale_minutes: 0.02\nsetup: "case $PWD in */batch/*) sh ${hold}.sh;; esac"\n`);
    const a = startNew(root, "A");
    commitFile(a.worktree, "a.txt", "a\n");
    const b = startNew(root, "B");
    commitFile(b.worktree, "b.txt", "b\n");
    const beat = () => Date.parse(ws(root).db.db.query<{ heartbeat: string }, [string]>("SELECT heartbeat FROM queue WHERE worktree = ? ORDER BY id DESC LIMIT 1").get(a.worktree)!.heartbeat);
    // reason: both waits are preconditions, not what the test measures; on a loaded machine reaching the setup alone took over 30 s (#362), so they may use the test's whole time
    const released = (async () => {
      await waitFor("the setup in the batch worktree to start", () => existsSync(`${hold}.started`), SLOW_SETUP_MS);
      const first = beat();
      await waitFor("a leader heartbeat more than the stale time after the first, while the setup still holds", () => beat() > first + 1200, SLOW_SETUP_MS);
      writeFileSync(`${hold}.release`, "");
    })();
    const { out } = await landTogether(root, [a.worktree, b.worktree]);
    await released;
    expect(out.map((o) => o.kind)).toEqual(["landed", "landed"]);
    expect(floorRuns()).toBe(1);
    expect(landOks(root)[1]!["batched_by"]).toBeNumber();
  }, 2 * SLOW_SETUP_MS);

  test("BR-2018 BR-2099: a locked member whose lander is gone gets its close commit taken back when main does not move; a live one keeps it", () => {
    const { root } = batchProject();
    const b = startNew(root, "Closed");
    const file = `canon/changes/${b.change}-closed.md`;
    writeFileSync(join(b.worktree, file), readFileSync(join(b.worktree, file), "utf8").replace("status: open", "status: done"));
    sh(b.worktree, "commit", "-qam", `canon: close ${b.change}`);
    const w = ws(b.worktree);
    const live = enqueue(w.db, b.worktree, b.change, "agent:a", processOf(process.pid)!);
    expect(reopenForGoneLander(w, { entry: live, subject: b.change, worktree: b.worktree }, quiet)).toBe(false);
    expect(sh(b.worktree, "log", "-1", "--format=%s")).toBe(`canon: close ${b.change}`);
    const gone = enqueue(w.db, b.worktree, b.change, "agent:a", { pid: 2 ** 22 + 12345, start: "never" });
    expect(reopenForGoneLander(w, { entry: gone, subject: b.change, worktree: b.worktree }, quiet)).toBe(true);
    expect(readFileSync(join(b.worktree, file), "utf8")).toContain("status: open");
  });

  test("BR-2099 BR-2018: a locked member signalled while main moves waits until the batch is settled; unlocked, it takes its own close commit back even though the leader saw it alive", async () => {
    const { root } = batchProject();
    const b = startNew(root, "Signalled");
    const head = sh(b.worktree, "rev-parse", "HEAD");
    const other = ws(root, "agent:b");
    const leader = enqueue(other.db, "/leader", "C-98", "agent:b", processOf(process.pid)!); // alive and beating
    other.db.db.query("UPDATE queue SET state = 'landing' WHERE id = ?").run(leader);
    const p = Bun.spawn(["bun", CLI, "work", "land", "--finish"], { cwd: b.worktree, stdout: "pipe", stderr: "pipe", env: { ...process.env, CANON_ACTOR: "agent:a", ...landingProcess() } });
    const out = collect(p.stdout);
    const entry = () => other.db.db.query<{ id: number; state: string; result: string | null }, [string]>("SELECT id, state, result FROM queue WHERE worktree = ? ORDER BY id DESC LIMIT 1").get(b.worktree);
    await until(() => entry()?.state === "waiting");
    expect(sh(b.worktree, "log", "-1", "--format=%s")).toBe(`canon: close ${b.change}`);
    // The leader took B into its batch and locked it in; now it moves main.
    other.db.db.query("UPDATE queue SET batch = ?, head = ?, state = 'landing' WHERE id = ?").run(leader, sh(b.worktree, "rev-parse", "HEAD"), entry()!.id);
    p.kill("SIGTERM");
    await until(() => out.text.includes("waiting for the batch"));
    // main was refused (e.g. main-dirty): the leader unlocks B and finds B's lander still alive, so it leaves B alone.
    unlockBatch(other.db, leader, [entry()!.id]);
    expect(reopenForGoneLander(other, { entry: entry()!.id, subject: b.change, worktree: b.worktree }, quiet)).toBe(false);
    expect(await p.exited).toBe(143);
    expect(entry()).toMatchObject({ state: "failed", result: "killed" });
    expect(sh(b.worktree, "rev-parse", "HEAD")).toBe(head);
    expect(readCorpus(b.worktree).corpus.docs.find((d) => d.id === b.change)).toMatchObject({ status: "open" });
  }, TIMED);

  test("BR-2099 BR-2018: a locked member signalled while main moves exits once it is recorded landed, keeping its close commit", async () => {
    const { root } = batchProject();
    const b = startNew(root, "Signalled landed");
    const other = ws(root, "agent:b");
    const leader = enqueue(other.db, "/leader", "C-98", "agent:b", processOf(process.pid)!);
    other.db.db.query("UPDATE queue SET state = 'landing' WHERE id = ?").run(leader);
    const p = Bun.spawn(["bun", CLI, "work", "land", "--finish"], { cwd: b.worktree, stdout: "pipe", stderr: "pipe", env: { ...process.env, CANON_ACTOR: "agent:a", ...landingProcess() } });
    const out = collect(p.stdout);
    const entry = () => other.db.db.query<{ id: number; state: string; result: string | null }, [string]>("SELECT id, state, result FROM queue WHERE worktree = ? ORDER BY id DESC LIMIT 1").get(b.worktree);
    await until(() => entry()?.state === "waiting");
    const closed = sh(b.worktree, "rev-parse", "HEAD");
    other.db.db.query("UPDATE queue SET batch = ?, head = ?, state = 'landing' WHERE id = ?").run(leader, closed, entry()!.id);
    p.kill("SIGTERM");
    await until(() => out.text.includes("waiting for the batch"));
    expect(landBatched(other.db, entry()!.id, closed)).toBe(true); // main moved with B on it
    expect(await p.exited).toBe(143);
    expect(entry()!.state).toBe("landed");
    expect(sh(b.worktree, "log", "-1", "--format=%s")).toBe(`canon: close ${b.change}`);
  }, TIMED);

  test("BR-2173 BR-2018: a member the leader refused in its batch takes its close commit back even when a signal comes before it reads the refusal", async () => {
    const { root } = batchProject();
    const b = startNew(root, "Refused then signalled");
    const head = sh(b.worktree, "rev-parse", "HEAD");
    const other = ws(root, "agent:b");
    const leader = enqueue(other.db, "/leader", "C-98", "agent:b", processOf(process.pid)!);
    other.db.db.query("UPDATE queue SET state = 'landing' WHERE id = ?").run(leader);
    const p = Bun.spawn(["bun", CLI, "work", "land", "--finish"], { cwd: b.worktree, stdout: "pipe", stderr: "pipe", env: { ...process.env, CANON_ACTOR: "agent:a", ...landingProcess() } });
    const entry = () => other.db.db.query<{ id: number; state: string }, [string]>("SELECT id, state FROM queue WHERE worktree = ? ORDER BY id DESC LIMIT 1").get(b.worktree);
    await until(() => entry()?.state === "waiting");
    expect(sh(b.worktree, "log", "-1", "--format=%s")).toBe(`canon: close ${b.change}`);
    expect(joinBatch(other.db, leader, entry()!.id, sh(b.worktree, "rev-parse", "HEAD"))).toBe(true);
    expect(refuseInBatch(other.db, leader, entry()!.id, "the floor failed once it joined")).toBe(true);
    // reason: the lander polls at most every 2 s; the signal comes right after the refusal, before it polls again
    p.kill("SIGTERM");
    expect(await p.exited).toBe(143);
    expect(sh(b.worktree, "rev-parse", "HEAD")).toBe(head);
    expect(readCorpus(b.worktree).corpus.docs.find((d) => d.id === b.change)).toMatchObject({ status: "open" });
  }, TIMED);

  test("BR-2173: a member whose commits a dead leader already put on main lands again with nothing new", async () => {
    const root = project();
    const b = startNew(root, "Already there");
    commitFile(b.worktree, "b.txt", "b\n");
    sh(root, "cherry-pick", `${sh(b.worktree, "rev-parse", "HEAD")}~1`, `${sh(b.worktree, "rev-parse", "HEAD")}`);
    const before = sh(root, "rev-parse", "main");
    const out = await land(ws(b.worktree), FAST, quiet);
    expect(out.kind === "landed" && out.sha).toBe(before);
    expect(sh(root, "rev-parse", "main")).toBe(before);
  }, TIMED);
});
