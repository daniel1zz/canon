import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { land } from "./land.ts";
import { enter, enterGate, finishEntry, laneView, tryTurn } from "./queue/queue.ts";
import { lanesLine } from "../reminders/agenda.ts";
import { selfProcess } from "../claims/liveness.ts";
import { FAST, processReaper, project, sh, startNew, ws } from "../testkit.ts";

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
 * its report) when the tree has `game/fail-lane` or `game/flaky-lane`.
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

/** A project with lanes game and tools whose commands are lane.sh, a before_land hook logging its stage, and a sync directory. */
function laned(): { root: string; sync: string } {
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

  test("BR-2674: an entry occupying no lane starts at once; an entry queued without lanes still lands one at a time", () => {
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

  test("BR-2674 BR-2675 BR-2676: two real landings in game and tools overlap; the later in the gate runs canon check and before_land again and both land", async () => {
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

  test("BR-2676: without lanes a landing moves main as before, with no gate events", async () => {
    const root = project();
    const s = change(root, "Plain", { "app.txt": "changed\n" });
    const r = await landHere(s.worktree);
    expect(r.out.kind).toBe("landed");
    expect(events(root, "gate.enter")).toEqual([]);
    expect(events(root, "land.ok").at(-1)).not.toHaveProperty("lanes");
  });
});
