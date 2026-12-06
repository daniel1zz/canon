import { err, ok, type Result } from "../../../kernel/result.ts";
import { testFilesFor } from "../../../knowledge/check/tests.ts";
import { readCorpus } from "../../../knowledge/documents/read.ts";
import { reportsFor } from "../../verify/changes.ts";
import { availableParallelism } from "node:os";
import { jobCap, readCpu, startPool, type CpuSample, type Outcome } from "../../verify/pool.ts";
import { RERUN_MAX, runShell, runTestFile } from "../../verify/verify.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../../../kernel/git.ts";
import { readReport } from "../../verify/report.ts";
import { recordReport } from "../../verify/ledger.ts";
import { FILES_PLACEHOLDER, REPORTS_PLACEHOLDER } from "../../verify/config-keys.ts";
import { readWorkConfig, type Workspace } from "../../workspace.ts";
import { heavyEnv } from "../../verify/heavy-step.ts";
import { remoteEnv } from "../../verify/remote-hosts.ts";

/** A test file the landing ran itself, and how that run ended. */
export interface LandingRun {
  readonly file: string;
  readonly exitCode: number;
  readonly output: string;
}

/**
 * Runs `files` with `test_command` in `wt`, which records each one's report for its content there (BR-2337), several at
 * once by the rule `canon work test` uses (BR-2302, `test_jobs`); a file that failed while others ran is run again alone
 * before it counts as failed (BR-2303), as `canon work test` does (D-168). Returns every file's final run, in `files`' order.
 * Nothing runs without a `test_command`. `groups` holds the running files' process groups, so a lander stopped by a signal
 * can stop them too.
 */
export async function runLandingTests(at: Pick<Workspace, "db" | "actor" | "config">, wt: string, testCommand: string | undefined, files: readonly string[], groups: Set<number> = new Set(), jobs: number | "auto" = 1, say: (line: string) => void = () => {}, cpu: () => CpuSample | undefined = readCpu): Promise<LandingRun[]> {
  if (!testCommand || files.length === 0) return [];
  const ws = { root: wt, db: at.db };
  // reason: the remote hosts are checked when the first project command is about to start, once per process (BR-2689)
  const env = heavyEnv(await remoteEnv({ ...ws, actor: at.actor, config: at.config }));
  const cap = jobCap(jobs, availableParallelism());
  const final = new Map<string, LandingRun>();
  const again: string[] = [];
  let ended = 0;
  const ends = (file: string, r: { exitCode: number; output: string; overlapped: boolean }, ms: number) => {
    ended++;
    say(`landing tests ${ended}/${files.length}: ${file} (exit ${r.exitCode}, ${ms} ms)`);
    if (r.exitCode === 0 || !r.overlapped) final.set(file, { file, exitCode: r.exitCode, output: r.output });
    else again.push(file);
  };
  // reason: with test_batch_command the pool runs groups of files, each started once; every file still gets its own
  // verdict from its own report, and a file that failed in a group that overlapped others is run alone below (BR-2711, BR-2303)
  const batchOf = files.length > 1 ? batchCommandOf(wt) : ok(undefined);
  // reason: the callers read the same config for test_command, so this only fails if it changed meanwhile; every file fails then, loudly
  if (!batchOf.ok) return files.map((file) => ({ file, exitCode: 1, output: `canon: ${batchOf.error.message}\n` }));
  const batch = batchOf.value;
  const parts = batch ? groupsOf(files, cap) : files.map((f) => [f]);
  const byKey = new Map(parts.map((p, i) => [batch ? `group ${i + 1}/${parts.length}` : p[0]!, p]));
  const perFile = new Map<string, Map<string, Outcome>>();
  if (batch) say(`landing tests: ${files.length} file(s) in ${parts.length} group(s) through test_batch_command`);
  const pool = startPool({
    files: [...byKey.keys()], cap, first: cap > 1 ? cpu() : undefined, readCpu: cpu, tickMs: 2000, graceMs: 500, say,
    run: async (key) => {
      if (!batch) return runTestFile(ws, testCommand, key, groups, env);
      const r = await runGroup(ws, batch, byKey.get(key)!, groups, env);
      perFile.set(key, r.files);
      return r.group;
    },
    // reason: a lander stopped by a signal stops the running groups and exits itself (land.ts onSignal); the pool needs no stop of its own
    stopping: () => false,
    onEnd: (r) => {
      const each = perFile.get(r.file);
      if (!each) return ends(r.file, r, r.ms);
      for (const f of byKey.get(r.file)!) ends(f, { ...each.get(f)!, overlapped: r.overlapped }, r.ms);
    },
  });
  const done = await pool.done;
  // reason: a file that failed while others ran may have failed because of them; alone it gets its verdict, unless too many did (BR-2303)
  if (again.length > RERUN_MAX) {
    for (const f of again) {
      const r = done.results.find((x) => x.file === f)!;
      final.set(f, { file: f, exitCode: r.exitCode, output: r.output });
    }
  } else {
    for (const f of again) {
      const r = await runTestFile(ws, testCommand, f, groups, env);
      say(`landing test retry: ${f} (exit ${r.exitCode}, ${r.ms} ms)`);
      final.set(f, { file: f, exitCode: r.exitCode, output: r.output });
    }
  }
  return files.filter((f) => final.has(f)).map((f) => final.get(f)!);
}

