import { appendFileSync, closeSync, openSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Subprocess } from "bun";
import type { CoordDb } from "../db.ts";
import type { Workspace } from "../workspace.ts";
import { isGone, selfProcess, type Proc } from "../claims/liveness.ts";
import { keepClaim } from "../claims/claims.ts";
import { canonBuild } from "../../kernel/build.ts";
import { takeFromEnv } from "../verify/heavy-step.ts";
import { loadDetail } from "../session/load.ts";
import { adoptParked, beatHeld, landsBefore, OPEN_PARKED, parkedEntries, reclaimParked, waitPollMs, type ParkedRow } from "./queue/queue.ts";
import { priorityNow } from "./queue/wait.ts";
import { startWaiting, waitStep, type Waiter, type Waiting } from "./queue/step.ts";
import { closeCommitOf } from "./queue/interrupted.ts";
import { reopen } from "./finish/finish.ts";
import { installedFile, PARK_FILE, RUN_ENV, writeRunProcess } from "./detach.ts";
import { HANDOVER_ENV, HANDOVER_WAIT_MS, InstallWatch, installedAt, readHandover, type Handover, type Installed, type ParkInfo } from "./reexec.ts";
import { NO_PARK_ENV, PARK_RETRY_MS, PARK_WAIT_MS, UNPARK_ENV, writePark } from "./park.ts";
import { canonLaunch, DISPATCH_FROM_ENV, registration, startDispatcher } from "./revive.ts";
import { EXIT } from "../../invocation/command.ts";

/**
 * The landing dispatcher (D-197, BR-2706, BR-2708, BR-2709, BR-2710): one process per coordination database that
 * waits for every parked landing with the same wait step a landing process uses, and starts a landing process for an
 * entry once there is something to do. It changes no worktree, runs no project command and passes no load gate.
 */

type Parked = Handover & { readonly park: ParkInfo };

/** What the dispatcher remembers of an entry it holds. */
interface Held {
  readonly id: number;
  park: Parked;
  readonly waiting: Waiting;
  keptAt: number;
  departing?: { readonly child: Subprocess; readonly since: number; readonly file: Installed | undefined } | undefined;
  /** The installed canon a landing process for it last failed to start with, and when (BR-2709). */
  tried?: { readonly file: Installed | undefined; readonly at: number };
}

const sameFile = (a: Installed | undefined, b: Installed | undefined) => a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;

/** Reads a parked landing's `park.json`; an error names what is wrong. */
export function readPark(run: string): { ok: true; value: Parked } | { ok: false; error: string } {
  const h = readHandover(join(run, PARK_FILE));
  if (!h.ok) return { ok: false, error: h.error.message };
  if (!h.value.park) return { ok: false, error: `${join(run, PARK_FILE)} has no park section` };
  return { ok: true, value: h.value as Parked };
}

/**
 * Becomes the one dispatcher (BR-2706): takes the registration row when it is empty, names a process that is gone, or
 * names `from`, the dispatcher this one takes over from after a new canon was installed (BR-2704). False while another
 * live dispatcher holds it. One write transaction, so two dispatchers started together never both run.
 */
export function register(db: CoordDb, self: Proc, from?: Proc): boolean {
  return db.db
    .transaction(() => {
      const row = registration(db);
      const mine = row && row.pid === self.pid && row.pid_start === self.start;
      const pred = row && from && row.pid === from.pid && row.pid_start === from.start;
      if (row && !mine && !pred && isGone({ pid: row.pid, start: row.pid_start }) !== true) return false;
      const t = new Date().toISOString();
      db.db.query("INSERT OR REPLACE INTO land_dispatcher(id, pid, pid_start, build, beat, started_at) VALUES (1, ?, ?, ?, ?, ?)").run(self.pid, self.start, canonBuild(), t, t);
      return true;
    })
    .immediate();
}

/**
 * Leaves when there is nothing to wait for (BR-2706): with no entry it holds and no parked entry waiting for it to take,
 * its registration is deleted in the same write transaction, so a landing asking to park right after either is seen by
 * this check or finds no dispatcher and starts one. True when it left.
 */
