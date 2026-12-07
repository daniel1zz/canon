import { appendFileSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative } from "node:path";
import type { CoordDb } from "../../db.ts";
import { readReport, REPORT_PLACEHOLDER, type TestCase } from "../../verify/report.ts";
import { recordReport } from "../../verify/ledger.ts";
import { runSelectCommand } from "../../verify/select-command.ts";
import { acquireSlot, machineSlots, type SlotDeps } from "../../verify/slot.ts";
import { readWorkConfig, type Say, type Workspace } from "../../workspace.ts";
import { readConfig, type Config } from "../../../invocation/config.ts";
import { testFilesFor } from "../../../knowledge/check/tests.ts";
import { git } from "../../../kernel/git.ts";
import { landingGroups, type Running } from "../outcome.ts";
import { forgetEnded } from "../../verify/stop-groups.ts";
import { heavyEnv, slotLimit } from "../../verify/heavy-step.ts";
import { remoteEnv } from "../../verify/remote-hosts.ts";
import type { Passed } from "../../verify/load-gate.ts";
import type { Result } from "../../../kernel/result.ts";

/** What a floor run in a landing ended with. */
export interface FloorRun {
  readonly code: number;
  readonly log: string;
  readonly tail: string;
  /** The test files that still fail: from the floor's report, then those of `need` that failed; empty when unknown. */
  readonly failed: readonly string[];
  /** The test files that failed in the floor and passed when run again unchanged (BR-2534). */
  readonly flaky: readonly string[];
  /** True when the floor passed and a file of `need` its report did not show failed after it (BR-2381). */
  readonly afterFloor?: boolean;
}

/** Whether the floor can show which test files it ran, so the tests a landing selects can be left to it (BR-2381, D-200). */
export const floorReports = (floor: string | undefined): boolean => floor !== undefined && floor.includes(REPORT_PLACEHOLDER);

/** The floor command of the tree checked out in `wt`, which decides it (BR-2218); undefined when it names none or cannot be read. */
export function treeFloor(wt: string): string | undefined {
  const c = readWorkConfig(wt);
  return c.ok ? c.value.floor : undefined;
}

/**
 * Runs the floor in `cwd`, its whole output in the log `name`; `running` lets a signal stop it (BR-2014, BR-2099).
 * A whole floor that fails with failing test files in its report runs those files once more, alone, with `test_command`;
 * when they all pass the floor counts as passed and they are recorded as flaky (BR-2534). `need` are test files the
 * landing chose to leave to the floor (BR-2381, BR-2645): those its report does not show run after it passes.
 */
