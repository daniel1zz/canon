import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { project, quiet, sh, ws } from "../testkit.ts";
import { selfProcess } from "../claims/liveness.ts";
import { pausedLanes, pausedLine } from "../land/red-main-pause.ts";
import { fixTitle, recordFailure, redMain, redMainLandingLines, revertSettled } from "./redmain.ts";
import { fullRun } from "./full-run.ts";
import { watch } from "./watch.ts";

// reason: each case spawns the CLI, which under load takes seconds per run (C-111)
setDefaultTimeout(90_000);

const MAIN = join(import.meta.dir, "../../invocation/main.ts");
const env = { ...process.env, CANON_ACTOR: "agent:a" };

function canon(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["bun", MAIN, ...args], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

function commit(root: string, file: string, text: string): string {
  writeFileSync(join(root, file), text);
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", file);
  return sh(root, "rev-parse", "HEAD");
}

/** A project with three commits on main and a full run's log. */
function history() {
  const root = project();
  const green = sh(root, "rev-parse", "HEAD");
  const culprit = commit(root, "a.txt", "a\n");
  const a = commit(root, "b.txt", "b\n");
  const log = join(root, ".git", "full.log");
  writeFileSync(log, `${Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n")}\n(fail) t/b.test.ts\n`);
  return { root, green, culprit, a, log };
}

const fail = (root: string, sha: string, log: string, ...extra: string[]) => canon(root, "floor", "full-run", "--result", "fail", "--commit", sha, "--log", log, ...extra);

describe("canon floor full-run", () => {
  test("BR-2713 BR-2221: a failure goes into the failing-main record, brief and due name the full run, and --fix-main opens a change titled for the full run", () => {
    const { root, green, culprit, a, log } = history();
    const r = fail(root, a, log, "--files", "t/b.test.ts, t/a.test.ts", "--last-pass", green, "--culprit", culprit);
    expect(r.code).toBe(0);
    const rec = redMain(ws(root).db)!;
    expect(rec).toMatchObject({ sha: a, first_sha: a, green, culprit, files: ["t/a.test.ts", "t/b.test.ts"], sources: ["full-run"], change: null });
    expect(rec.tail.split("\n")).toHaveLength(40);
    expect(rec.tail).toContain("(fail) t/b.test.ts");

    const brief = canon(root, "brief").out;
    expect(brief).toContain(`main is failing its full test run since ${a.slice(0, 9)}`);
    expect(brief).toContain(`the landing that broke it, by the full run's bisection: ${culprit.slice(0, 9)}`);
    expect(brief).toContain("canon work start --fix-main");
    expect(canon(root, "work", "due").out).toContain(`main's full test run failed on ${a.slice(0, 9)}`);

    const s = canon(root, "work", "start", "--fix-main");
    expect(s.code).toBe(0);
    const wt = s.out.match(/^cd (.+)$/m)![1]!;
    const change = redMain(ws(root).db)!.change!;
    const file = readdirSync(join(wt, "canon/changes")).find((f) => f.startsWith(`${change}-`) || f === `${change}.md`)!;
    const text = readFileSync(join(wt, "canon/changes", file), "utf8");
    expect(fixTitle(a, true)).toBe(`修复 main 上没通过的全量测试（${a.slice(0, 9)}）`);
    expect(text).toContain(`title: ${fixTitle(a, true)}`);
    const why = text.slice(text.indexOf("## 为什么"), text.indexOf("## 要改什么"));
    expect(why).toContain("后台全量测试没通过");
    expect(why).toContain("`t/a.test.ts`、`t/b.test.ts`");
    expect(why).toContain(culprit.slice(0, 9));
    expect(why).toContain(`最近通过的提交：\`${green}\``);
  });

  test("BR-2713: a later failure moves the failing commit only; a pass containing it clears the record", () => {
    const { root, green, a, log } = history();
    expect(fail(root, a, log, "--last-pass", green).code).toBe(0);
    const since = redMain(ws(root).db)!.since;
    const b = commit(root, "c.txt", "c\n");
    expect(fail(root, b, log).code).toBe(0);
    expect(redMain(ws(root).db)).toMatchObject({ sha: b, first_sha: a, since, green, filesUnknown: "full-run-unnamed", culprit: null });
    expect(canon(root, "brief").out).toContain("failing test files: not named by the full run");

    const c = commit(root, "d.txt", "d\n");
    const p = canon(root, "floor", "full-run", "--result", "pass", "--commit", c);
    expect(p.code).toBe(0);
    expect(p.out + p.err).toContain("no longer recorded as failing");
    expect(redMain(ws(root).db)).toBeUndefined();
    expect(canon(root, "brief").out).not.toContain("main is failing");
  });

  test("BR-2713: a pass on a commit older than the failing one leaves the record; a pass with no full-run failure changes nothing", () => {
    const { root, culprit, a, log } = history();
    const none = canon(root, "floor", "full-run", "--result", "pass", "--commit", a);
    expect(none.code).toBe(0);
    expect(none.out + none.err).toContain("no full-run failure is recorded");
    expect(fail(root, a, log).code).toBe(0);
    const old = canon(root, "floor", "full-run", "--result", "pass", "--commit", culprit);
    expect(old.code).toBe(0);
    expect(old.out + old.err).toContain(`does not contain the failing commit ${a.slice(0, 9)}`);
    expect(redMain(ws(root).db)?.sha).toBe(a);
  });

  test("BR-2713: a failure on an older commit reported after a newer one leaves the record on the newer commit and only adds its source", () => {
    const { root, a, log } = history();
    const b = commit(root, "c.txt", "c\n");
    const newer = join(root, ".git", "newer.log");
    writeFileSync(newer, "newer boom\n");
    expect(fail(root, b, newer, "--files", "t/b.test.ts").code).toBe(0);
    const late = fail(root, a, log, "--files", "t/a.test.ts");
    expect(late.code).toBe(0);
    expect(late.out + late.err).toContain(`older than the recorded failing commit ${b.slice(0, 9)}`);
    expect(redMain(ws(root).db)).toMatchObject({ sha: b, first_sha: b, log: newer, files: ["t/b.test.ts"], sources: ["full-run"] });

    const other = history();
    const c = commit(other.root, "c.txt", "c\n");
    recordFailure(ws(other.root).db, { sha: c, log: "/logs/watch.log", tail: "boom", green: null, files: ["t/x.test.ts"], reported: true, older: () => false });
    expect(fail(other.root, other.a, other.log).code).toBe(0);
    expect(redMain(ws(other.root).db)).toMatchObject({ sha: c, log: "/logs/watch.log", files: ["t/x.test.ts"], sources: ["floor", "full-run"] });
  });

  test("BR-2713: a pass judges the record inside its transaction, so a failure on a newer commit recorded before it starts stays", () => {
    const { root, a, log } = history();
    expect(fail(root, a, log).code).toBe(0);
    const b = commit(root, "c.txt", "c\n");
    const passing = ws(root);
    const tx = passing.db.db.transaction.bind(passing.db.db);
    // reason: forces the interleaving of #398: another full run records its failure on B between this pass reading the record and its transaction
    passing.db.db.transaction = ((fn: Parameters<typeof tx>[0]) => {
      const t = tx(fn);
      return {
        immediate: (...args: unknown[]) => {
          expect(fullRun(ws(root), { result: "fail", commit: b, log, files: undefined, lastPass: undefined, culprit: undefined }, () => {}).ok).toBe(true);
          return (t.immediate as (...a: unknown[]) => unknown)(...args);
        },
      };
    }) as unknown as typeof tx;
    const said: string[] = [];
    expect(fullRun(passing, { result: "pass", commit: a, log: undefined, files: undefined, lastPass: undefined, culprit: undefined }, (l) => void said.push(l))).toMatchObject({ ok: true });
    expect(redMain(ws(root).db)).toMatchObject({ sha: b, sources: ["full-run"] });
    expect(said.join("\n")).toContain(`does not contain the failing commit ${b.slice(0, 9)}`);
  });

  test("BR-2713 BR-2222: with the floor and the full run both failing, each pass takes off only its own source", async () => {
    const root = project();
    writeFileSync(join(root, "canon/config.yaml"), "floor: test ! -e FAIL\ntests: []\nreview: none\nfloor_timing: after\nfloor_quiet_minutes: 0\n");
    const broken = commit(root, "FAIL", "x\n");
    await watch(ws(root), quiet);
    expect(redMain(ws(root).db)?.sources).toEqual(["floor"]);
    const log = join(root, ".git", "full.log");
    writeFileSync(log, "boom\n");
    expect(fail(root, broken, log, "--culprit", broken).code).toBe(0);
    expect(redMain(ws(root).db)).toMatchObject({ sources: ["floor", "full-run"], culprit: broken });
    expect(canon(root, "brief").out).toContain("main is failing floor and its full test run since");

    rmSync(join(root, "FAIL"));
    sh(root, "add", "-A");
    sh(root, "commit", "-qm", "fixed");
    await watch(ws(root), quiet, { now: true });
    expect(redMain(ws(root).db)).toMatchObject({ sources: ["full-run"], culprit: broken });
    expect(canon(root, "brief").out).toContain("main is failing its full test run since");

    expect(canon(root, "floor", "full-run", "--result", "pass", "--commit", "main").code).toBe(0);
    expect(redMain(ws(root).db)).toBeUndefined();
  });

  test("BR-2713: wrong or missing arguments exit 2, a commit or log that is not there exits 3, and nothing is recorded", () => {
    const { root, a, log } = history();
    sh(root, "checkout", "-qb", "side");
    const side = commit(root, "side.txt", "s\n");
    sh(root, "checkout", "-q", "main");
    const cases: [string[], number][] = [
      [["--result", "maybe", "--commit", a], 2],
      [["--result", "fail", "--commit", a], 2],
      [["--result", "pass", "--commit", a, "--files", "t/x.ts"], 2],
      [["--result", "fail", "--commit", side, "--log", log], 2],
      [["--result", "fail", "--commit", a, "--log", log, "--culprit", side], 2],
      [["--result", "fail", "--commit", "nope", "--log", log], 3],
      [["--result", "fail", "--commit", a, "--log", join(root, "missing.log")], 3],
    ];
    for (const [args, code] of cases) expect([args.join(" "), canon(root, "floor", "full-run", ...args).code]).toEqual([args.join(" "), code]);
    expect(redMain(ws(root).db)).toBeUndefined();
  });

  test("BR-2601 BR-2713: with only the full run failing, a live background floor process does not hold back the red-main item", () => {
    const { root, a, log } = history();
    expect(fail(root, a, log).code).toBe(0);
    const w = ws(root);
    const self = selfProcess()!;
    w.db.db.query("INSERT INTO watcher(id, pid, pid_start, started_at) VALUES (1, ?, ?, ?)").run(self.pid, self.start, new Date().toISOString());
    expect(revertSettled(w.db, redMain(w.db)!)).toBe(true);
    w.db.db.query("UPDATE red_main SET sources = ? WHERE id = 1").run(JSON.stringify(["floor", "full-run"]));
    expect(revertSettled(w.db, redMain(w.db)!)).toBe(false);
  });

  test("BR-2306 BR-2713: with only the full run failing, the lines a landing repeats are the brief's full-run head and its fixer line", () => {
    const { root, a, log } = history();
    expect(fail(root, a, log).code).toBe(0);
    const lines = redMainLandingLines(ws(root).db, "agent:a");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toStartWith(`main is failing its full test run since ${a.slice(0, 9)}`);
    expect(canon(root, "brief").out).toContain(lines[0]!);
    expect(lines[1]).toContain("canon work start --fix-main");
  });

  test("BR-2677 BR-2713: the landing the full run found pauses the lanes its land.ok recorded", () => {
    const { root, culprit, a, log } = history();
    const w = ws(root);
    w.db.event("agent:a", "land.ok", "C-9", { sha: culprit, base: "cd".repeat(20), lanes: ["tools"] });
    expect(fail(root, a, log, "--culprit", culprit).code).toBe(0);
    const line = pausedLine(pausedLanes(w, redMain(w.db)!, { lanes: [{ name: "game", paths: ["game"], command: "x" }, { name: "tools", paths: ["tools"], command: "x" }] }));
    expect(line).toBe(`paused lanes: tools (tools: ${culprit.slice(0, 9)} (C-9), which the full run found broke main, occupied it)`);
  });
});
