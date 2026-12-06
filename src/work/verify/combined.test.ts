import { describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { releaseClaim } from "../claims/claims.ts";
import { failedOnBranch } from "../land/checks/tested.ts";
import { HANG_SECONDS, project, sh, startNew, waitFor, waitGone, ws } from "../testkit.ts";
import { EventEmitter } from "node:events";
import { combinedTest } from "./combined.ts";
import { machineDeps, type WorkTestDeps } from "./verify.ts";
import { acquireSlot, machineSlots } from "./slot.ts";
import { machineLoad } from "./load-gate.ts";

/**
 * `canon work test --changes` (BR-2679 to BR-2683), driven through the real command from the primary checkout. The fixture's
 * "tests" are files run.sh runs: it logs `<cwd> <file>` to an absolute log, fails a file holding FAILME, and fails
 * src/both.test.ts only in a tree holding both markA and markB. select.sh maps src/a.ts to b and c, src/x.ts to c,
 * src/m.ts to both.test.ts.
 */

const MAIN = join(import.meta.dir, "..", "..", "invocation", "main.ts");
const ENV = { ...process.env, CANON_ACTOR: "agent:a" };

function canon(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["bun", MAIN, ...args], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: ENV });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

function write(root: string, files: Record<string, string>) {
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), text);
  }
}

const WRAP_SH = 'f="$1"; r="$2"\nprintf \'<testsuites><testsuite name="t"><testcase name="x" classname=""/></testsuite></testsuites>\' > "$r"\nexec sh run.sh "$f"\n';

function fixture(extra: Record<string, string> = {}) {
  const root = project();
  const log = join(mkdtempSync(join(tmpdir(), "canon-combined-log-")), "runs.log");
  write(root, {
    "canon/config.yaml": `floor: "true"\nreview: none\ntests: ["src/**/*.test.ts"]\ntest_command: "sh wrap.sh {file} {report}"\ntest_select_command: "sh select.sh"\ntest_jobs: 1\n`,
    "run.sh": `echo "$(pwd) $1" >> ${log}\nif grep -q FAILME "$1"; then echo "boom in $1"; exit 1; fi\nif [ "$1" = src/both.test.ts ] && [ -e markA ] && [ -e markB ]; then echo "both marks"; exit 1; fi\n`,
    "wrap.sh": WRAP_SH,
    "select.sh": 'paths=$(cat)\ncase "$paths" in *src/a.ts*) printf "src/b.test.ts\\timports src/a.ts\\nsrc/c.test.ts\\timports src/a.ts\\n";; esac\ncase "$paths" in *src/x.ts*) printf "src/c.test.ts\\timports src/x.ts\\n";; esac\ncase "$paths" in *src/m.ts*) printf "src/both.test.ts\\timports src/m.ts\\n";; esac\n',
    "src/a.ts": "export const a = 1;\n",
    "src/x.ts": "export const x = 1;\n",
    "src/m.ts": "export const m = 1;\n",
    "src/b.test.ts": "export {};\n",
    "src/c.test.ts": "export {};\n",
    "src/d.test.ts": "export {};\n",
    "src/both.test.ts": "export {};\n",
    ...extra,
  });
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "fixture");
  return { root, log };
}

/** A change whose worktree commits `files`. */
function change(root: string, title: string, files: Record<string, string>) {
  const s = startNew(root, title);
  write(s.worktree, files);
  sh(s.worktree, "add", "-A");
  sh(s.worktree, "commit", "-qm", title);
  return s;
}

const runsOf = (log: string) => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => ({ dir: l.split(" ")[0]!, file: l.split(" ")[1]! })) : []);

interface Detail { head: string; clean: boolean; ranFiles: string[]; failedFiles: string[]; files: number; failed: number; batch: { changes: string[]; dropped: string[] }; signal?: string; rerunFiles: string[] }
const testEvents = (root: string, worktree: string) =>
  ws(root).db.db.query<{ subject: string; detail: string }, [string]>("SELECT subject, detail FROM events WHERE kind = 'work.test' AND worktree = ? ORDER BY id").all(worktree).map((r) => ({ subject: r.subject, ...(JSON.parse(r.detail) as Detail) }));

