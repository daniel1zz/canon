import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { land } from "./land.ts";
import { batchCandidates, enter, enterGate, finishEntry, laneView, tryTurn } from "./queue/queue.ts";
import { lanesLine } from "../reminders/agenda.ts";
import { selfProcess } from "../claims/liveness.ts";
import { FAST, processReaper, project, sh, startNew, ws } from "../testkit.ts";
import { recordFailure, redMain } from "../watch/redmain.ts";
import { pausedLanes, pausedLine } from "./red-main-pause.ts";

// reason: these landings drive real `canon work land` processes and wait on lane commands held open by the test
setDefaultTimeout(90_000);

const CLI = join(import.meta.dir, "../../invocation/main.ts");

// reason: an after-mode landing starts `canon floor watch` (BR-2219), which waits far off thresholds; each test's
// watcher is killed after it, as watch.test.ts does, so none outlives its test
const reaper = processReaper();
const roots: string[] = [];
const leadsItsGroup = (pid: number) => pid > 1 && pid !== process.pid && Bun.spawnSync(["ps", "-o", "pgid=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" }).stdout.toString().trim() === String(pid);
afterEach(() => {
  for (const root of roots.splice(0)) {
    try {
      for (const w of ws(root).db.db.query<{ pid: number }, []>("SELECT pid FROM watcher").all()) if (leadsItsGroup(w.pid)) reaper.group(w.pid);
    } catch {
      // the repository is gone
    }
  }
  reaper.killAll();
});

// reason: an after-mode landing asks the canon on PATH for its config schema (BR-2224); a stub that accepts any config goes first
const FAKE_BIN = mkdtempSync(join(tmpdir(), "canon-fake-bin-"));
const realPath = process.env["PATH"];
beforeAll(() => {
  writeFileSync(join(FAKE_BIN, "canon"), "#!/bin/sh\necho '{}'\n");
  chmodSync(join(FAKE_BIN, "canon"), 0o755);
  process.env["PATH"] = `${FAKE_BIN}:${realPath}`;
});
afterAll(() => {
  process.env["PATH"] = realPath;
});

/**
 * The lane command of these tests: logs its start and end to `<sync>/log`, writes a JUnit report naming its lane's test
 * file, holds while `<sync>/hold-<lane>` exists until the test writes `<sync>/go-<lane>`, and fails (the test failing in
 * its report) when the tree has `game/fail-lane` or `game/flaky-lane`; with `game/lane-breaks` it exits 1 with no failing
 * test in its report, so only the lane's run fails, never a test file run alone.
 */
const LANE_SH = [
  'lane="$1"; report="$2"; sync="$3"',
  'echo "start $lane" >> "$sync/log"',
  'touch "$sync/started-$lane"',
  'if [ -e "$sync/hold-$lane" ]; then rm -f "$sync/hold-$lane"; i=0; while [ ! -e "$sync/go-$lane" ] && [ $i -lt 1200 ]; do sleep 0.05; i=$((i+1)); done; rm -f "$sync/go-$lane"; fi',
  'case "$lane" in game) file=game/tests/a_test.gd;; *) file=tools/tests/x_test.py;; esac',
  'fail=""; if [ "$lane" = game ] && { [ -e game/fail-lane ] || [ -e game/flaky-lane ]; }; then fail=1; fi',
  'if [ -n "$fail" ]; then tc="<testcase classname=\\"c\\" name=\\"t\\" file=\\"$file\\"><failure message=\\"x\\"/></testcase>"; else tc="<testcase classname=\\"c\\" name=\\"t\\" file=\\"$file\\"/>"; fi',
  'printf "<testsuites><testsuite name=\\"s\\">%s</testsuite></testsuites>" "$tc" > "$report"',
  'echo "end $lane" >> "$sync/log"',
  'if [ "$lane" = game ] && [ -e game/lane-breaks ]; then exit 1; fi',
  '[ -z "$fail" ]',
  "",
].join("\n");
/** test_command: a file fails alone only when the tree has game/fail-lane, so game/flaky-lane fails only in the lane's run. */
const UNIT_SH = [
  'if [ -e game/fail-lane ]; then tc="<testcase classname=\\"c\\" name=\\"t\\" file=\\"$1\\"><failure message=\\"x\\"/></testcase>"; else tc="<testcase classname=\\"c\\" name=\\"t\\" file=\\"$1\\"/>"; fi',
  'printf "<testsuites><testsuite name=\\"s\\">%s</testsuite></testsuites>" "$tc" > "$2"',
  "test ! -e game/fail-lane",
  "",
].join("\n");
/** test_select_command: game/tests/a_test.gd for a path under game/, tools/tests/x_test.py for one under tools/. */
const SELECT = [
  "paths=$(cat)",
  'case "$paths" in *game/*) printf "game/tests/a_test.gd\\tgame\\n";; esac',
  'case "$paths" in *tools/*) printf "tools/tests/x_test.py\\ttools\\n";; esac',
  "exit 0",
  "",
].join("\n");

/**
 * A project with lanes game and tools whose commands are lane.sh, a before_land hook logging its stage, and a sync
 * directory; `extra` adds config lines (e.g. `land_batch_max: 4`).
 */
function laned(extra: readonly string[] = []): { root: string; sync: string } {
  const root = project();
  roots.push(root);
  const sync = mkdtempSync(join(tmpdir(), "canon-lane-sync-"));
  for (const d of ["game/tests", "tools/tests"]) mkdirSync(join(root, d), { recursive: true });
  writeFileSync(join(root, "game/tests/a_test.gd"), "# a\n");
  writeFileSync(join(root, "tools/tests/x_test.py"), "# x\n");
  writeFileSync(join(root, "select.sh"), SELECT);
  writeFileSync(join(root, "lane.sh"), LANE_SH);
  writeFileSync(join(root, "unit.sh"), UNIT_SH);
  writeFileSync(join(root, "canon/config.yaml"), [
    "floor: test ! -e FAIL",
    "review: none",
    'tests: ["game/tests/*_test.gd", "tools/tests/*_test.py"]',
    'test_command: "sh unit.sh {file} {report}"',
    'test_select_command: "sh select.sh"',
    // reason: the background floor thresholds are far off, so no landing here starts `canon floor watch`
    "floor_timing: after",
    "floor_quiet_minutes: 600",
    "floor_max_untested: 100",
    "floor_max_age_minutes: 600",
    "hooks:",
    `  before_land: "echo \\"$CANON_HOOK_STAGE $CANON_LANE_BASE\\" >> ${sync}/hooks"`,
    ...extra,
    'lane_shared_paths: ["docs/"]',
    "lanes:",
    "  - name: game",
    '    paths: ["game/"]',
    `    command: "sh lane.sh game {report} ${sync}"`,
    "  - name: tools",
    '    paths: ["tools/"]',
    `    command: "sh lane.sh tools {report} ${sync}"`,
    "",
  ].join("\n"));
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "lanes config");
  return { root, sync };
}

