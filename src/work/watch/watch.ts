import { createReadStream, appendFileSync, closeSync, existsSync, openSync, readFileSync, rmSync, writeSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import type { CoordDb } from "../db.ts";
import type { Say, Workspace } from "../workspace.ts";
import { readConfig } from "../../invocation/config.ts";
import { logFile, runHooks } from "../hooks/hooks.ts";
import { noPort } from "../hooks/ports.ts";
import { nowMs } from "../../kernel/clock.ts";
import { err, ok, type Result } from "../../kernel/result.ts";
import { addDeclaredWorktree, git, pruneWorktrees, removeWorktree } from "../../kernel/git.ts";
import { isGone, selfProcess, type Proc } from "../claims/liveness.ts";
import type { FloorTiming } from "./config-keys.ts";
import { plan, untestedLine } from "./batch.ts";
import { clearRedMain, fixLandedIn, recordFailure } from "./redmain.ts";
import { stopStarted } from "./stop.ts";
import { floorWithReport } from "../land/checks/floor.ts";
import { REPORT_PLACEHOLDER } from "../verify/report.ts";
import { publishedCanonReads } from "./published.ts";
import { runLogged } from "./run.ts";
import { gateOnce, HEAVY_ENV, passHeavyStep } from "../verify/heavy-step.ts";
import { remoteEnv } from "../verify/remote-hosts.ts";
import { acceptAfterFloor } from "../../knowledge/accept/accept.ts";
import { readCorpus } from "../../knowledge/documents/read.ts";
import { finishInterrupted, revertBad, runFiles } from "./revert.ts";
import { OVERLOAD_TRIES, overloadOf } from "./overload.ts";
import { templateSpec } from "../session/config-keys.ts";

/**
 * Merge-then-test (D-31): with `floor_timing: after`, landings move main without the floor and `canon floor watch`
 * tests main's latest commit in the background, one run at a time, in a temporary worktree (BR-2219). A failure is
 * recorded for a fix change (BR-2220); a pass moves refs/canon/green and runs after_green (BR-2222). After an
 * after_green that rebuilt PATH's canon the watcher hands the next test to that canon and ends (BR-2251).
 */

/** The last commit the background floor passed on (BR-2222). */
export const GREEN_REF = "refs/canon/green";

/** floor_timing as committed on main's tip, which decides whether main is watched (BR-2218, BR-2219). */
export function timingOnMain(ws: Workspace): FloorTiming {
  const text = git(ws.primary, "show", `refs/heads/${ws.config.main}:canon/config.yaml`);
  // reason: a main without canon/config.yaml has the default, before; an unreadable one fails every command anyway (BR-2045).
  if (!text.ok) return "before";
  try {
    const raw = parse(text.value) as Record<string, unknown> | null;
    return raw?.["floor_timing"] === "after" ? "after" : "before";
  } catch {
    return "before";
  }
}

/** floor_timing of the tree checked out in `wt`: the landing tree decides, as it decides the floor command (BR-2218). */
export function timingOf(wt: string): FloorTiming {
  const c = readConfig(wt);
  return c.ok ? c.value.floorTiming : "before";
}

/**
 * Whether the published canon, the one on PATH that sessions run after this landing, knows every key and value of the
 * config of the tree in `wt` (BR-2224). In after mode PATH's canon is published only from a passed commit (BR-2222), so a
 * key main already knows can still be unknown to it until the background floor passes and the release is made.
 */
export function pathCanonReads(wt: string): Result<void> {
  return publishedCanonReads(wt, pathCanon());
}

/** The canon PATH names now, or null when there is none. */
function pathCanon(): string | null {
  // reason: PATH is read at the call, not as it was when the process started, so the canon looked up is the one PATH names now.
  return Bun.which("canon", { PATH: process.env["PATH"] ?? "" });
}

/**
 * Whether the background floor already covered `sha` (BR-2219): a pass or a failure, either way it is not run again;
 * a floor.skip is main marked tested because only floor_skip_paths changed since a tested commit (BR-2312).
 */
export function tested(db: CoordDb, sha: string): boolean {
  return db.db.query("SELECT 1 FROM events WHERE kind IN ('floor.pass', 'floor.fail', 'floor.skip') AND json_extract(detail, '$.sha') = ? LIMIT 1").get(sha) !== null;
}

interface WatcherRow {
  readonly pid: number;
  readonly pid_start: string;
  readonly sha: string | null;
}

/** The watcher recorded as running, when its process is not provably gone (an unreadable process table counts as alive, D-11). */
export function liveWatcher(db: CoordDb): WatcherRow | undefined {
  const row = db.db.query<WatcherRow, []>("SELECT pid, pid_start, sha FROM watcher WHERE id = 1").get();
  if (!row) return undefined;
  return isGone({ pid: row.pid, start: row.pid_start }) === true ? undefined : row;
}

/** Becomes the one watcher, taking over from one whose process is gone; false while another is alive (BR-2219). */
function claimWatcher(db: CoordDb, self: Proc): Result<boolean> {
  try {
    const claimed = db.db
      .transaction(() => {
        const row = db.db.query<WatcherRow, []>("SELECT pid, pid_start, sha FROM watcher WHERE id = 1").get();
        if (row && !(row.pid === self.pid && row.pid_start === self.start) && isGone({ pid: row.pid, start: row.pid_start }) !== true) return false;
        db.db.query("INSERT OR REPLACE INTO watcher(id, pid, pid_start, sha, started_at) VALUES (1, ?, ?, NULL, ?)").run(self.pid, self.start, new Date().toISOString());
        return true;
      })
      .immediate();
    return ok(claimed);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code?.startsWith("SQLITE_BUSY") || code?.startsWith("SQLITE_LOCKED")) {
      return err("conflict", "the coordination database is busy; retry canon floor watch");
    }
    return err("io", `cannot claim the floor watcher: ${String(error)}`);
  }
}