/** The tested tree's `test_batch_command` (BR-2711); undefined when it has none. */
function batchCommandOf(wt: string): Result<string | undefined> {
  const config = readWorkConfig(wt);
  return config.ok ? ok(config.value.testBatchCommand) : err("invalid", `canon/config.yaml of the tested tree cannot be read: ${config.error.message}`);
}

/**
 * The files split into groups for test_batch_command (BR-2711, D-199): about four for each job the pool may run at
 * most, so it can still widen and narrow with the machine (BR-2302), in the files' order; never more groups than files.
 */
export function groupsOf(files: readonly string[], cap: number): string[][] {
  // reason: four groups per job keeps a slow group from leaving the other jobs idle at the end, at the cost of a few more start-ups (D-199)
  const count = Math.min(files.length, Math.max(1, cap * 4));
  const size = Math.ceil(files.length / count);
  const out: string[][] = [];
  for (let i = 0; i < files.length; i += size) out.push(files.slice(i, i + size));
  return out;
}

const quoted = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * Runs `test_batch_command` once for `files` (BR-2711): each file's verdict is its own report at `<dir>/<file>.xml`,
 * recorded as `test_command`'s is; a file whose report is missing or not JUnit XML fails, and so does one with a
 * failed or errored test case. The group's exit code only stands for a file when the group was stopped by a signal.
 */
async function runGroup(ws: { root: string; db: Workspace["db"] }, template: string, files: readonly string[], groups: Set<number>, env: Record<string, string>): Promise<{ group: Outcome; files: Map<string, Outcome> }> {
  const dir = mkdtempSync(join(tmpdir(), "canon-reports-"));
  try {
    const command = template.replaceAll(FILES_PLACEHOLDER, files.map(quoted).join(" ")).replaceAll(REPORTS_PLACEHOLDER, quoted(dir));
    const r = await runShell(ws.root, command, groups, env);
    const each = new Map<string, Outcome>();
    for (const file of files) {
      // reason: a group stopped by a signal has no verdict for any of its files (BR-2304)
      if (r.signalled) {
        each.set(file, r);
        continue;
      }
      const cases = readReport(join(dir, `${file}.xml`));
      const fail = (why: string): Outcome => ({ ...r, exitCode: 1, output: `${r.output}${r.output.endsWith("\n") || r.output === "" ? "" : "\n"}canon: ${file}: ${why}\n` });
      if (!cases.ok) {
        each.set(file, fail(cases.error.code === "not_found" ? `test_batch_command wrote no report for it (it must write JUnit XML to ${REPORTS_PLACEHOLDER}/${file}.xml)` : `its report is not valid JUnit XML: ${cases.error.message}`));
        continue;
      }
      const blob = git(ws.root, "hash-object", "--", file);
      if (!blob.ok) {
        each.set(file, fail(`cannot hash it: ${blob.error.message}`));
        continue;
      }
      recordReport(ws.db, file, blob.value, cases.value, "test_command");
      const failed = cases.value.filter((c) => c.failed).map((c) => c.name);
      each.set(file, failed.length ? fail(`${failed.length} test(s) failed in its report: ${failed.slice(0, 5).join(", ")}`) : { ...r, exitCode: 0 });
    }
    const bad = [...each.values()].find((o) => o.exitCode !== 0);
    return { group: bad ?? { ...r, exitCode: 0 }, files: each };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * BR-2542: the test files the change in the clean worktree `wt` makes relevant (changed by it, or naming a rule it touched,
 * as BR-2344 counts them) that have no report for their content there, sorted, and the worktree's `test_command`.
 */
export function unreportedRelated(ws: Workspace, wt: string): Result<{ files: string[]; testCommand: string | undefined }> {
  const config = readWorkConfig(wt);
  if (!config.ok) return err("invalid", `canon/config.yaml of the worktree cannot be read: ${config.error.message}`);
  const tests = testFilesFor(wt, config.value);
  if (!tests.ok) return tests;
  const corpus = readCorpus(wt, ws.config.types, ws.config).corpus;
  const reports = reportsFor(ws.db, wt, config.value, corpus, tests.value);
  if (!reports.ok) return reports;
  return ok({ files: [...reports.value.relevant].sort(), testCommand: config.value.testCommand });
}

/** The last lines of a failed run's output, for the refusal message. */
export const tail = (output: string, lines = 20): string => output.trimEnd().split("\n").slice(-lines).join("\n");