const commitFile = (wt: string, path: string, text: string) => {
  mkdirSync(join(wt, path, ".."), { recursive: true });
  writeFileSync(join(wt, path), text);
  sh(wt, "add", path);
  sh(wt, "commit", "-qm", path);
};
const events = (cwd: string, kind: string) =>
  ws(cwd).db.db.query<{ subject: string | null; detail: string }, [string]>("SELECT subject, detail FROM events WHERE kind = ? ORDER BY id").all(kind).map((r): Record<string, unknown> => ({ subject: r.subject, ...(JSON.parse(r.detail) as Record<string, unknown>) }));
const until = async (what: () => boolean, ms = 40_000) => {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await Bun.sleep(50);
  }
};
const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);

/** A change started in `root` that commits `files`. */
function change(root: string, title: string, files: Record<string, string>) {
  const s = startNew(root, title);
  for (const [p, t] of Object.entries(files)) commitFile(s.worktree, p, t);
  return s;
}

/** `canon work land` as a real process in `cwd`. */
function landProcess(cwd: string) {
  const p = Bun.spawn(["bun", CLI, "work", "land"], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, CANON_ACTOR: "agent:a" } });
  return Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]).then(([out, err, code]) => ({ out, err, code }));
}

/** Lands in this process, collecting what it says. */
async function landHere(wt: string) {
  const said: string[] = [];
  const out = await land(ws(wt), FAST, (l) => said.push(l));
  return { out, said };
}

describe("lanes start side by side (BR-2674)", () => {
  function queueDb() {
    const root = project();
    const db = ws(root).db;
    const me = selfProcess() ?? undefined;
    const add = (lanes: string[] | undefined) => enter(db, `/wt/${Math.random()}`, null, "agent:a", me, false, lanes).id;
    return { db, add };
  }

  test("BR-2674: an entry in another lane starts while one in game is under way; one in game waits, counted in lane game", () => {
    const { db, add } = queueDb();
    const c1 = add(["game"]);
    const c2 = add(["tools"]);
    const c3 = add(["game"]);
    expect(tryTurn(db, c1).mine).toBe(true);
    expect(tryTurn(db, c2).mine).toBe(true);
    const t3 = tryTurn(db, c3);
    expect(t3.mine).toBe(false);
    expect(t3.aheadIn).toEqual([{ lane: "game", ahead: 1 }]);
  });

  test("BR-2674: an entry of two lanes waits for both at once, and holds back a later entry in either; none is held by halves", () => {
    const { db, add } = queueDb();
    const c1 = add(["game"]);
    const c4 = add(["game", "tools"]);
    const c5 = add(["tools"]);
    expect(tryTurn(db, c1).mine).toBe(true);
    const t4 = tryTurn(db, c4);
    expect(t4.mine).toBe(false);
    expect(t4.aheadIn).toEqual([{ lane: "game", ahead: 1 }, { lane: "tools", ahead: 0 }]);
    // reason: c4 holds no lane while it waits, but it is ahead in order in tools, so c5 waits too (no partial hold, no overtaking)
    const t5 = tryTurn(db, c5);
    expect(t5.mine).toBe(false);
    expect(t5.aheadIn).toEqual([{ lane: "tools", ahead: 1 }]);
    finishEntry(db, c1, "landed", "x");
    expect(tryTurn(db, c4).mine).toBe(true);
    expect(tryTurn(db, c5).mine).toBe(false);
  });

  test("BR-2674 BR-2020: an entry occupying no lane starts at once; an entry queued without lanes still lands one at a time", () => {
    const { db, add } = queueDb();
    const c1 = add(["game"]);
    expect(tryTurn(db, c1).mine).toBe(true);
    const none = add([]);
    expect(tryTurn(db, none).mine).toBe(true);
    const old = add(undefined);
    expect(tryTurn(db, old).mine).toBe(false);
  });

  test("BR-2674: the agenda shows the queue lane by lane, each lane's landing with its time, how many wait, and the gate", () => {
    const root = project();
    const db = ws(root).db;
    const me = selfProcess() ?? undefined;
    const c1 = enter(db, "/wt/1", "C-1", "agent:a", me, false, ["game"]).id;
    const c2 = enter(db, "/wt/2", "C-2", "agent:a", me, false, ["tools"]).id;
    enter(db, "/wt/3", "C-3", "agent:a", me, false, ["game"]);
    tryTurn(db, c1);
    tryTurn(db, c2);
    enterGate(db, c2);
    const view = laneView(db, ["game", "tools"]);
    const line = lanesLine(view, Date.now());
    expect(line).toMatch(/^landing lanes: game: C-1 \d+m, 1 waiting; tools: C-2 \d+m; gate: C-2$/);
    finishEntry(db, c2, "landed", "x");
    expect(lanesLine(laneView(db, ["game", "tools"]), Date.now())).toMatch(/^landing lanes: game: C-1 \d+m, 1 waiting; tools: none$/);
  });

  test("BR-2674 BR-2675 BR-2676 BR-2014: two real landings in game and tools overlap; the later in the gate runs canon check and before_land again and both land", async () => {
    const { root, sync } = laned();
    const a = change(root, "Game", { "game/a.gd": "a\n" });
    const b = change(root, "Tools", { "tools/b.py": "b\n" });
    writeFileSync(join(sync, "hold-game"), "");
    const first = landProcess(a.worktree);
    await until(() => existsSync(join(sync, "started-game")));
    // reason: game's lane command is held open; tools landing all the way to main meanwhile proves the lanes overlap
    const second = await landProcess(b.worktree);
    expect(second.code).toBe(0);
    expect(second.err + second.out).toContain("canon: lane tools: running sh lane.sh tools {report}");
    expect(lines(join(sync, "log"))).toEqual(["start game", "start tools", "end tools"]);
    writeFileSync(join(sync, "go-game"), "");
    const done = await first;
    expect(done.code).toBe(0);
    expect(done.err + done.out).toContain("without touching lane(s) game; running canon check and before_land again on the rebased tree");
    const gate = events(root, "gate.ok");
    expect(gate.map((g) => g.subject)).toEqual([b.change, a.change]);
    expect(gate[0]).toMatchObject({ rechecked: false, lanes: ["tools"] });
    expect(gate[1]).toMatchObject({ rechecked: true, lanes: ["game"] });
    const ok = events(root, "land.ok");
    expect(ok.find((e) => e.subject === a.change)).toMatchObject({ lanes: ["game"], lane_base: gate[1]!["lane_base"] });
    // reason: main moved by b's landing between a's lane test base and its gate, so a's land.ok base is b's commit
    expect(ok.find((e) => e.subject === a.change)!["base"]).toBe(ok.find((e) => e.subject === b.change)!["sha"]);
    // reason: the hook ran in each segment (no stage) and once more in a's gate, with the lane test base
    expect(lines(join(sync, "hooks")).filter((l) => l.startsWith("gate "))).toEqual([`gate ${gate[1]!["lane_base"]}`]);
    expect(sh(root, "log", "--format=%s", "-3", "main")).toContain("tools/b.py");
  });

  test("BR-2674: queued in tools only, a landing whose rebased tree also occupies game gives up tools, waits for both and lands in both", async () => {
    const { root } = laned();
    // reason: the branch's test_select_command picks a game test for tools paths only once main has select.sh say so
    const s = change(root, "Grows", { "tools/c.py": "c\n" });
    const db = ws(root).db;
    const holder = enter(db, "/wt/holder", null, "agent:x", selfProcess() ?? undefined, false, ["tools"]).id;
    expect(tryTurn(db, holder).mine).toBe(true);
    const landing = landHere(s.worktree);
    await until(() => events(root, "queue.enter").some((e) => e.subject === s.change));
    writeFileSync(join(root, "select.sh"), readFileSync(join(root, "select.sh"), "utf8").replace('*tools/*) printf "tools/tests/x_test.py\\ttools\\n";;', '*tools/*) printf "tools/tests/x_test.py\\ttools\\ngame/tests/a_test.gd\\tgame\\n";;'));
    sh(root, "commit", "-qam", "tools picks game");
    finishEntry(db, holder, "landed", "x");
    const r = await landing;
    expect(r.out.kind).toBe("landed");
    expect(r.said.some((l) => l.startsWith("canon: lanes grew on the rebased tree: game (picked game/tests/a_test.gd), tools (tools/c.py)"))).toBe(true);
    expect(r.said.some((l) => l.startsWith("canon: lane game: running sh lane.sh game"))).toBe(true);
    expect(events(root, "land.ok").at(-1)).toMatchObject({ lanes: ["game", "tools"] });
  });
});