export async function runFloor(ws: Workspace, say: Say, cwd: string, name: string, running: Running, scoped?: string, need: readonly string[] = []): Promise<FloorRun> {
  const log = join(dirname(ws.db.db.filename), "logs", name);
  mkdirSync(dirname(log), { recursive: true });
  // reason: the floor of the tree being landed runs, not the one read before the rebase: main may have changed it (BR-2014, BR-2218)
  const config = readWorkConfig(cwd);
  if (!config.ok) return { code: 4, log, tail: `canon: cannot read canon/config.yaml of the tree being landed: ${config.error.message}`, failed: [], flaky: [] };
  if (!config.value.floor) return { code: 4, log, tail: "canon: canon/config.yaml of the tree being landed has no `floor` command; nothing proves the tree is sound", failed: [], flaky: [] };
  const command = scoped ?? config.value.floor;
  say(`floor: ${command}`);
  const fd = openSync(log, "w");
  const notes: string[] = [];
  const gate = running.gate;
  const full = scoped === undefined;
  // reason: a scoped floor takes no slot but is a heavy step all the same, so it passes the gate here (BR-2630)
  if (!full && gate) {
    const g = await gate();
    if (!g.ok) {
      closeSync(fd);
      return { code: 4, log, tail: `canon: ${g.error.message}`, failed: [], flaky: [] };
    }
  }
  let failing: string[] = [];
  let ran: ReadonlySet<string> | undefined;
  let code = await floorWithReport(ws.db, config.value, cwd, command, async (command) => {
    // reason: in a process group of its own, so a signal to the landing stops the floor's children too (BR-2099, #262)
    // reason: the floor is a heavy step, so a heavy step it starts does not wait on it again (BR-2630)
    // reason: the remote hosts are checked when the first project command is about to start, once per process (BR-2689)
    const env = heavyEnv(await remoteEnv(ws));
    const proc = Bun.spawn(["sh", "-c", command], { cwd, stdout: fd, stderr: fd, detached: true, env });
    const groups = landingGroups(running);
    groups.add(proc.pid);
    const exit = await proc.exited;
    forgetEnded(groups);
    return exit;
  }, (line) => notes.push(line), (files, seen) => { failing = files; ran = seen; }, full ? { actor: ws.actor, worktree: cwd, say, ...(gate ? { gate } : {}) } : undefined);
  closeSync(fd);
  if (notes.length) appendFileSync(log, notes.map((n) => `${n}\n`).join(""));
  // reason: imported here, not at the top: merged-tests reaches verify, which imports this module, and a static import
  // makes that cycle read machineLoad before it is initialized (C-879)
  const { runLandingTests, tail } = await import("./merged-tests.ts");
  const testCommand = config.value.testCommand;
  let flaky: string[] = [];
  // reason: a failure whose failing files all pass when run again unchanged is a flaky test, not this landing's fault;
  // without the rerun one flaky test refuses a change, or in a batch is pinned on its last member by the bisection (BR-2534)
  if (full && code !== 0 && failing.length > 0 && testCommand) {
    say(`floor: running the ${failing.length} failing test file(s) again, alone: ${failing.join(", ")}`);
    const runs = await runLandingTests(ws, cwd, testCommand, failing, landingGroups(running), 1, say);
    appendFileSync(log, `\ncanon: ran again alone: ${runs.map((r) => `${r.file} ${r.exitCode === 0 ? "pass" : `exit ${r.exitCode}`}`).join(", ")}\n`);
    const still = runs.filter((r) => r.exitCode !== 0).map((r) => r.file);
    if (runs.length === failing.length && still.length === 0) {
      flaky = failing;
      code = 0;
      const sha = git(cwd, "rev-parse", "HEAD");
      ws.db.event(ws.actor, "floor.flaky", null, { sha: sha.ok ? sha.value : null, files: flaky, log, landing: true });
      say(`floor: passed once its failing test file(s) passed alone; they are flaky: ${flaky.join(", ")} (canon work due)`);
    } else if (still.length > 0) failing = still;
  }
  // reason: a test file the landing left to the floor runs here when the floor's report does not show it, so a floor that
  // runs only some tests never stands in for the ones it skipped (BR-2381, BR-2645)
  const missing = code === 0 ? need.filter((f) => !ran?.has(f)) : [];
  if (missing.length > 0 && testCommand) {
    say(`floor: its report does not show ${missing.length} test file(s) this landing left to it; running them: ${missing.join(", ")}`);
    const runs = await runLandingTests(ws, cwd, testCommand, missing, landingGroups(running), ws.config.testJobs, say);
    const broken = runs.filter((r) => r.exitCode !== 0);
    appendFileSync(log, `\ncanon: test files not in the floor's report: ${runs.map((r) => `${r.file} ${r.exitCode === 0 ? "pass" : `exit ${r.exitCode}`}`).join(", ")}\n`);
    if (broken.length > 0) {
      appendFileSync(log, broken.map((b) => `\n--- ${b.file}\n${b.output}`).join(""));
      return { code: 1, log, tail: `${broken[0]!.file} selected by test_select_command failed on the landing tree, after the floor, whose report does not show it (BR-2381):\n${tail(broken[0]!.output)}`, failed: broken.map((b) => b.file), flaky, afterFloor: true };
    }
  }
  return { code, log, tail: code === 0 ? "" : readFileSync(log, "utf8").split("\n").slice(-40).join("\n"), failed: code === 0 ? [] : failing, flaky };
}

