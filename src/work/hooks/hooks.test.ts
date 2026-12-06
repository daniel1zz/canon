import { afterEach, describe, expect, test } from "bun:test";
import { noPort } from "./ports.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claims } from "../claims/claims.ts";
import { handoffs } from "../session/handoffs.ts";
import { start, stop } from "../session/session.ts";
import { land } from "../land/land.ts";
import { enqueue, finishEntry } from "../land/queue/queue.ts";
import { backgroundNotice, logFile, runHooksInBackground, settleBackgroundHooks, waitBackgroundHooks } from "./hooks.ts";
import { boundedLoop, FAST, project, quiet, sh, startNew, ws } from "../testkit.ts";

// reason: hooks started in the background outlive the call by design (BR-2137), so the test ends them: every root that
// waits for `go` gets one in afterEach (pass or fail); a SIGKILLed runner is covered by the loop's own bound (C-329, #119)
const waiting: string[] = [];
const waitForGo = (root: string) => {
  waiting.push(root);
  return root;
};
afterEach(() => {
  for (const root of waiting.splice(0)) {
    try {
      writeFileSync(join(root, "go"), "");
    } catch {
      // the root is gone
    }
  }
});
const WAIT_GO = boundedLoop('[ ! -e "$CANON_WORKTREE/go" ]');

function configured(hooks: string) {
  const root = waitForGo(project());
  writeFileSync(join(root, "canon/config.yaml"), `floor: test ! -e FAIL\ntests: []\nhooks:\n${hooks}`);
  sh(root, "commit", "-qam", "hooks");
  return root;
}

const hookRuns = (root: string) =>
  ws(root)
    .db.db.query<{ subject: string | null; detail: string }, []>("SELECT subject, detail FROM events WHERE kind = 'hook.run' ORDER BY id")
    .all()
    .map((e) => ({ subject: e.subject, ...(JSON.parse(e.detail) as { event: string; command: string; exit: number | null; background?: boolean }) }));

async function commitAndLand(root: string, title: string, file: string) {
  const s = startNew(root, title);
  writeFileSync(join(s.worktree, file), "x\n");
  sh(s.worktree, "add", file);
  sh(s.worktree, "commit", "-qm", file);
  return { s, out: await land(ws(s.worktree), FAST, quiet) };
}