describe("the lane's tests (BR-2675)", () => {
  test("BR-2675: a lane command failing refuses with check, naming the lane, the failing file and the log, and the lane goes to the next entry", async () => {
    const { root } = laned();
    // This case exercises the lane command and its retry. If the selector picks the same test first,
    // BR-2381 correctly refuses before the lane command gets a turn.
    writeFileSync(join(root, "select.sh"), 'grep -vxF game/fail-lane | (\n' + SELECT + ')\n');
    sh(root, "commit", "-qam", "isolate the lane command failure");
    const s = change(root, "Fails", { "game/fail-lane": "x\n" });
    const r = await landHere(s.worktree);
    expect(r.out.kind).toBe("refused");
    if (r.out.kind !== "refused") return;
    expect(r.out.reason).toBe("check");
    expect(r.out.message).toContain("lane game:");
    expect(r.out.message).toContain("failing test file(s): game/tests/a_test.gd");
    expect(r.out.message).toContain("land-");
    expect(r.out.message).toContain("canon work test game/tests/a_test.gd");
    expect(events(root, "lane.test").at(-1)).toMatchObject({ lane: "game", exit: 1 });
    expect(events(root, "gate.enter")).toEqual([]);
    const next = change(root, "Next", { "game/n.gd": "n\n" });
    expect((await landHere(next.worktree)).out.kind).toBe("landed");
  });

  test("BR-2675 BR-2303 BR-2534: a test file failing in the lane's run but passing alone does not refuse; it is recorded as flaky", async () => {
    const { root } = laned();
    const s = change(root, "Flaky", { "game/flaky-lane": "x\n" });
    const r = await landHere(s.worktree);
    expect(r.out.kind).toBe("landed");
    expect(r.said.some((l) => l.includes("lane game: passed once its failing test file(s) passed alone; they are flaky: game/tests/a_test.gd"))).toBe(true);
    expect(events(root, "floor.flaky").at(-1)).toMatchObject({ files: ["game/tests/a_test.gd"], lane: "game" });
    expect(events(root, "lane.test").at(-1)).toMatchObject({ lane: "game", exit: 0, flaky: ["game/tests/a_test.gd"] });
  });

  test("BR-2675: an entry occupying no lane runs no lane command and moves main straight from the gate", async () => {
    const { root, sync } = laned();
    const s = change(root, "Shared only", { "docs/guide.md": "# guide\n" });
    const r = await landHere(s.worktree);
    expect(r.out.kind === "refused" ? r.out.message : r.out.kind).toBe("landed");
    expect(lines(join(sync, "log"))).toEqual([]);
    expect(events(root, "gate.ok").at(-1)).toMatchObject({ lanes: [], rechecked: false });
  });
});