/**
 * The paths `base..head` changes, when every one is under a `floor_skip_paths` entry, none is a test file, and the
 * project's `test_select_command` selects no test file for them (BR-2164); undefined when the floor must run, and then
 * `why` is told when that is the command's doing. Renames count on both sides (`--no-renames`).
 */
/** The paths changed between `base` and `head` that are not under the landing tree's floor_skip_paths (BR-2632's landing note). */
export function outsideSkipPaths(wt: string, base: string, head: string): string[] {
  const read = readConfig(wt);
  const skip = read.ok ? read.value.floorSkipPaths : [];
  const d = git(wt, "-c", "core.quotePath=false", "diff", "--name-only", "--no-renames", base, head);
  if (!d.ok || d.value === "") return [];
  return d.value.split("\n").filter((p) => !skip.some((e) => p === e || p.startsWith(`${e}/`)));
}

export function floorSkip(wt: string, base: string, head: string, why: (line: string) => void = () => {}): { paths: string[]; under: string[] } | undefined {
  // reason: the config of the tree that is landing decides, not the one read when the workspace opened, before
  // the rebase onto a main that may have changed floor_skip_paths or tests (BR-2164, issue #40).
  const read = readConfig(wt);
  if (!read.ok) return undefined;
  const config = read.value;
  if (config.floorSkipPaths.length === 0) return undefined;
  const d = git(wt, "-c", "core.quotePath=false", "diff", "--name-only", "--no-renames", base, head);
  if (!d.ok) return undefined;
  const paths = d.value === "" ? [] : d.value.split("\n");
  const under = new Set<string>();
  for (const p of paths) {
    const entry = config.floorSkipPaths.find((e) => p === e || p.startsWith(`${e}/`));
    if (!entry) return undefined;
    under.add(entry);
  }
  const found = testFilesFor(wt, config);
  if (!found.ok) return undefined;
  const tests = new Set(found.value);
  if (paths.some((p) => tests.has(p) || isTestPath(config, p))) return undefined;
  // reason: whether a test reads these files is the project's to say, and canon asks before it skips (BR-2164, D-64)
  if (config.testSelectCommand === undefined) {
    why("floor not skipped: floor_skip_paths is set without test_select_command, so nothing says no test reads these paths");
    return undefined;
  }
  const asked = runSelectCommand(wt, config.testSelectCommand, paths, tests);
  if (!asked.ok) {
    why(`floor not skipped: ${asked.error.message}`);
    return undefined;
  }
  if (asked.value.chosen.length > 0) {
    const first = asked.value.chosen.slice(0, 5).map((c) => `${c.file}${c.reason === "" ? "" : ` (${c.reason})`}`);
    why(`floor not skipped: test_select_command selects ${asked.value.chosen.length} test file(s) for these paths: ${first.join("; ")}${asked.value.chosen.length > 5 ? "; …" : ""}`);
    return undefined;
  }
  return { paths, under: [...under].sort() };
}

/**
 * The `floor_scopes` entry whose command is this landing's floor (BR-2398, D-82): the first one such that every path
 * `base..head` changes lies under its paths or under `floor_skip_paths`, at least one under its paths, and every test
 * file `test_select_command` selects for them lies under its paths. Undefined when the whole floor runs; `why` is told
 * when the command is the reason.
 */