export function releaseIfIdle(db: CoordDb, self: Proc): boolean {
  return db.db
    .transaction(() => {
      const open = db.db.query<{ n: number }, [string]>(`SELECT COUNT(*) AS n FROM queue WHERE ${OPEN_PARKED}`).get(new Date().toISOString())!.n;
      const held = db.db.query<{ n: number }, [number, string]>("SELECT COUNT(*) AS n FROM queue WHERE pid = ? AND pid_start = ? AND (state IN ('waiting','landing') OR parked IS NOT NULL)").get(self.pid, self.start)!.n;
      if (open > 0 || held > 0) return false;
      db.db.query("DELETE FROM land_dispatcher WHERE id = 1 AND pid = ? AND pid_start = ?").run(self.pid, self.start);
      return true;
    })
    .immediate();
}

/** The round's first write (BR-2708): the dispatcher's beat and every held entry's heartbeat in one transaction; false once another dispatcher is registered. */
function beatRound(db: CoordDb, self: Proc): boolean {
  return db.db
    .transaction(() => {
      const mine = db.db.query("UPDATE land_dispatcher SET beat = ? WHERE id = 1 AND pid = ? AND pid_start = ?").run(new Date().toISOString(), self.pid, self.start).changes > 0;
      beatHeld(db, self);
      return mine;
    })
    .immediate();
}

/** The dispatcher a new one was started to take over from, taken out of the environment (BR-2704). */
function predecessor(): Proc | undefined {
  const m = /^(\d+)\t(.+)$/.exec(takeFromEnv(DISPATCH_FROM_ENV) ?? "");
  return m ? { pid: Number(m[1]), start: m[2]! } : undefined;
}

const stamp = () => new Date().toISOString();

/** A test hook: names an entry whose wait step throws, to show one entry never stops the others (BR-2708). */
export const FAIL_STEP_ENV = "CANON_DISPATCH_FAIL_ENTRY";

/**
 * A test hook: milliseconds each wait step takes at least, so a round lasts a known time whatever the machine's load, and
 * a test can show the round's own beats keep every held entry's heartbeat fresh (BR-2708, BR-2044, #403).
 */
export const SLOW_STEP_ENV = "CANON_DISPATCH_STEP_MS";

/**
 * `canon work land --dispatch` (BR-2706): registers, then runs rounds until it holds nothing and nothing waits for it.
 * Returns the exit code. A signal only ends it: the entries it holds wait for the next dispatcher (BR-2099).
 */