describe("the gate (BR-2676)", () => {
  test("BR-2676: main gaining a change in the landing's lane since its test base makes the result stale; the segment is redone on the new main", async () => {
    const { root, sync } = laned();
    const s = change(root, "Stale", { "game/a.gd": "a\n" });
    writeFileSync(join(sync, "hold-game"), "");
    const landing = landHere(s.worktree);
    await until(() => existsSync(join(sync, "started-game")));
    // reason: written to main without a landing, the only way main gains a game change while this landing holds game
    const base = sh(root, "rev-parse", "main");
    commitFile(root, "game/z.gd", "z\n");
    const redone = sh(root, "rev-parse", "main");
    writeFileSync(join(sync, "go-game"), "");
    const r = await landing;
    expect(r.out.kind).toBe("landed");
    expect(r.said).toContain(`canon: lane result stale: main changed game/z.gd in lane game since ${base.slice(0, 9)}`);
    expect(events(root, "gate.stale")).toMatchObject([{ subject: s.change, lane: "game", path: "game/z.gd", lane_base: base }]);
    expect(events(root, "lane.test").filter((e) => e.subject === s.change)).toHaveLength(2);
    expect(events(root, "land.ok").at(-1)).toMatchObject({ lane_base: redone, base: redone });
  });

  test("BR-2676: main gaining a shared-path change that breaks canon check is caught by the gate's canon check; main does not move", async () => {
    const { root, sync } = laned();
    const s = change(root, "Gate check", { "tools/g.py": "g\n" });
    writeFileSync(join(sync, "hold-tools"), "");
    const landing = landHere(s.worktree);
    await until(() => existsSync(join(sync, "started-tools")));
    // reason: canon/ is a shared path, so this touches no lane; only the gate's canon check on the final tree sees it
    // reason: a note without its front matter is a canon check finding
    commitFile(root, "canon/notes/N-1.md", "# note\n");
    const tip = sh(root, "rev-parse", "main");
    writeFileSync(join(sync, "go-tools"), "");
    const r = await landing;
    expect(r.out.kind).toBe("refused");
    if (r.out.kind !== "refused") return;
    expect(r.out.reason).toBe("check");
    expect(r.said.some((l) => l.includes("without touching lane(s) tools; running canon check and before_land again"))).toBe(true);
    expect(sh(root, "rev-parse", "main")).toBe(tip);
    expect(events(root, "gate.stale")).toEqual([]);
  });

  test("BR-2676 BR-2616 BR-2634: an owner approval revoked while the lane command runs refuses the landing in the gate, whether main moved meanwhile or not; main does not move", async () => {
    for (const moves of [true, false]) {
      const { root, sync } = laned();
      const s = startNew(root, "Gated");
      const dir = join(s.worktree, "canon/changes");
      const doc = join(dir, readdirSync(dir).find((p) => p.startsWith(`${s.change}-`) || p === `${s.change}.md`)!);
      writeFileSync(doc, readFileSync(doc, "utf8").replace(/owner_gate: .*\n/, "").replace("status: open\n", 'status: open\nowner_gate: "设计稿"\n'));
      sh(s.worktree, "add", "-A");
      sh(s.worktree, "commit", "-qm", "gate");
      commitFile(s.worktree, "game/a.gd", "a\n");
      const answer = (text: string) => {
        const now = new Date().toISOString();
        ws(root).db.db.query("INSERT INTO questions(subject, asked_by, question, options, answer, answered_by, asked_at, answered_at) VALUES (NULL, 'agent:a', ?, '[\"批准\",\"不批准\"]', ?, 'human:dz', ?, ?)").run(`approve ${s.change}: 设计稿?`, text, now, now);
      };
      answer("批准");
      writeFileSync(join(sync, "hold-game"), "");
      const said: string[] = [];
      const landing = land(ws(s.worktree), { ...FAST, finish: true }, (l) => said.push(l));
      await until(() => existsSync(join(sync, "started-game")));
      answer("不批准");
      // reason: main moving without touching game makes the gate rebase and check again; unmoved, only the check as main moves sees the answer
      if (moves) commitFile(root, "tools/z.py", "z\n");
      const tip = sh(root, "rev-parse", "main");
      writeFileSync(join(sync, "go-game"), "");
      const r = await landing;
      expect(r).toMatchObject({ kind: "refused", reason: "owner-gate" });
      expect(r.kind === "refused" && r.message).toContain('answered "不批准"');
      expect(said.some((l) => l.includes("without touching lane(s) game; running canon check and before_land again"))).toBe(moves);
      expect(sh(root, "rev-parse", "main")).toBe(tip);
      expect(events(root, "land.ok")).toEqual([]);
    }
  });

  test("BR-2698 BR-2634: main narrowing the landing's kind while its lane command runs refuses it in the gate's recheck, listing the path now out of bounds; main does not move", async () => {
    const { root, sync } = laned(["kinds:", "  play: {paths: [game/, tools/]}"]);
    const s = startNew(root, "Kinded");
    const dir = join(s.worktree, "canon/changes");
    const doc = join(dir, readdirSync(dir).find((p) => p.startsWith(`${s.change}-`) || p === `${s.change}.md`)!);
    writeFileSync(doc, readFileSync(doc, "utf8").replace("status: open\n", "status: open\nkind: play\n"));
    sh(s.worktree, "add", "-A");
    sh(s.worktree, "commit", "-qm", "kind");
    commitFile(s.worktree, "tools/g.py", "g\n");
    writeFileSync(join(sync, "hold-tools"), "");
    const landing = landHere(s.worktree);
    await until(() => existsSync(join(sync, "started-tools")));
    // reason: canon/config.yaml is in no lane and test_select_command picks nothing for it, so the gate rebases and checks again (BR-2676)
    const config = readFileSync(join(root, "canon/config.yaml"), "utf8");
    commitFile(root, "canon/config.yaml", config.replace("  play: {paths: [game/, tools/]}", "  play: {paths: [game/]}"));
    const tip = sh(root, "rev-parse", "main");
    writeFileSync(join(sync, "go-tools"), "");
    const r = await landing;
    expect(r.said.some((l) => l.includes("without touching lane(s) tools; running canon check and before_land again"))).toBe(true);
    expect(r.out.kind === "refused" && [r.out.reason, r.out.message.split("\n").filter((l) => l.startsWith("  "))]).toEqual(["kind", ["  tools/g.py"]]);
    expect(sh(root, "rev-parse", "main")).toBe(tip);
    expect(events(root, "land.ok")).toEqual([]);
  });

  test("BR-2676: without lanes a landing moves main as before, with no gate events", async () => {
    const root = project();
    const s = change(root, "Plain", { "app.txt": "changed\n" });
    const r = await landHere(s.worktree);
    expect(r.out.kind).toBe("landed");
    expect(events(root, "gate.enter")).toEqual([]);
    expect(events(root, "land.ok").at(-1)).not.toHaveProperty("lanes");
  });
});