function releaseWatcher(db: CoordDb, self: Proc): void {
  db.db.query("DELETE FROM watcher WHERE id = 1 AND pid = ? AND pid_start = ?").run(self.pid, self.start);
}

/** The temporary worktree the background floor runs in, under the git common dir (BR-2219). */
export const watchDir = (db: CoordDb) => join(dirname(db.db.filename), "watch");

/** What one `canon floor watch` did: each commit it tested and whether its floor passed. */
export interface Watched {
  readonly ran: boolean;
  readonly tested: readonly { readonly sha: string; readonly passed: boolean; readonly log: string }[];
  /** The passed commit after whose rebuild the next test went to PATH's canon (BR-2251). */
  readonly rebuiltAt?: string;
}

type Tested = { readonly sha: string; readonly passed: boolean; readonly log: string };

/** One tested commit, and whether after_green ran and every command of it exited 0 (BR-2251). */
type TestedHere = Tested & { readonly rebuilt?: boolean; readonly files?: readonly string[]; readonly reported?: boolean; readonly overload?: boolean };

/**
 * `canon floor watch` (BR-2219): unless another watcher is alive, tests main's latest commit once the untested
 * commits are due (BR-2311, waiting until then), then the latest again while main moved meanwhile, until the latest is
 * tested; commits in between are skipped. `now` ignores the thresholds and takes the place of a watcher that is only waiting.
 */
