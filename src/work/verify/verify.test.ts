import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HANG_SECONDS, project, runsUntilKilled, sh, startNew, waitFor, waitGone, ws } from "../testkit.ts";
import { EventEmitter } from "node:events";
import { recordReport } from "./ledger.ts";
import { commandFor } from "./command-for.ts";
import { machineDeps, selectTests, timeoutReport, waitingReport, workTest, type WorkTestDeps, type WorkTestResult } from "./verify.ts";
import type { CpuSample } from "./pool.ts";
import { acquireSlot, machineSlots } from "./slot.ts";
import { processOf } from "../claims/liveness.ts";
import { machineLoad, type LoadDeps } from "./load-gate.ts";

const MAIN = join(import.meta.dir, "..", "..", "invocation", "main.ts");
const rule = ["BR", 7].join("-");

function canon(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["bun", MAIN, ...args], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CANON_ACTOR: "agent:a" } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

/**
 * Writes files. A test file written here has its report recorded as `canon work test` would record it (BR-2337): a testcase
 * per `it("name", …)` call, and per `it.skip("name", …)` one that does not run, so the checks that read the ledger
 * (BR-2344) see a changed test file as reported. The fixtures' test_command writes no report of its own.
 */
function write(root: string, files: Record<string, string>) {
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), text);
    if (p.endsWith(".test.ts")) {
      const cases = [...text.matchAll(/^it(\.skip)?\("([^"]+)"/gm)].map((m) => ({ suites: [], classname: "", name: m[2]!, runs: m[1] === undefined }));
      recordReport(ws(root).db, p, sh(root, "hash-object", p), cases, "test_command");
    }
  }
}

/**
 * What the fixtures' test_command runs (BR-2337): it writes the JUnit report of the test file, a testcase per `it("name", …)`
 * line and per `it.skip("name", …)` one that does not run, then runs the fixture's run.sh on the file for its exit code.
 */
const WRAP_SH = [
  'f="$1"; r="$2"',
  '{ printf \'<testsuites><testsuite name="t">\'',
  '  grep -o \'^it("[^"]*"\' "$f" | sed \'s/^it("\\(.*\\)"$/<testcase name="\\1" classname=""\\/>/\'',
  '  grep -o \'^it\\.skip("[^"]*"\' "$f" | sed \'s/^it\\.skip("\\(.*\\)"$/<testcase name="\\1" classname=""><skipped\\/><\\/testcase>/\'',
  "  printf '</testsuite></testsuites>'; } > \"$r\"",
  'exec sh run.sh "$f"',
  "",
].join("\n");

const ruleText = (title: string) => `---\nid: ${rule}\ntitle: ${title}\nstatus: active\nbusiness: x\n---\n\n## 规则\n\nx\n\n## 例子\n\n- a → b\n`;

/**
 * A project whose "tests" are files run by run.sh: it appends each path to runs.log and fails when the file holds FAILME.
 * a.ts ← b.ts; test_select_command (select.sh) says a change to a.ts reaches b.test.ts and c.test.ts, d.test.ts nothing,
 * e.test.ts names the rule, f.test.ts names it only in a skipped test.
 */
function fixture(testCommand = "sh wrap.sh {file} {report}", extra: Record<string, string> = {}) {
  const root = project();
  write(root, {
    "canon/config.yaml": `floor: "true"\ntests: ["src/**/*.test.ts"]\ntest_command: "${testCommand}"\ntest_select_command: "sh select.sh"\n`,
    "run.sh": 'echo "$1" >> runs.log\nif grep -q FAILME "$1"; then echo "boom in $1"; exit 1; fi\n',
    "wrap.sh": WRAP_SH,
    // reason: stands in for a project's test_select_command: a change to src/a.ts reaches b.test.ts directly and c.test.ts through b.ts (BR-2346)
    "select.sh": 'paths=$(cat)\nprintf "%s\\n" "$paths" > select-stdin.log\ncase "$paths" in *src/a.ts*) printf "src/b.test.ts\\timports src/a.ts\\nsrc/c.test.ts\\timports src/a.ts (through src/b.ts)\\n";; esac\n',
    ".gitignore": "runs.log\nselect-stdin.log\n",
    "src/a.ts": "export const a = 1;\n",
    "src/b.ts": 'import { a } from "./a.ts";\nexport const b = a;\n',
    "src/b.test.ts": 'import { a } from "./a.ts";\n',
    "src/c.test.ts": 'import { b } from "./b.ts";\n',
    "src/d.test.ts": "export {};\n",
    "src/e.test.ts": `it("${rule}: names the rule", () => {});\n`,
    "src/f.test.ts": `it.skip("${rule}: skipped", () => {});\n`,
    "README.md": "readme\n",
    // reason: canon work test ends with canon check (BR-2227), so the rule the tests name must exist
    "canon/rules/core/README.md": "---\ncode: [src]\n---\n# core\n\n## 术语\n\n- **x**：y\n\n## 业务\n\n- **x**：y\n",
    [`canon/rules/core/${rule}.md`]: ruleText("x"),
    ...extra,
  });
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "fixture");
  const wt = startNew(root, "work test").worktree;
  // what the ledger holds for the two test files that name the rule: e runs it, f has it only in a skipped test (BR-2005, BR-2337)
  const db = ws(root).db;
  const named = (runs: boolean) => [{ suites: [], classname: "", name: `${rule}: names the rule`, runs }];
  recordReport(db, "src/e.test.ts", sh(root, "hash-object", "src/e.test.ts"), named(true), "test_command");
  recordReport(db, "src/f.test.ts", sh(root, "hash-object", "src/f.test.ts"), named(false), "test_command");
  return { root, wt };
}

const reasons = (wt: string) => {
  const r = selectTests(ws(wt), false);
  if (!r.ok) throw new Error(r.error.message);
  return Object.fromEntries(r.value.selected.map((s) => [s.file, s.reasons.join("; ")]));
};

const runs = (wt: string) => (existsSync(join(wt, "runs.log")) ? readFileSync(join(wt, "runs.log"), "utf8").trim().split("\n") : []);

describe("canon work test selection", () => {
  test("BR-2346: files test_select_command prints are selected with its reasons, next to canon's own", () => {
    const { wt } = fixture();
    write(wt, { "src/a.ts": "export const a = 2;\n" }); // uncommitted counts too
    expect(reasons(wt)).toEqual({
      "src/b.test.ts": "chosen by test_select_command: imports src/a.ts",
      "src/c.test.ts": "chosen by test_select_command: imports src/a.ts (through src/b.ts)",
    });
    write(wt, { "src/b.test.ts": "export {};\n" });
    expect(reasons(wt)["src/b.test.ts"]).toBe("changed; chosen by test_select_command: imports src/a.ts");
  });

  test("BR-2346: test_select_command gets every changed path on standard input: committed, uncommitted, untracked and deleted", () => {
    const { wt } = fixture();
    write(wt, { "docs/committed.md": "x\n" });
    sh(wt, "add", "-A");
    sh(wt, "commit", "-qm", "committed");
    write(wt, { "README.md": "changed\n", "docs/untracked.md": "x\n" });
    sh(wt, "rm", "-q", "src/d.test.ts");
    expect(selectTests(ws(wt), false).ok).toBe(true);
    const stdin = readFileSync(join(wt, "select-stdin.log"), "utf8").trim().split("\n").filter((l) => !l.startsWith("canon/changes/"));
    expect(stdin.sort()).toEqual(["README.md", "docs/committed.md", "docs/untracked.md", "src/d.test.ts"]);
  });

  test("BR-2346: files not matching tests or not existing, and a command that fails, are exit 4 with the cause and no test run", () => {
    const { wt } = fixture();
    write(wt, { "README.md": "changed\n", "select.sh": 'cat > /dev/null\nprintf "src/a.ts\\nsrc/gone.test.ts\\nsrc/d.test.ts\\n"\n' });
    const bad = canon(wt, "work", "test");
    expect(bad.code).toBe(4);
    expect(bad.err).toContain("test_select_command printed 2 path(s) that are not existing files matching `tests`: src/a.ts, src/gone.test.ts");
    write(wt, { "select.sh": 'cat > /dev/null\necho "select exploded" >&2\nexit 3\n' });
    const failed = canon(wt, "work", "test");
    expect(failed.code).toBe(4);
    expect(failed.err).toContain("test_select_command exited 3");
    expect(failed.err).toContain("select exploded");
    expect(runs(wt)).toEqual([]);
  });

  test("BR-2346: what the command prints on standard error is shown, and an empty answer selects nothing from it", () => {
    const { wt } = fixture();
    write(wt, { "README.md": "changed\n", "select.sh": 'cat > /dev/null\necho "2 file(s) spawn the CLI" >&2\n' });
    const r = canon(wt, "work", "test");
    expect(r.code).toBe(0);
    expect(r.out).toContain("test_select_command: 2 file(s) spawn the CLI");
    expect(r.out).toContain("0 test file(s) related");
  });

  test("BR-2346: without test_select_command canon says so on every run, selects only changed test files, named rules and always_tests, and --all is unchanged", () => {
    const { wt } = fixture();
    write(wt, { "canon/config.yaml": 'floor: "true"\ntests: ["src/**/*.test.ts"]\ntest_command: "sh wrap.sh {file} {report}"\n', "src/a.ts": "export const a = 2;\n" });
    const r = canon(wt, "work", "test");
    expect(r.out).toContain("no test_select_command configured: selecting only changed test files, test files whose tests name a touched rule, and always_tests; selecting by imports was removed (D-64)");
    expect(r.out).toContain("0 test file(s) related");
    const all = canon(wt, "work", "test", "--all");
    expect(all.out).toContain("every test file");
    expect(all.out).not.toContain("no test_select_command configured");
  });

  test("BR-2157: a changed test file is selected as changed, an untracked one too", () => {
    const { wt } = fixture();
    write(wt, { "src/d.test.ts": "export const d = 1;\n" });
    sh(wt, "commit", "-qam", "edit d");
    write(wt, { "src/g.test.ts": "export {};\n" });
    expect(reasons(wt)).toEqual({ "src/d.test.ts": "changed", "src/g.test.ts": "changed" });
  });

  test("BR-2157: a changed rule file selects the tests whose report has a running test naming it, not skipped ones, and not a file with no report", () => {
    const { wt } = fixture();
    write(wt, { [`canon/rules/core/${rule}.md`]: ruleText("y") });
    expect(reasons(wt)).toEqual({ "src/e.test.ts": `names ${rule}` });
  });

  test("BR-2157: a change file's rules count as touched rules", () => {
    const { wt } = fixture();
    const dir = join(wt, "canon/changes");
    const file = join(dir, readdirSync(dir).find((f) => f.endsWith(".md"))!);
    writeFileSync(file, readFileSync(file, "utf8").replace("rules: []", `rules:\n  - ${rule}`));
    expect(reasons(wt)).toEqual({ "src/e.test.ts": `names ${rule}` });
  });

  test("BR-2157: a change no test imports and no rule names selects nothing, and the CLI says why", () => {
    const { wt } = fixture();
    write(wt, { "README.md": "changed\n" });
    expect(reasons(wt)).toEqual({});
    const r = canon(wt, "work", "test");
    expect(r.code).toBe(0);
    expect(r.out).toContain("0 test file(s) related to this change");
    expect(r.out).toContain("Not selected:");
    expect(r.out).toContain("nothing to run");
    expect(runs(wt)).toEqual([]);
  });

  test("BR-2157: test files named on the command line run instead of the selection, reason named on the command line", () => {
    const { wt } = fixture();
    write(wt, { "src/a.ts": "export const a = 2;\n" }); // the selection would pick b.test.ts and c.test.ts
    const r = canon(wt, "work", "test", "src/d.test.ts");
    expect(r.code).toBe(0);
    expect(r.out).toContain("1 test file(s) named on the command line");
    expect(runs(wt)).toEqual(["src/d.test.ts"]);
    expect(selectTests(ws(wt), false, ["src/e.test.ts", "src/d.test.ts"]).ok).toBe(true);
    const sel = selectTests(ws(wt), false, ["src/e.test.ts", "src/d.test.ts"]);
    expect(sel.ok && sel.value.selected.map((s) => [s.file, s.reasons.join("; ")])).toEqual([["src/d.test.ts", "named on the command line"], ["src/e.test.ts", "named on the command line"]]);
  });

  test("BR-2157: a named path that is no test file of the project, or named files together with --all, exit 2 and run nothing", () => {
    const { wt } = fixture();
    const bad = canon(wt, "work", "test", "README.md", "src/d.test.ts");
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("not test files of this project");
    expect(bad.err).toContain("README.md");
    const both = canon(wt, "work", "test", "--all", "src/d.test.ts");
    expect(both.code).toBe(2);
    expect(both.err).toContain("not both");
    expect(runs(wt)).toEqual([]);
  });

  test("BR-2157: the CLI lists each selected file with its reason before running", () => {
    const { wt } = fixture();
    write(wt, { "src/a.ts": "export const a = 2;\n" });
    const r = canon(wt, "work", "test");
    expect(r.out).toMatch(/src\/c\.test\.ts\s+chosen by test_select_command: imports src\/a\.ts \(through src\/b\.ts\)/);
    expect(r.out.indexOf("chosen by test_select_command")).toBeLessThan(r.out.indexOf("pass "));
  });
});