describe("only the affected lanes pause while main is failing (BR-2677)", () => {
  /** Main fails its background floor with `files` failing (none: before the tests); `fix` is the fix change on the record. */
  function red(root: string, files: string[], fix?: string) {
    const db = ws(root).db;
    recordFailure(db, { sha: "9564c3237".padEnd(40, "0"), log: "/logs/watch.log", tail: "boom", green: null, files, reported: true, older: () => false });
    if (fix !== undefined) db.db.query("UPDATE red_main SET change = ? WHERE id = 1").run(fix);
    // reason: a red main makes a landing's watcher test main at once (BR-2219), which would pass here and clear the record;
    // this process stands in as the live watcher, so none starts and the record stays as each case sets it
    const self = selfProcess()!;
    db.db.query("INSERT OR REPLACE INTO watcher(id, pid, pid_start, sha, started_at) VALUES (1, ?, ?, NULL, ?)").run(self.pid, self.start, new Date().toISOString());
  }
  /** The automatic revert found `subject`'s landing as the one that broke main (BR-2535). */
  function located(root: string, subject: string) {
    const ok = events(root, "land.ok").find((e) => e.subject === subject)!;
    ws(root).db.event("canon:watch", "revert.locate", subject, { landing: ok["sha"], base: ok["base"], failed_on: "9564c3237".padEnd(40, "0"), log: "/logs/watch.log" });
  }

  test("BR-2677 BR-2644: a failing file under game pauses game only: a real tools landing goes on, a real game landing is refused naming the paused lane and why", async () => {
    const { root } = laned();
    const tools = change(root, "Tools", { "tools/t.py": "t\n" });
    const game = change(root, "Game", { "game/g.gd": "g\n" });
    red(root, ["game/tests/a_test.gd"]);
    const went = await landProcess(tools.worktree);
    expect(went.code).toBe(0);
    expect(went.out + went.err).toContain("paused lanes: game (game: failing game/tests/a_test.gd is under it); this landing occupies only tools, so it is not paused (BR-2677)");
    const refused = await landProcess(game.worktree);
    expect(refused.code).toBe(1);
    const said = refused.out + refused.err;
    expect(said).toContain("red-main");
    expect(said).toContain("since 9564c3237");
    expect(said).toContain("Only a landing the floor skips, or one outside the paused lanes, goes on, and this one is not (");
    expect(said).toContain("paused lanes: game (game: failing game/tests/a_test.gd is under it); this landing occupies game (BR-2677)");
    expect(events(root, "queue.enter").map((e) => e.subject)).not.toContain(game.change);
  });

  test("BR-2677: the landing that broke main pauses the lanes it occupied, with the failing file's lanes; a landing in neither, or in no lane, goes on", async () => {
    const { root } = laned();
    const broke = change(root, "Broke tools", { "tools/b.py": "b\n" });
    expect((await landHere(broke.worktree)).out.kind).toBe("landed");
    const tools = change(root, "Tools", { "tools/t.py": "t\n" });
    const game = change(root, "Game", { "game/g.gd": "g\n" });
    red(root, ["tools/tests/x_test.py"]);
    located(root, broke.change);
    const t = await landHere(tools.worktree);
    expect(t.out).toMatchObject({ kind: "refused", reason: "red-main" });
    if (t.out.kind === "refused") expect(t.out.message).toContain(`paused lanes: tools (tools: ${broke.change} (`);
    if (t.out.kind === "refused") expect(t.out.message).toContain("which broke main, occupied it; failing tools/tests/x_test.py is under it); this landing occupies tools (BR-2677)");
    expect((await landHere(game.worktree)).out.kind).toBe("landed");
    // the failing file now under game too: both lanes pause, and a landing of shared paths only still goes on
    ws(root).db.db.query("UPDATE red_main SET files = ? WHERE id = 1").run(JSON.stringify(["game/tests/a_test.gd"]));
    const game2 = change(root, "Game again", { "game/h.gd": "h\n" });
    const g2 = await landHere(game2.worktree);
    expect(g2.out).toMatchObject({ kind: "refused", reason: "red-main" });
    if (g2.out.kind === "refused") expect(g2.out.message).toMatch(/paused lanes: game, tools \(game: failing game\/tests\/a_test\.gd is under it; tools: C-\d+ \([0-9a-f]{9}\), which broke main, occupied it\)/);
    const docs = change(root, "Docs", { "docs/guide.md": "# guide\n" });
    const d = await landHere(docs.worktree);
    expect(d.out.kind).toBe("landed");
    expect(d.said.some((l) => l.includes("this landing occupies no lane, so it is not paused (BR-2677)"))).toBe(true);
  });

  test("BR-2677: when neither the landing that broke main nor a failing file under a lane is known, every lane pauses", async () => {
    const { root } = laned();
    const tools = change(root, "Tools", { "tools/t.py": "t\n" });
    const game = change(root, "Game", { "game/g.gd": "g\n" });
    red(root, []);
    for (const s of [tools, game]) {
      const r = await landHere(s.worktree);
      expect(r.out).toMatchObject({ kind: "refused", reason: "red-main" });
      if (r.out.kind === "refused") expect(r.out.message).toContain("paused lanes: game, tools (all: neither the landing that broke main nor a failing test file under a lane is known)");
    }
    // a failing file under no lane names no lane either
    ws(root).db.db.query("UPDATE red_main SET files = ? WHERE id = 1").run(JSON.stringify(["other/z_test.sh"]));
    expect((await landHere(tools.worktree)).out).toMatchObject({ kind: "refused", reason: "red-main" });
  });

  test("BR-2677: a landing that broke main and recorded no lanes (it landed as one queue) counts as occupying every lane", () => {
    const { root } = laned();
    red(root, []);
    const w = ws(root);
    const sha = "ab".repeat(20);
    w.db.event("agent:a", "land.ok", "C-9", { sha, base: "cd".repeat(20) });
    w.db.event("canon:watch", "revert.locate", "C-9", { landing: sha });
    const line = pausedLine(pausedLanes(w, redMain(w.db)!, { lanes: [{ name: "game", paths: ["game"], command: "x" }, { name: "tools", paths: ["tools"], command: "x" }] }));
    expect(line).toBe("paused lanes: game, tools (game: C-9 (ababababa), which broke main, occupied it; tools: C-9 (ababababa), which broke main, occupied it)");
  });

  test("BR-2674 BR-2677: an entry queued before main failed is refused red-main when its turn comes if its lane is paused, before any rebase; a fix change queued the same way starts its segment and lands", async () => {
    const { root } = laned();
    const game = change(root, "Game", { "game/g.gd": "g\n" });
    const db = ws(root).db;
    const holder = enter(db, "/wt/holder", null, "agent:x", selfProcess() ?? undefined, false, ["game"]).id;
    expect(tryTurn(db, holder).mine).toBe(true);
    const landing = landHere(game.worktree);
    await until(() => events(root, "queue.enter").some((e) => e.subject === game.change));
    red(root, ["game/tests/a_test.gd"]);
    finishEntry(db, holder, "landed", "x");
    const r = await landing;
    expect(r.out).toMatchObject({ kind: "refused", reason: "red-main" });
    if (r.out.kind === "refused") expect(r.out.message).toMatch(/^when its turn came: main is failing its background floor since 9564c3237/);
    if (r.out.kind === "refused") expect(r.out.message).toContain("this landing occupies game (BR-2677)");
    expect(r.said.some((l) => l.startsWith("rebase onto "))).toBe(false);

    // the fix change of the same paused lane, its turn coming the same way, is let through (BR-2644) and starts its segment
    const fix = change(root, "Fix main", { "game/fix.gd": "f\n" });
    db.db.query("DELETE FROM red_main").run();
    const holder2 = enter(db, "/wt/holder2", null, "agent:x", selfProcess() ?? undefined, false, ["game"]).id;
    expect(tryTurn(db, holder2).mine).toBe(true);
    const fixing = landHere(fix.worktree);
    await until(() => events(root, "queue.enter").some((e) => e.subject === fix.change));
    red(root, ["game/tests/a_test.gd"], fix.change);
    finishEntry(db, holder2, "landed", "x");
    const f = await fixing;
    expect(f.out.kind).toBe("landed");
    expect(f.said.some((l) => l.startsWith("rebase onto "))).toBe(true);
  });

  test("BR-2677 BR-2644: main recorded failing in the landing's lane while its lane command runs: the gate refuses it red-main and main stays where it was (#348)", async () => {
    const { root, sync } = laned();
    const game = change(root, "Game", { "game/g.gd": "g\n" });
    const before = sh(root, "rev-parse", "main");
    writeFileSync(join(sync, "hold-game"), "");
    const landing = landHere(game.worktree);
    await until(() => existsSync(join(sync, "started-game")));
    red(root, ["game/tests/a_test.gd"]);
    writeFileSync(join(sync, "go-game"), "");
    const r = await landing;
    expect(r.out).toMatchObject({ kind: "refused", reason: "red-main" });
    if (r.out.kind === "refused") expect(r.out.message).toMatch(/^just before main moved: main is failing its background floor since 9564c3237/);
    if (r.out.kind === "refused") expect(r.out.message).toContain("this landing occupies game (BR-2677)");
    expect(sh(root, "rev-parse", "main")).toBe(before);
    expect(events(root, "gate.ok")).toEqual([]);
  });

  test("BR-2677 BR-2644: the fix change lands in its paused lane, and once it has, the lane lands again", async () => {
    const { root } = laned();
    const fix = change(root, "Fix main", { "game/fix.gd": "f\n" });
    const other = change(root, "Game", { "game/g.gd": "g\n" });
    red(root, ["game/tests/a_test.gd"], fix.change);
    const before = await landHere(other.worktree);
    expect(before.out).toMatchObject({ kind: "refused", reason: "red-main" });
    if (before.out.kind === "refused") expect(before.out.message).toContain(`the fix is ${fix.change}, not landed yet`);
    expect((await landHere(fix.worktree)).out.kind).toBe("landed");
    expect((await landHere(other.worktree)).out.kind).toBe("landed");
  });
});