export async function runDispatcher(ws: Workspace): Promise<number> {
  const db = ws.db;
  const log = (line: string) => console.log(`${stamp()} ${line}`);
  const self = selfProcess();
  if (!self) {
    log("cannot read this process's start time, so it cannot register as the landing dispatcher (D-11)");
    return EXIT.env;
  }
  const from = predecessor();
  if (!register(db, self, from)) {
    log(`another landing dispatcher (process ${registration(db)?.pid}) is running; process ${self.pid} exits`);
    return EXIT.ok;
  }
  log(`landing dispatcher ${self.pid} started (canon ${canonBuild()})${from ? `, taking over from process ${from.pid}` : ""}`);
  // reason: it only waits on the entries' behalf; they are not its work, so a signal ends it and leaves them for the next one (BR-2099, D-197)
  for (const [sig, code] of [["SIGTERM", 143], ["SIGINT", 130], ["SIGHUP", 129]] as const) process.on(sig, () => {
    log(`stopped by ${sig}; the parked landings wait for the next dispatcher`);
    process.exit(code);
  });
  const startedFrom = installedAt(installedFile());
  const watch = startedFrom ? new InstallWatch(startedFrom) : undefined;
  const held = new Map<number, Held>();
  const refused = new Set<string>();
  let lastRound = Date.now();
  let handing: { readonly child: Subprocess; readonly until: number; readonly file: Installed } | undefined;

  const out = (h: Held, line: string, stream: "out" | "err" = "out") => {
    try {
      appendFileSync(join(h.park.park.run, stream), `${line}\n`);
    } catch (e) {
      log(`entry ${h.id}: cannot write to its run ${h.park.park.run}: ${(e as Error).message}`);
    }
  };

  const load = (row: { id: number; parked: string }): Held | undefined => {
    const p = readPark(row.parked);
    if (!p.ok) {
      const key = `${row.id}:${p.error}`;
      if (!refused.has(key)) log(`entry ${row.id}: not taken: ${p.error}`);
      refused.add(key);
      return undefined;
    }
    return { id: row.id, park: p.value, waiting: startWaiting(p.value.deadline, p.value.queued, true), keptAt: 0 };
  };

  /** Takes parked entries: landings asking, entries of a holder that is gone, the predecessor's, abandoned ones still kept (BR-2707, BR-2710). */
  const adopt = (probes: Map<string, boolean | undefined>, beat: () => void) => {
    const goneOf = (p: Proc): boolean => {
      const key = `${p.pid}:${p.start}`;
      if (!probes.has(key)) probes.set(key, isGone(p));
      return probes.get(key) === true;
    };
    for (const row of parkedEntries(db)) {
      beat();
      if (row.pid === self.pid && row.pid_start === self.start) continue;
      const holder = row.pid !== null && row.pid_start !== null ? { pid: row.pid, start: row.pid_start } : null;
      const h = load(row);
      if (!h) {
        if ((holder === null || goneOf(holder)) && (row.state === "waiting" || row.state === "landing")) unusable(row);
        continue;
      }
      const who = { worktree: h.park.worktree, actor: h.park.actor };
      const record = (extra: Record<string, unknown>) => () => {
        db.eventAt(h.park.worktree, h.park.actor, "land.park", h.park.subject, { entry: row.id, run: h.park.park.run, dispatcher: self.pid, dispatcher_start: self.start, build: canonBuild(), from_pid: holder?.pid ?? null, ...extra });
      };
      const gone = holder === null || goneOf(holder);
      if (row.state === "abandoned") {
        // reason: only while that landing is still the worktree's latest attempt with no result; once a later landing or
        // the BR-2309 cleanup took it up, its kept place is that landing's to take back (BR-2380, BR-2309)
        if (!gone || !stillAttempt(db, h.park.worktree, row.parked)) continue;
        if (reclaimParked(db, row.id, holder, self, who, record({ reclaimed: true }))) {
          log(`entry ${row.id}: took it back at its place after it was marked abandoned (${row.result})`);
          taken(h);
        }
        continue;
      }
      if (holder === null) continue;
      const pred = from !== undefined && holder.pid === from.pid && holder.start === from.start;
      if (!gone && !pred && !asking(db, row, holder)) continue;
      const moved = adoptParked(db, row.id, holder, self, who, record(gone ? { holder_gone: true } : pred ? { reexec: true } : {}));
      if (moved.moved) {
        log(`entry ${row.id} (${h.park.subject ?? "-"}, ${h.park.worktree}): parked here from process ${holder.pid}${gone ? ", which is gone" : ""}`);
        taken(h);
      }
    }
  };
  /** A parked entry nobody holds whose park.json cannot be read cannot be started again: given up, said (BR-2710). */
  const unusable = (row: ParkedRow) => {
    const message = `its parked landing cannot be started again: ${join(row.parked, PARK_FILE)} cannot be read; land again`;
    const done = db.db.query("UPDATE queue SET state = 'failed', result = ?, heartbeat = ?, parked = NULL WHERE id = ? AND parked IS NOT NULL AND state IN ('waiting','landing') AND pid IS ? AND pid_start IS ?").run(`environment: ${message.slice(0, 500)}`, stamp(), row.id, row.pid, row.pid_start).changes > 0;
    if (!done) return;
    db.eventAt(row.worktree, "canon", "land.refuse", row.subject, { reason: "environment", message, entry: row.id, dispatcher: self.pid });
    try {
      appendFileSync(join(row.parked, "err"), `canon: land refused (environment): ${message}\n`);
      writeFileSync(join(row.parked, "exit"), String(EXIT.env));
    } catch {
      /* the run directory is gone too; the event says it */
    }
    log(`entry ${row.id}: ${message}`);
  };
  const taken = (h: Held) => {
    // reason: a follower follows the process the run's pid names (BR-2390)
    writeRunProcess(h.park.park.run, self);
    held.set(h.id, h);
  };

  /** The entries this process holds, as the queue says: one another process took (a landing it started, --stop) is dropped. */
  const sync = () => {
    // reason: an entry a batch landed or refused, or another lander skipped, while parked is still held: a landing process
    // has to finish it with its own code (BR-2172, BR-2173, BR-2144)
    const rows = db.db.query<{ id: number; parked: string | null }, [number, string]>("SELECT id, parked FROM queue WHERE pid = ? AND pid_start = ? AND parked IS NOT NULL").all(self.pid, self.start);
    const ids = new Set(rows.filter((r) => r.parked !== null).map((r) => r.id));
    for (const id of held.keys()) if (!ids.has(id) && !held.get(id)!.departing) held.delete(id);
    for (const r of rows) if (r.parked !== null && !held.has(r.id)) {
      const h = load({ id: r.id, parked: r.parked });
      if (h) held.set(r.id, h);
    }
  };

  /** Starts the landing again for an entry (BR-2709); `own` makes it wait itself instead of parking again, after its wait step failed here. */
  const depart = (h: Held, why: string, turn: boolean, own = false) => {
    const file = installedAt(installedFile(h.park.park.env));
    if (!turn && h.tried && sameFile(h.tried.file, file) && Date.now() - h.tried.at < PARK_RETRY_MS) return;
    const run = h.park.park.run;
    let child: Subprocess;
    try {
      const o = openSync(join(run, "out"), "a");
      const e = openSync(join(run, "err"), "a");
      try {
        out(h, `canon: ${why}; the landing dispatcher (process ${self.pid}) starts the landing again to go on with it`);
        // reason: started as a background landing (its own process group, no standard input, the run's output files), its
        // follower variable naming this process, its parent, with the session's environment the landing parked with (BR-2709, BR-2390)
        child = Bun.spawn([...canonLaunch(h.park.park.env), "work", "land", ...h.park.park.argv], {
          cwd: h.park.worktree, stdout: o, stderr: e, stdin: "ignore", detached: true,
          // reason: a landing whose wait step failed here waits itself, so a step that keeps failing does not start it again and again (BR-2708)
          env: { ...h.park.park.env, [RUN_ENV]: `${process.pid}:${run}`, [HANDOVER_ENV]: join(run, PARK_FILE), [UNPARK_ENV]: `${self.pid}\t${self.start}`, ...(own ? { [NO_PARK_ENV]: "0" } : {}) },
        });
      } finally {
        closeSync(o);
        closeSync(e);
      }
    } catch (e) {
      log(`entry ${h.id}: the landing could not be started: ${(e as Error).message}`);
      if (turn) giveUp(h, `the landing could not be started again: ${(e as Error).message}`);
      else h.tried = { file, at: Date.now() };
      return;
    }
    child.unref();
    h.departing = { child, since: Date.now(), file };
    log(`entry ${h.id}: ${why}; started process ${child.pid}`);
  };

  /** An entry whose turn the dispatcher took and that no landing process took on: an environment error, as the landing would end it (BR-2709). */
  const giveUp = (h: Held, reason: string) => {
    const p = h.park;
    const failed = db.db.query("UPDATE queue SET state = 'failed', result = ?, heartbeat = ?, parked = NULL WHERE id = ? AND pid = ? AND pid_start = ? AND state = 'landing' AND parked IS NOT NULL").run(`environment: ${reason.slice(0, 500)}`, stamp(), h.id, self.pid, self.start).changes > 0;
    held.delete(h.id);
    if (!failed) return;
    const message = `its turn came, but ${reason}; land again`;
    db.eventAt(p.worktree, p.actor, "land.refuse", p.subject, { reason: "environment", message: message.slice(0, 2000), entry: h.id, dispatcher: self.pid });
    if (p.close) {
      const close = closeCommitOf(p.worktree, p.subject);
      if (close) reopen(p.worktree, close, (l) => out(h, l));
    }
    if (p.prior) db.db.query("UPDATE claims SET pid = ?, pid_start = ?, version = version + 1 WHERE worktree = ? AND holder = ? AND pid = ? AND pid_start = ?").run(p.prior.pid, p.prior.pid_start, p.worktree, p.actor, self.pid, self.start);
    out(h, `canon: land refused (environment): ${message}`, "err");
    writeFileSync(join(p.park.run, "exit"), String(EXIT.env));
    rmSync(join(p.park.run, PARK_FILE), { force: true });
    log(`entry ${h.id}: ${message}`);
  };

  const progress = (h: Held) => {
    const d = h.departing!;
    // reason: whether it ended is read before who holds the entry, so an entry it took just before it ended is seen as taken
    const ended = d.child.exitCode !== null || d.child.signalCode !== null;
    const row = db.db.query<{ pid: number | null; pid_start: string | null; state: string; parked: string | null }, [number]>("SELECT pid, pid_start, state, parked FROM queue WHERE id = ?").get(h.id);
    if (!row || row.pid !== self.pid || row.pid_start !== self.start || row.parked === null) {
      held.delete(h.id);
      return;
    }
    if (!ended && Date.now() - d.since <= PARK_WAIT_MS) return;
    if (!ended) d.child.kill("SIGKILL");
    const how = ended ? (d.child.signalCode !== null ? `was killed by ${d.child.signalCode}` : `exited ${d.child.exitCode}`) : `did not take it within ${PARK_WAIT_MS / 1000} s`;
    h.departing = undefined;
    if (row.state === "landing") return giveUp(h, `the landing process ${d.child.pid} started for it ${how} before taking queue entry ${h.id} (what it said is in this run's standard error)`);
    h.tried = { file: d.file, at: Date.now() };
    out(h, `canon: the landing process ${d.child.pid} ${how} before taking queue entry ${h.id}; it stays parked and is started again once another canon is installed or in ${PARK_RETRY_MS / 60_000} minutes`);
    log(`entry ${h.id}: process ${d.child.pid} ${how}`);
  };

  const step = (h: Held, priority: ReturnType<typeof priorityNow>, roundStart: number, poll: number, gap: number, probes: Map<string, boolean | undefined>) => {
    const p = h.park;
    const row = db.db.query<{ state: string; batch: number | null }, [number]>("SELECT state, batch FROM queue WHERE id = ?").get(h.id);
    // reason: an entry the last dispatcher took the turn for and died before a landing process took it on goes on now (BR-2710)
    if (row?.state === "landing" && row.batch === null) return depart(h, "its turn came", true);
    if (process.env[FAIL_STEP_ENV] === String(h.id)) throw new Error(`${FAIL_STEP_ENV} names entry ${h.id}`);
    const slow = Number(process.env[SLOW_STEP_ENV] ?? "0");
    if (slow > 0) Bun.sleepSync(slow);
    const w: Waiter = { db, entry: h.id, wt: p.worktree, main: p.park.main, staleMs: p.park.staleMs, keepMs: p.park.keepMs, actor: p.actor };
    const frozen = p.park.staleMs > 0 && gap > p.park.staleMs;
    const r = waitStep(w, h.waiting, priority, (l) => out(h, l), { frozen, predict: () => Date.now() - roundStart < poll, self, probes });
    if (r.kind === "wait") {
      if (r.left) {
        // reason: the deadline moved later by the time spent in a batch; written back so another dispatcher keeps it (BR-2048, D-197)
        h.park = { ...p, deadline: h.waiting.deadline };
        writePark(join(p.park.run, PARK_FILE), h.park);
      }
      // reason: the claim stays renewed while the landing waits here, as its own landing renewed it (BR-2108)
      const every = Math.min(60_000, Math.max(50, p.park.leaseMs / 3));
      if (Date.now() - h.keptAt >= every) {
        keepClaim(db, p.worktree, p.actor, p.park.leaseMs);
        h.keptAt = Date.now();
      }
      return;
    }
    if (r.kind === "mine") {
      // reason: the turn is taken here, so land.turn is recorded here, from the time it queued before it parked (BR-2122)
      db.eventAt(p.worktree, p.actor, "land.turn", p.subject, { entry: h.id, waited_ms: Date.now() - h.waiting.queued, dispatcher: self.pid, ...loadDetail() });
      return depart(h, "its turn came", true);
    }
    const why = r.kind === "landed" ? `the batch of queue entry ${r.by.leader} landed it`
      : r.kind === "refused" ? `the batch of queue entry ${r.by.leader} refused it`
      : r.kind === "lost" ? `its queue entry is no longer active (${r.state})`
      : r.kind === "conflict" ? `a merge with ${p.park.main} ${r.tip.slice(0, 9)} conflicts in: ${r.files.join(", ")}`
      : "its time to wait in the queue ran out";
    depart(h, why, false);
  };

  for (;;) {
    const roundStart = Date.now();
    // reason: read again before sleeping, as the entries taken this round may wait by a shorter stale time (BR-2044); a round
    // also comes at least every third of the shortest claim lease held, so each claim is renewed in time (BR-2108)
    const pollNow = () => {
      const stale = [...held.values()].map((h) => h.park.park.staleMs);
      const lease = [...held.values()].map((h) => Math.max(50, h.park.park.leaseMs / 3));
      return Math.min(waitPollMs(stale.length > 0 ? Math.min(...stale) : ws.config.landerStaleMs), ...lease);
    };
    const poll = pollNow();
    const gap = roundStart - lastRound;
    lastRound = roundStart;
    try {
      const registered = beatRound(db, self);
      // reason: the round beats again whenever half a poll interval passed, so a long round (many entries taken at once, a
      // slow machine) never lets a held entry's heartbeat age past its stale time (BR-2044, BR-2708)
      let beaten = Date.now();
      const beat = () => {
        if (Date.now() - beaten < poll / 2) return;
        beatRound(db, self);
        beaten = Date.now();
      };
      if (!registered && !handing) {
        log("another landing dispatcher is registered; this one exits and the entries it holds are taken once it is gone");
        return EXIT.ok;
      }
      sync();
      if (handing) {
        const reg = registration(db);
        const ended = handing.child.exitCode !== null || handing.child.signalCode !== null;
        if (!ended && reg?.pid === handing.child.pid && held.size === 0) {
          log(`handed every parked landing over to process ${handing.child.pid}`);
          return EXIT.ok;
        }
        if (ended || Date.now() > handing.until) {
          if (!ended) handing.child.kill("SIGKILL");
          watch?.failed(handing.file);
          log(`the newly installed canon (process ${handing.child.pid}) did not take the parked landings over (${ended ? `it ${handing.child.signalCode !== null ? `was killed by ${handing.child.signalCode}` : `exited ${handing.child.exitCode}`}` : `not within ${HANDOVER_WAIT_MS / 1000} s`}); this dispatcher goes on with canon ${canonBuild()}`);
          const child = handing.child.pid;
          handing = undefined;
          // reason: the registration is taken back from the new process, which is gone or killed; its entries are taken back as a gone holder's (BR-2704)
          db.db.query("DELETE FROM land_dispatcher WHERE id = 1 AND pid = ?").run(child);
          if (!register(db, self)) {
            log("another landing dispatcher registered meanwhile; this one exits");
            return EXIT.ok;
          }
        }
      } else {
        const probes = new Map<string, boolean | undefined>();
        adopt(probes, beat);
        if (held.size === 0 && releaseIfIdle(db, self)) {
          log("no parked landing left; exiting");
          return EXIT.ok;
        }
        const priority = priorityNow(ws);
        const order = [...held.values()].filter((h) => !h.departing).sort((a, b) => (landsBefore({ id: a.id, subject: a.park.subject }, { id: b.id, subject: b.park.subject }, priority) ? -1 : 1));
        for (const h of order) {
          beat();
          try {
            step(h, priority, roundStart, poll, gap, probes);
          } catch (e) {
            // reason: one entry's failure never stops the others: it goes on in a landing process, which handles it with its own code (BR-2708)
            log(`entry ${h.id}: its wait step failed: ${(e as Error).stack ?? (e as Error).message}`);
            depart(h, `the landing dispatcher's wait step failed (${(e as Error).message})`, false, true);
          }
        }
      }
      for (const h of [...held.values()]) if (h.departing) progress(h);
      if (!handing && watch) {
        const file = watch.due();
        if (file) {
          log(`the installed canon changed (${file.path}); handing the parked landings over to it`);
          const s = startDispatcher(db, ws.primary, { from: self });
          if (s.proc) handing = { child: s.proc, until: Date.now() + HANDOVER_WAIT_MS, file };
          else {
            log(`the newly installed canon could not be started: ${s.error}`);
            watch.failed(file);
          }
        }
      }
    } catch (e) {
      log(`round failed: ${(e as Error).stack ?? (e as Error).message}`);
    }
    await Bun.sleep(Math.max(10, pollNow() - (Date.now() - roundStart)));
  }
}