describe("canon work test runs", () => {
  test("BR-2158: each selected file runs in its own test_command, and all passing exits 0 with a summary", () => {
    const { wt } = fixture();
    write(wt, { "src/a.ts": "export const a = 2;\n" });
    const r = canon(wt, "work", "test");
    expect(r.code).toBe(0);
    expect(runs(wt)).toEqual(["src/b.test.ts", "src/c.test.ts"]);
    expect(r.out).toMatch(/pass\s+\d+\.\ds\s+src\/b\.test\.ts/);
    expect(r.out).toMatch(/2 file\(s\): 2 passed, 0 failed, \d+\.\ds/);
  });

  test("BR-2158: a failing file is marked with its exit code and output, listed again, and the command exits 1", () => {
    const { wt } = fixture();
    write(wt, { "src/a.ts": "export const a = 2;\n", "src/c.test.ts": 'import { b } from "./b.ts";\n// FAILME\n' });
    const r = canon(wt, "work", "test");
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/FAIL\s+\d+\.\ds\s+src\/c\.test\.ts \(exit 1\)/);
    expect(r.out).toContain("boom in src/c.test.ts");
    expect(r.out).toContain("1 passed, 1 failed");
    expect(r.out).toContain("failed: src/c.test.ts");
    const ev = ws(wt).db.db.query<{ detail: string }, []>("SELECT detail FROM events WHERE kind = 'work.test' ORDER BY id").all();
    expect(JSON.parse(ev.at(-1)!.detail)).toMatchObject({ all: false, files: 2, failed: 1 });
  });

  test("BR-2158: a failing file shows only the last 40 lines of its output, and the summary counts files, passes, failures and time", () => {
    const { wt } = fixture();
    write(wt, { "run.sh": 'case "$1" in *c.test.ts) seq 1 50; exit 3;; esac\n', "src/a.ts": "export const a = 2;\n" });
    const r = canon(wt, "work", "test");
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/FAIL\s+\d+\.\ds\s+src\/c\.test\.ts \(exit 3\)/);
    const shown = r.out.split("\n").filter((l) => /^ {4}\d+$/.test(l)).map((l) => Number(l.trim()));
    expect(shown).toEqual(Array.from({ length: 40 }, (_, i) => i + 11));
    expect(r.out).toMatch(/\n2 file\(s\): 1 passed, 1 failed, \d+\.\ds, at most 1 at once\nfailed: src\/c\.test\.ts\n/);
  });

  test("BR-2158: a run that selects nothing runs no command and still records one work.test event", () => {
    const { wt } = fixture();
    const r = canon(wt, "work", "test");
    expect(r.code).toBe(0);
    expect(r.out).toContain("nothing to run");
    expect(runs(wt)).toEqual([]);
    const ev = ws(wt).db.db.query<{ subject: string | null; detail: string }, []>("SELECT subject, detail FROM events WHERE kind = 'work.test' ORDER BY id").all();
    expect(ev.length).toBe(1);
    expect(JSON.parse(ev[0]!.detail)).toMatchObject({ all: false, files: 0, failed: 0, typecheck: null, check: 0 });
    expect(ev[0]!.subject).toBe("C-1");
  });

  test("BR-2158: the path is quoted for the shell", () => {
    expect(commandFor("bun test {file}", "src/it's.test.ts")).toBe(`bun test 'src/it'\\''s.test.ts'`);
  });

  test("BR-2160: {file} and {report} are replaced, each quoted for the shell", () => {
    expect(commandFor("bun test {file} --reporter-outfile={report}", "src/a.test.ts", "/tmp/r x/report.xml")).toBe("bun test 'src/a.test.ts' --reporter-outfile='/tmp/r x/report.xml'");
    expect(commandFor("bun test {file} --reporter-outfile={report}", "src/a.test.ts")).toBe("bun test 'src/a.test.ts' --reporter-outfile={report}");
  });

  test("BR-2159: --all runs every test file even when nothing is related", () => {
    const { wt } = fixture();
    const r = canon(wt, "work", "test", "--all");
    expect(r.code).toBe(0);
    expect(r.out).toContain("every test file, 5");
    expect(runs(wt)).toEqual(["src/b.test.ts", "src/c.test.ts", "src/d.test.ts", "src/e.test.ts", "src/f.test.ts"]);
  });

  test("BR-2159: of 3 test files, a change that test_select_command maps to one runs 1 without --all and 3 with it", () => {
    const root = project();
    write(root, {
      "canon/config.yaml": 'floor: "true"\ntests: ["src/**/*.test.ts"]\ntest_command: "sh wrap.sh {file} {report}"\ntest_select_command: "sh select.sh"\n',
      "run.sh": 'echo "$1" >> runs.log\n',
      "wrap.sh": WRAP_SH,
      "select.sh": 'cat > /dev/null\necho "src/one.test.ts\\timports src/a.ts"\n',
      ".gitignore": "runs.log\n",
      "src/a.ts": "export const a = 1;\n",
      "src/one.test.ts": 'import { a } from "./a.ts";\n',
      "src/two.test.ts": "export {};\n",
      "src/three.test.ts": "export {};\n",
    });
    sh(root, "add", "-A");
    sh(root, "commit", "-qm", "three tests");
    const wt = startNew(root, "three").worktree;
    write(wt, { "src/a.ts": "export const a = 2;\n" });
    expect(canon(wt, "work", "test").code).toBe(0);
    expect(runs(wt)).toEqual(["src/one.test.ts"]);
    writeFileSync(join(wt, "runs.log"), "");
    const all = canon(wt, "work", "test", "--all");
    expect(all.code).toBe(0);
    expect(all.out.split("\n")[0]).toContain("every test file, 3");
    expect(runs(wt).sort()).toEqual(["src/one.test.ts", "src/three.test.ts", "src/two.test.ts"]);
  });

  test("BR-2160: without test_command canon work test exits 2 and says what to write", () => {
    const { wt } = fixture();
    write(wt, { "canon/config.yaml": 'floor: "true"\ntests: ["src/**/*.test.ts"]\n' });
    const r = canon(wt, "work", "test");
    expect(r.code).toBe(2);
    expect(r.err).toContain('test_command: "bun test {file} --reporter=junit --reporter-outfile={report}"');
    expect(canon(wt, "check").code).not.toBe(2);
  });
});

/** The fixture with `typecheck_command: "sh tc.sh"`; tc.sh logs its run and fails with exit 2 while TYPEFAIL exists. */
function typecheckFixture() {
  const f = fixture();
  write(f.wt, {
    "canon/config.yaml": 'floor: "true"\ntests: ["src/**/*.test.ts"]\ntest_command: "sh wrap.sh {file} {report}"\ntest_select_command: "sh select.sh"\ntypecheck_command: "sh tc.sh"\n',
    "tc.sh": 'echo typecheck >> runs.log\nif [ -e TYPEFAIL ]; then echo "type error in src/a.ts"; exit 2; fi\n',
  });
  sh(f.wt, "add", "-A");
  sh(f.wt, "commit", "-qm", "typecheck");
  return f;
}

const lastEvent = (wt: string) => {
  const ev = ws(wt).db.db.query<{ detail: string }, []>("SELECT detail FROM events WHERE kind = 'work.test' ORDER BY id").all();
  return JSON.parse(ev.at(-1)!.detail) as Record<string, unknown>;
};

describe("a landing after canon work test", () => {
  test("BR-2463: failures canon work test left on the branch are said as a note and the landing revalidates the selected files after recovery", () => {
    const flag = join(mkdtempSync(join(tmpdir(), "canon-flaky-")), "fail");
    const { root, wt } = fixture(undefined, { "run.sh": `echo "$1" >> runs.log\nif [ -e ${flag} ]; then echo "flaky in $1"; exit 1; fi\n` });
    write(wt, { "src/a.ts": "export const a = 2;\n" });
    sh(wt, "add", "-A");
    sh(wt, "commit", "-qm", "a changes");
    writeFileSync(flag, "");
    expect(canon(wt, "work", "test").code).toBe(1);
    rmSync(flag); // Recover the test command while retaining the recorded branch failure.
    const landed = canon(wt, "work", "land");
    expect(landed.code).toBe(0);
    expect(landed.out).toContain("note: canon work test on this branch left failures not run again since: 2 test file(s) failed: src/b.test.ts, src/c.test.ts");
    expect(landed.out).toContain("canon work test src/b.test.ts src/c.test.ts");
    expect(sh(root, "log", "-1", "--format=%s", "main")).toContain("a changes"); // queued and landed
  });

  test("BR-2463: a failing run with uncommitted edits is not said", () => {
    const flag = join(mkdtempSync(join(tmpdir(), "canon-flaky-")), "fail");
    const { wt } = fixture(undefined, { "run.sh": `echo "$1" >> runs.log\nif [ -e ${flag} ]; then exit 1; fi\n` });
    write(wt, { "src/a.ts": "export const a = 2;\n" });
    writeFileSync(flag, "");
    expect(canon(wt, "work", "test").code).toBe(1); // uncommitted edits: this run tested no commit
    sh(wt, "add", "-A");
    sh(wt, "commit", "-qm", "a changes");
    rmSync(flag);
    const landed = canon(wt, "work", "land");
    expect(landed.code).toBe(0);
    expect(landed.out).not.toContain("left failures not run again");
  });

  test("BR-2463: a commit made after a failing run does not clear the note; only a passing run of those files on the branch does", () => {
    const flag = join(mkdtempSync(join(tmpdir(), "canon-flaky-")), "fail");
    const { wt } = fixture(undefined, { "run.sh": `echo "$1" >> runs.log\nif [ -e ${flag} ]; then exit 1; fi\n` });
    write(wt, { "src/a.ts": "export const a = 2;\n" });
    sh(wt, "add", "-A");
    sh(wt, "commit", "-qm", "a changes");
    writeFileSync(flag, "");
    expect(canon(wt, "work", "test").code).toBe(1);
    rmSync(flag);
    write(wt, { "README.md": "a doc edit after the tests\n" });
    sh(wt, "commit", "-qam", "docs only");
    const landed = canon(wt, "work", "land");
    expect(landed.code).toBe(0);
    expect(landed.out).toContain("not run again since: 2 test file(s) failed: src/b.test.ts, src/c.test.ts");
  });

  test("BR-2463: files a passing rerun cleared are no longer said; the files still failing are", () => {
    const flag = join(mkdtempSync(join(tmpdir(), "canon-flaky-")), "fail");
    const { wt } = fixture(undefined, { "run.sh": `echo "$1" >> runs.log\nif [ -e ${flag} ]; then exit 1; fi\n` });
    write(wt, { "src/a.ts": "export const a = 2;\n" });
    sh(wt, "add", "-A");
    sh(wt, "commit", "-qm", "a changes");
    writeFileSync(flag, "");
    expect(canon(wt, "work", "test").code).toBe(1);
    rmSync(flag);
    expect(canon(wt, "work", "test", "src/c.test.ts").code).toBe(0);
    const landed = canon(wt, "work", "land");
    expect(landed.code).toBe(0);
    expect(landed.out).toContain("left failures not run again since: 1 test file(s) failed: src/b.test.ts");
    expect(landed.out).toContain("canon work test src/b.test.ts");
  });
});