const combinedLeft = (root: string) => {
  const dir = join(root, ".git", "canon", "combined-test");
  return (existsSync(dir) ? readdirSync(dir) : []).length + sh(root, "worktree", "list").split("\n").filter((l) => l.includes("combined-test")).length;
};

describe("canon work test --changes", () => {
  test("BR-2681: each change selects in its own worktree; the union runs once in the combined tree, each file listed with which changes chose it and why", () => {
    const { root, log } = fixture();
    const a = change(root, "A", { "src/a.ts": "export const a = 2;\n" });
    const b = change(root, "B", { "src/x.ts": "export const x = 2;\n", "src/d.test.ts": "export const d = 1;\n" });
    const r = canon(root, "work", "test", "--changes", `${a.change},${b.change}`);
    expect(r.code).toBe(0);
    const runs = runsOf(log);
    // b and c from A, c and d from B: c runs once, all in one tree that is neither change's worktree
    expect(runs.map((x) => x.file).sort()).toEqual(["src/b.test.ts", "src/c.test.ts", "src/d.test.ts"]);
    expect(new Set(runs.map((x) => x.dir)).size).toBe(1);
    expect([a.worktree, b.worktree, root]).not.toContain(runs[0]!.dir);
    expect(r.out).toContain("2 change(s) selected 4 test file(s) in their own worktrees; 3 distinct, each run once here:");
    expect(r.out).toMatch(new RegExp(`src/c\\.test\\.ts\\s+${a.change}: chosen by test_select_command: imports src/a\\.ts \\| ${b.change}: chosen by test_select_command: imports src/x\\.ts`));
    expect(r.out).toMatch(new RegExp(`src/d\\.test\\.ts\\s+${b.change}: changed`));
    expect(r.out).toContain("canon check: ok");
  }, 60_000);

  test("BR-2683: one work.test per change in its own worktree, with its head, clean, its own files and the batch, as the landing reads it", () => {
    const { root } = fixture();
    const a = change(root, "A", { "src/a.ts": "export const a = 2;\n" });
    const b = change(root, "B", { "src/x.ts": "export const x = 2;\n" });
    const r = canon(root, "work", "test", "--changes", `${a.change},${b.change}`);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(new RegExp(`${a.change}: pass: 2 file\\(s\\): 2 passed, 0 failed`));
    expect(r.out).toMatch(new RegExp(`${b.change}: pass: 1 file\\(s\\): 1 passed, 0 failed`));
    const [ea] = testEvents(root, a.worktree);
    const [eb] = testEvents(root, b.worktree);
    expect(ea!.subject).toBe(a.change);
    expect(ea!.head).toBe(sh(a.worktree, "rev-parse", "HEAD"));
    expect(ea!.clean).toBe(true);
    expect(ea!.ranFiles).toEqual(["src/b.test.ts", "src/c.test.ts"]);
    expect(ea!.failedFiles).toEqual([]);
    expect(eb!.ranFiles).toEqual(["src/c.test.ts"]);
    expect(eb!.batch.changes).toEqual([a.change, b.change]);
    // the primary checkout ran it, but recorded no run of its own
    expect(testEvents(root, root)).toEqual([]);
    // the landing's note (BR-2463) reads it as each change's own run
    expect(failedOnBranch(ws(a.worktree).db, a.worktree, "main")).toEqual({ files: [], typecheck: null });
  }, 60_000);

  test("BR-2682: a file failing in the combined tree runs again alone in each change that chose it; each change's verdict is its own", () => {
    const { root } = fixture();
    const a = change(root, "A", { "src/a.ts": "export const a = 2;\n" });
    const b = change(root, "B", { "src/x.ts": "export const x = 2;\n", "src/c.test.ts": "FAILME\n" });
    const r = canon(root, "work", "test", "--changes", `${a.change},${b.change}`);
    expect(r.code).toBe(1);
    expect(r.out).toContain("rerunning alone, in the worktree of each change that selected it, 1 file(s) that failed in the combined tree");
    expect(r.out).toMatch(new RegExp(`pass\\s+\\S+\\s+src/c\\.test\\.ts \\(alone in ${a.change}\\)`));
    expect(r.out).toMatch(new RegExp(`FAIL\\s+\\S+\\s+src/c\\.test\\.ts \\(alone in ${b.change}\\) \\(exit 1\\)`));
    expect(r.out).toMatch(new RegExp(`${a.change}: pass`));
    expect(r.out).toMatch(new RegExp(`${b.change}: FAIL: 1 file\\(s\\): 0 passed, 1 failed; failed: src/c\\.test\\.ts`));
    expect(testEvents(root, a.worktree)[0]!.failedFiles).toEqual([]);
    expect(testEvents(root, b.worktree)[0]!.failedFiles).toEqual(["src/c.test.ts"]);
    expect(testEvents(root, b.worktree)[0]!.rerunFiles).toEqual(["src/c.test.ts"]);
    // what the landing's note reads (BR-2463): B left c failing on its branch, A left nothing
    expect(failedOnBranch(ws(b.worktree).db, b.worktree, "main")).toEqual({ files: ["src/c.test.ts"], typecheck: null });
    expect(failedOnBranch(ws(a.worktree).db, a.worktree, "main")).toEqual({ files: [], typecheck: null });
  }, 60_000);

  test("BR-2682: a type check failing in the combined tree runs again in each change's worktree; each change's typecheck is its own", () => {
    const { root } = fixture();
    write(root, { "canon/config.yaml": readFileSync(join(root, "canon/config.yaml"), "utf8") + 'typecheck_command: "test ! -e TYPEFAIL"\n' });
    sh(root, "commit", "-qam", "typecheck");
    const a = change(root, "A", { "src/a.ts": "export const a = 2;\n" });
    const b = change(root, "B", { "src/x.ts": "export const x = 2;\n", TYPEFAIL: "" });
    const r = canon(root, "work", "test", "--changes", `${a.change},${b.change}`);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/FAIL\s+\S+\s+typecheck \(exit 1\)/);
    expect(r.out).toMatch(new RegExp(`pass\\s+\\S+\\s+typecheck \\(alone in ${a.change}\\)`));
    expect(r.out).toMatch(new RegExp(`${b.change}: FAIL: .*typecheck failed \\(exit 1\\)`));
    expect(failedOnBranch(ws(a.worktree).db, a.worktree, "main")).toEqual({ files: [], typecheck: null });
    expect(failedOnBranch(ws(b.worktree).db, b.worktree, "main")).toEqual({ files: [], typecheck: 1 });
  }, 60_000);

  test("BR-2682: a file that fails only with the changes together fails neither change and is said", () => {
    const { root } = fixture();
    const a = change(root, "A", { "src/m.ts": "export const m = 2;\n", markA: "" });
    const b = change(root, "B", { "src/m.ts": "export const m = 2;\n", markB: "" });
    const r = canon(root, "work", "test", "--changes", `${a.change},${b.change}`);
    expect(r.out).toMatch(/FAIL\s+\S+\s+src\/both\.test\.ts \(exit 1\)/);
    expect(r.out).toContain(`note: src/both.test.ts failed in the combined tree but passed alone in ${a.change}, ${b.change}: it may fail only when these changes are together`);
    expect(r.code).toBe(0);
  }, 60_000);

  test("BR-2680: a change that does not apply onto main and the ones before it leaves the run with one line; the others are tested; the tree is removed", () => {
    const { root, log } = fixture();
    const a = change(root, "A", { "app.txt": "ONE\ntwo\nthree\n", "src/a.ts": "export const a = 2;\n" });
    const b = change(root, "B", { "app.txt": "uno\ntwo\nthree\n", "src/x.ts": "export const x = 2;\n" });
    const r = canon(root, "work", "test", "--changes", `${a.change},${b.change}`);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`${b.change}: does not apply onto main and the changes before it, so it is left out of this run: run canon work test in its worktree (${b.worktree}) alone`);
    expect(r.out).toContain(`${b.change}: not tested`);
    expect(runsOf(log).map((x) => x.file).sort()).toEqual(["src/b.test.ts", "src/c.test.ts"]);
    expect(testEvents(root, a.worktree)).toHaveLength(1);
    expect(testEvents(root, b.worktree)).toEqual([]);
    expect(combinedLeft(root)).toBe(0);
  }, 60_000);

  test("BR-2680: a tree left by a run killed where no handler runs is removed by the next combined run", () => {
    const { root } = fixture();
    const a = change(root, "A", { "src/a.ts": "export const a = 2;\n" });
    const gone = Bun.spawnSync(["true"]).pid; // a pid whose process has ended
    const stale = join(root, ".git", "canon", "combined-test", String(gone));
    sh(root, "worktree", "add", "-q", "--detach", stale, "main");
    expect(canon(root, "work", "test", "--changes", a.change).code).toBe(0);
    expect(existsSync(stale)).toBe(false);
    expect(combinedLeft(root)).toBe(0);
  }, 60_000);

  test("BR-2679: an unclean, unclaimed or unknown change is refused, every one named, before anything runs", () => {
    const { root, log } = fixture();
    const a = change(root, "A", { "src/a.ts": "export const a = 2;\n" });
    const b = change(root, "B", { "src/x.ts": "export const x = 2;\n" });
    write(b.worktree, { "src/x.ts": "export const x = 3;\n" });
    const dirty = canon(root, "work", "test", "--changes", `${a.change},${b.change},C-999`);
    expect(dirty.code).toBe(2);
    expect(dirty.err).toContain(`${b.change}: its worktree ${b.worktree} has uncommitted changes; commit them first`);
    expect(dirty.err).toContain("C-999: no such change");
    expect(canon(root, "work", "test", "--changes", "C-998,C-999").code).toBe(3);
    sh(b.worktree, "checkout", "--", "src/x.ts");
    releaseClaim(ws(root).db, b.change, "agent:a");
    const unclaimed = canon(root, "work", "test", "--changes", `${a.change},${b.change}`);
    expect(unclaimed.code).toBe(2);
    expect(unclaimed.err).toContain(`${b.change} is not claimed by any worktree`);
    expect(canon(root, "work", "test", "--changes", a.change, "--all").code).toBe(2);
    expect(runsOf(log)).toEqual([]);
    expect(combinedLeft(root)).toBe(0);
  }, 60_000);

  test("BR-2679: a change whose file is not status: open, whose claimed worktree is gone or holds an untracked file is refused with exit 2; an empty list, a change named twice, or --changes with a test file, --all or --stop is a usage error", () => {
    const { root, log } = fixture();
    const a = change(root, "A", { "src/a.ts": "export const a = 2;\n" });
    const b = change(root, "B", { "src/x.ts": "export const x = 2;\n" });
    const c = change(root, "C", { "src/m.ts": "export const m = 2;\n" });
    const d = change(root, "D", { "src/a.ts": "export const a = 3;\n" });
    const dir = join(b.worktree, "canon/changes");
    const file = join(dir, readdirSync(dir).find((f) => f.startsWith(`${b.change}-`) || f === `${b.change}.md`)!);
    writeFileSync(file, readFileSync(file, "utf8").replace(/^status: open$/m, "status: done"));
    sh(b.worktree, "commit", "-qam", "done");
    sh(root, "worktree", "remove", "--force", c.worktree);
    write(d.worktree, { "notes.txt": "untracked\n" });
    const refused = canon(root, "work", "test", "--changes", `${a.change},${b.change},${c.change},${d.change}`);
    expect(refused.code).toBe(2);
    expect(refused.err).toContain(`${b.change} is not open (status done)`);
    expect(refused.err).toContain(`${c.change}: its worktree ${c.worktree} is gone`);
    expect(refused.err).toContain(`${d.change}: its worktree ${d.worktree} has uncommitted changes; commit them first`);
    expect(refused.err).not.toContain(`${a.change}:`);
    for (const args of [["--changes", ""], ["--changes", `${a.change},${a.change}`], ["--changes", a.change, "src/b.test.ts"], ["--changes", a.change, "--all"], ["--changes", a.change, "--stop"]]) {
      const r = canon(root, "work", "test", ...args);
      expect({ args, code: r.code }).toEqual({ args, code: 2 });
    }
    expect(canon(root, "work", "test", "--changes", `${a.change},${a.change}`).err).toContain(`--changes names ${a.change} more than once`);
    expect(runsOf(log)).toEqual([]);
    expect(testEvents(root, a.worktree)).toEqual([]);
    expect(combinedLeft(root)).toBe(0);
  }, 90_000);

  test("BR-2680: a combined run stopped by --stop stops its files, records each change's run as stopped and removes the tree", async () => {
    const { root } = fixture();
    const a = change(root, "A", { "src/a.ts": "export const a = 2;\n" });
    const b = change(root, "B", { "src/x.ts": "export const x = 2;\n", "run.sh": `echo $$ > ${join(root, "child.pid")}\nsleep ${HANG_SECONDS} &\nwait\n` });
    const proc = Bun.spawn(["bun", MAIN, "work", "test", "--changes", `${b.change},${a.change}`], { cwd: root, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: ENV });
    await waitFor("a test file to start in the combined tree", () => existsSync(join(root, "child.pid")), 40_000);
    const pid = Number(readFileSync(join(root, "child.pid"), "utf8"));
    const stop = canon(root, "work", "test", "--stop");
    expect(stop.code).toBe(143);
    expect(stop.out).toMatch(/stopped by SIGTERM: 1 test file\(s\) were running/);
    expect(await proc.exited).toBe(143);
    await waitGone(pid, "the test file");
    expect(testEvents(root, a.worktree)[0]!.signal).toBe("SIGTERM");
    expect(testEvents(root, b.worktree)[0]!.signal).toBe("SIGTERM");
    expect(combinedLeft(root)).toBe(0);
  }, 90_000);
});