export async function watch(ws: Workspace, say: Say, opts: { readonly now?: boolean } = {}): Promise<Result<Watched>> {
  if (timingOnMain(ws) !== "after") {
    say(`floor_timing on ${ws.config.main} is not \`after\`: main is tested before it moves, so there is nothing to watch`);
    return ok({ ran: false, tested: [] });
  }
  const self = selfProcess();
  if (!self) return err("io", "cannot read this process's start time from ps, so this watcher cannot record itself");
  const dir = watchDir(ws.db);
  const results: Tested[] = [];
  let mine = false;
  let busy = false;
  let stopping = false;
  // reason: the worktree at `dir` is this process's only while it tests a commit in it; one waiting for another watcher
  // (--now) stopped by a timeout must not delete the tree that watcher's floor runs in (BR-2285)
  let testing = false;
  // reason: a watcher stopped by a signal sends SIGTERM to what it started and gives up its place without waiting;
  // what they do after that is theirs, and after_green must be safe to run again (BR-2285, D-55).
  const onSignal = (signal: NodeJS.Signals) => {
    // reason: SIGTERM to its own group reaches this process too; that second delivery is ignored.
    if (stopping) return;
    stopping = true;
    stopStarted();
    if (testing && existsSync(dir)) removeWorktree(ws.primary, "--force", dir);
    if (mine) releaseWatcher(ws.db, self);
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  try {
    for (;;) {
      let claimed = claimWatcher(ws.db, self);
      if (!claimed.ok) return claimed;
      if (!claimed.value && opts.now) {
        const freed = await freeWatcher(ws, say);
        if (freed) claimed = claimWatcher(ws.db, self);
        if (!claimed.ok) return claimed;
      }
      if (!claimed.value) {
        busy = true;
        break;
      }
      mine = true;
      // reason: a watcher killed between moving main and recording the revert left the change without its branch (BR-2536)
      try { await finishInterrupted(ws, say); } catch (e) { say(`floor watch: could not finish an interrupted revert: ${(e as Error).message}`); }
      let announced = "";
      for (;;) {
        const tip = git(ws.primary, "rev-parse", "--verify", `refs/heads/${ws.config.main}`);
        if (!tip.ok) return err("io", tip.error.message);
        const p = plan(ws, tip.value, opts.now === true);
        if (!p.ok) return p;
        const todo = p.value;
        if (todo.kind === "idle") break;
        if (todo.kind === "skip") {
          const marked = markSkipped(ws, say, tip.value, todo.base, todo.paths, todo.under);
          if (!marked.ok) return marked;
          continue;
        }
        if (todo.kind === "wait") {
          const key = `${tip.value}@${todo.at}`;
          if (announced !== key) {
            announced = key;
            say(`floor watch: ${todo.backlog.landings} landing(s) on ${ws.config.main} ${tip.value.slice(0, 9)} are not tested yet; waiting until ${new Date(todo.at).toISOString()} (${todo.why}) or until more landings make it due, and main moving restarts the wait (BR-2311)`);
          }
          // reason: only a watcher waiting for its thresholds shows no sha; canon floor watch --now stops such a one (BR-2311)
          ws.db.db.query("UPDATE watcher SET sha = NULL WHERE id = 1 AND pid = ? AND sha IS NOT NULL").run(self.pid);
          // reason: main moving changes when the test is due, so the wait is cut short and everything is read again (BR-2311).
          await Bun.sleep(Math.max(50, Math.min(todo.at - nowMs(), pollMs())));
          continue;
        }
        say(`floor watch: ${ws.config.main} ${tip.value.slice(0, 9)} is due: ${todo.why}`);
        ws.db.db.query("UPDATE watcher SET sha = ? WHERE id = 1 AND pid = ?").run(tip.value, self.pid);
        // reason: the sha stays set until this watcher waits for its thresholds again: while it tests, locates and reverts,
        // and between commits, canon floor watch --now waits for it instead of stopping it halfway (BR-2311, #311)
        testing = true;
        let r: Result<TestedHere>;
        try { r = await testCommit(ws, say, tip.value); } finally { testing = false; }
        if (!r.ok) return r;
        results.push({ sha: r.value.sha, passed: r.value.passed, log: r.value.log });
        // reason: a failure under overload is no failing main: nothing is reverted, and main is tested again behind the load gate (BR-2666)
        if (r.value.overload) continue;
        if (!r.value.passed) {
          // reason: a real failure is located and its landing reverted when the reverted tree checks out; otherwise the forward fix stands (BR-2535, BR-2536)
          const fd = openSync(r.value.log, "a");
          try { await revertBad(ws, say, { sha: r.value.sha, log: r.value.log, fd, files: r.value.files ?? [], reported: r.value.reported ?? false }); }
          catch (e) { say(`floor watch: the automatic revert stopped: ${(e as Error).message}; main is left for a fix change`); }
          finally { closeSync(fd); }
          continue;
        }
        if (!r.value.rebuilt) continue;
        const handed = handOff(ws, say, self, tip.value);
        mine = handed !== "handed" && handed.ok && handed.value;
        if (handed === "handed") return ok({ ran: true, tested: results, rebuiltAt: tip.value });
        if (!handed.ok) return handed;
        // reason: another watcher took the place meanwhile; it tests main's latest commit (BR-2219).
        if (!handed.value) return ok({ ran: true, tested: results });
      }
      releaseWatcher(ws.db, self);
      mine = false;
      // reason: a landing that moved main just before the release saw this watcher alive and started none; look once more (BR-2219).
      const tip = git(ws.primary, "rev-parse", "--verify", `refs/heads/${ws.config.main}`);
      if (!tip.ok || tested(ws.db, tip.value)) break;
    }
    if (busy && results.length === 0) say("another canon floor watch is running; it tests main's latest commit");
    else if (results.length === 0) say(`${ws.config.main}'s latest commit is already tested`);
    return ok({ ran: results.length > 0, tested: results });
  } finally {
    if (mine) releaseWatcher(ws.db, self);
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
  }
}

/**
 * The line `canon work status` and `canon brief` print while landings of a watched main are not tested yet (BR-2313);
 * empty otherwise, and when the thresholds cannot be read (the commands that start the watcher report that).
 */
export function untestedNotice(ws: Workspace): string[] {
  if (timingOnMain(ws) !== "after") return [];
  const tip = git(ws.primary, "rev-parse", "--verify", `refs/heads/${ws.config.main}`);
  if (!tip.ok) return [];
  const p = plan(ws, tip.value, false);
  return p.ok ? untestedLine(ws, p.value) : [];
}

/** How often a waiting watcher reads main again, in milliseconds; `CANON_WATCH_POLL_MS` shortens it for tests. */
function pollMs(): number {
  const v = Number(process.env["CANON_WATCH_POLL_MS"]);
  return Number.isFinite(v) && v > 0 ? v : 15_000;
}

/** Marks `sha` tested without a run, because only floor_skip_paths changed since `base` (BR-2312). */
function markSkipped(ws: Workspace, say: Say, sha: string, base: string, paths: readonly string[], under: readonly string[]): Result<void> {
  try {
    ws.db.event(ws.actor, "floor.skip", null, { sha, base, paths, under });
  } catch (e) {
    return err("io", `cannot record that ${sha.slice(0, 9)} needs no floor (${(e as Error).message}); it is looked at again next time`);
  }
  say(`floor watch: ${ws.config.main} ${sha.slice(0, 9)} marked tested without a run: since ${base.slice(0, 9)} only ${under.join(", ")} changed (floor_skip_paths, BR-2164, BR-2312)`);
  return ok(undefined);
}

/**
 * For `canon floor watch --now` while another watcher holds the place (BR-2311): one that is only waiting for its
 * thresholds is stopped, as it would not test now; one that is testing is waited for. True when the place is free.
 */
async function freeWatcher(ws: Workspace, say: Say): Promise<boolean> {
  let waited = "";
  for (;;) {
    const row = liveWatcher(ws.db);
    if (!row) return true;
    if (row.sha !== null && waited !== `${row.pid}@${row.sha}`) {
      waited = `${row.pid}@${row.sha}`;
      say(`floor watch: another watcher (pid ${row.pid}) is testing ${ws.config.main} ${row.sha.slice(0, 9)}; waiting for it to finish, as it is not stopped halfway (BR-2311)`);
    }
    if (row.sha === null) {
      say(`floor watch: stopping the watcher (pid ${row.pid}) that is waiting for its thresholds, to test now`);
      try {
        process.kill(row.pid, "SIGTERM");
      } catch {
        // reason: it ended on its own between the check and the signal; the loop sees the place free (BR-2311).
      }
    }
    await Bun.sleep(row.sha === null ? 100 : 1000);
  }
}

/**
 * After after_green rebuilt PATH's canon from `sha` (BR-2251): gives up this watcher's place, starts PATH's
 * `canon floor watch` and records floor.handoff; "handed" then, and this watcher ends. When it cannot hand off (no
 * canon on PATH, or it would not start) it keeps or takes its place back: true when it holds it again, false when
 * another watcher took it meanwhile.
 */
function handOff(ws: Workspace, say: Say, self: Proc, sha: string): "handed" | Result<boolean> {
  const bin = pathCanon();
  if (!bin) {
    say("floor watch: after_green passed but canon is not on PATH, so this watcher goes on testing (BR-2251)");
    return ok(true);
  }
  // reason: the place is given up before PATH's canon starts, or it would find this watcher alive and end (BR-2251).
  releaseWatcher(ws.db, self);
  const started = spawnWatcher(ws, [bin, "floor", "watch"]);
  if (!started.ok) {
    say(`floor watch: ${started.error.message}; this watcher goes on testing (BR-2251)`);
    return claimWatcher(ws.db, self);
  }
  try {
    ws.db.event(ws.actor, "floor.handoff", null, { sha, to: bin, log: started.value });
  } catch (e) {
    return err("io", `${bin} tests ${ws.config.main} from now on, but the handoff after ${sha.slice(0, 9)} cannot be recorded (${(e as Error).message})`);
  }
  say(`floor watch: after_green rebuilt from ${ws.config.main} ${sha.slice(0, 9)}; ${bin} tests from now on (log: ${started.value})`);
  return "handed";
}


/** Scan a potentially large floor log, including diagnostics split across read buffers. */
async function diskFullIn(log: string): Promise<boolean> {
  let end = "";
  for await (const chunk of createReadStream(log, { encoding: "utf8" })) {
    const text = end + chunk;
    if (/\bENOSPC\b|no space left on device/i.test(text)) return true;
    end = text.slice(-32);
  }
  return false;
}

/**
 * Tests one commit (BR-2219): a fresh detached worktree at it, setup, then the floor, both into `watch-<sha12>.log`;
 * records floor.pass or floor.fail, then the pass (BR-2222) or the failure (BR-2220); removes the worktree last.
 */
async function testCommit(ws: Workspace, say: Say, sha: string): Promise<Result<TestedHere>> {
  const dir = watchDir(ws.db);
  const log = logFile(ws.db, `watch-${sha.slice(0, 12)}.log`);
  rmSync(dir, { recursive: true, force: true });
  pruneWorktrees(ws.primary);
  const added = addDeclaredWorktree(ws.primary, ws.config.worktree, dir, ["-q", "--detach", dir, sha], { template: templateSpec(ws), say });
  if (!added.ok) return err("io", `cannot create the worktree to test ${sha.slice(0, 9)} in: ${added.error.message}`);
  try {
    say(`floor watch: testing ${ws.config.main} ${sha.slice(0, 9)} (log: ${log})`);
    mkdirSync(dirname(log), { recursive: true });
    const fd = openSync(log, "w");
    let code: number;
    let why: string;
    let failing: string[] = [];
    let flaky = false;
    let reported = false;
    // reason: the tested commit's own config names its setup, floor and after_green, as a landing reads the landing tree's (BR-2218).
    const config = readConfig(dir);
    /** Records a failure of the machine, not of the commit: no result, so the commit is tested again (BR-2534). */
    const environment = (why: string, message: string, exit: number): Result<TestedHere> => {
      try {
        ws.db.event(ws.actor, "floor.environment", null, { sha, log, exit, why });
      } catch (e) {
        return err("io", `${message}; the environment failure could not be recorded: ${(e as Error).message}`);
      }
      return err("io", message);
    };
    // reason: a floor whose tree vanished under it says nothing about the commit, and rerunning its files there would pass them (BR-2534)
    const gone = () => !existsSync(join(dir, ".git"));
    const goneWhy = "the temporary worktree was removed while the floor ran";
    const goneMessage = (exit: number) => environment(goneWhy, `the temporary worktree ${dir} was removed while the floor on ${sha.slice(0, 9)} ran (log: ${log}); ${ws.config.main} is not recorded as failing and the commit is tested again next time (canon floor watch --now)`, exit);
    try {
      if (!config.ok) {
        writeSync(fd, `${config.error.message}\n`);
        code = 2;
        why = "its canon/config.yaml cannot be read";
      } else if (!config.value.floor) {
        writeSync(fd, "canon/config.yaml has no `floor` command\n");
        code = 2;
        why = "it has no floor";
      } else {
        const setup = config.value.setup ? await runLogged(config.value.setup, dir, fd) : 0;
        if (setup !== 0 && gone()) {
          writeSync(fd, `\ncanon: ${goneWhy}\n`);
          return goneMessage(setup);
        }
        if (setup !== 0) {
          code = setup;
          why = `setup exited ${setup}`;
          reported = config.value.floor.includes(REPORT_PLACEHOLDER);
        } else {
          // reason: the remote hosts' check writes why one is left out to the floor's log, where its output goes (BR-2689)
          // reason: only a report actually read says the failure was outside the test files; a runner that died before writing one leaves that unknown (BR-2535, BR-2599, #287)
          let threw: unknown;
          try {
            code = await floorWithReport(ws.db, config.value, dir, config.value.floor, async (command) => runLogged(command, dir, fd, { ...(await remoteEnv({ ...ws, root: dir, config: config.value }, (line) => writeSync(fd, `${line}\n`))), ...HEAVY_ENV }), (line) => writeSync(fd, `${line}\n`), (f) => { failing = f; reported = true; }, { actor: ws.actor, worktree: dir, say: (line) => writeSync(fd, `${line}\n`), gate: gateOnce(() => passHeavyStep(ws, { kind: "floor", subject: "main", worktree: dir, say: (line) => writeSync(fd, `${line}\n`) })) });
          } catch (e) {
            // reason: reading the report of a tree that vanished throws (ENOENT); that is the environment case below, anything else is not
            threw = e;
            code = 1;
          }
          if (code !== 0 && gone()) {
            writeSync(fd, `\ncanon: ${goneWhy}\n`);
            return goneMessage(code);
          }
          if (threw !== undefined) throw threw;
          why = `floor exited ${code}`;
          if (code !== 0 && await diskFullIn(log)) {
            return environment("disk full", `disk full during the floor on ${sha.slice(0, 9)} (log: ${log}); free disk space and run canon floor watch --now to retry`, code);
          }
          // reason: a failure whose failing files all pass when run again unchanged is a flaky test, not a broken main (BR-2534)
          if (code !== 0 && failing.length > 0 && config.value.testCommand) {
            writeSync(fd, `\ncanon: running the failing test files again: ${failing.join(", ")}\n`);
            if (await runFiles(config.value, dir, failing, fd)) flaky = true;
          }
        }
      }
    } finally {
      closeSync(fd);
    }
    const passed = code === 0 || flaky;
    // reason: a floor that failed with the machine overloaded says nothing about main (#317): it is tested again once the
    // load falls, and only the OVERLOAD_TRIES-th such failure in a row counts as failing (BR-2666)
    // reason: a commit whose config cannot be read or names no floor ran nothing the load could have slowed down
    const overload = passed || !config.ok || !config.value.floor ? undefined : overloadOf(ws.db, ws.config.heavyMaxLoadPerCpu);
    if (overload) {
      const under = `the 5-minute load was ${overload.load.toFixed(1)} on ${overload.cpus} CPUs (limit ${overload.limit})`;
      if (overload.attempt < OVERLOAD_TRIES) {
        try {
          ws.db.event(ws.actor, "floor.overload", null, { sha, log, exit: code, why, load: overload.load, cpus: overload.cpus, limit: overload.limit, attempt: overload.attempt });
        } catch (e) {
          return err("io", `cannot record that the background floor failed under overload on ${sha.slice(0, 9)} (${(e as Error).message}); it is tested again next time`);
        }
        const line = `floor watch: ${ws.config.main} ${sha.slice(0, 9)} failed (${why}) while ${under}: overload failure ${overload.attempt} of ${OVERLOAD_TRIES} in a row, not recorded as a failing main; tested again once the load falls (BR-2666)`;
        appendFileSync(log, `\ncanon: ${line}\n`);
        say(line);
        return ok({ sha, passed: false, log, overload: true });
      }
      why = `${why} while ${under}, overload failure ${overload.attempt} of ${OVERLOAD_TRIES} in a row, so it counts as failing; the machine may be too loaded for this floor (BR-2666)`;
      appendFileSync(log, `\ncanon: floor watch: ${ws.config.main} ${sha.slice(0, 9)} failed (${why})\n`);
    }
    // reason: the result event is what marks a commit tested (tested()), so it is written in one transaction with the
    // failing-main record it implies; a watcher killed before that commit leaves neither, and the commit is tested again (#86).
    const record = (write: () => void): Result<void> => {
      try {
        ws.db.db.transaction(() => {
          ws.db.event(ws.actor, passed ? "floor.pass" : "floor.fail", null, { sha, log, exit: code, ...(passed ? {} : { why }), ...(flaky ? { flaky: failing } : {}), ...(overload ? { overload: { load: overload.load, cpus: overload.cpus, limit: overload.limit, attempt: overload.attempt } } : {}) });
          if (flaky) ws.db.event(ws.actor, "floor.flaky", null, { sha, files: failing, log });
          write();
        }).immediate();
        return ok(undefined);
      } catch (e) {
        return err("io", `cannot record the background floor's result for ${sha.slice(0, 9)} (${(e as Error).message}); it is tested again next time`);
      }
    };
    if (!passed) {
      const green = git(ws.primary, "rev-parse", "--verify", "--quiet", GREEN_REF);
      const tail = readFileSync(log, "utf8").split("\n").slice(-40).join("\n");
      const recorded = record(() => recordFailure(ws.db, { sha, log, tail, green: green.ok && green.value !== "" ? green.value : null, fixLanded: fixLandedIn(ws, sha), files: failing, reported, older: (recorded) => git(ws.primary, "merge-base", "--is-ancestor", sha, recorded).ok }));
      if (!recorded.ok) return recorded;
      say(`floor watch: ${ws.config.main} ${sha.slice(0, 9)} failed (${why}); recorded for a fix change (canon work start --fix-main)`);
      return ok({ sha, passed, log, files: failing, reported });
    }
    say(flaky ? `floor watch: ${ws.config.main} ${sha.slice(0, 9)} passed once its failing test files passed on a second run; they are flaky: ${failing.join(", ")} (canon work due)` : `floor watch: ${ws.config.main} ${sha.slice(0, 9)} passed`);
    // reason: the ref moves before the pass is recorded, so a watcher killed in between only makes the commit be tested again (#86).
    markGreen(ws, sha, say);
    const recorded = record(() => void clearRedMain(ws.db, "floor"));
    if (!recorded.ok) return recorded;
    // reason: every passing commit is a chance to accept the documents and move the acceptance point; an error there is only logged (BR-2538)
    try {
      const line = await acceptAfterFloor(ws, dir, sha, readCorpus(dir, ws.config.types, ws.config));
      appendFileSync(log, `canon: ${line}\n`);
      if (line.startsWith("accepted ")) say(`floor watch: ${line}`);
    } catch (e) {
      appendFileSync(log, `canon: accept: ${(e as Error).message}\n`);
    }
    if (config.ok && config.value.floorTiming === "after" && config.value.hooks.after_green.length > 0) {
      const env = { CANON_GREEN: sha, CANON_PRIMARY: ws.primary };
      const failed = await runHooks({ db: ws.db, actor: ws.actor, event: "after_green", change: null, cwd: dir, env, port: noPort }, config.value.hooks.after_green, say, false);
      // reason: every command exiting 0 counts as PATH's canon rebuilt from this commit (BR-2251).
      return ok({ sha, passed, log, rebuilt: failed === undefined });
    }
    return ok({ sha, passed, log });
  } finally {
    removeWorktree(ws.primary, "--force", dir);
  }
}

/** Moves refs/canon/green to `sha` by a compare-and-swap from the value it had (BR-2222). */
function markGreen(ws: Workspace, sha: string, say: Say): void {
  const old = git(ws.primary, "rev-parse", "--verify", "--quiet", GREEN_REF);
  // reason: an empty old value makes git require that the ref does not exist yet, so the swap is a compare-and-swap either way.
  const cas = git(ws.primary, "update-ref", "-m", "canon: floor passed", GREEN_REF, sha, old.ok ? old.value : "");
  if (!cas.ok) say(`floor watch: ${GREEN_REF} moved meanwhile and was left as it is (${cas.error.message})`);
}

/** The command that runs this canon: the compiled binary itself, bun with the CLI's source file, or bun with the bundled script. */
export function canonCommand(): string[] {
  // reason: a compiled canon embeds its sources under /$bunfs and is started as itself (BR-2219).
  if (import.meta.dir.startsWith("/$bunfs")) return [process.execPath];
  const source = join(import.meta.dir, "..", "..", "invocation", "main.ts");
  // reason: the npm package runs one bundled script under bun, so bun alone would not start canon (BR-2082).
  return [process.execPath, existsSync(source) ? source : Bun.main];
}

/**
 * Starts `canon floor watch` in the background when main is watched (floor_timing after), its latest commit is not
 * tested and no watcher is alive (BR-2219). Never waits for it; returns the log of the started watcher, if any.
 */
export function ensureWatcher(ws: Workspace, say: Say): string | undefined {
  if (timingOnMain(ws) !== "after") return undefined;
  const tip = git(ws.primary, "rev-parse", "--verify", `refs/heads/${ws.config.main}`);
  if (!tip.ok || liveWatcher(ws.db) || tested(ws.db, tip.value)) return undefined;
  const started = spawnWatcher(ws, [...canonCommand(), "floor", "watch"]);
  // reason: a watcher that cannot be started fails the command that starts it.
  if (!started.ok) throw new Error(started.error.message);
  say(`floor watch: watching ${ws.config.main} ${tip.value.slice(0, 9)} in the background; it tests once the untested landings are due (log: ${started.value})`);
  return started.value;
}

/**
 * Starts `command` (a `canon floor watch`) detached in the primary checkout with its output in watch.log; returns the
 * log (BR-2251).
 */
function spawnWatcher(ws: Workspace, command: string[]): Result<string> {
  const log = logFile(ws.db, "watch.log");
  try {
    mkdirSync(dirname(log), { recursive: true });
    const fd = openSync(log, "a");
    try {
      // reason: its own process group, so a signal to the command that started it (a tool timeout, Ctrl-C) does not stop it (BR-2219).
      const p = Bun.spawn(command, { cwd: ws.primary, stdout: fd, stderr: fd, stdin: "ignore", detached: true, env: { ...(process.env as Record<string, string>) } });
      p.unref();
    } finally {
      closeSync(fd);
    }
    return ok(log);
  } catch (e) {
    return err("io", `cannot start \`${command.join(" ")}\` in the background: ${(e as Error).message}`);
  }
}