describe("canon work test time limit", () => {
  test("BR-2466: a run past test_timeout_minutes is stopped like a signal stops it, fails with exit 1 and names the slowest files and the load", () => {
    // reason: the limit is what is tested, not its length: 0.05 minutes (3 s) stands in for the default 30 (BR-2466)
    const config = `floor: "true"\ntests: ["src/**/*.test.ts"]\ntest_command: "sh wrap.sh {file} {report}"\ntest_select_command: "sh select.sh"\ntest_jobs: 1\ntest_timeout_minutes: 0.05\n`;
    const { wt } = fixture(undefined, { "canon/config.yaml": config, "run.sh": 'echo "$1" >> runs.log\ncase "$1" in *c.test.ts) sleep 30;; esac\n' });
    write(wt, { "src/a.ts": "export const a = 2;\n" });
    const t0 = Date.now();
    const r = canon(wt, "work", "test");
    expect(r.code).toBe(1);
    expect(Date.now() - t0).toBeLessThan(25_000); // stopped near the limit, not after the 30 s the file would take
    expect(r.out).toContain("canon work test ran past test_timeout_minutes (0.05) and was stopped: 1 test file(s) were running, 0 not started");
    expect(r.out).toMatch(/slowest that ended: src\/b\.test\.ts \d/);
    expect(r.out).toMatch(/load at the start [\d.]+, now [\d.]+ on \d+ CPUs/);
    const e = ws(wt).db.db.query<{ d: string }, []>("SELECT detail AS d FROM events WHERE kind = 'work.test' ORDER BY id DESC LIMIT 1").get()!;
    expect(JSON.parse(e.d)).toMatchObject({ timedOut: true, ranFiles: ["src/b.test.ts"], failedFiles: [] });
  });

  test("BR-2466: the report tells a busy machine from a slow suite by the load against the CPUs", () => {
    const ended = [{ file: "a.test.ts", ms: 1000 }, { file: "b.test.ts", ms: 9000 }];
    const busy = timeoutReport(30, ended, 2, 3, { load: 15.6, cpus: 8 }, { load: 12, cpus: 8 });
    expect(busy[1]).toBe("slowest that ended: b.test.ts 9.0s, a.test.ts 1.0s");
    expect(busy[2]).toContain("the machine was busier than its CPUs");
    const quiet = timeoutReport(30, ended, 2, 3, { load: 3, cpus: 8 }, { load: 4, cpus: 8 });
    expect(quiet[2]).toContain("the suite itself is too slow");
    expect(timeoutReport(30, ended, 0, 0, { load: 8, cpus: 8 }, { load: 8, cpus: 8 })[2]).toContain("the suite itself is too slow"); // equal is not over
  });
});

describe("canon work test type check and canon check", () => {
  test("BR-2226: typecheck_command runs once before the selected tests, and passing it exits 0", () => {
    const { wt } = typecheckFixture();
    write(wt, { "src/a.ts": "export const a = 2;\n" });
    const r = canon(wt, "work", "test");
    expect(r.code).toBe(0);
    expect(runs(wt)).toEqual(["typecheck", "src/b.test.ts", "src/c.test.ts"]);
    expect(r.out).toMatch(/pass\s+\d+\.\ds\s+typecheck\n/);
    expect(lastEvent(wt)).toMatchObject({ typecheck: 0, failed: 0, check: 0 });
  });

  test("BR-2226: a failing type check still runs the tests, shows its output and exits 1", () => {
    const { wt } = typecheckFixture();
    write(wt, { "src/a.ts": "export const a = 2;\n", TYPEFAIL: "" });
    const r = canon(wt, "work", "test");
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/FAIL\s+\d+\.\ds\s+typecheck \(exit 2\)/);
    expect(r.out).toContain("    type error in src/a.ts");
    expect(runs(wt)).toEqual(["typecheck", "src/b.test.ts", "src/c.test.ts"]);
    expect(r.out).toContain("2 file(s): 2 passed, 0 failed");
    expect(r.out).toContain("typecheck failed (exit 2)");
    expect(lastEvent(wt)).toMatchObject({ files: 2, failed: 0, typecheck: 2 });
  });

  test("BR-2226: the type check runs when nothing is selected and with --all, and its failure still exits 1", () => {
    const { wt } = typecheckFixture();
    write(wt, { TYPEFAIL: "" });
    const r = canon(wt, "work", "test");
    expect(r.out).toContain("nothing to run");
    expect(runs(wt)).toEqual(["typecheck"]);
    expect(r.code).toBe(1);
    writeFileSync(join(wt, "runs.log"), "");
    expect(canon(wt, "work", "test", "--all").code).toBe(1);
    expect(runs(wt)[0]).toBe("typecheck");
  });

  test("BR-2226: without typecheck_command no type check runs or is printed; a non-string value is a config error", () => {
    const { wt } = fixture();
    write(wt, { "src/a.ts": "export const a = 2;\n" });
    const r = canon(wt, "work", "test");
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("typecheck");
    expect(lastEvent(wt)).toMatchObject({ typecheck: null });
    write(wt, { "canon/config.yaml": 'floor: "true"\ntests: ["src/**/*.test.ts"]\ntest_command: "sh wrap.sh {file} {report}"\ntest_select_command: "sh select.sh"\ntypecheck_command: 3\n' });
    const bad = canon(wt, "work", "test");
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("typecheck_command");
  });

  test("BR-2227: canon check findings are listed after passing tests and exit 1; none prints ok", () => {
    const { wt } = fixture();
    write(wt, { "src/a.ts": "export const a = 2;\n" });
    const clean = canon(wt, "work", "test");
    expect(clean.code).toBe(0);
    expect(clean.out).toContain("canon check: ok");
    write(wt, { [`canon/rules/core/${rule}.md`]: ruleText("x").replace("- a → b", "- a → b, see BR-999") });
    const r = canon(wt, "work", "test");
    expect(r.code).toBe(1);
    expect(r.out).toContain("3 file(s): 3 passed, 0 failed");
    expect(r.out).toMatch(/ref-dangling\s+canon\/rules\/core\/BR-7\.md: names BR-999, which does not exist/);
    expect(r.out).toContain("canon check: 1 finding(s)");
    expect(r.out.indexOf("canon check: 1 finding(s)")).toBeGreaterThan(r.out.lastIndexOf("pass "));
    expect(lastEvent(wt)).toMatchObject({ failed: 0, check: 1 });
  });

  test("BR-2109: a canon check note is printed by canon work test and does not fail it", () => {
    const { wt } = fixture();
    write(wt, { "canon/decisions/D-1.md": "---\nid: D-1\ntitle: d\nstatus: accepted\n---\n\n## 背景\n\nx\n\n## 方案\n\n1. A：采用。\n\n## 决定\n\nA\n\n## 后果\n\nx\n" });
    const r = canon(wt, "work", "test");
    expect(r.code).toBe(0);
    expect(r.out).toContain("note: canon/decisions/D-1.md: D-1 has 1 option(s) under ## 方案; a choice needs at least two (BR-2109)");
    expect(r.out).toContain("canon check: ok");
  });

  test("BR-2456: a rule whose examples the change edited with no test line changed is listed as landing 待重新执行, a note that does not fail the run; changing a line in its test clears it", () => {
    const { root, wt } = fixture();
    write(wt, { [`canon/rules/core/${rule}.md`]: ruleText("x").replace("- a → b", "- a → c") });
    sh(wt, "commit", "-qam", "examples");
    const r = canon(wt, "work", "test");
    expect(r.code).toBe(0); // a note, not a failure: the landing does not refuse it (D-141)
    expect(r.out).toContain(`evidence: ${rule}: change a line in a running test whose title names ${rule}`);
    expect(r.out).toContain("evidence: 1 rule(s) would land as 待重新执行, with no pass record (BR-2241); a note, not a failure");
    expect(r.out).toContain("canon check: ok");
    expect(lastEvent(wt)).toMatchObject({ evidence: 1 });
    write(wt, { "src/e.test.ts": `it("${rule}: names the rule, now a → c", () => {});\n` });
    sh(wt, "commit", "-qam", "test");
    const fixed = canon(wt, "work", "test");
    expect(fixed.out).not.toContain("evidence:");
    expect(fixed.code).toBe(0);
    expect(canon(root, "work", "test").out).not.toContain("evidence:");
  });

  test("BR-2227: canon check runs when nothing is selected, and failing tests and findings are both reported", () => {
    const { wt } = fixture();
    write(wt, { "canon/notes/N-1.md": "---\nid: N-1\ntitle: n\n---\n\nBR-999\n" });
    const none = canon(wt, "work", "test");
    expect(none.out).toContain("nothing to run");
    expect(none.out).toContain("canon check: 1 finding(s)");
    expect(none.code).toBe(1);
    expect(lastEvent(wt)).toMatchObject({ files: 0, check: 1 });

    write(wt, { "src/a.ts": "export const a = 2;\n", "src/c.test.ts": 'import { b } from "./b.ts";\n// FAILME\n' });
    const both = canon(wt, "work", "test");
    expect(both.code).toBe(1);
    expect(both.out).toContain("failed: src/c.test.ts");
    expect(both.out).toContain("canon check: 1 finding(s)");
  });
});

describe("canon work test review notes", () => {
  const decision = ["D", 1].join("-");
  const other = ["BR", 8].join("-");
  const decisionText = `---\nid: ${decision}\ntitle: d\nstatus: proposed\n---\n\n## 背景\n\nx\n\n## 方案\n\n1. A：采用。\n2. B：否决。\n\n## 决定\n\nA\n\n## 后果\n\nx\n`;
  /** Records the notes a landing's review left on the given documents, as land.ok stores them (BR-2145). */
  const leaveNotes = (root: string, reviewed: string[], notes: string[]) => ws(root).db.event("agent:x", "land.ok", ["C", 90].join("-"), { reviewed, notes });
  const noteLines = (out: string) => out.split("\n").filter((l) => l.startsWith("Open review note on "));

  test("BR-2249: notes on a changed rule and on a changed decision are listed after canon check, and the run still exits 0", () => {
    const { root, wt } = fixture();
    leaveNotes(root, [rule, decision], [`${rule}: 例子缺少边界另一侧`, `${decision}: 方案缺少来源`]);
    write(wt, { [`canon/rules/core/${rule}.md`]: ruleText("y"), [`canon/decisions/${decision}.md`]: decisionText });
    const r = canon(wt, "work", "test");
    expect(r.code).toBe(0);
    const today = new Date().toISOString().slice(0, 10);
    expect(noteLines(r.out)).toEqual([`Open review note on ${rule}: ${rule}: 例子缺少边界另一侧 (C-90, ${today})`, `Open review note on ${decision}: ${decision}: 方案缺少来源 (C-90, ${today})`]);
    expect(r.out.indexOf("Open review note on")).toBeGreaterThan(r.out.indexOf("canon check: ok"));
    expect(r.out).toContain("a hint, not a failure");
  });

  test("BR-2249: a rule only listed in the change's rules: counts; a rule the change does not touch is not listed", () => {
    const { root, wt } = fixture();
    leaveNotes(root, [rule, other], [`${rule}: 例子缺少边界另一侧`, `${other}: 标题太长`]);
    const changes = join(wt, "canon/changes");
    const file = join(changes, readdirSync(changes)[0]!);
    writeFileSync(file, readFileSync(file, "utf8").replace("rules: []", `rules:\n  - ${rule}`));
    const r = canon(wt, "work", "test");
    expect(noteLines(r.out).map((l) => l.split(":")[0])).toEqual([`Open review note on ${rule}`]);
  });

  test("BR-2249: no open note on what the change touches prints nothing; a failing test still exits 1 with the notes listed", () => {
    const { root, wt } = fixture();
    write(wt, { "src/a.ts": "export const a = 2;\n" });
    const quiet = canon(wt, "work", "test");
    expect(quiet.code).toBe(0);
    expect(quiet.out).not.toContain("Open review note");
    leaveNotes(root, [rule], [`${rule}: 例子缺少边界另一侧`]);
    write(wt, { [`canon/rules/core/${rule}.md`]: ruleText("y"), "src/e.test.ts": `it("${rule}: names the rule", () => {});\n// FAILME\n` });
    const failing = canon(wt, "work", "test");
    expect(failing.code).toBe(1);
    expect(noteLines(failing.out)).toHaveLength(1);
  });
});

describe("canon work test session text budget", () => {
  const hint = (err: string) => err.split("\n").filter((l) => l.startsWith("hint session-text:"));

  test("BR-2257: canon work test prints the over-budget hint on stderr and exits as it would without it", () => {
    const { wt } = fixture();
    const quiet = canon(wt, "work", "test");
    expect([quiet.code, hint(quiet.err)]).toEqual([0, []]);
    write(wt, { "canon/config.yaml": `floor: "true"\ntests: ["src/**/*.test.ts"]\ntest_command: "sh wrap.sh {file} {report}"\ntest_select_command: "sh select.sh"\nsession_text_budget: 1\n` });
    const r = canon(wt, "work", "test");
    expect(r.code).toBe(0);
    expect(hint(r.err)).toHaveLength(1);
    expect(hint(r.err)[0]).toContain("over session_text_budget 1 ");
  });
});

/** The fixture with `always_tests` set to `globs` (a YAML value), committed in the change's worktree. */
function alwaysFixture(globs: string, extra: Record<string, string> = {}) {
  const f = fixture();
  write(f.wt, { "canon/config.yaml": `floor: "true"\ntests: ["src/**/*.test.ts"]\ntest_command: "sh wrap.sh {file} {report}"\ntest_select_command: "sh select.sh"\nalways_tests: ${globs}\n`, ...extra });
  sh(f.wt, "add", "-A");
  sh(f.wt, "commit", "-qm", "always_tests");
  return f;
}