export function floorScope(wt: string, base: string, head: string, why: (line: string) => void = () => {}): { index: number; paths: string[]; command: string } | undefined {
  // reason: the config of the tree that is landing decides, as for floor_skip_paths (BR-2398, BR-2164)
  const read = readConfig(wt);
  if (!read.ok || read.value.floorScopes.length === 0) return undefined;
  const config = read.value;
  const select = config.testSelectCommand;
  if (select === undefined) return undefined;
  const d = git(wt, "-c", "core.quotePath=false", "diff", "--name-only", "--no-renames", base, head);
  if (!d.ok || d.value === "") return undefined;
  const paths = d.value.split("\n");
  const under = (p: string, list: readonly string[]) => list.some((e) => p === e || p.startsWith(`${e}/`));
  const covering = config.floorScopes.map((sc, index) => ({ sc, index })).filter(({ sc }) => paths.every((p) => under(p, sc.paths) || under(p, config.floorSkipPaths)) && paths.some((p) => under(p, sc.paths)));
  if (covering.length === 0) return undefined;
  const found = testFilesFor(wt, config);
  if (!found.ok) return undefined;
  const asked = runSelectCommand(wt, select, paths, new Set(found.value));
  if (!asked.ok) {
    why(`floor scope not used: ${asked.error.message}`);
    return undefined;
  }
  for (const { sc, index } of covering) {
    if (asked.value.chosen.every((c) => under(c.file, sc.paths))) return { index, paths: [...sc.paths], command: sc.command };
  }
  const scope = covering[0]!.sc;
  const outside = asked.value.chosen.filter((c) => !under(c.file, scope.paths));
  why(`floor scope not used: test_select_command selects ${outside.length} test file(s) outside ${scope.paths.join(", ")}: ${outside.slice(0, 5).map((c) => c.file).join("; ")}${outside.length > 5 ? "; …" : ""}`);
  return undefined;
}

/** Whether a path matches a configured `tests` glob, so a deleted test file counts too (BR-2164). */
function isTestPath(config: Config, path: string): boolean {
  return (config.tests ?? []).some((g) => new Bun.Glob(g).match(path));
}

/**
 * Runs the floor `command` through `run`; when it holds `{report}`, that is replaced by a temporary path, and once the
 * command ends the JUnit report written there is recorded for each test file in it, read at the blob `HEAD` of `cwd` has
 * (BR-2339, D-64). A report problem fails a floor that passed; a floor that failed keeps its own exit code. `failed` is
 * called with the files that have a failing test only once a report was actually read and recorded: a floor whose runner
 * ended without writing one (crashed, killed) never calls it, so its failure is not taken as outside the test files (BR-2535).
 */
export async function floorWithReport(
  db: CoordDb,
  config: Config,
  cwd: string,
  command: string,
  run: (command: string) => Promise<number>,
  note: (line: string) => void,
  failed?: (files: string[], ran: ReadonlySet<string>) => void,
  fullRun?: FullRun,
): Promise<number> {
  // reason: the whole floor is a full run, so it takes the machine's slot like `canon work test` does; a scoped floor is not and passes no `fullRun` (BR-2576)
  if (!fullRun) return reportedFloor(db, config, cwd, command, run, note, failed);
  const subject = null;
  const taken = await acquireSlot(fullRun.slots ?? machineSlots, {
    subject, worktree: fullRun.worktree, kind: "floor", max: slotLimit(fullRun.config ?? (() => readWorkConfig(cwd))), say: fullRun.say,
    aborted: () => false,
    record: (kind, detail) => void db.event(fullRun.actor, kind, subject, detail),
  });
  if (!taken.ok) {
    note(`canon: ${taken.error.message}`);
    return 4;
  }
  if (taken.value === "aborted") return 1; // unreachable: aborted() is never true here
  const release = taken.value.release;
  let code = 1;
  try {
    // reason: the slot is held while the step waits for the load, so another full run does not queue its own wait ahead (BR-2630)
    const passed = await fullRun.gate?.();
    if (passed && !passed.ok) {
      note(`canon: ${passed.error.message}`);
      return (code = 4);
    }
    if (passed?.value === "aborted") return 1;
    taken.value.began();
    code = await reportedFloor(db, config, cwd, command, run, note, failed);
    return code;
  } finally {
    release(code === 0 ? "passed" : "failed");
  }
}