describe("landings in one lane occupying the same lanes are tested together (BR-2678)", () => {
  /** Holds lane `lane` with an entry of this process until the returned function finishes it, so landings queue behind it. */
  function holdLane(root: string, lane: string) {
    const db = ws(root).db;
    const holder = enter(db, `/wt/holder-${lane}`, null, "agent:x", selfProcess() ?? undefined, false, [lane]).id;
    expect(tryTurn(db, holder).mine).toBe(true);
    return () => finishEntry(db, holder, "landed", "x");
  }
  const queued = (root: string, subjects: string[]) => () => subjects.every((s) => events(root, "queue.enter").some((e) => e.subject === s));

  test("BR-2678: the queue behind a leader is its lane's: other lanes are passed over, the first entry with other lanes stops the batch", () => {
    const root = project();
    const db = ws(root).db;
    const me = selfProcess() ?? undefined;
    const add = (lanes: string[] | undefined) => enter(db, `/wt/${Math.random()}`, null, "agent:a", me, false, lanes).id;
    const lead = add(["game"]);
    const tools = add(["tools"]);
    const game1 = add(["game"]);
    const both = add(["game", "tools"]);
    add(["game"]);
    expect(tryTurn(db, lead).mine).toBe(true);
    expect(tryTurn(db, tools).mine).toBe(true);
    expect(batchCandidates(db, lead, 10, undefined, undefined, ["game"]).map((c) => c.id)).toEqual([game1]);
    expect(both).toBeGreaterThan(game1);
    // an entry queued without lanes holds every lane, so it stops the batch too
    const root2 = project();
    const db2 = ws(root2).db;
    const lead2 = enter(db2, "/wt/l", null, "agent:a", me, false, ["game"]).id;
    enter(db2, "/wt/o", null, "agent:a", me, false, undefined);
    enter(db2, "/wt/g", null, "agent:a", me, false, ["game"]);
    expect(tryTurn(db2, lead2).mine).toBe(true);
    expect(batchCandidates(db2, lead2, 10, undefined, undefined, ["game"])).toEqual([]);
  });

  test("BR-2678 BR-2172 BR-2218 BR-2377: two real landings in game run game's command once on the chain's top and both land; the member's land.ok has batched_by", async () => {
    const { root, sync } = laned(["land_batch_max: 4"]);
    const a = change(root, "Game A", { "game/a.gd": "a\n" });
    const b = change(root, "Game B", { "game/b.gd": "b\n" });
    const release = holdLane(root, "game");
    const first = landProcess(a.worktree);
    await until(queued(root, [a.change]));
    const second = landProcess(b.worktree);
    await until(queued(root, [a.change, b.change]));
    release();
    const [ra, rb] = await Promise.all([first, second]);
    expect(ra.code).toBe(0);
    expect(rb.code).toBe(0);
    expect(lines(join(sync, "log"))).toEqual(["start game", "end game"]);
    expect(events(root, "batch.start")).toMatchObject([{ subject: a.change, members: [{ change: b.change }] }]);
    const ok = events(root, "land.ok");
    const leader = ok.find((e) => e.subject === a.change)!;
    const member = ok.find((e) => e.subject === b.change)!;
    expect(leader).toMatchObject({ lanes: ["game"], floor_deferred: true, lane_runs: 1 });
    expect(member).toMatchObject({ lanes: ["game"], floor_deferred: true, lane_base: leader["lane_base"] });
    expect(typeof member["batched_by"]).toBe("number");
    const end = events(root, "batch.end")[0]!;
    expect(end).toMatchObject({ leader: "landed", lane_runs: 1 });
    expect(end["floors"]).toBeUndefined();
    // each keeps its own commits: the member's sits on the leader's, and main is the chain's top
    expect(member["base"]).toBe(leader["sha"]);
    expect(sh(root, "rev-parse", "main")).toBe(member["sha"] as string);
    expect(events(root, "gate.ok")).toHaveLength(1);
    expect(sh(b.worktree, "rev-parse", "HEAD")).toBe(member["sha"] as string);
  });

  test("BR-2678: a landing occupying game and tools does not join a game-only leader's batch; without land_batch_max each lands alone", async () => {
    const { root, sync } = laned(["land_batch_max: 4"]);
    const a = change(root, "Game", { "game/a.gd": "a\n" });
    const b = change(root, "Both", { "game/b.gd": "b\n", "tools/b.py": "b\n" });
    const release = holdLane(root, "game");
    const first = landProcess(a.worktree);
    await until(queued(root, [a.change]));
    const second = landProcess(b.worktree);
    await until(queued(root, [a.change, b.change]));
    release();
    const [ra, rb] = await Promise.all([first, second]);
    expect(ra.code).toBe(0);
    expect(rb.code).toBe(0);
    expect(events(root, "batch.start")).toEqual([]);
    expect(lines(join(sync, "log"))).toEqual(["start game", "end game", "start game", "end game", "start tools", "end tools"]);

    const plain = laned();
    const c = change(plain.root, "Game C", { "game/c.gd": "c\n" });
    const d = change(plain.root, "Game D", { "game/d.gd": "d\n" });
    const free = holdLane(plain.root, "game");
    const third = landProcess(c.worktree);
    await until(queued(plain.root, [c.change]));
    const fourth = landProcess(d.worktree);
    await until(queued(plain.root, [c.change, d.change]));
    free();
    const [rc, rd] = await Promise.all([third, fourth]);
    expect([rc.code, rd.code]).toEqual([0, 0]);
    expect(events(plain.root, "batch.start")).toEqual([]);
    expect(lines(join(plain.sync, "log"))).toEqual(["start game", "end game", "start game", "end game"]);
  });

  test("BR-2678 BR-2173 BR-2378: a member whose addition makes game's command fail is found by prefix bisection and refused with check; the one ahead lands, the one behind lands after", async () => {
    const { root, sync } = laned(["land_batch_max: 4"]);
    const a = change(root, "Good A", { "game/a.gd": "a\n" });
    const b = change(root, "Bad B", { "game/lane-breaks": "x\n" });
    const c = change(root, "Good C", { "game/c.gd": "c\n" });
    const release = holdLane(root, "game");
    const pa = landProcess(a.worktree);
    await until(queued(root, [a.change]));
    const pb = landProcess(b.worktree);
    await until(queued(root, [a.change, b.change]));
    const pc = landProcess(c.worktree);
    await until(queued(root, [a.change, b.change, c.change]));
    release();
    const [ra, rb, rc] = await Promise.all([pa, pb, pc]);
    expect(ra.code).toBe(0);
    expect(rb.code).toBe(1);
    expect(rb.out + rb.err).toContain(`a lane's command failed once ${b.change} joined the batch of ${a.change}`);
    expect(rb.out + rb.err).toContain("lane game:");
    expect(rc.code).toBe(0);
    expect(events(root, "land.refuse").find((e) => e.subject === b.change)).toMatchObject({ reason: "check" });
    // the top (A+B+C) fails, A alone passes, A+B fails: three runs in the batch, then C alone once more
    expect(events(root, "batch.fail")).toMatchObject([{ subject: a.change, lane_runs: 3 }]);
    expect(lines(join(sync, "log")).filter((l) => l === "start game")).toHaveLength(4);
    const drops = events(root, "batch.drop");
    expect(drops.find((d) => d.subject === b.change)).toMatchObject({ reason: "lane-command" });
    expect(drops.find((d) => d.subject === c.change)).toMatchObject({ reason: "behind" });
    const ok = events(root, "land.ok").map((e) => e.subject);
    expect(ok).toEqual([a.change, c.change]);
  });

  test("BR-2678 BR-2674 BR-2378: a member that occupies other lanes once on the chain goes back to the queue and lands on its own turn in all its lanes", async () => {
    const { root, sync } = laned(["land_batch_max: 4"]);
    const a = change(root, "Tools A", { "tools/a.py": "a\n" });
    const b = change(root, "Tools B", { "tools/special.py": "s\n" });
    const release = holdLane(root, "tools");
    const first = landProcess(a.worktree);
    await until(queued(root, [a.change]));
    const second = landProcess(b.worktree);
    await until(queued(root, [a.change, b.change]));
    // reason: main's test_select_command now picks a game test for tools/special.py, so B occupies game too on the chain
    writeFileSync(join(root, "select.sh"), readFileSync(join(root, "select.sh"), "utf8").replace("exit 0", 'case "$paths" in *tools/special*) printf "game/tests/a_test.gd\\tgame\\n";; esac\nexit 0'));
    sh(root, "commit", "-qam", "special picks game");
    release();
    const [ra, rb] = await Promise.all([first, second]);
    expect(ra.code).toBe(0);
    expect(rb.code).toBe(0);
    expect(events(root, "batch.drop")).toMatchObject([{ subject: b.change, reason: "lanes-differ", lanes: ["game", "tools"] }]);
    expect(events(root, "land.ok").find((e) => e.subject === b.change)).toMatchObject({ lanes: ["game", "tools"] });
    expect(events(root, "land.ok").find((e) => e.subject === b.change)).not.toHaveProperty("batched_by");
    expect(lines(join(sync, "log"))).toEqual(["start tools", "end tools", "start game", "end game", "start tools", "end tools"]);
  });

  test("BR-2678 BR-2676: main moving without touching game while the batch tests rebases the whole chain in the gate, checks its top again, and both land", async () => {
    const { root, sync } = laned(["land_batch_max: 4"]);
    const a = change(root, "Game A", { "game/a.gd": "a\n" });
    const b = change(root, "Game B", { "game/b.gd": "b\n" });
    const release = holdLane(root, "game");
    const first = landProcess(a.worktree);
    await until(queued(root, [a.change]));
    const second = landProcess(b.worktree);
    await until(queued(root, [a.change, b.change]));
    writeFileSync(join(sync, "hold-game"), "");
    release();
    await until(() => existsSync(join(sync, "started-game")));
    // reason: docs/ is a shared path, so this main change touches no lane: the gate rebases the chain and checks it again
    commitFile(root, "docs/guide.md", "# guide\n");
    const moved = sh(root, "rev-parse", "main");
    writeFileSync(join(sync, "go-game"), "");
    const [ra, rb] = await Promise.all([first, second]);
    expect(ra.code).toBe(0);
    expect(rb.code).toBe(0);
    expect(events(root, "gate.ok")).toMatchObject([{ rechecked: true, base: moved }]);
    const ok = events(root, "land.ok");
    const leader = ok.find((e) => e.subject === a.change)!;
    const member = ok.find((e) => e.subject === b.change)!;
    expect(leader["base"]).toBe(moved);
    expect(member["base"]).toBe(leader["sha"]);
    expect(sh(root, "rev-parse", "main")).toBe(member["sha"] as string);
    expect(sh(root, "show", "--format=", "--name-only", "main")).toContain("game/b.gd");
    expect(lines(join(sync, "log")).filter((l) => l === "start game")).toHaveLength(1);
  });

  test("BR-2678 BR-2676: main gaining a game change while the batch tests makes the whole batch's result stale; it goes back to the head of game, is tested again and both land", async () => {
    const { root, sync } = laned(["land_batch_max: 4"]);
    const a = change(root, "Game A", { "game/a.gd": "a\n" });
    const b = change(root, "Game B", { "game/b.gd": "b\n" });
    const release = holdLane(root, "game");
    const first = landProcess(a.worktree);
    await until(queued(root, [a.change]));
    const second = landProcess(b.worktree);
    await until(queued(root, [a.change, b.change]));
    writeFileSync(join(sync, "hold-game"), "");
    release();
    await until(() => existsSync(join(sync, "started-game")));
    // reason: written to main without a landing, the only way main gains a game change while this batch holds game
    commitFile(root, "game/z.gd", "z\n");
    const moved = sh(root, "rev-parse", "main");
    writeFileSync(join(sync, "go-game"), "");
    const [ra, rb] = await Promise.all([first, second]);
    expect(ra.code).toBe(0);
    expect(rb.code).toBe(0);
    expect(events(root, "gate.stale")).toMatchObject([{ subject: a.change, lane: "game", path: "game/z.gd" }]);
    expect(events(root, "batch.end").map((e) => e["leader"])).toEqual(["redo", "landed"]);
    expect(events(root, "batch.drop")).toMatchObject([{ subject: b.change, reason: "stale" }]);
    const ok = events(root, "land.ok");
    expect(ok.find((e) => e.subject === a.change)).toMatchObject({ lane_base: moved, base: moved });
    expect(ok.find((e) => e.subject === b.change)).toMatchObject({ lane_base: moved });
    expect(lines(join(sync, "log")).filter((l) => l === "start game")).toHaveLength(2);
  });
});