describe("canon work test always_tests", () => {
  test("BR-2297 BR-2157: an always_tests file is selected and run when the change touches nothing related, reason always", () => {
    const { wt } = alwaysFixture('["src/d.test.ts"]');
    write(wt, { "README.md": "changed\n" });
    expect(reasons(wt)).toEqual({ "src/d.test.ts": "always" });
    const r = canon(wt, "work", "test");
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/src\/d\.test\.ts\s+always/);
    expect(runs(wt)).toEqual(["src/d.test.ts"]);
  });

  test("BR-2297: without always_tests the same change selects nothing", () => {
    const { wt } = fixture();
    write(wt, { "README.md": "changed\n" });
    expect(reasons(wt)).toEqual({});
  });

  test("BR-2297: a changed always_tests file lists always after changed; a glob selects every file it matches", () => {
    const { wt } = alwaysFixture('["src/**/scan-*.test.ts"]', { "src/x/scan-a.test.ts": "export {};\n", "src/y/scan-b.test.ts": "export {};\n" });
    expect(reasons(wt)).toEqual({ "src/x/scan-a.test.ts": "changed; always", "src/y/scan-b.test.ts": "changed; always" });
  });

  test("BR-2297 BR-2158 BR-2227: a glob that matches no test file, missing or outside tests, is printed and exits 1 while the rest still runs", () => {
    const { wt } = alwaysFixture('["src/d.test.ts", "src/gone.test.ts", "tools/x.test.ts"]', { "tools/x.test.ts": "export {};\n" });
    const r = canon(wt, "work", "test");
    expect(r.code).toBe(1);
    expect(r.out).toContain('always_tests: "src/gone.test.ts" matches no test file');
    expect(r.out).toContain('always_tests: "tools/x.test.ts" matches no test file');
    expect(r.out).not.toContain('always_tests: "src/d.test.ts"');
    expect(runs(wt)).toEqual(["src/d.test.ts"]);
    expect(lastEvent(wt)).toMatchObject({ unmatched: 2 });
  });

  test("BR-2297: with --all every test file still runs, the unmatched glob is still printed and exits 1", () => {
    const { wt } = alwaysFixture('["src/gone.test.ts"]');
    const r = canon(wt, "work", "test", "--all");
    expect(r.code).toBe(1);
    expect(r.out).toContain('always_tests: "src/gone.test.ts" matches no test file');
    expect(runs(wt)).toEqual(["src/b.test.ts", "src/c.test.ts", "src/d.test.ts", "src/e.test.ts", "src/f.test.ts"]);
  });

  test("BR-2297 BR-2045: always_tests that is not a list of non-empty strings fails every command with exit 2", () => {
    const { wt } = fixture();
    for (const bad of ['"src/d.test.ts"', "[3]", '[""]']) {
      write(wt, { "canon/config.yaml": `floor: "true"\ntests: ["src/**/*.test.ts"]\ntest_command: "sh wrap.sh {file} {report}"\ntest_select_command: "sh select.sh"\nalways_tests: ${bad}\n` });
      const r = canon(wt, "check");
      expect(r.code).toBe(2);
      expect(r.err).toContain("always_tests");
    }
    write(wt, { "canon/config.yaml": 'floor: "true"\ntests: ["src/**/*.test.ts"]\ntest_command: "sh wrap.sh {file} {report}"\ntest_select_command: "sh select.sh"\nalways_tests: null\n' });
    expect(canon(wt, "check").code).not.toBe(2);
  });
});

/** A machine whose CPU counters show `idle` of 8 CPUs idle at every look. */
function fakeCpu(idleCpus: number) {
  let idle = 0;
  let total = 0;
  return (): CpuSample => {
    idle += idleCpus * 100;
    total += 800;
    return { idle, total, count: 8 };
  };
}

/** The fixture's worktree with `n` test files `src/t<i>.test.ts` that import the changed `src/a.ts`, run by `script`. */
function jobsFixture(n: number, script: string, testJobs: string, extra = "") {
  const { wt } = fixture("sh wrap.sh {file} {report}");
  const tests = Object.fromEntries(Array.from({ length: n }, (_, i) => [`src/t${i + 1}.test.ts`, 'import "./a.ts";\n']));
  write(wt, { ...tests, "run.sh": script, "select.sh": "cat > /dev/null\n", "src/a.ts": "export const a = 2;\n", "canon/config.yaml": `floor: "true"\ntests: ["src/**/*.test.ts"]\ntest_command: "sh wrap.sh {file} {report}"\ntest_select_command: "sh select.sh"\ntest_jobs: ${testJobs}\n${extra}` });
  // only the t files are meant to run here: b.test.ts and c.test.ts go, and select.sh selects nothing
  sh(wt, "rm", "-q", "src/b.test.ts", "src/c.test.ts");
  return wt;
}

/** The deps of an idle machine whose signals are an emitter; stopping is the real one, which only signals groups the run started. */
function fakeDeps(over: Partial<WorkTestDeps> = {}) {
  const signals = new EventEmitter();
  const exits: number[] = [];
  const d: WorkTestDeps = {
    ...machineDeps,
    readCpu: fakeCpu(6),
    tickMs: 40,
    graceMs: 300,
    parallelism: () => 8,
    signals: { on: (s, f) => signals.on(s, f), off: (s, f) => signals.off(s, f) },
    exit: (c) => void exits.push(c),
    // reason: a test never queues in the real machine-wide directory (BR-2577)
    // reason: the fake holders' pids are not in the real process table, so no process counts as gone here (BR-2577)
    slots: { ...machineSlots, dir: mkdtempSync(join(tmpdir(), "canon-slots-")), pollMs: 30, gone: () => false },
    // reason: nor does a test wait on the real machine's load or queue (BR-2630); an idle machine unless the test says otherwise
    load: { ...machineLoad, dir: mkdtempSync(join(tmpdir(), "canon-load-")), pollMs: 30, gone: () => false, read: () => ({ load5: 1, cpus: 8 }) },
    ...over,
  };
  return { d, signals, exits };
}

async function runWorkTest(wt: string, d: WorkTestDeps): Promise<{ lines: string[]; result: WorkTestResult }> {
  const lines: string[] = [];
  const r = await workTest(ws(wt), false, (l) => lines.push(l), d);
  if (!r.ok) throw new Error(r.error.message);
  return { lines, result: r.value };
}

/** Each file sleeps `$SLEEP`, so files started within one window overlap; files named *slow* sleep longer. */
const sleeper = 'echo "$1" >> runs.log\ncase "$1" in *t1*) sleep 0.6;; *) sleep 0.25;; esac\n';

/**
 * Like `sleeper`, but the order comes from marker files, not from how long each file sleeps (a loaded machine
 * stretches sleeps by more than any margin): t1 ends only after t2, t3 and t4 have ended; t2 and t3 end only
 * after t1, t2 and t3 have all started (so three really ran together); t4 ends at once. Each wait stops after 60 s.
 */
const ordered = [
  'echo "$1" >> runs.log',
  'n=$(basename "$1" .test.ts)',
  'touch "started.$n"',
  'wait_for() { i=0; for f in "$@"; do while [ ! -e "$f" ] && [ $i -lt 1200 ]; do sleep 0.05; i=$((i + 1)); done; done; }',
  'case "$n" in',
  '  t1) wait_for ended.t2 ended.t3 ended.t4;;',
  '  t2|t3) wait_for started.t1 started.t2 started.t3;;',
  'esac',
  'touch "ended.$n"',
  "",
].join("\n");

describe("canon work test runs several files at once", () => {
  test("BR-2302 BR-2158: on an idle machine up to the cap run together, results print as files end, the summary says how many ran at once", async () => {
    const wt = jobsFixture(4, ordered, "3");
    const { lines, result } = await runWorkTest(wt, fakeDeps().d);
    expect(lines).toContain("test files: up to 3 at once (test_jobs 3, 8 CPUs), another one only while at least 1 CPU is idle");
    const ended = lines.filter((l) => /^pass /.test(l)).map((l) => l.trim().split(/\s+/).at(-1));
    expect(ended.at(-1)).toBe("src/t1.test.ts"); // t1 is the slow one, started first and printed last
    expect(ended).toHaveLength(4);
    expect(result).toMatchObject({ files: 4, failed: 0 });
    expect(lines.some((l) => /^4 file\(s\): 4 passed, 0 failed, \d+\.\ds, at most 3 at once$/.test(l))).toBe(true);
    expect(lastEvent(wt)).toMatchObject({ jobs: 3, peak: 3, cpu: "ok", rerun: 0, rerunFiles: [], passedAlone: 0, passedAloneFiles: [], rerunSkipped: 0, files: 4 });
  });

  test("BR-2302 BR-2158: a failing file's output stays under its own FAIL line when files run together", async () => {
    const wt = jobsFixture(3, 'echo "$1" >> runs.log\nsleep 0.2\ncase "$1" in *t2*) echo "boom in $1"; exit 1;; esac\n', "1");
    const { lines } = await runWorkTest(wt, fakeDeps().d);
    const i = lines.findIndex((l) => l.startsWith("FAIL") && l.includes("src/t2.test.ts"));
    expect(lines[i + 1]).toBe("    boom in src/t2.test.ts");
  });

  test("BR-2302: on a busy machine files run one at a time", async () => {
    const wt = jobsFixture(4, sleeper, "auto");
    const { result } = await runWorkTest(wt, fakeDeps({ readCpu: fakeCpu(0.01) }).d);
    expect(result.failed).toBe(0);
    expect(lastEvent(wt)).toMatchObject({ peak: 1, jobs: 4 });
  });

  test("BR-2302: test_jobs 1 runs one at a time, says so, and never reads the CPU", async () => {
    const wt = jobsFixture(3, sleeper, "1");
    let looks = 0;
    const { lines } = await runWorkTest(wt, fakeDeps({ readCpu: () => (looks++, undefined) }).d);
    expect(lines).toContain("test files: one at a time (test_jobs 1, 8 CPUs)");
    expect(looks).toBe(0);
    expect(lastEvent(wt)).toMatchObject({ jobs: 1, peak: 1 });
  });

  test("BR-2302: auto on 3 CPUs is one at a time", async () => {
    const wt = jobsFixture(2, sleeper, "auto");
    const { lines } = await runWorkTest(wt, fakeDeps({ parallelism: () => 3 }).d);
    expect(lines).toContain("test files: one at a time (test_jobs auto, 3 CPUs)");
  });

  test("BR-2302: CPU counters that cannot be read at the start mean one at a time, said in one line", async () => {
    const wt = jobsFixture(3, sleeper, "3");
    const { lines } = await runWorkTest(wt, fakeDeps({ readCpu: () => undefined }).d);
    expect(lines).toContain("test files: one at a time (CPU usage cannot be read)");
    expect(lastEvent(wt)).toMatchObject({ peak: 1, cpu: "unreadable" });
  });

  test("BR-2302: counters that stall mid-run print one line and record cpu stalled", async () => {
    const wt = jobsFixture(3, sleeper, "3");
    let n = 0;
    const live = fakeCpu(6);
    const frozen = { idle: 1, total: 1, count: 8 };
    const { lines } = await runWorkTest(wt, fakeDeps({ readCpu: () => (n++ < 1 ? live() : frozen) }).d);
    expect(lines.filter((l) => l.startsWith("CPU time counters did not advance"))).toHaveLength(1);
    expect(lastEvent(wt)).toMatchObject({ cpu: "stalled", peak: 1 });
    expect(Number(lastEvent(wt)["stalledWindows"])).toBeGreaterThan(0);
  });

  test("BR-2302: a run that selects nothing prints no test_jobs line", async () => {
    const wt = jobsFixture(0, sleeper, "3");
    write(wt, { "src/a.ts": "export const a = 1;\n" });
    sh(wt, "checkout", "--", "src/a.ts");
    const { lines } = await runWorkTest(wt, fakeDeps().d);
    expect(lines).toContain("nothing to run");
    expect(lines.some((l) => l.startsWith("test files:"))).toBe(false);
  });

  test("BR-2159: --all runs the same way", async () => {
    const wt = jobsFixture(3, sleeper, "3");
    const lines: string[] = [];
    const r = await workTest(ws(wt), true, (l) => lines.push(l), fakeDeps().d);
    expect(r.ok).toBe(true);
    expect(lines[0]).toContain("every test file");
    expect(lines).toContain("test files: up to 3 at once (test_jobs 3, 8 CPUs), another one only while at least 1 CPU is idle");
  });

  test("BR-2045 BR-2302: test_jobs other than a whole number of at least 1 or lower-case auto fails every command with exit 2", () => {
    const { wt } = fixture();
    for (const bad of ['"3"', "Auto", "0", "-1", "1.5", "many"]) {
      write(wt, { "canon/config.yaml": `floor: "true"\ntests: ["src/**/*.test.ts"]\ntest_command: "sh wrap.sh {file} {report}"\ntest_select_command: "sh select.sh"\ntest_jobs: ${bad}\n` });
      const r = canon(wt, "check");
      expect(r.code).toBe(2);
      expect(r.err).toContain("test_jobs");
    }
    for (const good of ["auto", "3", "null"]) {
      write(wt, { "canon/config.yaml": `floor: "true"\ntests: ["src/**/*.test.ts"]\ntest_command: "sh wrap.sh {file} {report}"\ntest_select_command: "sh select.sh"\ntest_jobs: ${good}\n` });
      expect(canon(wt, "check").code).not.toBe(2);
    }
  });
});