describe("canon work test --changes: setup, rebase failures and what runs once", () => {
  test("BR-2680: a setup failing in the combined tree runs no test and exits 1", () => {
    const { root, log } = fixture();
    // reason: setup also runs when a change's worktree is made (BR-2172); only the combined tree's fails here
    write(root, { "canon/config.yaml": readFileSync(join(root, "canon/config.yaml"), "utf8") + 'setup: "case $(pwd) in */combined-test/*) exit 3;; esac"\n' });
    sh(root, "commit", "-qam", "setup");
    const a = change(root, "A", { "src/a.ts": "export const a = 2;\n" });
    const r = canon(root, "work", "test", "--changes", a.change);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/FAIL\s+\S+\s+setup \(exit 3\)/);
    expect(r.err).toContain("setup exited 3 in the combined worktree; no test ran");
    expect(runsOf(log)).toEqual([]);
    expect(combinedLeft(root)).toBe(0);
  }, 60_000);

  test("BR-2680: a rebase failing for a reason other than a conflict fails the whole run with exit 4", () => {
    const { root, log } = fixture();
    const a = change(root, "A", { "src/a.ts": "export const a = 2;\n" });
    const b = change(root, "B", { "src/x.ts": "export const x = 2;\n" });
    // B's rebase onto A's commit is a real one (A's onto main is already up to date); a pre-rebase hook refusing makes the rebase fail before it starts: no conflict, no rebase in progress
    const hooks = join(root, ".git", "hooks");
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, "pre-rebase"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const r = canon(root, "work", "test", "--changes", `${a.change},${b.change}`);
    expect(r.code).toBe(4);
    expect(r.err).toContain(`${b.change}: cannot put its commits on the combined tree`);
    expect(r.out).not.toContain("does not apply");
    expect(runsOf(log)).toEqual([]);
    expect(combinedLeft(root)).toBe(0);
  }, 60_000);

  test("BR-2681: the type check and canon check run once in the combined tree, also when no change selected any file", () => {
    const { root, log } = fixture();
    write(root, { "canon/config.yaml": readFileSync(join(root, "canon/config.yaml"), "utf8") + `typecheck_command: "echo \\"$(pwd) TYPECHECK\\" >> ${log}"\n` });
    sh(root, "commit", "-qam", "typecheck");
    const a = change(root, "A", { "src/a.ts": "export const a = 2;\n" });
    const b = change(root, "B", { "src/x.ts": "export const x = 2;\n" });
    const r = canon(root, "work", "test", "--changes", `${a.change},${b.change}`);
    expect(r.code).toBe(0);
    const typechecks = runsOf(log).filter((x) => x.file === "TYPECHECK");
    expect(typechecks).toHaveLength(1);
    expect([a.worktree, b.worktree, root]).not.toContain(typechecks[0]!.dir);
    expect(r.out.match(/canon check: ok/g)).toHaveLength(1);

    // neither change selects a file: nothing to run, the type check and canon check still run once each
    const { root: root2, log: log2 } = fixture();
    write(root2, { "canon/config.yaml": readFileSync(join(root2, "canon/config.yaml"), "utf8") + `typecheck_command: "echo \\"$(pwd) TYPECHECK\\" >> ${log2}"\n` });
    sh(root2, "commit", "-qam", "typecheck");
    const c = change(root2, "C", { "notes.txt": "one\n" });
    const d = change(root2, "D", { "other.txt": "two\n" });
    const r2 = canon(root2, "work", "test", "--changes", `${c.change},${d.change}`);
    expect(r2.code).toBe(0);
    expect(r2.out).toContain("nothing to run");
    expect(runsOf(log2).map((x) => x.file)).toEqual(["TYPECHECK"]);
    expect(r2.out.match(/canon check: ok/g)).toHaveLength(1);
  }, 90_000);

  test("BR-2681: a change whose selection fails fails the whole run by that rule, the message starting with its id, before any test runs", () => {
    const { root, log } = fixture({ "select.sh": 'paths=$(cat)\ncase "$paths" in *src/x.ts*) echo "selector broke" >&2; exit 7;; esac\ncase "$paths" in *src/a.ts*) printf "src/b.test.ts\\timports src/a.ts\\n";; esac\n' });
    const a = change(root, "A", { "src/a.ts": "export const a = 2;\n" });
    const b = change(root, "B", { "src/x.ts": "export const x = 2;\n" });
    const r = canon(root, "work", "test", "--changes", `${a.change},${b.change}`);
    expect(r.code).toBe(4);
    expect(r.err).toMatch(new RegExp(`^canon: ${b.change}: test_select_command exited 7.*selector broke`, "ms"));
    expect(runsOf(log)).toEqual([]);
    expect(combinedLeft(root)).toBe(0);
  }, 60_000);

  test("BR-2681: a selected file a later change deleted is not run in the combined tree but alone in the worktree of the change that chose it, as its result", () => {
    const { root, log } = fixture();
    const a = change(root, "A", { "src/a.ts": "export const a = 2;\n" });
    const b = startNew(root, "B");
    write(b.worktree, { "notes.txt": "B\n" });
    sh(b.worktree, "rm", "-q", "src/c.test.ts");
    sh(b.worktree, "add", "-A");
    sh(b.worktree, "commit", "-qm", "B");
    const r = canon(root, "work", "test", "--changes", `${a.change},${b.change}`);
    expect(r.out).toContain("not in the combined tree, so run in the worktree of each change that selected it: src/c.test.ts");
    const runs = runsOf(log);
    const cRuns = runs.filter((x) => x.file === "src/c.test.ts");
    expect(cRuns).toEqual([{ dir: a.worktree, file: "src/c.test.ts" }]);
    expect(runs.filter((x) => x.file === "src/b.test.ts").map((x) => x.dir)).not.toContain(a.worktree);
    expect(r.out).toMatch(new RegExp(`pass\\s+\\S+\\s+src/c\\.test\\.ts \\(alone in ${a.change}\\)`));
    expect(testEvents(root, a.worktree)[0]!.ranFiles).toEqual(["src/b.test.ts", "src/c.test.ts"]);
    expect(testEvents(root, a.worktree)[0]!.rerunFiles).toEqual(["src/c.test.ts"]);
    expect(r.code).toBe(0);
  }, 60_000);
});