describe("lifecycle hooks", () => {
  test("BR-2056: after_start runs in the new worktree with the change in its environment; its exit code changes nothing", () => {
    const root = configured(`  after_start:\n    - 'echo "$CANON_EVENT $CANON_CHANGE $CANON_BRANCH" > started.txt'\n    - exit 4\n    - echo 2 > second.txt\n`);
    const lines: string[] = [];
    const r = start(ws(root), { title: "Hooked" }, (l) => lines.push(l));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(readFileSync(join(r.value.worktree, "started.txt"), "utf8").trim()).toBe(`after_start ${r.value.change} ${r.value.branch}`);
    expect(lines.join("\n")).toContain("exited 4");
    expect(readFileSync(join(r.value.worktree, "second.txt"), "utf8").trim()).toBe("2"); // a failure does not stop the rest
    expect(claims(ws(root).db).map((c) => c.subject)).toEqual([r.value.change]);
  });

  test("BR-2057: a failing before_land refuses the landing on the tree that would become main; a passing one lets it land", async () => {
    const root = configured(`  before_land: 'test -e CHANGELOG.md && test "$CANON_HEAD" = "$(git rev-parse HEAD)"'\n`);
    const before = sh(root, "rev-parse", "main");
    const refused = await commitAndLand(root, "No changelog", "x.txt");
    expect(refused.out.kind === "refused" && refused.out.reason).toBe("hook");
    expect(sh(root, "rev-parse", "main")).toBe(before);
    const reasons = ws(root).db.db.query<{ detail: string }, []>("SELECT detail FROM events WHERE kind = 'land.refuse'").all().map((e) => JSON.parse(e.detail).reason);
    expect(reasons).toEqual(["hook"]);
    const ok = await commitAndLand(root, "With changelog", "CHANGELOG.md");
    expect(ok.out.kind).toBe("landed");
  });

  test("BR-2057 BR-2014: in the turn before_land runs before the floor, so a red floor still follows it; a canon check refusal means it never runs there", async () => {
    // the landing has no wording judgement step any more (BR-2239, D-141): canon check is the step before before_land that refuses here
    // reason: the run before the queue (BR-2652) is skipped by the hook itself, so the marker says only whether the turn ran it
    const root = configured(`  before_land: 'test "${"$"}CANON_HOOK_PREVIEW" = 1 || touch "${"$"}CANON_WORKTREE/../before-land-ran"'\n`);
    const s = startNew(root, "Red");
    writeFileSync(join(s.worktree, "FAIL"), "x");
    sh(s.worktree, "add", "FAIL");
    sh(s.worktree, "commit", "-qm", "red");
    const out = await land(ws(s.worktree), FAST, quiet);
    expect(out.kind === "refused" && out.reason).toBe("floor");
    expect(existsSync(join(s.worktree, "..", "before-land-ran"))).toBe(true);
    rmSync(join(s.worktree, "..", "before-land-ran"));

    const t = startNew(root, "Dangling");
    writeFileSync(join(t.worktree, "canon/changes/C-90-bad-ref.md"), "---\nid: C-90\ntitle: Bad ref\nowner_gate: \"none: t\"\nadvances: \"none: t\"\n---\n## 为什么\n\nSee D-99.\n\n## 要改什么\n\nX.\n\n## 任务\n\n- [ ] X\n");
    sh(t.worktree, "add", "-A");
    sh(t.worktree, "commit", "-qm", "dangling");
    const refused = await land(ws(t.worktree), FAST, quiet);
    expect(refused.kind === "refused" && refused.reason).toBe("check");
    expect(existsSync(join(t.worktree, "..", "before-land-ran"))).toBe(false);
  });

  test("BR-2198: of two landings, only the one that changes art/ runs the before_land entry with paths: [art/]; an entry without paths runs in both", async () => {
    const root = configured(`  before_land:\n    - {run: 'echo "$CANON_CHANGE" >> "$CANON_WORKTREE/../art-runs"', paths: [art/]}\n    - 'echo "$CANON_CHANGE" >> "$CANON_WORKTREE/../all-runs"'\n`);
    const lines: string[] = [];
    const say = (l: string) => lines.push(l);
    const art = startNew(root, "Art");
    mkdirSync(join(art.worktree, "art"));
    writeFileSync(join(art.worktree, "art/a.png"), "x\n");
    sh(art.worktree, "add", "-A");
    sh(art.worktree, "commit", "-qm", "art");
    expect((await land(ws(art.worktree), FAST, say)).kind).toBe("landed");
    const logic = startNew(root, "Logic");
    writeFileSync(join(logic.worktree, "logic.ts"), "x\n");
    sh(logic.worktree, "add", "-A");
    sh(logic.worktree, "commit", "-qm", "logic");
    expect((await land(ws(logic.worktree), FAST, say)).kind).toBe("landed");
    // before_land runs before the queue and again in the turn (BR-2652), so each landing that runs an entry writes it twice
    const runs = (f: string) => readFileSync(join(art.worktree, "..", f), "utf8").trim().split("\n");
    expect(runs("art-runs")).toEqual([art.change, art.change]);
    expect(runs("all-runs")).toEqual([art.change, art.change, logic.change, logic.change]);
    expect(lines.filter((l) => l.includes("skipped"))).toEqual([
      "hook before_land: skipped hooks.before_land entry 1: no changed path matches art/",
      "hook before_land: skipped hooks.before_land entry 1: no changed path matches art/",
    ]);
  });

  /** A project whose before_land has one reads: change command that writes the change id to a file outside every worktree; that file's lines. */
  function readsChange(extra = "") {
    const root = project();
    const runs = `${root}-lint-runs`;
    writeFileSync(join(root, "canon/config.yaml"), `floor: test ! -e FAIL\ntests: []\n${extra}hooks:\n  before_land:\n    - {run: 'echo "$CANON_CHANGE" >> ${runs}', reads: change}\n`);
    sh(root, "commit", "-qam", "hooks");
    const lines = () => (existsSync(runs) ? readFileSync(runs, "utf8").trim().split("\n") : []);
    const reused = () => ws(root).db.db.query<{ subject: string; detail: string }, []>("SELECT subject, detail FROM events WHERE kind = 'hook.reuse' ORDER BY id").all().map((e) => ({ subject: e.subject, preview: (JSON.parse(e.detail) as { preview?: boolean }).preview ?? false }));
    return { root, lines, reused };
  }
  const commitFile = (wt: string, file: string) => {
    writeFileSync(join(wt, file), `${file}\n`);
    sh(wt, "add", file);
    sh(wt, "commit", "-qm", file);
  };

  test("BR-2652 BR-2057: a reads: change before_land that passed before the queue is reused in the turn after the rebase onto a moved main; a commit added since runs it again", async () => {
    const { root, lines, reused } = readsChange();
    const a = startNew(root, "A");
    commitFile(a.worktree, "a.txt");
    commitFile(root, "main-moved.txt");
    const said: string[] = [];
    expect((await land(ws(a.worktree), FAST, (l) => said.push(l))).kind).toBe("landed");
    expect(lines()).toEqual([a.change]);
    expect(reused()).toEqual([{ subject: a.change, preview: false }]);
    expect(said.filter((l) => l.startsWith("hook before_land: reused "))).toHaveLength(1);
    // a second landing of the same change with one more commit: a new patch, so the command runs before the queue and is reused in the turn
    commitFile(a.worktree, "a2.txt");
    expect((await land(ws(a.worktree), FAST, quiet)).kind).toBe("landed");
    expect(lines()).toEqual([a.change, a.change]);
    expect(reused().map((r) => r.subject)).toEqual([a.change, a.change]);
  });

  test("BR-2652 BR-2172: in a batch, each member's reads: change before_land that passed before the queue on the same patch is reused, not run again", async () => {
    const { root, lines, reused } = readsChange("land_batch_max: 2\n");
    const a = startNew(root, "A");
    commitFile(a.worktree, "a.txt");
    const b = startNew(root, "B");
    commitFile(b.worktree, "b.txt");
    // both queue behind a silent entry, which then finishes, so A leads and takes B
    const other = ws(root, "agent:b");
    const blocker = enqueue(other.db, "/elsewhere", "C-99", "agent:b");
    const runs = [a.worktree, b.worktree].map((wt) => land(ws(wt), FAST, quiet));
    for (const wt of [a.worktree, b.worktree]) for (let n = 0; n < 400 && !other.db.db.query("SELECT 1 FROM queue WHERE worktree = ? AND state = 'waiting'").get(wt); n++) await Bun.sleep(10);
    finishEntry(other.db, blocker, "landed", "x");
    expect((await Promise.all(runs)).map((o) => o.kind)).toEqual(["landed", "landed"]);
    expect(ws(root).db.db.query<{ n: number }, []>("SELECT count(*) AS n FROM events WHERE kind = 'batch.start'").get()!.n).toBe(1);
    expect(lines().sort()).toEqual([a.change, b.change].sort());
    expect(reused().map((r) => r.subject).sort()).toEqual([a.change, b.change].sort());
  });

  test("BR-2198: a landing that changes no path of an after_land entry with paths starts none of its commands and says so; plain entries still run", async () => {
    const root = configured(`  after_land:\n    - {run: [touch art-a, touch art-b], paths: [art]}\n    - touch plain\n`);
    const s = startNew(root, "Logic");
    writeFileSync(join(s.worktree, "logic.ts"), "x\n");
    sh(s.worktree, "add", "-A");
    sh(s.worktree, "commit", "-qm", "logic");
    const lines: string[] = [];
    expect((await land(ws(s.worktree), FAST, (l) => lines.push(l))).kind).toBe("landed");
    expect(lines).toContain("hook after_land: skipped hooks.after_land entry 1: no changed path matches art");
    const batch = await waitBackgroundHooks(ws(root).db, "agent:a", s.change, 20_000, 50);
    expect(batch?.commands.map((c) => [c.command, c.exit])).toEqual([["touch plain", 0]]);
    expect(["art-a", "art-b", "plain"].map((f) => existsSync(join(root, f)))).toEqual([false, false, true]);
  });

  test("BR-2056: setup runs first and a failed setup skips after_start; restarting an existing worktree runs after_start again", () => {
    const failing = project();
    writeFileSync(join(failing, "canon/config.yaml"), `floor: "true"\ntests: []\nsetup: "false"\nhooks:\n  after_start: touch "$CANON_WORKTREE/../after-start-ran"\n`);
    sh(failing, "commit", "-qam", "failing setup");
    expect(start(ws(failing), { title: "Broken setup" }, quiet).ok).toBe(false);
    expect(hookRuns(failing)).toEqual([]);

    const root = project();
    writeFileSync(join(root, "canon/config.yaml"), `floor: "true"\ntests: []\nsetup: touch setup-ran\nhooks:\n  after_start: 'test -e setup-ran && echo "$CANON_CHANGE" >> starts.txt'\n`);
    mkdirSync(join(root, "canon/changes"), { recursive: true });
    writeFileSync(join(root, "canon/changes/C-1.md"), "---\nid: C-1\ntitle: Planned\nstatus: open\n---\n## 为什么\n\nPlanned.\n");
    sh(root, "add", "-A");
    sh(root, "commit", "-qm", "setup then after_start; a planned change");
    const first = start(ws(root), { change: "C-1" }, quiet);
    if (first.ok) stop(ws(first.value.worktree), "later", undefined, true, { reason: "partial" }); // a live claim refuses every start (BR-2011)
    const again = start(ws(root), { change: "C-1" }, quiet); // the worktree exists: no setup, after_start again
    expect(first.ok && again.ok && again.value.created).toBe(false);
    if (!first.ok) return;
    expect(readFileSync(join(first.value.worktree, "starts.txt"), "utf8").trim().split("\n")).toEqual(["C-1", "C-1"]);
    expect(hookRuns(root).map((r) => r.exit)).toEqual([0, 0]);
  });

  test("BR-2058: stop without a claim is not found and after_stop does not run", () => {
    const root = configured(`  after_stop: touch after-stop-ran\n`);
    expect(stop(ws(root), "x", undefined, false, { reason: "partial" }).ok).toBe(false);
    expect(existsSync(join(root, "after-stop-ran"))).toBe(false);
    expect(hookRuns(root)).toEqual([]);
  });

  test("BR-2058: after_stop runs after the handoff is recorded, with the next step; its exit code changes nothing", () => {
    const root = configured(`  after_stop:\n    - exit 9\n    - 'echo "$CANON_NEXT" > next.txt'\n`);
    const s = startNew(root, "Pausing");
    const r = stop(ws(s.worktree), "land it", undefined, false, { reason: "partial" });
    expect(r.ok).toBe(true);
    expect(readFileSync(join(s.worktree, "next.txt"), "utf8").trim()).toBe("land it");
    expect(handoffs(ws(root).db).map((h) => h.next)).toEqual(["land it"]);
  });

  test("BR-2059 BR-2030: every hook command is recorded; after_land commands run in the background with a null exit code", async () => {
    const root = configured(`  before_land: exit 0\n  after_land:\n    - 'echo one >> "${"$"}CANON_EVENT.log"'\n    - 'echo two >> "${"$"}CANON_EVENT.log"'\n`);
    const { s, out } = await commitAndLand(root, "Recorded", "x.txt");
    expect(out.kind).toBe("landed");
    const runs = hookRuns(root);
    expect(runs.map((r) => [r.subject, r.event, r.command, r.exit, r.background ?? false])).toEqual([
      [s.change, "before_land", "exit 0", 0, false], // before the queue (BR-2652)
      [s.change, "before_land", "exit 0", 0, false],
      [s.change, "after_land", 'echo one >> "$CANON_EVENT.log"', null, true],
      [s.change, "after_land", 'echo two >> "$CANON_EVENT.log"', null, true],
    ]);
    const log = join(root, "after_land.log");
    for (let i = 0; i < 50 && !(existsSync(log) && readFileSync(log, "utf8").includes("two")); i++) await Bun.sleep(100);
    expect(readFileSync(log, "utf8")).toBe("one\ntwo\n");
  });

  test("BR-2059: a failing hook is recorded with its exit code", async () => {
    const root = configured(`  before_land: exit 3\n`);
    await commitAndLand(root, "Failing", "x.txt");
    expect(hookRuns(root).map((r) => [r.event, r.exit])).toEqual([["before_land", 3]]);
  });
});