describe("canon work test reruns alone", () => {
  /** Fails when another file ran at the same time: every file marks itself, sleeps, and counts the marks. */
  const clash = 'touch "running.$$"\nsleep 0.4\nn=$(ls running.* | wc -l)\nsleep 0.2\nrm "running.$$"\necho "$1" >> runs.log\nif [ "$n" -gt 1 ]; then echo "clash in $1"; exit 1; fi\n';

  test("BR-2303 BR-2158: files that fail only while running together pass alone and count as passed, once each", async () => {
    const wt = jobsFixture(2, clash, "2");
    const { lines, result } = await runWorkTest(wt, fakeDeps().d);
    expect(lines.filter((l) => l.startsWith("FAIL")).length).toBe(2);
    expect(lines).toContain("rerunning alone 2 file(s) that failed while other files ran");
    expect(lines.filter((l) => /^pass .*\(alone\)$/.test(l)).map((l) => l.trim().split(/\s+/)[2])).toEqual(["src/t1.test.ts", "src/t2.test.ts"]);
    expect(lines).toContain("failed alongside other files, passed alone: src/t1.test.ts, src/t2.test.ts");
    expect(lines.some((l) => /^2 file\(s\): 2 passed, 0 failed, /.test(l))).toBe(true);
    expect(result).toMatchObject({ files: 2, failed: 0 });
    expect(lastEvent(wt)).toMatchObject({ files: 2, failed: 0, rerun: 2, rerunFiles: ["src/t1.test.ts", "src/t2.test.ts"], passedAlone: 2, passedAloneFiles: ["src/t1.test.ts", "src/t2.test.ts"], rerunSkipped: 0 });
  });

  test("BR-2303: a file that still fails alone is a failure, shown with (alone)", async () => {
    const wt = jobsFixture(2, 'sleep 0.3\ncase "$1" in *t2*) echo "real boom"; exit 1;; esac\n', "2");
    const { lines, result } = await runWorkTest(wt, fakeDeps().d);
    expect(lines.some((l) => /^FAIL .*src\/t2\.test\.ts \(alone\) \(exit 1\)$/.test(l))).toBe(true);
    expect(lines).toContain("failed: src/t2.test.ts");
    expect(lines.some((l) => l.startsWith("failed alongside"))).toBe(false);
    expect(result).toMatchObject({ files: 2, failed: 1 });
    expect(lastEvent(wt)).toMatchObject({ rerun: 1, passedAlone: 0, passedAloneFiles: [] });
  });

  test("BR-2303: more than 3 files failing together are not rerun, and all count as failed", async () => {
    const wt = jobsFixture(5, "sleep 0.4\nexit 1\n", "5");
    const { lines, result } = await runWorkTest(wt, fakeDeps().d);
    expect(lines).toContain("not rerunning alone: 5 files failed while other files ran (more than 3), so they count as failed");
    expect(lines.some((l) => l.startsWith("rerunning alone"))).toBe(false);
    expect(result).toMatchObject({ files: 5, failed: 5 });
    expect(lastEvent(wt)).toMatchObject({ rerun: 0, rerunFiles: [], rerunSkipped: 5 });
  });

  test("BR-2303: exactly 3 failing together are rerun", async () => {
    const wt = jobsFixture(3, clash, "3");
    const { lines, result } = await runWorkTest(wt, fakeDeps().d);
    expect(lines).toContain("rerunning alone 3 file(s) that failed while other files ran");
    expect(result).toMatchObject({ files: 3, failed: 0 });
    expect(lastEvent(wt)).toMatchObject({ rerun: 3, passedAlone: 3, rerunSkipped: 0 });
  });

  test("BR-2303: with test_jobs 1 a failing file is not rerun", async () => {
    const wt = jobsFixture(2, 'echo "$1" >> runs.log\ncase "$1" in *t2*) exit 1;; esac\n', "1");
    const { lines, result } = await runWorkTest(wt, fakeDeps().d);
    expect(lines.some((l) => l.startsWith("rerunning alone") || l.startsWith("not rerunning"))).toBe(false);
    expect(runs(wt).filter((r) => r.includes("t2"))).toEqual(["src/t2.test.ts"]);
    expect(result).toMatchObject({ files: 2, failed: 1 });
    expect(lastEvent(wt)).toMatchObject({ rerun: 0 });
  });

  test("BR-2303: a file that fails while it is the only one running is not rerun", async () => {
    const wt = jobsFixture(2, 'echo "$1" >> runs.log\ncase "$1" in *t1*) exit 1;; esac\n', "2");
    // t1 fails at once, before the first window ends and t2 starts
    const { lines } = await runWorkTest(wt, fakeDeps({ tickMs: 5000 }).d);
    expect(lines.some((l) => l.startsWith("rerunning alone"))).toBe(false);
    expect(runs(wt).filter((r) => r.includes("t1"))).toEqual(["src/t1.test.ts"]);
  });
});

describe("canon work test stops on a signal", () => {
  /** Waits until `file` exists. */
  const until = (file: string) => waitFor(`${file} to exist`, () => existsSync(file));
  /** Waits until at least `n` test files have started in `wt` (each touches started.<pid> as its first step). */
  const started = (wt: string, n: number) => waitFor(`${n} test file(s) to start`, () => readdirSync(wt).filter((f) => f.startsWith("started.")).length >= n);

  test("BR-2304: SIGTERM while files run stops them, counts running and not started, skips canon check and exits 143", async () => {
    const wt = jobsFixture(4, `sleep ${HANG_SECONDS} &\necho $! >> "kids.$$"\ntouch "started.$$"\nwait\n`, "2");
    const { d, signals, exits } = fakeDeps();
    const lines: string[] = [];
    const run = workTest(ws(wt), false, (l) => lines.push(l), d);
    // the script writes its kid pid before touching started.<pid>, so 2 started files mean 2 kid files
    await started(wt, 2);
    signals.emit("SIGTERM", "SIGTERM");
    const r = await run;
    expect(exits).toEqual([143]);
    expect(lines).toContain("stopped by SIGTERM: 2 test file(s) were running, 2 not started");
    expect(lines.some((l) => l.startsWith("canon check"))).toBe(false);
    expect(r.ok && r.value.signal).toBe("SIGTERM");
    expect(lastEvent(wt)).toMatchObject({ signal: "SIGTERM", files: 0, failed: 0 });
    const kids = readdirSync(wt).filter((f) => f.startsWith("kids.")).map((f) => Number(readFileSync(join(wt, f), "utf8").trim()));
    expect(kids).toHaveLength(2);
    for (const pid of kids) await waitGone(pid, "the file's own child"); // the files' own children are gone too (a killed process is gone a moment later, not at the instant its parent exits)
  });

  test("BR-2304: SIGHUP is handled like SIGTERM and exits 129; SIGINT exits 130", async () => {
    for (const [sig, code] of [["SIGHUP", 129], ["SIGINT", 130]] as const) {
      const wt = jobsFixture(2, `touch "started.$$"\nsleep ${HANG_SECONDS}\n`, "1");
      const { d, signals, exits } = fakeDeps();
      const lines: string[] = [];
      const run = workTest(ws(wt), false, (l) => lines.push(l), d);
      await started(wt, 1);
      signals.emit(sig, sig);
      await run;
      expect(exits).toEqual([code]);
      expect(lines).toContain(`stopped by ${sig}: 1 test file(s) were running, 1 not started`);
      }
  });

  test("BR-2304: a second signal while the stop waits turns the hurry flag on", async () => {
    const wt = jobsFixture(1, `touch "started.$$"\nsleep ${HANG_SECONDS}\n`, "1");
    let hurriedAtEnd = false;
    let stopping = false;
    const { d, signals } = fakeDeps({
      stop: async (groups, hurried) => {
        stopping = true;
        for (let i = 0; i < 100 && !hurried(); i++) await Bun.sleep(20);
        hurriedAtEnd = hurried();
        // reason: this stop stands in for the real one, so it ends the file groups itself; nothing else would (C-429)
        for (const g of groups) {
          try {
            process.kill(-g, "SIGKILL");
          } catch {
            // already gone
          }
        }
        return undefined;
      },
    });
    const run = workTest(ws(wt), false, () => {}, d);
    await started(wt, 1);
    signals.emit("SIGTERM", "SIGTERM");
    await waitFor("the stop to be waiting", () => stopping); // the second signal comes while it waits
    signals.emit("SIGINT", "SIGINT");
    await run;
    expect(hurriedAtEnd).toBe(true);
  });

  test("BR-2304: a file that ends by a signal after canon was told to stop is no failure and no rerun", async () => {
    const wt = jobsFixture(2, `touch "started.$$"\n${runsUntilKilled}\nkill -INT $$\n`, "2");
    const { d, signals } = fakeDeps();
    const lines: string[] = [];
    const run = workTest(ws(wt), false, (l) => lines.push(l), d);
    await started(wt, 1);
    signals.emit("SIGINT", "SIGINT"); // the files end by a signal after that
    await run;
    expect(lines.some((l) => l.startsWith("FAIL") || l.startsWith("rerunning") || l.startsWith("not rerunning"))).toBe(false);
    expect(lastEvent(wt)).toMatchObject({ signal: "SIGINT", failed: 0, files: 0 });
  });

  test("BR-2304: a file that ends by a signal just before canon gets the stop signal is not a failure either", async () => {
    const wt = jobsFixture(1, 'touch "started.$$"\nkill -INT $$\n', "1");
    const { d, signals } = fakeDeps({ graceMs: 400 });
    const lines: string[] = [];
    const run = workTest(ws(wt), false, (l) => lines.push(l), d);
    await started(wt, 1);
    await waitGone(Number(readdirSync(wt).find((f) => f.startsWith("started."))!.split(".")[1]), "the test file that kills itself"); // it ended before the signal
    signals.emit("SIGINT", "SIGINT");
    await run;
    expect(lines.some((l) => l.startsWith("FAIL"))).toBe(false);
    expect(lastEvent(wt)).toMatchObject({ signal: "SIGINT", failed: 0, files: 0 });
  });

  test("BR-2304: a file killed by a signal while canon got none is an ordinary failure", async () => {
    const wt = jobsFixture(1, "kill -TERM $$\n", "1");
    const { lines, result } = await runWorkTest(wt, fakeDeps({ graceMs: 50 }).d);
    expect(lines.some((l) => /^FAIL .*\(exit 143\)$/.test(l))).toBe(true);
    expect(result).toMatchObject({ files: 1, failed: 1 });
  });

  test("BR-2304: a file that traps SIGTERM and exits 1 is no failure; the counts are those taken at the signal", async () => {
    const wt = jobsFixture(3, `trap "exit 1" TERM\ntouch "started.$$"\nsleep ${HANG_SECONDS} &\nwait\n`, "2");
    const { d, signals, exits } = fakeDeps();
    const lines: string[] = [];
    const run = workTest(ws(wt), false, (l) => lines.push(l), d);
    await started(wt, 2);
    signals.emit("SIGTERM", "SIGTERM");
    await run;
    expect(exits).toEqual([143]);
    expect(lines.some((l) => l.startsWith("FAIL"))).toBe(false);
    expect(lines).toContain("stopped by SIGTERM: 2 test file(s) were running, 1 not started");
    expect(lastEvent(wt)).toMatchObject({ signal: "SIGTERM", files: 0, failed: 0 });
  });

  test("BR-2304: a type check stopped by the signal records no typecheck result, prints no FAIL and starts nothing after it", async () => {
    const wt = jobsFixture(2, "exit 0\n", "1");
    write(wt, { "canon/config.yaml": 'floor: "true"\ntests: ["src/**/*.test.ts"]\ntest_command: "sh wrap.sh {file} {report}"\ntest_select_command: "sh select.sh"\ntypecheck_command: "sh tc.sh"\n', "tc.sh": 'trap "exit 2" TERM\ntouch tc.started\nsleep ' + HANG_SECONDS + ' &\nwait\n' });
    const { d, signals } = fakeDeps();
    const lines: string[] = [];
    const run = workTest(ws(wt), false, (l) => lines.push(l), d);
    await until(join(wt, "tc.started"));
    signals.emit("SIGTERM", "SIGTERM");
    await run;
    expect(lastEvent(wt)).toMatchObject({ signal: "SIGTERM", typecheck: null });
    expect(lines.some((l) => l.startsWith("FAIL") || l.startsWith("test files:") || l.startsWith("pass"))).toBe(false);
  });

  test("BR-2304: when reporting the stop throws, canon still exits with the signal's code and says so on standard error", async () => {
    const wt = jobsFixture(1, `touch "started.$$"\nsleep ${HANG_SECONDS} &\nwait\n`, "1");
    const { d, signals, exits } = fakeDeps();
    const errors: string[] = [];
    const real = console.error;
    console.error = (m: string) => void errors.push(String(m));
    try {
      const run = workTest(ws(wt), false, (l) => {
        if (l.startsWith("stopped by")) throw new Error("output closed");
      }, d);
      await started(wt, 1);
      signals.emit("SIGINT", "SIGINT");
      await run;
    } finally {
      console.error = real;
    }
    expect(exits).toEqual([130]);
    expect(errors.some((e) => e.includes("stopping after SIGINT failed: output closed"))).toBe(true);
  });

  test("BR-2304: a background process left by a file that already ended is stopped with the running files", async () => {
    const wt = jobsFixture(2, `case "$1" in *t1*) sleep ${HANG_SECONDS} >/dev/null 2>&1 &\necho $! > bg.pid;;\n*) touch "started.$$"; sleep ${HANG_SECONDS} & wait;;\nesac\n`, "1");
    const { d, signals } = fakeDeps();
    const run = workTest(ws(wt), false, () => {}, d);
    await started(wt, 1);
    const bg = Number(readFileSync(join(wt, "bg.pid"), "utf8").trim());
    expect(() => process.kill(bg, 0)).not.toThrow(); // still alive: t1 ended, its group did not
    signals.emit("SIGTERM", "SIGTERM");
    await run;
    await waitGone(bg, "the background process the finished file left");
  });

  test("BR-2304: after the files have ended and before canon check no stop listener is left, so a signal then kills canon as usual", async () => {
    const wt = jobsFixture(1, "exit 0\n", "1");
    const { d, signals } = fakeDeps();
    const seen: number[] = [];
    await workTest(ws(wt), false, (l) => {
      if (l.startsWith("canon check")) seen.push(signals.listenerCount("SIGTERM") + signals.listenerCount("SIGINT") + signals.listenerCount("SIGHUP"));
    }, d);
    expect(seen).toEqual([0]);
    expect(lastEvent(wt)["signal"]).toBeUndefined();
  });

  test("BR-2227 BR-2304: a run stopped by a signal runs no canon check, so a finding in the worktree is not reported", async () => {
    const wt = jobsFixture(1, `touch "started.$$"\nsleep ${HANG_SECONDS} &\nwait\n`, "1");
    write(wt, { "canon/rules/core/BR-999.md": ruleText("dangling").replace("x\n\n## 例子", "refers to BR-998\n\n## 例子").replace(`id: ${rule}`, "id: BR-999") }); // a finding canon check would list
    const { d, signals } = fakeDeps();
    const lines: string[] = [];
    const run = workTest(ws(wt), false, (l) => lines.push(l), d);
    await started(wt, 1);
    signals.emit("SIGTERM", "SIGTERM");
    await run;
    expect(lines.some((l) => l.startsWith("canon check") || l.includes("ref-dangling"))).toBe(false);
  });

  test("BR-2304: signals during a run that reached the pool are on; after the files finish canon check runs with them off", async () => {
    const wt = jobsFixture(1, "exit 0\n", "1");
    const { d, signals } = fakeDeps();
    await runWorkTest(wt, d);
    expect(signals.listenerCount("SIGTERM")).toBe(0);
    expect(signals.listenerCount("SIGINT")).toBe(0);
    expect(signals.listenerCount("SIGHUP")).toBe(0);
  });

  test("BR-2304: during the type check a signal stops it, with 0 files running and all of them not started", async () => {
    const wt = jobsFixture(2, "exit 0\n", "1");
    write(wt, { "canon/config.yaml": 'floor: "true"\ntests: ["src/**/*.test.ts"]\ntest_command: "sh wrap.sh {file} {report}"\ntest_select_command: "sh select.sh"\ntypecheck_command: "sh tc.sh"\n', "tc.sh": `touch tc.started\nsleep ${HANG_SECONDS}\n` });
    const { d, signals, exits } = fakeDeps();
    const lines: string[] = [];
    const run = workTest(ws(wt), false, (l) => lines.push(l), d);
    await until(join(wt, "tc.started"));
    signals.emit("SIGTERM", "SIGTERM");
    await run;
    expect(exits).toEqual([143]);
    expect(lines.some((l) => /^stopped by SIGTERM: 0 test file\(s\) were running, \d+ not started$/.test(l))).toBe(true);
  });

  test("BR-2304: during the rerun, files that failed together and are not rerun yet count as not started, not failed", async () => {
    const wt = jobsFixture(2, `touch "started.$$"\nsleep 0.3\nif [ "$(ls started.* | wc -l)" -le 2 ]; then exit 1; fi\nsleep ${HANG_SECONDS}\n`, "2");
    const { d, signals } = fakeDeps();
    const lines: string[] = [];
    const run = workTest(ws(wt), false, (l) => lines.push(l), d);
    await waitFor("the rerun to start", () => lines.some((l) => l.startsWith("rerunning alone")));
    expect(lines.some((l) => l.startsWith("rerunning alone"))).toBe(true);
    await started(wt, 3);
    signals.emit("SIGTERM", "SIGTERM");
    await run;
    expect(lines).toContain("stopped by SIGTERM: 1 test file(s) were running, 1 not started");
    expect(lastEvent(wt)).toMatchObject({ signal: "SIGTERM", files: 0, failed: 0 });
  });
});

