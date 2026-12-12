import { describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lessonsRefuse, project, sh, startNew, ws } from "../../testkit.ts";
import { groupsOf, runLandingTests } from "./merged-tests.ts";

// reason: these tests land changes through the spawned CLI, which waits out queue polls (C-111).
const TIMED = 60_000;
const CLI = join(import.meta.dir, "../../../invocation/main.ts");

async function canonIn(cwd: string, ...args: string[]) {
  const p = Bun.spawn(["bun", CLI, ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, CANON_ACTOR: "agent:a" } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

// A test file is a shell script: it writes a one-case JUnit report to $1 and fails only when both changes' marks are in it.
const TEST_FILE = [
  "#!/bin/sh",
  `printf '<testsuites><testsuite name="s"><testcase name="x works" classname="" /></testsuite></testsuites>' > "$1"`,
  "if [ -e fail-when-merged ] && grep -q '^# mark a' \"$0\" && grep -q '^# mark b' \"$0\"; then exit 1; fi",
  "if grep -q '^# broken' \"$0\"; then echo 'x works: expected 1, got 2'; exit 1; fi",
  "exit 0",
  "",
].join("\n");

function fixture(failWhenMerged: boolean) {
  const root = project();
  writeFileSync(join(root, "canon/config.yaml"), `floor: "true"\ntests: ["t/*.sh"]\ntest_command: "sh {file} {report}"\nreview: none\n`);
  mkdirSync(join(root, "t"), { recursive: true });
  writeFileSync(join(root, "t/x.sh"), TEST_FILE);
  if (failWhenMerged) writeFileSync(join(root, "fail-when-merged"), "");
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "fixture");
  return root;
}

/** Starts a change that puts `line` into t/x.sh (at the top or the end), commits it, and optionally runs canon work test. */
async function edit(root: string, title: string, line: string, where: "top" | "end", tested: boolean) {
  const s = startNew(root, title);
  const path = join(s.worktree, "t/x.sh");
  const text = readFileSync(path, "utf8");
  const [first, ...rest] = text.split("\n");
  writeFileSync(path, where === "top" ? [first, line, ...rest].join("\n") : `${text}${line}\n`);
  sh(s.worktree, "add", "-A");
  sh(s.worktree, "commit", "-qm", title);
  if (tested) expect((await canonIn(s.worktree, "work", "test")).code).toBe(0);
  return s;
}

const rowsFor = (root: string, path: string) => ws(root).db.db.query<{ blob: string; source: string }, [string]>("SELECT blob, source FROM test_reports WHERE path = ?").all(path);

test("BR-2014 BR-2381: candidate document errors refuse before tests, checkout hooks, before_land hooks and queueing", async () => {
  const root = fixture(false);
  writeFileSync(join(root, "canon/config.yaml"), readFileSync(join(root, "canon/config.yaml"), "utf8") + 'hooks:\n  before_land: "touch hook-ran"\n');
  sh(root, "commit", "-qam", "hook");
  const c = await edit(root, "Bad document", "# changed", "end", false);
  const path = join(c.worktree, "canon/changes", readdirSync(join(c.worktree, "canon/changes")).find((f) => f.startsWith(c.change + "-") || f === c.change + ".md")!);
  writeFileSync(path, readFileSync(path, "utf8") + "\nMissing reference BR-999999.\n");
  sh(c.worktree, "add", "-A");
  sh(c.worktree, "commit", "-qm", "bad reference");
  writeFileSync(join(c.worktree, "t/x.sh"), readFileSync(join(c.worktree, "t/x.sh"), "utf8") + "touch test-ran\n");
  sh(c.worktree, "commit", "-qam", "test marker");
  sh(root, "commit", "--allow-empty", "-qm", "main advanced before document preflight");
  const hooks = join(sh(root, "rev-parse", "--path-format=absolute", "--git-common-dir"), "hooks");
  mkdirSync(hooks, { recursive: true });
  writeFileSync(join(hooks, "post-checkout"), `#!/bin/sh\ntouch '${join(root, "checkout-hook-ran")}'\n`, { mode: 0o755 });
  const r = await canonIn(c.worktree, "work", "land");
  expect(r.code).toBe(1);
  expect(r.out + r.err).toContain("ref-dangling");
  expect(readdirSync(c.worktree)).not.toContain("hook-ran");
  expect(readdirSync(c.worktree)).not.toContain("test-ran");
  expect(readdirSync(root)).not.toContain("checkout-hook-ran");
  expect(ws(root).db.db.query("SELECT 1 FROM queue").get()).toBeNull();
  expect(rowsFor(root, "t/x.sh")).toEqual([]);
}, TIMED);

test("BR-2014 BR-2015: a conflicting candidate defers document findings to the normal rebase conflict", async () => {
  const root = fixture(false);
  const c = startNew(root, "Conflicting candidate");
  writeFileSync(join(c.worktree, "app.txt"), "branch version\n");
  const change = join(c.worktree, "canon/changes", readdirSync(join(c.worktree, "canon/changes")).find((f) => f.startsWith(c.change))!);
  writeFileSync(change, readFileSync(change, "utf8") + "\nMissing reference BR-999999.\n");
  sh(c.worktree, "commit", "-qam", "branch edits");
  const before = sh(c.worktree, "rev-parse", "HEAD");
  writeFileSync(join(root, "app.txt"), "main version\n");
  sh(root, "commit", "-qam", "main conflicts");
  const main = sh(root, "rev-parse", "HEAD");
  const r = await canonIn(c.worktree, "work", "land");
  expect(r.code).toBe(1);
  expect(r.out + r.err).toContain("rebase onto main conflicts in: app.txt");
  expect(r.out + r.err).not.toContain("ref-dangling");
  expect(sh(root, "rev-parse", "HEAD")).toBe(main);
  expect(sh(c.worktree, "rev-parse", "HEAD")).toBe(before);
  expect(sh(c.worktree, "status", "--porcelain")).toBe("");
}, TIMED);

describe("a rebase that merges main's edits into a tested test file (#152)", () => {
  test("BR-2381: without main moving, an unchanged selected test can refuse a source-only landing", async () => {
    const root = fixture(false);
    const config = join(root, "canon/config.yaml");
    writeFileSync(config, readFileSync(config, "utf8") + "test_select_command: 'grep -qx trigger && echo t/x.sh || true'\n");
    writeFileSync(join(root, "t/x.sh"), TEST_FILE.replace("exit 0", "test ! -e trigger"));
    sh(root, "add", "-A");
    sh(root, "commit", "-qm", "project selection");
    const s = startNew(root, "source-only change");
    writeFileSync(join(s.worktree, "trigger"), "changed");
    sh(s.worktree, "add", "trigger");
    sh(s.worktree, "commit", "-qm", "source change");
    const before = sh(root, "rev-parse", "main");
    const result = await canonIn(s.worktree, "work", "land");
    expect(result.code).toBe(1);
    expect(result.err).toContain("t/x.sh selected by test_select_command failed");
    expect(sh(root, "rev-parse", "main")).toBe(before);
  }, TIMED);

  test("BR-2381: the landing tests the merged file on the tree being landed, records its report and lands", async () => {
    const root = fixture(false);
    const a = await edit(root, "A", "# mark a", "end", true);
    const b = await edit(root, "B", "# mark b", "top", true);
    expect((await canonIn(b.worktree, "work", "land")).code).toBe(0);
    const r = await canonIn(a.worktree, "work", "land");
    expect(r.code).toBe(0);
    expect(r.out + r.err).toContain("tested t/x.sh after the rebase, as its content there had no report: pass");
    const merged = sh(root, "rev-parse", "main:t/x.sh").trim();
    expect(rowsFor(root, "t/x.sh").some((x) => x.blob === merged && x.source === "test_command")).toBe(true);
  }, TIMED);

  test("BR-2381: a merged file that fails refuses the landing with reason check, naming the file and its output", async () => {
    const root = fixture(true);
    const a = await edit(root, "A", "# mark a", "end", true);
    const b = await edit(root, "B", "# mark b", "top", true);
    expect((await canonIn(b.worktree, "work", "land")).code).toBe(0);
    const before = sh(root, "rev-parse", "main").trim();
    const r = await canonIn(a.worktree, "work", "land");
    expect(r.code).toBe(1);
    expect(r.err).toContain("t/x.sh fails on the tree being landed, after the rebase");
    expect(sh(root, "rev-parse", "main").trim()).toBe(before);
  }, TIMED);

  test("BR-2381 BR-2542: a change that never tested its own version of the file has it run before queueing, and the merged version after the rebase; it lands with no test-report-missing", async () => {
    const root = fixture(false);
    const a = await edit(root, "A", "# mark a", "end", false);
    const b = await edit(root, "B", "# mark b", "top", true);
    expect((await canonIn(b.worktree, "work", "land")).code).toBe(0);
    const r = await canonIn(a.worktree, "work", "land");
    expect(r.code).toBe(0);
    expect(r.out + r.err).toContain("tested t/x.sh before landing, as it had no report of its content: pass");
    expect(r.out + r.err).toContain("tested t/x.sh after the rebase, as its content there had no report: pass");
    expect(r.out + r.err).not.toContain("test-report-missing");
  }, TIMED);

  test("BR-2381: with nothing merged into the file (main did not touch it) the landing runs no test of its own", async () => {
    const root = fixture(false);
    const a = await edit(root, "A", "# mark a", "end", true);
    const r = await canonIn(a.worktree, "work", "land");
    expect(r.code).toBe(0);
    expect(r.out + r.err).not.toContain("after the rebase");
    expect(r.out + r.err).not.toContain("before landing");
  }, TIMED);
});

describe("the landing runs the related test files that have no report (BR-2542, D-141)", () => {
  test("BR-2542: a changed test file canon work test never ran is run before the landing queues; its report is recorded and the change lands", async () => {
    const root = fixture(false);
    const a = await edit(root, "A", "# mark a", "end", false);
    const blob = sh(a.worktree, "rev-parse", "HEAD:t/x.sh").trim();
    const r = await canonIn(a.worktree, "work", "land");
    expect(r.code).toBe(0);
    expect(r.out + r.err).toContain("tested t/x.sh before landing, as it had no report of its content: pass");
    expect(rowsFor(root, "t/x.sh").some((x) => x.blob === blob && x.source === "test_command")).toBe(true);
  }, TIMED);

  test("BR-2542 BR-2634: a --finish landing that BR-2634 refuses for lessons ends there; the related test file it would run is not run", async () => {
    const root = fixture(false);
    lessonsRefuse(root);
    const a = await edit(root, "A", "# mark a", "end", false);
    const doc = join(a.worktree, "canon/changes", readdirSync(join(a.worktree, "canon/changes")).find((f) => f.startsWith(`${a.change}-`) || f === `${a.change}.md`)!);
    writeFileSync(doc, readFileSync(doc, "utf8").replace("## 教训\n\n无。\n", "## 教训\n\n<lessons>\n"));
    sh(a.worktree, "commit", "-qam", "lessons not filled");
    const blob = sh(a.worktree, "rev-parse", "HEAD:t/x.sh").trim();
    const r = await canonIn(a.worktree, "work", "land", "--finish");
    expect(r.code).toBe(1);
    expect(r.out + r.err).not.toContain("before landing");
    const refused = ws(root).db.db.query<{ detail: string }, []>("SELECT detail FROM events WHERE kind = 'land.refuse' ORDER BY id DESC LIMIT 1").get()!;
    expect(JSON.parse(refused.detail).reason).toBe("lessons");
    expect(rowsFor(root, "t/x.sh").some((x) => x.blob === blob)).toBe(false);
  }, TIMED);

  test("BR-2542: a related test file that fails before landing refuses with reason tests, its output in the message, nothing queued", async () => {
    const root = fixture(false);
    const a = await edit(root, "A", "# broken", "end", false);
    const before = sh(root, "rev-parse", "main").trim();
    const r = await canonIn(a.worktree, "work", "land");
    expect(r.code).toBe(1);
    expect(r.err).toContain("t/x.sh fails (BR-2542)");
    expect(r.err).toContain("x works: expected 1, got 2");
    expect(sh(root, "rev-parse", "main").trim()).toBe(before);
    const refused = ws(root).db.db.query<{ detail: string }, []>("SELECT detail FROM events WHERE kind = 'land.refuse' ORDER BY id DESC LIMIT 1").get()!;
    expect(JSON.parse(refused.detail).reason).toBe("tests");
    expect(ws(root).db.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM queue").get()!.n).toBe(0);
  }, TIMED);

  test("BR-2542: a file canon work test already ran at its content is not run again by the landing", async () => {
    const root = fixture(false);
    const a = await edit(root, "A", "# mark a", "end", true);
    const r = await canonIn(a.worktree, "work", "land");
    expect(r.code).toBe(0);
    expect(r.out + r.err).not.toContain("before landing");
  }, TIMED);
});

describe("the landing's own test runs", () => {
  test("BR-2542 BR-2381 BR-2645: test_jobs runs files concurrently; progress reports count, path, exit and milliseconds as each finishes, then the solo retry reports its own exit and time", async () => {
    const root = project();
    mkdirSync(join(root, "t"), { recursive: true });
    mkdirSync(join(root, "running"));
    // each file is busy for 3 s and writes how many files were running when it started; t/alone.sh fails when another was
    const busy = (failTogether: boolean) => `#!/bin/sh\nmkdir running/$$\nn=$(ls running | wc -l | tr -d ' ')\necho "$n" >> counts\nsleep 3\nrmdir running/$$\n${failTogether ? '[ "$n" = 1 ] || exit 1\n' : ""}exit 0\n`;
    writeFileSync(join(root, "t/a.sh"), busy(false));
    writeFileSync(join(root, "t/alone.sh"), busy(true));
    let i = 0;
    // reason: an always-idle machine, so the pool's idle-CPU rule (BR-2302) lets a second file start and the test does not depend on the load
    const idle = () => ({ idle: ++i * 400, total: i * 400, count: 4 });
    const progress: string[] = [];
    const runs = await runLandingTests(ws(root), root, "sh {file}", ["t/a.sh", "t/alone.sh"], new Set(), 2, (line) => {
      if (line.startsWith("landing tests 1/2")) expect(readdirSync(join(root, "running"))).toHaveLength(1);
      progress.push(line);
    }, idle);
    expect(progress.filter((line) => line.startsWith("landing tests "))).toEqual([
      expect.stringMatching(/^landing tests 1\/2: t\/a.sh \(exit 0, \d+ ms\)$/),
      expect.stringMatching(/^landing tests 2\/2: t\/alone.sh \(exit 1, \d+ ms\)$/),
    ]);
    expect(progress.join("\n")).toMatch(/landing test retry: t\/alone.sh \(exit 0, \d+ ms\)/);
    expect(runs.map((r) => [r.file, r.exitCode])).toEqual([["t/a.sh", 0], ["t/alone.sh", 0]]);
    const counts = readFileSync(join(root, "counts"), "utf8").trim().split("\n");
    expect(counts.length).toBe(3);
    expect(counts.includes("2")).toBe(true);
  }, TIMED);

  test("BR-2711: with test_batch_command the files run in groups, one start per group, and each file's verdict and report come from its own <reports>/<file>.xml, not from the command's exit code", async () => {
    const root = project();
    mkdirSync(join(root, "t"), { recursive: true });
    // the batch runner counts its starts and writes a report per file: a failed case for a file marked broken, none for one marked silent
    writeFileSync(join(root, "batch.sh"), [
      "#!/bin/sh",
      'out="$1"; shift',
      "echo start >> starts",
      'for f in "$@"; do',
      '  mkdir -p "$out/$(dirname "$f")"',
      '  if grep -q "^# silent" "$f"; then continue; fi',
      '  if grep -q "^# garbled" "$f"; then echo "<testsuites" > "$out/$f.xml"; continue; fi',
      '  if grep -q "^# broken" "$f"; then c="<failure message=\\"x\\"/>"; else c=""; fi',
      '  printf \'<testsuites><testsuite name="s"><testcase name="%s works" classname="">%s</testcase></testsuite></testsuites>\' "$f" "$c" > "$out/$f.xml"',
      "done",
      "exit 1",
      "",
    ].join("\n"));
    writeFileSync(join(root, "canon/config.yaml"), `floor: "true"\ntests: ["t/*.sh"]\ntest_command: "sh {file} {report}"\ntest_batch_command: "sh batch.sh {reports} {files}"\nreview: none\n`);
    const files = ["t/a.sh", "t/b.sh", "t/broken.sh", "t/c.sh", "t/garbled.sh", "t/silent.sh"];
    for (const f of files) writeFileSync(join(root, f), `# ${f.includes("broken") ? "broken" : f.includes("silent") ? "silent" : f.includes("garbled") ? "garbled" : "fine"}\n`);
    sh(root, "add", ".");
    sh(root, "commit", "-qm", "batch runner");
    const progress: string[] = [];
    const runs = await runLandingTests(ws(root), root, "sh {file} {report}", files, new Set(), 1, (line) => progress.push(line));
    // one job at most: four groups at most, so six files go in three groups of two
    expect(readFileSync(join(root, "starts"), "utf8").trim().split("\n")).toHaveLength(3);
    expect(progress).toContain("landing tests: 6 file(s) in 3 group(s) through test_batch_command");
    expect(runs.map((r) => [r.file, r.exitCode])).toEqual([["t/a.sh", 0], ["t/b.sh", 0], ["t/broken.sh", 1], ["t/c.sh", 0], ["t/garbled.sh", 1], ["t/silent.sh", 1]]);
    expect(runs.find((r) => r.file === "t/garbled.sh")!.output).toContain("t/garbled.sh: its report is not valid JUnit XML");
    expect(runs.find((r) => r.file === "t/broken.sh")!.output).toContain("t/broken.sh: 1 test(s) failed in its report: t/broken.sh works");
    expect(runs.find((r) => r.file === "t/silent.sh")!.output).toContain("test_batch_command wrote no report for it");
    const recorded = ws(root).db.db.query<{ n: number }, []>("SELECT COUNT(DISTINCT path) AS n FROM test_reports").get();
    expect(recorded?.n).toBe(4);
    // one file alone goes through test_command, not the batch runner
    const alone = await runLandingTests(ws(root), root, "sh {file} {report}", ["t/a.sh"], new Set(), 1, () => {});
    expect(alone.map((r) => r.file)).toEqual(["t/a.sh"]);
    expect(readFileSync(join(root, "starts"), "utf8").trim().split("\n")).toHaveLength(3);
  }, TIMED);

  test("BR-2711 BR-2304: a group stopped by a signal gives each of its files the group's own result, read from no report", async () => {
    const root = project();
    mkdirSync(join(root, "t"), { recursive: true });
    // the runner writes a passing report for every file, then is stopped by SIGTERM
    writeFileSync(join(root, "stop.sh"), [
      'out="$1"; shift',
      'for f in "$@"; do mkdir -p "$out/$(dirname "$f")"; printf \'<testsuites><testsuite name="s"><testcase name="x" classname="" /></testsuite></testsuites>\' > "$out/$f.xml"; done',
      "kill -TERM $$",
      "",
    ].join("\n"));
    writeFileSync(join(root, "canon/config.yaml"), `floor: "true"\ntests: ["t/*.sh"]\ntest_command: "sh {file} {report}"\ntest_batch_command: "sh stop.sh {reports} {files}"\nreview: none\n`);
    for (const f of ["t/a.sh", "t/b.sh"]) writeFileSync(join(root, f), "# fine\n");
    sh(root, "add", ".");
    sh(root, "commit", "-qm", "stopped runner");
    const runs = await runLandingTests(ws(root), root, "sh {file} {report}", ["t/a.sh", "t/b.sh"], new Set(), 1, () => {});
    expect(runs.map((r) => [r.file, r.exitCode])).toEqual([["t/a.sh", 143], ["t/b.sh", 143]]);
    expect(ws(root).db.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM test_reports").get()?.n).toBe(0);
  }, TIMED);

  test("BR-2711: groups are about four per job at most, in the files' order, never more than the files", () => {
    const f = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`);
    expect(groupsOf(f(5), 1)).toEqual([["t0", "t1"], ["t2", "t3"], ["t4"]]);
    expect(groupsOf(f(3), 2)).toEqual([["t0"], ["t1"], ["t2"]]);
    expect(groupsOf(f(1480), 9).length).toBe(36);
    expect(groupsOf(f(1480), 9).flat()).toEqual(f(1480));
  });
});