describe("canon work test --changes is one full run", () => {
  test("BR-2576: --changes is a full run: it waits behind another full run, takes one slot for the whole run however many changes it names, and starts when the other ends", async () => {
    const { root, log } = fixture();
    // reason: the place in the queue decides only with a number; the default is auto (BR-2579)
    appendFileSync(join(root, "canon/config.yaml"), "full_test_slots: 1\n");
    sh(root, "commit", "-qam", "one full run at a time");
    const a = change(root, "A", { "src/a.ts": "export const a = 2;\n" });
    const b = change(root, "B", { "src/x.ts": "export const x = 2;\n" });
    const signals = new EventEmitter();
    const slotDir = mkdtempSync(join(tmpdir(), "canon-slots-"));
    // reason: a test never queues in the real machine-wide directory nor waits on the real machine's load (BR-2577, BR-2630)
    const d: WorkTestDeps = {
      ...machineDeps,
      signals: { on: (s, f) => signals.on(s, f), off: (s, f) => signals.off(s, f) },
      exit: () => {},
      slots: { ...machineSlots, dir: slotDir, pollMs: 30, gone: () => false },
      load: { ...machineLoad, dir: mkdtempSync(join(tmpdir(), "canon-load-")), pollMs: 30, gone: () => false, read: () => ({ load5: 1, cpus: 8 }) },
    };
    const other = await acquireSlot({ ...d.slots, self: () => ({ pid: 4242, start: "other" }) }, { subject: "C-77", worktree: "/other/wt", kind: "work-test", max: 1, say: () => {}, aborted: () => false, record: () => {} });
    if (!other.ok || other.value === "aborted") throw new Error("no slot");
    const lines: string[] = [];
    const run = combinedTest(ws(root), [a.change, b.change], (l) => lines.push(l), d);
    await waitFor("the combined run to queue", () => lines.some((l) => l.startsWith("canon: waiting for a full test run slot")), 20_000);
    expect(lines.filter((l) => l.startsWith("canon: waiting for a full test run slot"))).toEqual([expect.stringContaining("1 full run(s) ahead on this machine: C-77 (/other/wt, running 0 min)")]);
    // the queue holds the other run and one entry for the whole combined run, named by both changes
    const entries = readdirSync(slotDir).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(slotDir, f), "utf8")) as { pid: number; subject: string | null });
    expect(entries.filter((e) => e.pid === process.pid).map((e) => e.subject)).toEqual([`${a.change}+${b.change}`]);
    expect(runsOf(log)).toEqual([]);
    other.value.release("passed");
    const r = await run;
    expect(r.ok && r.value.failed).toBe(0);
    expect(runsOf(log).map((x) => x.file).sort()).toEqual(["src/b.test.ts", "src/c.test.ts"]);
    // each change records the one run's wait, start and end
    for (const m of [a, b]) {
      const kinds = ws(root).db.db.query<{ kind: string }, [string]>("SELECT kind FROM events WHERE kind LIKE 'test.full.%' AND subject = ? ORDER BY id").all(m.change).map((e) => e.kind);
      expect(kinds).toEqual(["test.full.wait", "test.full.start", "test.full.end"]);
    }
    expect(readdirSync(slotDir).filter((f) => f.endsWith(".json"))).toEqual([]);
  }, 60_000);
});