describe("canon work test stops its process tree on a real signal", () => {
  async function start(wt: string) {
    const proc = Bun.spawn(["bun", MAIN, "work", "test"], { cwd: wt, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CANON_ACTOR: "agent:a" } });
    // reason: the shell creates child.pid before it writes the pid into it; read too early, an empty file is pid 0, and
    // kill(0, 0) asks about the test's own process group, which is always alive
    const written = () => existsSync(join(wt, "child.pid")) && /^\d+\n/.test(readFileSync(join(wt, "child.pid"), "utf8"));
    await waitFor("the test file to write child.pid", written);
    expect(written()).toBe(true);
    return proc;
  }
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  /** The background process running the tests (BR-2467): the one these signals are for; the command only follows it. */
  const runPid = async (wt: string): Promise<number> => {
    let pid = 0;
    await waitFor("the test run to write its process", () => {
      const row = ws(wt).db.db.query<{ d: string }, []>("SELECT detail AS d FROM events WHERE kind = 'test.spawn' ORDER BY id DESC LIMIT 1").get();
      const dir = row ? (JSON.parse(row.d) as { run: string }).run : "";
      if (dir && existsSync(join(dir, "pid"))) pid = Number(readFileSync(join(dir, "pid"), "utf8").split("\n")[0]);
      return pid > 0;
    });
    return pid;
  };

  test("BR-2304: SIGTERM to the canon running the tests alone ends the test file's whole process tree and exits 143", async () => {
    const wt = jobsFixture(2, `sleep ${HANG_SECONDS} &\necho $! > child.pid\nwait\n`, "1");
    const proc = await start(wt);
    const pid = Number(readFileSync(join(wt, "child.pid"), "utf8"));
    expect(alive(pid)).toBe(true);
    process.kill(await runPid(wt), "SIGTERM"); // the follower then exits with the run's code
    expect(await proc.exited).toBe(143);
    await waitGone(pid, "the test file's child"); // a killed process is gone a moment later, not at the instant canon exits
    const out = await new Response(proc.stdout).text();
    expect(out).toMatch(/stopped by SIGTERM: 1 test file\(s\) were running, 1 not started/);
    expect(out).not.toContain("canon check:");
  }, 30_000);

  test("BR-2304: a second signal ends the wait at once and sends SIGKILL to a file that ignores SIGTERM", async () => {
    const wt = jobsFixture(1, `trap "touch term.seen" TERM INT\nsleep ${HANG_SECONDS} &\necho $! > child.pid\n${runsUntilKilled}\n`, "1");
    const proc = await start(wt);
    const pid = Number(readFileSync(join(wt, "child.pid"), "utf8"));
    const run = await runPid(wt);
    const t0 = performance.now();
    process.kill(run, "SIGTERM");
    await waitFor("the file to get SIGTERM", () => existsSync(join(wt, "term.seen"))); // canon is now waiting for it to exit
    process.kill(run, "SIGINT");
    expect(await proc.exited).toBe(143);
    expect(performance.now() - t0).toBeLessThan(8000); // not the 10 s grace period
    await waitGone(pid, "the test file's child, which ignored SIGTERM"); // SIGKILLed: gone a moment later, not at the instant canon exits
  }, 30_000);

  test("BR-2467: a signal to canon work test only detaches it; the run goes on, canon work test follows it again, and --stop stops it", async () => {
    const wt = jobsFixture(1, `sleep ${HANG_SECONDS} &\necho $! > child.pid\nwait\n`, "1");
    const proc = await start(wt);
    const pid = Number(readFileSync(join(wt, "child.pid"), "utf8"));
    proc.kill("SIGTERM"); // what an agent's command time limit does
    expect(await proc.exited).toBe(75);
    expect(await new Response(proc.stderr).text()).toContain("the test run goes on in the background");
    expect(alive(pid)).toBe(true);
    const mismatch = canon(wt, "work", "test", "--changes", "C-1,C-2");
    expect(mismatch.code).toBe(5);
    expect(mismatch.err).toContain('requested ["--changes","C-1,C-2"]');
    const again = Bun.spawn(["bun", MAIN, "work", "test"], { cwd: wt, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CANON_ACTOR: "agent:a" } });
    // read until it says it follows the run: only then is --stop sure to find the run still going
    const reader = again.stderr.getReader();
    let said = "";
    while (!said.includes("following it instead of starting another")) {
      const { value, done } = await reader.read();
      if (done) break;
      said += new TextDecoder().decode(value);
    }
    const stop = Bun.spawnSync(["bun", MAIN, "work", "test", "--stop"], { cwd: wt, stdout: "pipe", stderr: "pipe", env: { ...process.env, CANON_ACTOR: "agent:a" } });
    expect(stop.exitCode).toBe(143);
    expect(stop.stdout.toString()).toMatch(/stopped by SIGTERM: 1 test file\(s\) were running/);
    expect(await again.exited).toBe(143); // the follower started again saw the same run end
    expect(said).toContain("still running; following it instead of starting another");
    await waitGone(pid, "the test file's child");
    const none = Bun.spawnSync(["bun", MAIN, "work", "test", "--stop"], { cwd: wt, stdout: "pipe", stderr: "pipe", env: { ...process.env, CANON_ACTOR: "agent:a" } });
    expect(none.exitCode).toBe(3);
  }, 30_000);

  test("BR-2467: two canon work test started together start one run; a run gone without a result is said and a new one starts; --stop with --all is a usage error", async () => {
    const wt = jobsFixture(1, `sleep ${HANG_SECONDS} &\necho $! >> child.pid\nwait\n`, "1");
    const env = { ...process.env, CANON_ACTOR: "agent:a" };
    const spawns = () => ws(wt).db.db.query("SELECT 1 FROM events WHERE kind = 'test.spawn'").all().length;
    const both = [0, 1].map(() => Bun.spawn(["bun", MAIN, "work", "test"], { cwd: wt, stdout: "pipe", stderr: "pipe", stdin: "ignore", env }));
    const first = await runPid(wt);
    await waitFor("the test file to start", () => existsSync(join(wt, "child.pid")));
    expect(spawns()).toBe(1);
    for (const p of both) p.kill("SIGTERM"); // nobody follows the run any more
    expect(await Promise.all(both.map((p) => p.exited))).toEqual([75, 75]);
    process.kill(first, "SIGKILL"); // killed where no handler runs: no result is recorded
    await waitGone(first, "the test run");
    for (const pid of readFileSync(join(wt, "child.pid"), "utf8").trim().split("\n").map(Number)) if (alive(pid)) process.kill(pid, "SIGKILL");
    const again = Bun.spawn(["bun", MAIN, "work", "test"], { cwd: wt, stdout: "pipe", stderr: "pipe", stdin: "ignore", env });
    const reader = again.stderr.getReader();
    let said = "";
    while (!said.includes("ended without recording a result")) {
      const { value, done } = await reader.read();
      if (done) break;
      said += new TextDecoder().decode(value);
    }
    expect(said).toContain("ended without recording a result");
    await waitFor("a second run to be recorded", () => spawns() === 2);
    const usage = Bun.spawnSync(["bun", MAIN, "work", "test", "--stop", "--all"], { cwd: wt, stdout: "pipe", stderr: "pipe", env });
    expect(usage.exitCode).toBe(2);
    // the second run is killed while `again` follows it: the follower says so and ends with 75
    await waitFor("the second run's test file to start", () => readFileSync(join(wt, "child.pid"), "utf8").trim().split("\n").length === 2);
    process.kill(await runPid(wt), "SIGKILL");
    expect(await again.exited).toBe(75);
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      said += new TextDecoder().decode(value);
    }
    expect(said).toMatch(/ended without recording a result \(killed where no handler runs\); run canon work test again/);
    for (const pid of readFileSync(join(wt, "child.pid"), "utf8").trim().split("\n").map(Number)) if (alive(pid)) process.kill(pid, "SIGKILL");
  }, 30_000);
});