/** Whether the latest `land.start` of the worktree is of this run and nothing ended that landing yet (BR-2307). */
function stillAttempt(db: CoordDb, worktree: string, run: string): boolean {
  const start = db.db.query<{ id: number; run: string | null }, [string]>("SELECT id, json_extract(detail, '$.run') AS run FROM events WHERE kind = 'land.start' AND worktree = ? ORDER BY id DESC LIMIT 1").get(worktree);
  if (!start || start.run !== run) return false;
  return db.db.query("SELECT 1 FROM events WHERE id > ? AND worktree = ? AND kind IN ('land.ok','land.refuse','land.killed','land.lost','land.interrupt') LIMIT 1").get(start.id, worktree) === null;
}

/**
 * Whether a live holder of a parked entry is the landing that asked to park it (BR-2707): a landing records its process
 * under its run in `land.start`; a live dispatcher that is not this one's predecessor never does.
 */
function asking(db: CoordDb, row: ParkedRow, holder: Proc): boolean {
  return db.db.query("SELECT 1 FROM events WHERE kind = 'land.start' AND json_extract(detail, '$.run') = ? AND json_extract(detail, '$.pid') = ? AND json_extract(detail, '$.pid_start') = ? LIMIT 1").get(row.parked, holder.pid, holder.start) !== null;
}