describe("floor_timing after with lanes: no floor, own steps, then the lane's command, then the gate (BR-2014)", () => {
  test("BR-2014 BR-2218 BR-2675 BR-2676: with floor_timing after and lanes a landing runs no floor; its own steps run first, then its lane's command, then main moves in the gate; an own step refusing runs no lane command", async () => {
    const { root, sync } = laned();
    const marker = join(sync, "floor-ran");
    // reason: the floor would fail and leave a marker; before_land logs to the lane command's log so their order shows
    const config = readFileSync(join(root, "canon/config.yaml"), "utf8")
      .replace("floor: test ! -e FAIL", `floor: "touch ${marker}; exit 1"`)
      .replace(/ {2}before_land: .*\n/, `  before_land: "echo hook >> ${sync}/log"\n`);
    writeFileSync(join(root, "canon/config.yaml"), config);
    sh(root, "commit", "-qam", "a failing floor and a logging before_land");

    // an own step (canon check) refusing: no lane command, no gate, main stays
    const before = sh(root, "rev-parse", "main");
    const bad = change(root, "Dangling", { "game/bad.gd": "b\n", "canon/notes/N-90-bad.md": "---\nid: N-90\ntitle: Bad ref\n---\nSee D-99.\n" });
    const refused = await landHere(bad.worktree);
    expect(refused.out.kind === "refused" && refused.out.reason).toBe("check");
    expect(lines(join(sync, "log"))).toEqual([]);
    expect(events(root, "gate.enter")).toEqual([]);
    expect(sh(root, "rev-parse", "main")).toBe(before);

    // own steps pass: before_land, then game's command, then main moves in the gate; the floor never runs
    const good = change(root, "Game", { "game/a.gd": "a\n" });
    const r = await landHere(good.worktree);
    expect(r.out.kind === "refused" ? r.out.message : r.out.kind).toBe("landed");
    // before_land runs in the landing's own steps (once more after the rebase), all before game's command starts
    const log = lines(join(sync, "log"));
    expect(log.slice(-2)).toEqual(["start game", "end game"]);
    expect(log.slice(0, -2).length).toBeGreaterThan(0);
    expect(log.slice(0, -2).every((l) => l === "hook")).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(events(root, "gate.ok").map((g) => [g.subject, g.lanes])).toEqual([[good.change, ["game"]]]);
    expect(events(root, "land.ok").at(-1)).toMatchObject({ subject: good.change, lanes: ["game"], floor_deferred: true });
    expect(sh(root, "rev-parse", "main")).toBe(r.out.kind === "landed" ? r.out.sha : "");
    // reason: the landing starts `canon floor watch` (BR-2219); once it has claimed the watcher, afterEach can end it
    await until(() => ws(root).db.db.query<{ pid: number }, []>("SELECT pid FROM watcher").get() !== null);
  });
});