describe("overlap with other changes in flight", () => {
  const overlapRun = async (otherFile: string, commitOther = true) => {
    const { root, wt } = fixture();
    const other = startNew(root, "Other").worktree;
    writeFileSync(join(other, otherFile), "other\n");
    if (commitOther) sh(other, "commit", "-qam", "other");
    writeFileSync(join(wt, "src/a.ts"), "export const a = 2;\n");
    sh(wt, "commit", "-qam", "mine");
    const lines: string[] = [];
    const r = await workTest(ws(wt), false, (l) => lines.push(l));
    if (!r.ok) throw new Error(r.error.message);
    const notices = ws(root).db.db.query("SELECT 1 FROM events WHERE kind = 'overlap.notice'").all().length;
    return { lines: lines.filter((l) => l.startsWith("overlap:")), ran: runs(wt).length, notices, change: other.split("/").pop()! };
  };

  test("BR-2395: canon work test says each change that also changes the same file, runs the tests, and writes no overlap.notice", async () => {
    const r = await overlapRun("src/a.ts");
    expect(r.lines).toEqual([`overlap: ${r.change} also changes src/a.ts; whoever lands second resolves the conflict`]);
    expect(r.ran).toBeGreaterThan(0);
    expect(r.notices).toBe(0);
  });

  test("BR-2395: no line when the other change changes another file or has not committed the same one", async () => {
    expect((await overlapRun("src/b.ts")).lines).toEqual([]);
    expect((await overlapRun("src/a.ts", false)).lines).toEqual([]);
  });
});

describe("test files that mostly wait", () => {
  test("BR-2472: a file of at least 10 s whose processes used at most 20% of it in CPU is said, slowest first; a shorter or busier file is not", () => {
    const quiet = { load: 2, cpus: 8 };
    const r = waitingReport([
      { file: "src/wait.test.ts", ms: 40_000, cpuMs: 1_000 },
      { file: "src/edge.test.ts", ms: 10_000, cpuMs: 2_000 },
      { file: "src/work.test.ts", ms: 40_000, cpuMs: 8_001 },
      { file: "src/short.test.ts", ms: 9_999, cpuMs: 0 },
      { file: "src/unknown.test.ts", ms: 60_000 },
    ], quiet);
    expect(r.files).toEqual(["src/wait.test.ts", "src/edge.test.ts"]);
    expect(r.lines).toEqual([
      "note: src/wait.test.ts took 40.0s but its processes used 1.0s of CPU (98% waiting): a test that waits for a timer, a sleep or a poll should use a short one (BR-2472)",
      "note: src/edge.test.ts took 10.0s but its processes used 2.0s of CPU (80% waiting): a test that waits for a timer, a sleep or a poll should use a short one (BR-2472)",
    ]);
    expect(waitingReport([{ file: "src/wait.test.ts", ms: 40_000, cpuMs: 1_000 }], { load: 8, cpus: 8 }).lines[0]).toContain("took 40.0s");
    const busy = waitingReport([{ file: "src/wait.test.ts", ms: 40_000, cpuMs: 1_000 }], { load: 9, cpus: 8 });
    expect(busy.files).toEqual(["src/wait.test.ts"]);
    expect(busy.lines).toEqual(["note: 1 test file(s) mostly waited, but the machine was busier than its CPUs or its load could not be read, so waiting for a CPU cannot be told apart; run them again when it is quieter (BR-2472)"]);
    expect(waitingReport([{ file: "src/wait.test.ts", ms: 40_000, cpuMs: 1_000 }], {}).lines[0]).toContain("could not be read");
    expect(waitingReport([{ file: "src/work.test.ts", ms: 40_000, cpuMs: 30_000 }], quiet)).toEqual({ files: [], lines: [] });
  });

  test("BR-2472 BR-2158: work.test records each file's wall time and the CPU its processes used, a sleep uses next to none and a fixed amount of work uses its CPU", async () => {
    const wt = jobsFixture(2, 'case "$1" in *t1*) sleep 0.6;; *) bun -e "let x = 0; for (let i = 0; i < 4e8; i++) x += i; if (x < 0) console.log(x)";; esac\n', "1");
    await runWorkTest(wt, fakeDeps().d);
    const row = ws(wt).db.db.query<{ d: string }, []>("SELECT detail AS d FROM events WHERE kind = 'work.test' ORDER BY id DESC LIMIT 1").get()!;
    const detail = JSON.parse(row.d) as { fileTimes: Record<string, number[]>; waitedFiles: string[] };
    const [sleepMs, sleepCpu] = detail.fileTimes["src/t1.test.ts"]!;
    const [busyMs, busyCpu] = detail.fileTimes["src/t2.test.ts"]!;
    expect(sleepMs).toBeGreaterThanOrEqual(600);
    expect(sleepCpu!).toBeLessThan(sleepMs! / 2);
    // reason: a fixed amount of work uses the same CPU however busy the machine is; a loop timed by the clock does not
    expect(busyCpu!).toBeGreaterThanOrEqual(150);
    expect(busyCpu!).toBeGreaterThan(sleepCpu! + 100);
    expect(busyMs).toBeGreaterThanOrEqual(busyCpu! * 0.9);
    expect(detail.waitedFiles).toEqual([]); // under 10 s: not said
  });

  test("BR-2472: a run stopped by a signal still records the times of the files that ended", async () => {
    const wt = jobsFixture(2, 'case "$1" in *t1*) exit 0;; esac\ntouch "started.$$"\nsleep ' + HANG_SECONDS + '\n', "1");
    const { d, signals } = fakeDeps();
    const run = workTest(ws(wt), false, () => {}, d);
    await waitFor("t2 to start", () => readdirSync(wt).some((f) => f.startsWith("started.")));
    signals.emit("SIGTERM", "SIGTERM");
    await run;
    const row = ws(wt).db.db.query<{ d: string }, []>("SELECT detail AS d FROM events WHERE kind = 'work.test' ORDER BY id DESC LIMIT 1").get()!;
    const detail = JSON.parse(row.d) as { signal: string; fileTimes: Record<string, number[]> };
    expect(detail.signal).toBe("SIGTERM");
    expect(Object.keys(detail.fileTimes)).toEqual(["src/t1.test.ts"]);
    expect(detail.fileTimes["src/t1.test.ts"]!.length).toBe(2);
  });
});

describe("canon work test takes a machine-wide slot when it is a full run", () => {
  // reason: the place in the queue decides only with a number; the default is auto (BR-2579)
  const ONE = "full_test_slots: 1\n";
  /** Takes the only slot as another process (a fake pid the fake process table calls alive) and gives it back through the result. */
  async function holder(d: WorkTestDeps) {
    const r = await acquireSlot({ ...d.slots, self: () => ({ pid: 4242, start: "other" }) }, { subject: "C-77", worktree: "/other/wt", kind: "work-test", max: 1, say: () => {}, aborted: () => false, record: () => {} });
    if (!r.ok || r.value === "aborted") throw new Error("no slot");
    return r.value;
  }
  const fullEvents = (wt: string) =>
    ws(wt).db.db.query<{ kind: string; detail: string }, []>("SELECT kind, detail FROM events WHERE kind LIKE 'test.full.%' ORDER BY id").all().map((e) => ({ kind: e.kind, ...(JSON.parse(e.detail) as Record<string, unknown>) }));

  test("BR-2576 BR-2578: a full run behind another says who is ahead, starts when it ends, and records wait, start and end", async () => {
    const wt = jobsFixture(1, "true\n", "1", ONE);
    const { d } = fakeDeps();
    const other = await holder(d);
    const lines: string[] = [];
    const run = workTest(ws(wt), false, (l) => lines.push(l), d);
    await Bun.sleep(300);
    expect(lines.filter((l) => l.startsWith("canon: waiting for a full test run slot"))).toEqual([expect.stringContaining("1 full run(s) ahead on this machine: C-77 (/other/wt, running 0 min)")]);
    expect(lines.some((l) => l.startsWith("pass"))).toBe(false);
    other.release("passed");
    const r = await run;
    expect(r.ok && r.value.failed).toBe(0);
    expect(lines.some((l) => l.includes("src/t1.test.ts"))).toBe(true);
    expect(fullEvents(wt).map((e) => e.kind)).toEqual(["test.full.wait", "test.full.start", "test.full.end"]);
    expect(fullEvents(wt)[2]).toMatchObject({ outcome: "passed" });
    expect(fullEvents(wt)[0]).toMatchObject({ ahead: 1, pid: process.pid });
  });

  test("BR-2576: named test files take no slot, print no waiting line and record no full-run event", async () => {
    const wt = jobsFixture(1, "true\n", "1", ONE);
    const { d } = fakeDeps();
    const other = await holder(d);
    const lines: string[] = [];
    const r = await workTest(ws(wt), false, (l) => lines.push(l), d, ["src/t1.test.ts"]);
    expect(r.ok && r.value.files).toBe(1);
    expect(lines.some((l) => l.includes("waiting for a full test run slot"))).toBe(false);
    expect(fullEvents(wt)).toEqual([]);
    other.release("passed");
  });

  test("BR-2576: --all is a full run and waits too", async () => {
    const wt = jobsFixture(1, "true\n", "1", ONE);
    const { d } = fakeDeps();
    const other = await holder(d);
    const lines: string[] = [];
    const run = workTest(ws(wt), true, (l) => lines.push(l), d);
    await Bun.sleep(200);
    expect(lines.some((l) => l.includes("1 full run(s) ahead"))).toBe(true);
    other.release("passed");
    await run;
  });

  test("BR-2580 BR-2466: the wait for a slot does not count toward test_timeout_minutes", async () => {
    const wt = jobsFixture(1, "true\n", "1", ONE);
    write(wt, { "canon/config.yaml": `floor: "true"\ntests: ["src/**/*.test.ts"]\ntest_command: "sh wrap.sh {file} {report}"\ntest_select_command: "sh select.sh"\ntest_jobs: 1\ntest_timeout_minutes: 0.1\n${ONE}` });
    const { d } = fakeDeps();
    const other = await holder(d);
    const run = workTest(ws(wt), false, () => {}, d);
    await Bun.sleep(7000); // longer than the 6 s limit
    other.release("passed");
    const r = await run;
    expect(r.ok && r.value.timedOut).toBeUndefined();
    expect(r.ok && r.value.failed).toBe(0);
  }, 20000);

  test("BR-2576: SIGTERM while waiting runs no test, leaves the queue and exits 143", async () => {
    const wt = jobsFixture(1, "touch ran\n", "1", ONE);
    const { d, signals, exits } = fakeDeps();
    const other = await holder(d);
    const lines: string[] = [];
    const run = workTest(ws(wt), false, (l) => lines.push(l), d);
    await Bun.sleep(200);
    signals.emit("SIGTERM", "SIGTERM");
    const r = await run;
    expect(exits).toEqual([143]);
    expect(r.ok && r.value.signal).toBe("SIGTERM");
    expect(lines).toContain("stopped by SIGTERM while waiting for a full test run slot: no test ran");
    expect(existsSync(join(wt, "ran"))).toBe(false);
    other.release("passed");
    const again = await workTest(ws(wt), false, () => {}, d);
    expect(again.ok).toBe(true); // the stopped run is not in the queue, so this one starts at once
  });

  test("BR-2578: a failing full run ends with outcome failed", async () => {
    const wt = jobsFixture(1, "exit 1\n", "1");
    const { d } = fakeDeps();
    const r = await workTest(ws(wt), false, () => {}, d);
    expect(r.ok && r.value.failed).toBe(1);
    expect(fullEvents(wt).map((e) => e.kind)).toEqual(["test.full.start", "test.full.end"]);
    expect(fullEvents(wt)[1]).toMatchObject({ outcome: "failed" });
  });

  test("BR-2578: a full run stopped by a signal ends with outcome stopped", async () => {
    const wt = jobsFixture(2, `sleep ${HANG_SECONDS} &\ntouch "started.$$"\nwait\n`, "2");
    const { d, signals } = fakeDeps();
    const run = workTest(ws(wt), false, () => {}, d);
    await waitFor("a file to start", () => readdirSync(wt).some((f) => f.startsWith("started.")));
    signals.emit("SIGTERM", "SIGTERM");
    await run;
    expect(fullEvents(wt).map((e) => e.kind)).toEqual(["test.full.start", "test.full.end"]);
    expect(fullEvents(wt)[1]).toMatchObject({ outcome: "stopped" });
  });
});