/** Where a full floor run takes its slot (BR-2576): who records the events, the worktree it runs in, where the waiting line goes. */
export interface FullRun {
  readonly actor: string;
  readonly worktree: string;
  readonly say: (line: string) => void;
  readonly slots?: SlotDeps;
  /** Passes the load gate once the slot is taken: a full run takes its slot first, then waits for the load (BR-2630). */
  readonly gate?: () => Promise<Result<Passed>>;
  /** Reads the project's configuration on every poll of the queue (BR-2579); read at `cwd` as a workspace reads it when absent. */
  readonly config?: () => Result<Config>;
}

async function reportedFloor(
  db: CoordDb,
  config: Config,
  cwd: string,
  command: string,
  run: (command: string) => Promise<number>,
  note: (line: string) => void,
  failed?: (files: string[], ran: ReadonlySet<string>) => void,
): Promise<number> {
  if (!command.includes(REPORT_PLACEHOLDER)) return run(command);
  const dir = mkdtempSync(join(tmpdir(), "canon-report-"));
  try {
    const report = join(dir, "report.xml");
    const code = await run(command.replaceAll(REPORT_PLACEHOLDER, `'${report.replaceAll("'", `'\\''`)}'`));
    const problem = recordFloorReport(db, config, cwd, report, note, failed);
    return code !== 0 || problem === undefined ? code : 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Records the floor's report; returns what is wrong with it, undefined when it is recorded. */
function recordFloorReport(db: CoordDb, config: Config, cwd: string, report: string, note: (line: string) => void, failed?: (files: string[], ran: ReadonlySet<string>) => void): string | undefined {
  const fail = (why: string) => {
    note(`canon: floor report: ${why}`);
    return why;
  };
  const read = readReport(report);
  if (!read.ok) {
    return fail(read.error.code === "not_found" ? `the floor wrote no report to its ${REPORT_PLACEHOLDER}; write JUnit XML there, or take ${REPORT_PLACEHOLDER} out of the floor` : `${read.error.message}`);
  }
  const root = realpathSync(cwd);
  const byFile = new Map<string, TestCase[]>();
  for (const c of read.value) {
    if (c.file === undefined) {
      return fail(`a testcase (${c.classname} ${c.name}) has no file attribute: this framework's report cannot name the test file of each test. Take ${REPORT_PLACEHOLDER} out of the floor and record test files with canon work test --all instead`);
    }
    const rel = isAbsolute(c.file) ? relative(root, c.file) : normalize(c.file);
    if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) return fail(`a testcase (${c.classname} ${c.name}) names the file ${c.file}, outside the repository`);
    byFile.set(rel, [...(byFile.get(rel) ?? []), c]);
  }
  const found = testFilesFor(cwd, config);
  if (!found.ok) return fail(found.error.message);
  const tests = new Set(found.value);
  let skipped = 0;
  for (const [file, cases] of byFile) {
    if (!tests.has(file)) {
      skipped++;
      continue;
    }
    const blob = git(cwd, "rev-parse", `HEAD:${file}`);
    if (!blob.ok) return fail(`cannot read the content hash of ${file} in the tested tree: ${blob.error.message}`);
    recordReport(db, file, blob.value, cases, "floor");
  }
  if (skipped) note(`canon: floor report: ${skipped} file(s) in the report match no \`tests\` glob and were not recorded`);
  // reason: the files with a failing test are what the background floor reruns and probes with (BR-2534, BR-2535)
  failed?.([...byFile].filter(([file, cases]) => tests.has(file) && cases.some((c) => c.failed)).map(([file]) => file).sort(), new Set([...byFile.keys()].filter((f) => tests.has(f))));
  return undefined;
}