describe("the owner gate is checked again when a lane landing rebases in the gate (BR-2616)", () => {
  test("BR-2616 BR-2676: a lane landing rebased again in the gate checks the owner approval there: a revoked one is refused owner-gate before before_land runs in the gate, a standing one runs it and lands", async () => {
    for (const revoke of [true, false]) {
      const { root, sync } = laned();
      const s = startNew(root, "Gated");
      const dir = join(s.worktree, "canon/changes");
      const doc = join(dir, readdirSync(dir).find((p) => p.startsWith(`${s.change}-`) || p === `${s.change}.md`)!);
      writeFileSync(doc, readFileSync(doc, "utf8").replace(/owner_gate: .*\n/, "").replace("status: open\n", 'status: open\nowner_gate: "设计稿"\n'));
      sh(s.worktree, "add", "-A");
      sh(s.worktree, "commit", "-qm", "gate");
      commitFile(s.worktree, "game/a.gd", "a\n");
      const answer = (text: string) => {
        const now = new Date().toISOString();
        ws(root).db.db.query("INSERT INTO questions(subject, asked_by, question, options, answer, answered_by, asked_at, answered_at) VALUES (NULL, 'agent:a', ?, '[\"批准\",\"不批准\"]', ?, 'human:dz', ?, ?)").run(`approve ${s.change}: 设计稿?`, text, now, now);
      };
      answer("批准");
      writeFileSync(join(sync, "hold-game"), "");
      const said: string[] = [];
      const landing = land(ws(s.worktree), { ...FAST, finish: true }, (l) => said.push(l));
      await until(() => existsSync(join(sync, "started-game")));
      if (revoke) answer("不批准");
      // reason: main moving without touching game makes the landing rebase again in the gate and check there (BR-2676)
      commitFile(root, "tools/z.py", "z\n");
      const tip = sh(root, "rev-parse", "main");
      writeFileSync(join(sync, "go-game"), "");
      const r = await landing;
      expect(said.some((l) => l.startsWith("canon: gate: rebase onto main"))).toBe(true);
      const gateHooks = lines(join(sync, "hooks")).filter((l) => l.startsWith("gate "));
      if (revoke) {
        expect(r).toMatchObject({ kind: "refused", reason: "owner-gate" });
        expect(r.kind === "refused" && r.message).toContain('answered "不批准"');
        // the check after the re-rebase refused it, before before_land ran in the gate (and before the check as main moves)
        expect(gateHooks).toEqual([]);
        expect(sh(root, "rev-parse", "main")).toBe(tip);
        expect(events(root, "land.ok")).toEqual([]);
      } else {
        expect(r).toMatchObject({ kind: "landed", finished: true });
        expect(gateHooks).toHaveLength(1);
        // reason: the after-mode landing starts canon floor watch (BR-2219); wait for its row so afterEach reaps it
        await until(() => ws(root).db.db.query<{ pid: number }, []>("SELECT pid FROM watcher").get() !== null);
      }
    }
  });
});