describe("full_test_slots", () => {
  test("BR-2579: a value that is not a whole number of at least 1 is a configuration error, exit 2", () => {
    const { wt } = fixture();
    for (const bad of ["0", "1.5", '"many"', "-2"]) {
      write(wt, { "canon/config.yaml": `floor: "true"\ntests: ["src/**/*.test.ts"]\ntest_command: "sh wrap.sh {file} {report}"\nfull_test_slots: ${bad}\n` });
      const r = canon(wt, "check");
      expect(r.code).toBe(2);
      expect(r.err).toContain("full_test_slots");
    }
    for (const good of ["2", "auto", "null"]) {
      write(wt, { "canon/config.yaml": `floor: "true"\ntests: ["src/**/*.test.ts"]\ntest_command: "sh wrap.sh {file} {report}"\nfull_test_slots: ${good}\n` });
      expect([good, canon(wt, "check").code]).not.toEqual([good, 2]);
    }
  });

  /** Another process holding a slot with a number, as a project that writes `full_test_slots: 1` does. */
  async function holder(d: WorkTestDeps) {
    const r = await acquireSlot({ ...d.slots, self: () => ({ pid: 4242, start: "other" }) }, { subject: "C-77", worktree: "/other/wt", kind: "work-test", max: 1, say: () => {}, aborted: () => false, record: () => {} });
    if (!r.ok || r.value === "aborted") throw new Error("no slot");
    return r.value;
  }

  test("BR-2579 D-194: unset is auto: with the load under the limit a full run starts beside another full run, says it does not wait for a slot, and records start with auto", async () => {
    const wt = jobsFixture(1, "true\n", "1");
    const { d } = fakeDeps();
    const other = await holder(d);
    const lines: string[] = [];
    const r = await workTest(ws(wt), false, (l) => lines.push(l), d);
    expect(r.ok && r.value.failed).toBe(0);
    expect(lines.some((l) => l.startsWith("canon: waiting for a full test run slot"))).toBe(false);
    expect(lines).toContainEqual(expect.stringContaining("canon: full_test_slots: auto: this full run does not wait for a slot behind the 1 full run(s) on this machine (C-77 (/other/wt, running 0 min)); the machine load gate decides when it starts"));
    const start = ws(wt).db.db.query<{ detail: string }, []>("SELECT detail FROM events WHERE kind = 'test.full.start'").get()!;
    expect(JSON.parse(start.detail)).toMatchObject({ auto: true });
    other.release("passed");
  });

  test("BR-2579 BR-2630 D-194: with auto and the load at its limit the full run waits at the load gate, runs no file, and starts when the load falls", async () => {
    const wt = jobsFixture(1, "touch ran\n", "1", "full_test_slots: auto\n");
    const w = { load: 17 };
    const { d } = fakeDeps({ load: { ...machineLoad, dir: mkdtempSync(join(tmpdir(), "canon-load-")), pollMs: 30, gone: () => false, read: () => ({ load5: w.load, cpus: 8 }), idle: async () => undefined } });
    const lines: string[] = [];
    const run = workTest(ws(wt), false, (l) => lines.push(l), d);
    await waitFor("the load wait", () => lines.some((l) => l.includes("canon: waiting for the machine load")));
    expect(existsSync(join(wt, "ran"))).toBe(false);
    w.load = 1;
    const r = await run;
    expect(r.ok && r.value.failed).toBe(0);
    expect(existsSync(join(wt, "ran"))).toBe(true);
  });

  test("BR-2579 BR-2688: a full run waiting behind one with full_test_slots 1 goes at the next poll once this clone's local.yaml says 2", async () => {
    const wt = jobsFixture(1, "true\n", "1", "full_test_slots: 2\n");
    const local = join(Bun.spawnSync(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: wt }).stdout.toString().trim(), "canon", "local.yaml");
    mkdirSync(dirname(local), { recursive: true });
    writeFileSync(local, "full_test_slots: 1\n");
    const { d } = fakeDeps();
    const other = await holder(d);
    const lines: string[] = [];
    let done = false;
    const run = workTest(ws(wt), false, (l) => lines.push(l), d).then((r) => ((done = true), r));
    await waitFor("the slot wait", () => lines.some((l) => l.includes("1 full run(s) ahead on this machine: C-77")));
    await Bun.sleep(150);
    expect(done).toBe(false);
    writeFileSync(local, "full_test_slots: 2\n");
    const r = await run;
    expect(r.ok && r.value.failed).toBe(0);
    other.release("passed");
    rmSync(local, { force: true });
  });
});

describe("canon work test waits for the machine load", () => {
  const busy = (w: { load: number }): LoadDeps => ({ ...machineLoad, dir: mkdtempSync(join(tmpdir(), "canon-load-")), pollMs: 30, gone: () => false, read: () => ({ load5: w.load, cpus: 8 }) });
  const waitingLine = (lines: string[]) => lines.some((l) => l.includes("canon: waiting for the machine load"));
  const entries = (dir: string) => readdirSync(dir).filter((n) => n.endsWith(".json"));
  const config = (extra = "") => `floor: "true"\ntests: ["src/**/*.test.ts"]\ntest_command: "sh wrap.sh {file} {report}"\ntest_select_command: "sh select.sh"\ntest_jobs: 1\n${extra}`;

  test("BR-2630 BR-2576 BR-2466 BR-2580: over the limit canon work test waits holding its slot, runs no file, and the wait counts toward neither test_timeout_minutes nor the work.test ms", async () => {
    const { wt } = fixture(undefined, { "canon/config.yaml": config("test_timeout_minutes: 0.03\n") });
    write(wt, { "src/a.ts": "export const a = 2;\n" });
    const w = { load: 17 };
    const { d } = fakeDeps({ load: busy(w) });
    const lines: string[] = [];
    const began = performance.now();
    const run = workTest(ws(wt), false, (l) => lines.push(l), d);
    await waitFor("the waiting line", () => waitingLine(lines));
    expect(lines.find((l) => l.includes("waiting for the machine load"))).toContain("5-minute load 17.0 on 8 CPUs (limit 16); 0 step(s) ahead on this machine; the wait does not count toward test_timeout_minutes");
    expect(runs(wt)).toEqual([]);
    expect(entries(d.slots.dir)).toHaveLength(1); // the full-run slot is held while it waits (BR-2630)
    expect(entries(d.load.dir)).toHaveLength(1);
    // reason: the limit is 1.8 s; the wait is longer
    await Bun.sleep(2500);
    w.load = 15;
    const r = await run;
    expect(r.ok && r.value.timedOut).toBeUndefined();
    const total = performance.now() - began;
    const ms = (JSON.parse(ws(wt).db.db.query<{ d: string }, []>("SELECT detail AS d FROM events WHERE kind = 'work.test' ORDER BY id DESC LIMIT 1").get()!.d) as { ms: number }).ms;
    // reason: the load stayed over the limit for at least 2.5 s; the event's ms starts after the gate (BR-2580)
    expect(ms).toBeLessThanOrEqual(total - 2500);
    expect(runs(wt).length).toBeGreaterThan(0);
    const kinds = ws(wt).db.db.query<{ kind: string }, []>("SELECT kind FROM events WHERE kind LIKE 'load.%' ORDER BY id").all().map((k) => k.kind);
    expect(kinds).toEqual(["load.wait", "load.start"]);
    expect(entries(d.load.dir)).toEqual([]);
    expect(entries(d.slots.dir)).toEqual([]);
  });

  test("BR-2630: named files wait for the load too, though they take no slot", async () => {
    const { wt } = fixture(undefined, { "canon/config.yaml": config() });
    const w = { load: 17 };
    const { d } = fakeDeps({ load: busy(w) });
    const lines: string[] = [];
    const run = workTest(ws(wt), false, (l) => lines.push(l), d, ["src/d.test.ts"]);
    await waitFor("the waiting line", () => waitingLine(lines));
    expect(runs(wt)).toEqual([]);
    expect(entries(d.slots.dir)).toEqual([]);
    w.load = 10;
    await run;
    expect(runs(wt)).toEqual(["src/d.test.ts"]);
  });

  test("BR-2630: under the limit nothing is said and nothing is recorded", async () => {
    const { wt } = fixture(undefined, { "canon/config.yaml": config() });
    const { d } = fakeDeps({ load: busy({ load: 5 }) });
    const lines: string[] = [];
    await workTest(ws(wt), false, (l) => lines.push(l), d, ["src/d.test.ts"]);
    expect(waitingLine(lines)).toBe(false);
    expect(ws(wt).db.db.query("SELECT 1 FROM events WHERE kind LIKE 'load.%'").get()).toBeNull();
  });

  test("BR-2630: a signal while waiting leaves the queues, runs no file and exits with the signal's code", async () => {
    const { wt } = fixture(undefined, { "canon/config.yaml": config() });
    const { d, signals, exits } = fakeDeps({ load: busy({ load: 17 }) });
    const lines: string[] = [];
    const run = workTest(ws(wt), false, (l) => lines.push(l), d);
    await waitFor("the waiting line", () => waitingLine(lines));
    signals.emit("SIGTERM", "SIGTERM");
    const r = await run;
    expect(exits).toEqual([143]);
    expect(lines).toContain("stopped by SIGTERM while waiting for the machine load: no test ran");
    expect(r.ok && r.value.signal).toBe("SIGTERM");
    expect(runs(wt)).toEqual([]);
    expect(entries(d.load.dir)).toEqual([]);
    expect(entries(d.slots.dir)).toEqual([]);
  });

  test("BR-2630 BR-2631: the test command runs with CANON_HEAVY_STEP=1, so a heavy step it starts does not wait again", async () => {
    const { wt } = fixture(undefined, { "canon/config.yaml": config(), "run.sh": 'echo "$CANON_HEAVY_STEP" > heavy-env.txt\n' });
    const { d } = fakeDeps();
    await workTest(ws(wt), false, () => {}, d, ["src/d.test.ts"]);
    expect(readFileSync(join(wt, "heavy-env.txt"), "utf8").trim()).toBe("1");
  });
});


test("BR-2467: an unseen signal exit starts the requested files anew; a completed matching result still replays", () => {
  const { wt } = fixture();
  const w = ws(wt);
  const args = ["src/b.test.ts"];
  function ended(code: number) {
    const dir = mkdtempSync(join(tmpdir(), "canon-test-ended-"));
    write(dir, { exit: String(code), out: "previous run\n", err: "" });
    w.db.event(w.actor, "test.spawn", null, { run: dir, args });
  }
  ended(143);
  const retried = canon(wt, "work", "test", ...args);
  expect(retried.code).toBe(0);
  expect(retried.err).toContain("starting a new run");
  expect(runs(wt)).toContain("src/b.test.ts");
  ended(1);
  const replay = canon(wt, "work", "test", ...args);
  expect(replay.code).toBe(1);
  expect(replay.out).toContain("previous run");
});

test("BR-2467: a running request that differs, or an old running record without arguments to compare, exits 5 listing both requests and starts nothing", () => {
  const { wt } = fixture();
  const w = ws(wt);
  const me = processOf(process.pid)!;
  // reason: a run whose process is not written down yet counts as running while its starter lives (stateOf); this test process is that starter
  function running(detail: Record<string, unknown>) {
    const dir = mkdtempSync(join(tmpdir(), "canon-test-running-"));
    w.db.event(w.actor, "test.spawn", null, { run: dir, pid: me.pid, pid_start: me.start, ...detail });
  }
  const spawns = () => (w.db.db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'test.spawn'").get() as { n: number }).n;
  running({ args: ["--all"] });
  const before = spawns();
  const differs = canon(wt, "work", "test", "src/b.test.ts");
  expect(differs.code).toBe(5);
  expect(differs.err).toContain('another test request is running in this worktree: ["--all"]; requested ["src/b.test.ts"]');
  running({});
  const unknown = canon(wt, "work", "test", "src/b.test.ts");
  expect(unknown.code).toBe(5);
  expect(unknown.err).toContain('another test request is running in this worktree: unknown arguments; requested ["src/b.test.ts"]');
  expect(spawns()).toBe(before + 1);
  expect(runs(wt)).toEqual([]);
});
