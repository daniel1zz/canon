import { existsSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { err, ok, type Result } from "../../kernel/result.ts";
import { addDeclaredWorktree, git, isClean, pruneWorktrees, removeWorktree } from "../../kernel/git.ts";
import { forkPoint } from "../land/batch/fork-point.ts";
import { claims } from "../claims/claims.ts";
import { readCorpus } from "../../knowledge/documents/read.ts";
import { findDoc } from "../../knowledge/query/query.ts";
import { openWorkspace, readWorkConfig, type Workspace } from "../workspace.ts";
import { rebaseInProgress } from "../land/worktree-state.ts";
import { loadDetail } from "../session/load.ts";
import { changeIdsOnBranches } from "../session/inflight.ts";
import { groupAlive } from "./stop-groups.ts";
import { jobCap, startPool, type CpuState, type FileResult } from "./pool.ts";
import { testActor } from "./test-actor.ts";
import { heavyEnv } from "./heavy-step.ts";
import { remoteEnv } from "./remote-hosts.ts";
import type { Slot } from "./slot.ts";
import { templateSpec } from "../session/config-keys.ts";
import {
  checkTree, EXIT_OF_SIGNAL, fileTimesOf, machineDeps, noTestCommand, RERUN_MAX, runShell, runTestFile, secs, selectTests, slotOutcome, STOP_SIGNALS,
  TAIL_LINES, takeTurn, timeoutReport, waitingReport, type Selection, type WorkTestDeps, type WorkTestResult,
} from "./verify.ts";

/**
 * `canon work test --changes C-a,C-b,…` (BR-2679 to BR-2683, D-175): several changes' selections run once. Each change's
 * commits are put on main's current commit in the given order in a temporary worktree; the union of the files each change
 * selects in its own worktree runs there once under one full-run slot; a file failing there is run again alone in the
 * worktree of each change that selected it, whose verdict that is; one work.test event is recorded per change.
 */

/** True while a process with this pid exists. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // reason: EPERM means it exists but belongs to someone else
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** A change of the combined run, as found when the run starts. */
interface Member {
  readonly id: string;
  /** Its own worktree, opened as `canon work test` there would be. */
  readonly ws: Workspace;
  /** The commit its worktree was at: what the combined tree holds of it. */
  readonly head: string;
}

interface Selected extends Member {
  readonly sel: Selection;
}

/**
 * The changes named, each open, claimed, with a worktree that exists and has no uncommitted changes (BR-2679).
 * Every change that is not is named in one refusal; not found only when none of them exists at all.
 */
export function membersOf(ws: Workspace, ids: readonly string[]): Result<Member[]> {
  if (ids.length === 0) return err("invalid", "--changes takes the changes to test together, e.g. --changes C-1,C-2");
  const twice = ids.filter((id, i) => ids.indexOf(id) !== i);
  if (twice.length > 0) return err("invalid", `--changes names ${[...new Set(twice)].join(", ")} more than once`);
  const held = claims(ws.db);
  const problems: string[] = [];
  let missing = 0;
  const members: Member[] = [];
  const here = readCorpus(ws.root, ws.config.types, ws.config).corpus;
  const onBranches = changeIdsOnBranches(ws);
  if (!onBranches.ok) return onBranches;
  for (const id of ids) {
    const claim = held.find((c) => c.subject === id);
    if (!claim) {
      if (findDoc(here, id)?.kind === "change" || onBranches.value.has(id)) problems.push(`${id} is not claimed by any worktree`);
      else {
        missing++;
        problems.push(`${id}: no such change`);
      }
      continue;
    }
    if (!existsSync(claim.holder)) {
      problems.push(`${id}: its worktree ${claim.holder} is gone`);
      continue;
    }
    const opened = openWorkspace(claim.holder);
    if (!opened.ok) {
      problems.push(`${id}: ${opened.error.message}`);
      continue;
    }
    const doc = findDoc(readCorpus(claim.holder, opened.value.config.types, opened.value.config).corpus, id);
    if (doc?.kind !== "change" || doc.status !== "open") {
      problems.push(`${id} is not open (${doc?.kind === "change" ? `status ${doc.status}` : "no change file in its worktree"})`);
      continue;
    }
    const clean = isClean(claim.holder);
    if (!clean.ok || !clean.value) {
      problems.push(`${id}: its worktree ${claim.holder} has uncommitted changes; commit them first`);
      continue;
    }
    const head = git(claim.holder, "rev-parse", "HEAD");
    if (!head.ok) return head;
    members.push({ id, ws: testActor(opened.value), head: head.value });
  }
  if (problems.length > 0) return err(missing === problems.length ? "not_found" : "invalid", `canon work test --changes: ${problems.join("; ")}`);
  return ok(members);
}

/** Where the combined tree is built: under the git common dir, one per process (BR-2680). */
export const combinedDir = (ws: Workspace) => join(dirname(ws.db.db.filename), "combined-test", String(process.pid));

/** `canon work test --changes`: wait for one full-run slot, then build, run and judge (BR-2681). */
export async function combinedTest(ws: Workspace, ids: readonly string[], say: (line: string) => void, deps: WorkTestDeps = machineDeps): Promise<Result<WorkTestResult>> {
  if (!ws.config.testCommand) return noTestCommand();
  const found = membersOf(ws, ids);
  if (!found.ok) return found;
  const members: Selected[] = [];
  // reason: each change selects in its own worktree exactly as `canon work test` there would (BR-2157, BR-2681)
  for (const m of found.value) {
    const sel = selectTests(m.ws, false);
    if (!sel.ok) return err(sel.error.code, `${m.id}: ${sel.error.message}`);
    members.push({ ...m, sel: sel.value });
  }
  const label = ids.join("+");
  const turn = await takeTurn(ws, say, deps, {
    subject: label, only: [], all: false,
    // reason: each change's slow-run reminder counts its own queueing (BR-2578, D-157)
    record: (kind, detail) => {
      for (const m of members) m.ws.db.event(m.ws.actor, kind, m.id, { ...detail, changes: ids });
    },
  });
  if (!turn.ok) return turn;
  if ("stopped" in turn.value) return ok(turn.value.stopped);
  const slot = turn.value.slot;
  let result: Result<WorkTestResult> | undefined;
  try {
    result = await runCombined(ws, members, say, deps, slot);
    return result;
  } finally {
    slot?.release(slotOutcome(result));
  }
}

/** Per change, the files it selected with each file's final result. */
interface Verdicts {
  readonly files: Map<string, FileResult>;
  readonly rerun: string[];
  readonly passedAlone: string[];
  typecheck: number | null;
}

async function runCombined(ws: Workspace, all: readonly Selected[], say: (line: string) => void, deps: WorkTestDeps, slot: Slot | undefined): Promise<Result<WorkTestResult>> {
  const t0 = performance.now();
  const main = ws.config.main;
  const mainHead = git(ws.primary, "rev-parse", `refs/heads/${main}`);
  if (!mainHead.ok) return mainHead;
  const dir = combinedDir(ws);
  const groups = new Set<number>();
  // reason: the remote hosts are checked when the first project command is about to start, once per process (BR-2689)
  const env = async () => heavyEnv(await remoteEnv(ws));
  let removed = false;
  const removeTree = () => {
    if (removed) return;
    removed = true;
    // reason: the combined tree belongs to this run only, so it goes whatever way the run ends (BR-2680)
    removeWorktree(ws.primary, "--force", dir);
    rmSync(dir, { recursive: true, force: true });
    pruneWorktrees(ws.primary);
  };

  const tested: Selected[] = [];
  const dropped: string[] = [];
  const union = new Map<string, { id: string; reasons: readonly string[] }[]>();
  let files: string[] = [];
  const combined = new Map<string, FileResult>();
  const verdicts = new Map<string, Verdicts>();
  let treeTypecheck: number | null = null;
  let cap = 1;
  let jobs = { peak: 0, cpu: "ok" as CpuState, stalledWindows: 0 };
  let rerunSkipped = 0;
  let running: () => number = () => 0;
  let signal: NodeJS.Signals | undefined;
  let hurried = false;
  let setupFailed: string | undefined;
  let treeWs: Workspace | undefined;
  const loadAtStart = loadDetail();
  const tail = (output: string) => {
    for (const line of output.trimEnd().split("\n").slice(-TAIL_LINES)) say(`    ${line}`);
  };
  const show = (r: { exitCode: number; ms: number; output: string }, file: string, where: string) => {
    const pass = r.exitCode === 0;
    say(`${pass ? "pass" : "FAIL"}  ${secs(r.ms).padStart(6)}  ${file}${where}${pass ? "" : ` (exit ${r.exitCode})`}`);
    if (!pass) tail(r.output);
  };
  const final = (m: Selected): Map<string, FileResult> => verdicts.get(m.id)?.files ?? new Map();

  /** One work.test per change, in its own worktree's name, so the landing reads it as its own run (BR-2683, BR-2463). */
  const record = (extra: Record<string, unknown>, check: number) => {
    const ms = Math.round(performance.now() - t0);
    for (const m of tested) {
      const v = verdicts.get(m.id)!;
      const done = m.sel.selected.map((s) => s.file).filter((f) => v.files.has(f));
      const failedFiles = done.filter((f) => v.files.get(f)!.exitCode !== 0);
      m.ws.db.event(m.ws.actor, "work.test", m.id, {
        all: false, files: done.length, failed: failedFiles.length, typecheck: v.typecheck, check, unmatched: m.sel.unmatched.length, evidence: 0,
        ms, jobs: cap, ...jobs, rerun: v.rerun.length, rerunFiles: v.rerun, passedAlone: v.passedAlone.length, passedAloneFiles: v.passedAlone, rerunSkipped,
        head: m.head, clean: true, ranFiles: done, failedFiles, fileTimes: fileTimesOf(done.map((f) => v.files.get(f)!)),
        batch: { changes: tested.map((t) => t.id), dropped, base: mainHead.value },
        ...extra,
      });
    }
  };

  let stoppedWith: (r: WorkTestResult) => void = () => {};
  const stoppedP = new Promise<WorkTestResult>((resolve) => {
    stoppedWith = resolve;
  });
  const onSignal = (sig: NodeJS.Signals | "timeout") => {
    if (signal !== undefined) {
      hurried = true; // a second signal ends the wait at once (BR-2304)
      return;
    }
    const timedOut = sig === "timeout";
    signal = timedOut ? "SIGTERM" : sig;
    // reason: what the stop reports is taken now, before any file can end; later ends are not recorded (BR-2304)
    for (const g of [...groups]) if (!groupAlive(g)) groups.delete(g);
    const were = running();
    const ended = new Set([...verdicts.values()].flatMap((v) => [...v.files.keys()]));
    const failedNow = new Set([...verdicts.values()].flatMap((v) => [...v.files].filter(([, r]) => r.exitCode !== 0).map(([f]) => f)));
    const result: WorkTestResult = { files: ended.size, failed: failedNow.size, typecheck: treeTypecheck, check: 0, unmatched: 0, evidence: 0, ...(timedOut ? { timedOut: true } : { signal: sig }) };
    const notStarted = Math.max(0, files.length - ended.size - were);
    const pids = [...groups];
    void (async () => {
      // reason: whatever fails while stopping or reporting, canon still exits with the signal's code (BR-2304)
      try {
        const note = await deps.stop(pids, () => hurried);
        if (note) say(note);
        if (timedOut) for (const line of timeoutReport(ws.config.testTimeoutMinutes, [...combined.values()], were, notStarted, loadAtStart, loadDetail())) say(line);
        else say(`stopped by ${sig}: ${were} test file(s) were running, ${notStarted} not started`);
        record(timedOut ? { timedOut: true } : { signal: sig }, 0);
      } catch (e) {
        console.error(`canon work test: stopping after ${sig} failed: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        removeTree();
        // reason: the exit below ends the process before the caller's own release runs, so the slot goes back here (BR-2578)
        slot?.release("stopped");
        deps.exit(timedOut ? 1 : EXIT_OF_SIGNAL[sig]!);
        stoppedWith(result);
      }
    })();
  };
  for (const s of STOP_SIGNALS) deps.signals.on(s, onSignal);
  const limit = setTimeout(() => onSignal("timeout"), ws.config.testTimeoutMinutes * 60_000);

  const phases = async (): Promise<Result<void>> => {
    // The combined tree: main's current commit, then each change's own commits in the given order (BR-2680).
    // reason: a run killed where no handler runs (SIGKILL) left its tree; it goes once its process is gone (BR-2680)
    const parent = dirname(dir);
    for (const name of existsSync(parent) ? readdirSync(parent) : []) {
      if (/^\d+$/.test(name) && (Number(name) === process.pid || !alive(Number(name)))) {
        removeWorktree(ws.primary, "--force", join(parent, name));
        rmSync(join(parent, name), { recursive: true, force: true });
      }
    }
    pruneWorktrees(ws.primary);
    const added = addDeclaredWorktree(ws.primary, ws.config.worktree, dir, ["-q", "--detach", dir, mainHead.value], { template: templateSpec(ws), say });
    if (!added.ok) return err("io", `cannot create the worktree to test the changes together in: ${added.error.message.split("\n")[0]}`);
    say(`canon work test --changes: ${all.map((m) => m.id).join(", ")} on ${main} at ${mainHead.value.slice(0, 9)}, in ${dir}`);
    for (const m of all) {
      const prev = git(dir, "rev-parse", "HEAD");
      if (!prev.ok) return prev;
      // reason: a change stacked on one tested before it replays only its own commits (BR-2172)
      const from = forkPoint(ws.primary, mainHead.value, m.head, all.slice(0, all.indexOf(m)).map((x) => x.head));
      if (!from.ok) return from;
      const reb = git(dir, "rebase", "-q", "--onto", prev.value, from.value, m.head);
      if (!reb.ok) {
        if (!rebaseInProgress(dir)) return err("io", `${m.id}: cannot put its commits on the combined tree: ${reb.error.message.split("\n")[0]}`);
        git(dir, "rebase", "--abort");
        const back = git(dir, "checkout", "-q", "--detach", prev.value);
        if (!back.ok) return back;
        // reason: a change that does not apply is not judged here; the others go on and it is tested alone (BR-2680)
        dropped.push(m.id);
        say(`${m.id}: does not apply onto ${main} and the changes before it, so it is left out of this run: run canon work test in its worktree (${m.ws.root}) alone`);
        continue;
      }
      tested.push(m);
    }
    for (const m of tested) verdicts.set(m.id, { files: new Map(), rerun: [], passedAlone: [], typecheck: null });
    const treeConfig = readWorkConfig(dir);
    if (!treeConfig.ok) return treeConfig;
    const tree: Workspace = { ...ws, root: dir, config: treeConfig.value };
    treeWs = tree;
    if (tree.config.setup) {
      // reason: the combined tree belongs to no single change, so its setup gets no port (BR-2267, as the batch worktree, BR-2172)
      const r = await runShell(dir, tree.config.setup, groups, await env());
      if (signal !== undefined) return ok(undefined);
      if (r.exitCode !== 0) {
        setupFailed = `setup exited ${r.exitCode} in the combined worktree`;
        say(`FAIL  ${secs(r.ms).padStart(6)}  setup (exit ${r.exitCode})`);
        tail(r.output);
        return ok(undefined);
      }
    }

    // The union: every file some change selected, with which changes selected it and why (BR-2681).
    for (const m of tested) for (const s of m.sel.selected) union.set(s.file, [...(union.get(s.file) ?? []), { id: m.id, reasons: s.reasons }]);
    files = [...union.keys()].sort();
    const total = tested.reduce((n, m) => n + m.sel.selected.length, 0);
    say(`${tested.length} change(s) selected ${total} test file(s) in their own worktrees; ${files.length} distinct, each run once here:`);
    for (const m of tested) say(`  ${m.id}: ${m.sel.selected.length} test file(s) (${m.sel.changed.length} changed file(s)${m.sel.rules.length ? `; rules ${m.sel.rules.join(", ")}` : ""})`);
    const width = Math.max(0, ...files.map((f) => f.length));
    for (const f of files) say(`  ${f.padEnd(width)}  ${union.get(f)!.map((u) => `${u.id}: ${u.reasons.join("; ")}`).join(" | ")}`);

    if (tree.config.typecheckCommand) {
      const r = await runShell(dir, tree.config.typecheckCommand, groups, await env());
      if (signal !== undefined) return ok(undefined);
      treeTypecheck = r.exitCode;
      show(r, "typecheck", "");
      for (const m of tested) verdicts.get(m.id)!.typecheck = r.exitCode;
      if (r.exitCode !== 0) {
        // reason: whose type error it is is told by each change's own worktree; its verdict is its own (BR-2682)
        for (const m of tested) {
          if (!m.ws.config.typecheckCommand) continue;
          const alone = await runShell(m.ws.root, m.ws.config.typecheckCommand, groups, await env());
          if (signal !== undefined) return ok(undefined);
          verdicts.get(m.id)!.typecheck = alone.exitCode;
          show(alone, "typecheck", ` (alone in ${m.id})`);
        }
      }
    }
    if (files.length === 0) {
      say("nothing to run");
      return ok(undefined);
    }
    if (!tree.config.testCommand) return noTestCommand();
    const testCommand = tree.config.testCommand;
    cap = jobCap(tree.config.testJobs, deps.parallelism());
    const present = files.filter((f) => existsSync(join(dir, f)));
    const absent = files.filter((f) => !existsSync(join(dir, f)));
    const first = cap > 1 ? deps.readCpu() : undefined;
    const setting = `test_jobs ${tree.config.testJobs}, ${deps.parallelism()} CPUs`;
    if (present.length > 0) {
      if (cap === 1) say(`test files: one at a time (${setting})`);
      else if (!first) say("test files: one at a time (CPU usage cannot be read)");
      else say(`test files: up to ${cap} at once (${setting}), another one only while at least 1 CPU is idle`);
      const fileEnv = await env();
      const pool = startPool({
        files: present, cap, first, run: (file) => runTestFile(tree, testCommand, file, groups, fileEnv), readCpu: deps.readCpu, tickMs: deps.tickMs, graceMs: deps.graceMs, say,
        stopping: () => signal !== undefined,
        onEnd: (r) => {
          show(r, r.file, "");
          combined.set(r.file, r);
          // reason: a pass in the combined tree is each selecting change's pass; a failure waits for its rerun alone (BR-2682)
          if (r.exitCode === 0) for (const u of union.get(r.file)!) verdicts.get(u.id)!.files.set(r.file, r);
        },
      });
      running = pool.running;
      const done = await pool.done;
      jobs = { peak: done.peak, cpu: done.cpu, stalledWindows: done.stalledWindows };
      running = () => 0;
    }

    const alone = async (f: string, m: Selected): Promise<boolean> => {
      let busy = 1;
      running = () => busy;
      const r = await runTestFile(m.ws, m.ws.config.testCommand ?? testCommand, f, groups, await env());
      busy = 0;
      running = () => 0;
      if (signal !== undefined) return false;
      const v = verdicts.get(m.id)!;
      v.rerun.push(f);
      if (r.exitCode === 0) v.passedAlone.push(f);
      show(r, f, ` (alone in ${m.id})`);
      v.files.set(f, { ...r, file: f, overlapped: false });
      return true;
    };
    // reason: a file another change deleted is not in the combined tree; each change that selected it runs it in its own worktree (BR-2681)
    if (absent.length > 0) say(`not in the combined tree, so run in the worktree of each change that selected it: ${absent.join(", ")}`);
    for (const f of absent) for (const u of union.get(f)!) if (!(await alone(f, all.find((m) => m.id === u.id)!))) return ok(undefined);
    const failing = present.filter((f) => combined.get(f)!.exitCode !== 0);
    if (failing.length > RERUN_MAX) {
      rerunSkipped = failing.length;
      say(`not rerunning alone: ${failing.length} files failed in the combined tree (more than ${RERUN_MAX}), so they count as failed for every change that selected them`);
      for (const f of failing) for (const u of union.get(f)!) verdicts.get(u.id)!.files.set(f, combined.get(f)!);
    } else if (failing.length > 0) {
      say(`rerunning alone, in the worktree of each change that selected it, ${failing.length} file(s) that failed in the combined tree`);
      for (const f of failing) for (const u of union.get(f)!) if (!(await alone(f, all.find((m) => m.id === u.id)!))) return ok(undefined);
    }
    return ok(undefined);
  };

  try {
    const outcome = await Promise.race([phases(), stoppedP.then(() => undefined)]);
    clearTimeout(limit);
    const stopped = signal !== undefined ? await stoppedP : undefined;
    for (const s of STOP_SIGNALS) deps.signals.off(s, onSignal);
    if (stopped) return ok(stopped);
    if (outcome && !outcome.ok) return outcome;
    if (setupFailed) return err("refused", `${setupFailed}; no test ran`);

    if (!treeWs) return err("io", "the combined tree was not built");
    // reason: the check runs once, on the tree the changes make together, as it will be on main (BR-2681)
    const checked = checkTree(treeWs, say);
    if (!checked.ok) return checked;
    const findings = checked.value.findings.length;

    const ms = Math.round(performance.now() - t0);
    const ranHere = [...combined.values()];
    if (ranHere.length > 0) say(`${ranHere.length} file(s) in the combined tree: ${ranHere.filter((r) => r.exitCode === 0).length} passed, ${ranHere.filter((r) => r.exitCode !== 0).length} failed, ${secs(ms)}, at most ${jobs.peak} at once`);
    const waiting = waitingReport(ranHere, loadDetail());
    for (const line of waiting.lines) say(line);
    // reason: a file that fails only with the changes together fails no change alone; it is said, and the landing runs it again on main (BR-2682)
    for (const [f, r] of combined) {
      if (r.exitCode === 0) continue;
      const passedIn = union.get(f)!.filter((u) => final(all.find((m) => m.id === u.id)!).get(f)?.exitCode === 0).map((u) => u.id);
      if (passedIn.length === union.get(f)!.length) say(`note: ${f} failed in the combined tree but passed alone in ${passedIn.join(", ")}: it may fail only when these changes are together`);
    }
    say("per change:");
    const failedAny = new Set<string>();
    let unmatched = 0;
    let worstTypecheck: number | null = treeTypecheck === null ? null : 0;
    for (const m of tested) {
      const v = verdicts.get(m.id)!;
      const mine = m.sel.selected.map((s) => s.file);
      const failed = mine.filter((f) => v.files.get(f)?.exitCode !== 0);
      for (const f of failed) failedAny.add(f);
      unmatched += m.sel.unmatched.length;
      if (v.typecheck !== null && v.typecheck !== 0) worstTypecheck = v.typecheck;
      const parts = [`${mine.length} file(s): ${mine.length - failed.length} passed, ${failed.length} failed`];
      if (failed.length) parts.push(`failed: ${failed.join(", ")}`);
      if (v.typecheck !== null && v.typecheck !== 0) parts.push(`typecheck failed (exit ${v.typecheck})`);
      for (const g of m.sel.unmatched) parts.push(`always_tests: ${JSON.stringify(g)} matches no test file`);
      say(`  ${m.id}: ${failed.length || (v.typecheck ?? 0) !== 0 || m.sel.unmatched.length ? "FAIL" : "pass"}: ${parts.join("; ")}`);
    }
    for (const id of dropped) say(`  ${id}: not tested: it does not apply onto ${main} and the changes before it; run canon work test in its worktree alone`);
    if (findings) say(`canon check failed in the combined tree: ${findings} finding(s)`);
    record({ waitedFiles: waiting.files }, findings);
    const failedFiles = [...failedAny].sort();
    return ok({ files: files.length, failed: failedFiles.length, typecheck: worstTypecheck, check: findings, unmatched, evidence: 0, failedFiles, dropped });
  } finally {
    clearTimeout(limit);
    for (const s of STOP_SIGNALS) deps.signals.off(s, onSignal);
    removeTree();
  }
}