describe("background hook exit codes", () => {
  const MAIN = join(import.meta.dir, "..", "..", "invocation", "main.ts");
  const brief = (cwd: string) =>
    Bun.spawnSync(["bun", MAIN, "brief"], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CANON_ACTOR: "agent:test" } }).stdout.toString();
  const exits = (root: string) =>
    ws(root)
      .db.db.query<{ subject: string | null; detail: string }, []>("SELECT subject, detail FROM events WHERE kind = 'hook.exit' ORDER BY id")
      .all()
      .map((e) => ({ subject: e.subject, ...(JSON.parse(e.detail) as { event: string; command: string; exit: number; log: string; index: number }) }));
  const logOf = (root: string) => hookRuns(root).find((r) => r.background)! as unknown as { log: string };
  async function finished(log: string, n: number) {
    const count = () => (existsSync(log) ? (readFileSync(log, "utf8").match(/^\[hook \d+\/\d+ exited \d+\]$/gm) ?? []).length : 0);
    // reason: the background shell gets as long as the test does; 5 s here was the whole default test timeout (C-111).
    for (let i = 0; i < 500 && count() < n; i++) await Bun.sleep(50);
    expect(count()).toBe(n);
  }

  test("BR-2059: a background run records its log path and its place in the batch", async () => {
    const root = configured(`  after_land:\n    - exit 0\n    - exit 0\n`);
    await commitAndLand(root, "Logged", "x.txt");
    const runs = hookRuns(root) as unknown as { log: string; index: number }[];
    expect(runs.map((r) => r.index)).toEqual([1, 2]);
    expect(runs[0]!.log).toMatch(/after-land-\d+\.log$/);
    expect(runs[1]!.log).toBe(runs[0]!.log);
    const entry = Number(runs[0]!.log.match(/after-land-(\d+)\.log$/)![1]);
    expect((runs as unknown as { batch: number }[]).map((r) => r.batch)).toEqual([entry, entry]);
  });

  test("BR-2138: the latest batch is the latest landing's, even when an earlier landing recorded its batch after it", async () => {
    const root = project();
    const w = ws(root);
    const ctx = (change: string) => ({ db: w.db, actor: "agent:a", event: "after_land" as const, change, cwd: root, env: {}, port: noPort });
    // Landing 11 records its failing batch first; landing 10, descheduled after releasing its turn, records afterwards.
    const later = runHooksInBackground(ctx("C-11"), ["exit 1"], logFile(w.db, "after-land-11.log"), 11);
    const earlier = runHooksInBackground(ctx("C-10"), ["exit 0"], logFile(w.db, "after-land-10.log"), 10);
    await finished(later, 1);
    await finished(earlier, 1);
    expect(backgroundNotice(settleBackgroundHooks(w.db, "agent:test"))).toBe(`after_land after C-11 failed in the background: \`exit 1\` exited 1 (log: ${later})`);
    expect(exits(root).map((e) => [e.subject, e.exit])).toEqual([["C-11", 1]]);
  });

  test("BR-2137: brief records each finished background command once as hook.exit; an unfinished one is not recorded", async () => {
    const root = configured(`  after_land:\n    - exit 0\n    - exit 7\n    - '${WAIT_GO}'\n`);
    const { s } = await commitAndLand(root, "Exits", "x.txt");
    const { log } = logOf(root);
    await finished(log, 2);
    brief(root);
    expect(exits(root).map((e) => [e.subject, e.event, e.command, e.exit, e.index, e.log])).toEqual([
      [s.change, "after_land", "exit 0", 0, 1, log],
      [s.change, "after_land", "exit 7", 7, 2, log],
    ]);
    brief(root);
    expect(exits(root)).toHaveLength(2);
    writeFileSync(join(root, "go"), "");
    await finished(log, 3);
    settleBackgroundHooks(ws(root).db, "agent:test");
    expect(exits(root).map((e) => [e.index, e.exit])).toEqual([[1, 0], [2, 7], [3, 0]]);
  });

  test("BR-2138: brief names the failed command and the log when the latest landing's background commands failed, in a worktree too", async () => {
    const marker = `${mkdtempSync(join(tmpdir(), "canon-broken-"))}/broken`;
    const root = configured(`  after_land:\n    - exit 0\n    - 'test ! -e ${marker}'\n`);
    writeFileSync(marker, ""); // outside the repository, so main stays clean
    const first = await commitAndLand(root, "Broken build", "x.txt");
    const firstLog = logOf(root).log;
    await finished(firstLog, 2);
    const line = `after_land after ${first.s.change} failed in the background: \`test ! -e ${marker}\` exited 1 (log: ${firstLog})`;
    expect(brief(root)).toContain(line);
    const other = startNew(root, "Elsewhere");
    expect(brief(other.worktree)).toContain(line);

    rmSync(marker);
    const second = await commitAndLand(root, "Fixed build", "y.txt");
    const secondLog = (hookRuns(root) as unknown as { log: string; background?: boolean }[]).filter((r) => r.background).at(-1)!.log;
    expect(secondLog).not.toBe(firstLog);
    await finished(secondLog, 2);
    expect(second.out.kind).toBe("landed");
    expect(brief(root)).not.toContain("after_land");
  });

  test("BR-2138: nothing is said while the latest batch still runs; a missing log is said with its path", async () => {
    const root = configured(`  after_land: '${WAIT_GO}; exit 3'\n`);
    const { s } = await commitAndLand(root, "Slow", "x.txt");
    const { log } = logOf(root);
    expect(brief(root)).not.toContain("after_land");
    writeFileSync(join(root, "go"), "");
    await finished(log, 1);
    expect(brief(root)).toContain(`\`${WAIT_GO}; exit 3\` exited 3`);
    rmSync(log);
    expect(backgroundNotice(settleBackgroundHooks(ws(root).db, "agent:test"))).toBe(
      `after_land after ${s.change}: the log ${log} is missing, so whether the background commands succeeded is unknown`,
    );
  });

  test("BR-2138 BR-2137: a failed command is named while the next one still runs; a missing log records no hook.exit", async () => {
    const root = waitForGo(project());
    const w = ws(root);
    const ctx = { db: w.db, actor: "agent:a", event: "after_land" as const, change: "C-3", cwd: root, env: {}, port: noPort };
    const log = runHooksInBackground(ctx, ["exit 2", boundedLoop(`[ ! -e ${root}/go ]`)], logFile(w.db, "after-land-3.log"), 3);
    await finished(log, 1);
    expect(backgroundNotice(settleBackgroundHooks(w.db, "agent:test"))).toBe(`after_land after C-3 failed in the background: \`exit 2\` exited 2 (log: ${log})`);
    writeFileSync(join(root, "go"), "");
    await finished(log, 2);

    const gone = runHooksInBackground({ ...ctx, change: "C-4" }, ["exit 0"], logFile(w.db, "after-land-4.log"), 4);
    await finished(gone, 1);
    rmSync(gone);
    expect(settleBackgroundHooks(w.db, "agent:test")?.logFound).toBe(false);
    expect(exits(root).map((e) => e.log)).toEqual([log]);
  });

  test("BR-2138: with no background run recorded, there is nothing to say", () => {
    expect(backgroundNotice(settleBackgroundHooks(ws(project()).db, "agent:test"))).toBeUndefined();
  });
});
