import type { CoordDb } from "../../db.ts";
import { isGone, type Proc } from "../../claims/liveness.ts";
import { DEFAULT_TIER, TIERS, type Tier } from "../../priority/tiers.ts";

/**
 * Live coordination operations (design §2). Each is one transaction on the shared DB, so two sessions
 * racing for the same claim or queue slot see a consistent answer (P4).
 */
/** Default; projects set their own in canon/config.yaml (`lander_stale_minutes`). */
export const QUEUE_STALE_MS = 10 * 60 * 1000;

/** How often a waiting lander tries for its turn, at most. */
const POLL_MS = 2000;

/**
 * Each try for the turn is the waiting lander's heartbeat, so it comes at least three times per stale time, as
 * the landing heartbeat does (BR-2044, BR-2049): a stale time under 2 s must not make a waiting lander look gone.
 */
export const waitPollMs = (staleMs: number) => Math.min(POLL_MS, Math.max(50, staleMs / 3));

/**
 * How old an entry's heartbeat must be before tryTurn probes its process (BR-2098): two poll intervals. A waiting lander
 * beats at every poll and a landing one at least every 30 s (BR-2044, BR-2049), so a heartbeat newer than this shows a
 * lander that ran a moment ago.
 */
export const probeAfterMs = (staleMs: number) => 2 * waitPollMs(staleMs);

const now = () => new Date();
const iso = (d: Date) => d.toISOString();

// ---- landing queue: FIFO, one lander at a time, or one per lane with lanes (BR-2674); a lander that stops heart-beating is skipped ----

export interface QueueEntry {
  readonly id: number;
  readonly worktree: string;
  readonly subject: string | null;
  readonly state: string;
  readonly enqueued_at: string;
  readonly heartbeat: string;
  /** The run directory while the entry is parked with the landing dispatcher (D-197); only where it is read. */
  readonly parked?: string | null;
  /** The line branch the landing moves (BR-2718); null for main. Only where it is read. */
  readonly target?: string | null;
}

/** `lander` is the landing process itself, so a waiter can see at once that it died (D-11). */
export function enqueue(db: CoordDb, worktree: string, subject: string | null, actor: string, lander?: Proc): number {
  return enter(db, worktree, subject, actor, lander).id;
}

/**
 * Where a landing entered the queue: `kept` when it took back the place its last attempt kept for it, after a conflict
 * refusal (BR-2177), a timeout or a signal (BR-2368), or after another lander marked it abandoned (BR-2380); `after` says which.
 */
export interface Entered {
  readonly id: number;
  readonly kept?: { readonly resolveMs: number; readonly after: "conflict" | "timeout" | "killed" | "abandoned" };
}

/**
 * Enters the landing queue. A landing from the same worktree and change whose last entry stopped (refused for a
 * conflict, timed out, or killed by a signal) and kept its place takes that entry back within its keep time, so it is
 * ahead of every entry queued after it (BR-2177, BR-2368, D-29, D-75);
 * otherwise it gets a new entry at the tail. Looked up and taken in one transaction, so it is taken at most once.
 */
export function enter(db: CoordDb, worktree: string, subject: string | null, actor: string, lander?: Proc, scoped = false, lanes?: readonly string[], target?: string): Entered {
  // reason: the lanes the landing occupies ride on queue.enter so the split can be checked before lanes run in parallel (BR-2673)
  const onLanes = lanes === undefined ? {} : { lanes: [...lanes] };
  // reason: kept on the row too, so who may start alongside whom is read in tryTurn's transaction (BR-2674)
  const laneCol = lanes === undefined ? null : JSON.stringify([...lanes]);
  // reason: a landing on a line queues behind landings on the same line only (BR-2718, D-207)
  const onTarget = target === undefined ? {} : { target };
  const tx = db.db.transaction((): Entered => {
    const t = iso(now());
    // reason: the landing's epoch is read from the claim once, here, and never again: a worker that accepts a new design
    // while this landing waits does not make it count as the new epoch's landing (BR-2501).
    const epoch = db.db.query<{ e: number | null }, [string | null, string]>("SELECT delegation_epoch AS e FROM claims WHERE subject IS ? AND holder = ?").get(subject, actor)?.e ?? null;
    const kept = db.db
      .query<{ id: number; heartbeat: string; result: string | null }, [string, string | null, string]>(
        "SELECT id, heartbeat, result FROM queue WHERE worktree = ? AND subject IS ? AND state IN ('failed','abandoned') AND keep_until IS NOT NULL AND keep_until >= ? ORDER BY id DESC LIMIT 1",
      )
      .get(worktree, subject, t);
    if (kept) {
      // reason: the row keeps its id, and queue order is id order, so it is back where it was (BR-2177); it is a fresh attempt otherwise (solo, batch reset).
      db.db
        .query("UPDATE queue SET state = 'waiting', result = NULL, heartbeat = ?, pid = ?, pid_start = ?, solo = ?, batch = NULL, head = NULL, keep_until = NULL, scoped = ?, actor = ?, epoch = ?, lanes = ?, gate_at = NULL, parked = NULL, target = ? WHERE id = ? AND state IN ('failed','abandoned')")
        .run(t, lander?.pid ?? null, lander?.start ?? null, scoped ? 1 : 0, scoped ? 1 : null, actor, epoch, laneCol, target ?? null, kept.id);
      // The heartbeat of a failed entry is the time it was refused (finishEntry), of an abandoned one the last time its lander beat, so this is how long the stop took to resolve.
      const resolveMs = Date.parse(t) - Date.parse(kept.heartbeat);
      // reason: the row's result says why the place was kept: `conflict: ...`, `timeout`, `killed` (BR-2368) or an abandoned entry's `lander process gone` / `no heartbeat` (BR-2380); stats count them apart (BR-2155).
      const after = kept.result === "timeout" || kept.result === "killed" ? kept.result : ABANDONED_RESULTS.includes(kept.result ?? "") ? "abandoned" : "conflict";
      db.event(actor, "queue.enter", subject, { worktree, kept_place: kept.id, resolve_ms: resolveMs, kept_after: after, ...onLanes, ...onTarget });
      return { id: kept.id, kept: { resolveMs, after } };
    }
    const r = db.db
      // reason: solo = 0 says this lander understands batches; an older canon leaves it NULL and is never batched (BR-2172).
      // reason: a scoped entry is solo, so no batch takes it as a member: its floor is not the batch's (BR-2399, BR-2172)
      .query("INSERT INTO queue(worktree, subject, state, enqueued_at, heartbeat, pid, pid_start, solo, scoped, actor, epoch, lanes, target) VALUES (?, ?, 'waiting', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(worktree, subject, t, t, lander?.pid ?? null, lander?.start ?? null, scoped ? 1 : 0, scoped ? 1 : null, actor, epoch, laneCol, target ?? null);
    db.event(actor, "queue.enter", subject, { worktree, ...(scoped ? { scoped: true } : {}), ...onLanes, ...onTarget });
    return { id: Number(r.lastInsertRowid) };
  });
  return tx.immediate();
}

/**
 * Fails an entry that stopped for a conflict, a timeout or a signal, keeping its place for `keepMs` so that its own
 * next landing takes it back (BR-2177, BR-2368). Returns until when, or null when `keepMs` is 0 (the landing goes to the tail, as before D-29).
 */
export function failKeepingPlace(db: CoordDb, entryId: number, result: string, keepMs: number): string | null {
  const t = now();
  const until = keepMs > 0 ? iso(new Date(t.getTime() + keepMs)) : null;
  db.db.query("UPDATE queue SET state = 'failed', result = ?, heartbeat = ?, keep_until = ? WHERE id = ?").run(result, iso(t), until, entryId);
  return until;
}

/** The `result` another lander gives an entry it marks abandoned (BR-2144, BR-2307). */
const ABANDONED_RESULTS = ["lander process gone", "no heartbeat"];

/**
 * How an entry another lander marks abandoned keeps its place (BR-2380): for `ms` after its last heartbeat, so the
 * time the lander was silent already counts. `actor` is written on the `queue.abandon` event.
 */
export interface KeepAbandoned {
  readonly ms: number;
  readonly actor: string;
}

/** Last heartbeat plus the keep time, or null when nothing is kept: 0 minutes, or the time is already past (BR-2380). */
function keepUntilAfter(heartbeat: string, ms: number): string | null {
  if (ms <= 0) return null;
  const until = Date.parse(heartbeat) + ms;
  return until >= now().getTime() ? iso(new Date(until)) : null;
}

/** Entries refused for a conflict, stopped, or abandoned whose place is still kept: their landers are resolving it (BR-2177, BR-2380). */
export function keptPlaces(db: CoordDb): (QueueEntry & { readonly keep_until: string })[] {
  return db.db
    .query<QueueEntry & { keep_until: string }, [string]>("SELECT id, worktree, subject, 'resolving' AS state, enqueued_at, heartbeat, keep_until FROM queue WHERE state IN ('failed','abandoned') AND keep_until >= ? ORDER BY id")
    .all(iso(now()));
}

/** A landing under way that a waiting P0 entry may ask to step back (BR-2724): its entry, process and change. */
export interface Preemptible {
  readonly id: number;
  readonly pid: number;
  readonly pidStart: string;
  readonly subject: string | null;
  /** The P0 change asking. */
  readonly by: string | null;
}

/** The outcome of one try for the turn. `lost` is set when this entry is no longer waiting (BR-2144). */
export interface Turn {
  readonly mine: boolean;
  readonly ahead: number;
  /** Why this entry can never take a turn: its state and result, e.g. `abandoned: lander process gone`. */
  readonly lost?: string;
  /** A leader is testing this entry in its batch: wait, neither take a turn nor refuse (BR-2172). */
  readonly batched?: { readonly leader: number; readonly head: string };
  /** The leader landed this entry in its batch: `sha` is the commit of this change on main (BR-2172). */
  readonly landedBy?: { readonly leader: number; readonly sha: string; readonly head: string };
  /** The leader refused this entry in its batch: the floor (BR-2173), or with lanes a lane's command (BR-2678), failed once this change joined the chain. */
  readonly refusedBy?: { readonly leader: number; readonly reason: BatchRefusalReason; readonly message: string };
  /** With lanes, how many entries ahead hold each lane this entry occupies, in its own lane order (BR-2674). */
  readonly aheadIn?: readonly { readonly lane: string; readonly ahead: number }[];
  /** A parked entry's holder probed as gone: it was not marked abandoned, and the landing dispatcher is to be started (BR-2098, D-197). */
  readonly revive?: true;
  /** This entry is P0 and these landings under way, of a lower tier and not yet asked, hold it back: it may interrupt them (BR-2724). */
  readonly preempt?: readonly Preemptible[];
}

/** How a batch refusal is kept in the queue row's `result`, so the member's own lander can read it back (BR-2173). */
const REFUSED_IN_BATCH = "refused in batch: ";
/** The same for a lane's command failing in a lane batch, which refuses with `check` like a lane failing alone (BR-2678, BR-2675). */
const REFUSED_IN_LANE_BATCH = "refused in lane batch: ";

/** Why a leader refused a member in its batch: its floor (BR-2173) or a lane's command (BR-2678). */
export type BatchRefusalReason = "floor" | "check";

/** The refusal a queue row's `result` holds when a leader refused it in its batch, if it does. */
function readBatchRefusal(result: string | null): { readonly reason: BatchRefusalReason; readonly message: string } | undefined {
  if (result?.startsWith(REFUSED_IN_BATCH)) return { reason: "floor", message: result.slice(REFUSED_IN_BATCH.length) };
  if (result?.startsWith(REFUSED_IN_LANE_BATCH)) return { reason: "check", message: result.slice(REFUSED_IN_LANE_BATCH.length) };
  return undefined;
}

/**
 * Who lands first among waiting entries: the tier first (BR-2605, D-155), P0 before P1, P2 and P3; within a tier the
 * order before tiers (BR-2232, BR-2363, D-34, D-73): the change that fixes a failing main, then the changes the owner
 * marked with `canon backlog urgent` (in the coordination DB), then the changes the owner lists under 优先合入 in
 * canon/backlog.md on main, then everyone else; within one rank, queue order.
 */
export interface Priority {
  readonly fix?: string | undefined;
  /** Marked with `canon backlog urgent` (BR-2363). */
  readonly marked?: ReadonlySet<string> | undefined;
  readonly urgent: ReadonlySet<string>;
  /** Queue entries that run a floor scope's command (BR-2399). */
  readonly scoped?: ReadonlySet<number> | undefined;
  /** Each change's tier when not the default P2 (BR-2605); a chore has none. */
  readonly tiers?: ReadonlyMap<string, Tier> | undefined;
}

export const NO_PRIORITY: Priority = { urgent: new Set() };

/** The rank within a tier (BR-2232, BR-2363): higher lands first. */
export function rankOf(subject: string | null, p: Priority): number {
  if (subject === null) return 0;
  if (p.fix !== undefined && subject === p.fix) return 3;
  if (p.marked?.has(subject)) return 2;
  return p.urgent.has(subject) ? 1 : 0;
}

/**
 * An entry's tier (BR-2605): the fix change is always P0 and a `backlog urgent` mark is the owner's P1 even when `tiers`
 * does not say so; a chore, or a change with no tier set, is P2 (D-155).
 */
export function tierIn(subject: string | null, p: Priority): Tier {
  if (subject === null) return DEFAULT_TIER;
  if (p.fix !== undefined && subject === p.fix) return "P0";
  return p.tiers?.get(subject) ?? (p.marked?.has(subject) ? "P1" : DEFAULT_TIER);
}

/**
 * Whether entry `a` lands before entry `b`: the more urgent tier first (BR-2605); within a tier the higher rank; within a
 * rank a scoped entry before a full-floor one (BR-2399, D-82); then the lower queue id (BR-2232, BR-2020).
 */
export function landsBefore(a: { id: number; subject: string | null }, b: { id: number; subject: string | null }, p: Priority): boolean {
  const ta = TIERS.indexOf(tierIn(a.subject, p));
  const tb = TIERS.indexOf(tierIn(b.subject, p));
  if (ta !== tb) return ta < tb;
  const ra = rankOf(a.subject, p);
  const rb = rankOf(b.subject, p);
  if (ra !== rb) return ra > rb;
  const sa = p.scoped?.has(a.id) ?? false;
  const sb = p.scoped?.has(b.id) ?? false;
  return sa !== sb ? sa : a.id < b.id;
}

/**
 * Becomes the lander if every earlier entry is finished, stale, or held by a process that is gone. Returns the
 * entries still ahead otherwise. The process probe runs before the transaction so it never holds the write lock.
 * Only an entry that is still 'waiting' can take the turn: one another lander marked abandoned (it stopped
 * heart-beating, or looked gone) gets `lost` and never lands after the landing that skipped it (BR-2144, issue #29).
 */
/**
 * How the landing dispatcher tries for many entries in one round (D-197): `self` is its own process, whose entries it never
 * probes, and `probes` remembers each process probed in the round, so a round probes each holder once.
 */
export interface TryOptions {
  readonly frozen?: boolean;
  readonly self?: Proc;
  readonly probes?: Map<string, boolean | undefined>;
}

export function tryTurn(db: CoordDb, entryId: number, staleMs = QUEUE_STALE_MS, priority: Priority = NO_PRIORITY, keep?: KeepAbandoned, opts: TryOptions = {}): Turn {
  // reason: with priorities any other active entry can be ahead (BR-2232), and an entry that took its kept place back
  // can be ahead of one that is landing (BR-2177, BR-2178), so every other active entry may be probed. Only those whose
  // heartbeat is older than two poll intervals are: a fresh heartbeat shows a running lander, and probing every entry at
  // every poll of every waiter spawned ps a thousand times a second with 50 waiters (BR-2098, BR-2044, BR-2049, BR-2144, C-836).
  // This entry's own batch leader is always probed, so a member never waits behind a dead leader (BR-2173).
  const leader = db.db.query<{ batch: number | null }, [number]>("SELECT batch FROM queue WHERE id = ?").get(entryId)?.batch ?? -1;
  const ahead = db.db
    .query<{ id: number; pid: number; pid_start: string; parked: string | null }, [number, string, number]>(
      "SELECT id, pid, pid_start, parked FROM queue WHERE id != ? AND state IN ('waiting','landing') AND pid IS NOT NULL AND pid_start IS NOT NULL AND (heartbeat < ? OR id = ?)",
    )
    .all(entryId, iso(new Date(now().getTime() - probeAfterMs(staleMs))), leader);
  const probe = (p: Proc): boolean | undefined => {
    // reason: the dispatcher holding many entries is alive while it asks, and probes each other holder once a round, so a round
    // does not spawn ps for every pair of its own entries (C-836, D-197)
    if (opts.self && p.pid === opts.self.pid && p.start === opts.self.start) return false;
    const key = `${p.pid}:${p.start}`;
    if (opts.probes?.has(key)) return opts.probes.get(key);
    const gone = isGone(p);
    opts.probes?.set(key, gone);
    return gone;
  };
  const probed = ahead.filter((e) => probe({ pid: e.pid, start: e.pid_start }) === true);
  // reason: a parked entry whose holder is gone waits for the landing dispatcher to be started again, not to be skipped;
  // only its heartbeat going stale gives it up (BR-2098, BR-2044, D-197)
  const gone = probed.filter((e) => e.parked === null);
  const revive = probed.length > gone.length ? { revive: true as const } : {};
  const dead = gone.map((e) => e.id);
  const tx = db.db.transaction((): Turn => {
    // reason: the state is read and set in this one write transaction, so a skipped entry cannot slip back in (BR-2144).
    const own = db.db.query<{ state: string; result: string | null; batch: number | null; head: string | null; heartbeat: string }, [number]>("SELECT state, result, batch, head, heartbeat FROM queue WHERE id = ?").get(entryId);
    // reason: a poller whose own last heartbeat is older than the stale time was itself not running (system sleep), so every
    // heartbeat it sees is stale because of that; it only refreshes its own and judges nobody on this poll (BR-2044, issue #138).
    // A stale time of 0 has no window to be frozen for: every heartbeat is older than it, so the grace never applies.
    // reason: the landing dispatcher beats every entry it holds before it tries their turns, so it says itself which were frozen (BR-2044, D-197)
    const frozen = opts.frozen === true || (staleMs > 0 && !!own && own.heartbeat < iso(new Date(now().getTime() - staleMs)));
    if (own?.state === "landed" && own.batch !== null && own.result && own.head) return { mine: false, ahead: 0, landedBy: { leader: own.batch, sha: own.result, head: own.head }, ...revive };
    const refusedInBatch = own?.state === "failed" && own.batch !== null ? readBatchRefusal(own.result) : undefined;
    if (refusedInBatch) return { mine: false, ahead: 0, refusedBy: { leader: own!.batch!, ...refusedInBatch }, ...revive };
    // reason: a batched entry stays 'waiting' with `batch` set, since the state column's CHECK constraint predates batches (D-26).
    // A member the leader has locked in just before moving main is 'landing' with `batch` set (BR-2172, issue #42).
    if ((own?.state === "waiting" || own?.state === "landing") && own.batch !== null && own.head) {
      // reason: a leader that is no longer landing, whose process is gone, or that stopped beating (a SIGKILL skips
      // its signal handler) frees its members to wait again; nothing else would, so they would wait forever (BR-2173, issue #41).
      const leader = db.db.query<{ state: string; heartbeat: string }, [number]>("SELECT state, heartbeat FROM queue WHERE id = ?").get(own.batch);
      const fresh = iso(new Date(now().getTime() - staleMs));
      if (leader?.state === "landing" && (leader.heartbeat >= fresh || frozen) && !dead.includes(own.batch)) {
        db.db.query("UPDATE queue SET heartbeat = ? WHERE id = ?").run(iso(now()), entryId);
        return { mine: false, ahead: 0, batched: { leader: own.batch, head: own.head }, ...revive };
      }
      db.db.query("UPDATE queue SET state = 'waiting', batch = NULL, head = NULL WHERE id = ? AND state IN ('waiting','landing')").run(entryId);
      own.state = "waiting";
    }
    if (!own || own.state !== "waiting") return { mine: false, ahead: 0, lost: own ? `${own.state}${own.result ? `: ${own.result}` : ""}` : "no such queue entry", ...revive };
    for (const e of gone) abandonGone(db, e.id, { pid: e.pid, start: e.pid_start }, keep);
    const stale = iso(new Date(now().getTime() - staleMs));
    if (!frozen) {
      const silent = db.db.query<{ id: number }, [string, number]>("SELECT id FROM queue WHERE state IN ('waiting','landing') AND heartbeat < ? AND id != ? ORDER BY id").all(stale, entryId);
      for (const e of silent) abandonSilent(db, e.id, keep);
    }
    db.db.query("UPDATE queue SET heartbeat = ? WHERE id = ?").run(iso(now()), entryId);
    // reason: a landing that is under way is never interrupted, even by an entry ahead of it in order that took its kept place back (BR-2178).
    const me = db.db.query<{ id: number; subject: string | null; lanes: string | null; target: string | null }, [number]>("SELECT id, subject, lanes, target FROM queue WHERE id = ?").get(entryId)!;
    // reason: each target (main, each line) has a queue of its own; a landing on another branch never holds this one back (BR-2718, D-207)
    const others = db.db.query<{ id: number; subject: string | null; state: string; lanes: string | null; pid: number | null; pid_start: string | null; preempt: string | null; batch: number | null; gate_at: string | null }, [number, string | null]>("SELECT id, subject, state, lanes, pid, pid_start, preempt, batch, gate_at FROM queue WHERE id != ? AND state IN ('waiting','landing') AND target IS ?").all(entryId, me.target);
    // reason: priority only reorders who goes next; a landing under way is never interrupted (BR-2232, BR-2178).
    const before = others.filter((o) => o.state === "landing" || landsBefore(o, me, priority));
    const mine = laneList(me.lanes);
    // reason: with lanes only an entry ahead that shares a lane holds this one back; checked and taken in this one write
    // transaction, so the lanes are taken all at once or not at all and two entries never hold half each (BR-2674, D-174)
    const blocking = mine === null ? before : before.filter((o) => sharesLane(mine, laneList(o.lanes)));
    const ahead = blocking.length;
    // reason: a request left from an earlier turn of this entry would stop the one it takes now from being asked (BR-2724)
    if (ahead === 0) db.db.query("UPDATE queue SET state = 'landing', preempt = NULL WHERE id = ? AND state = 'waiting'").run(entryId);
    const preempt = ahead === 0 ? [] : preemptible(me.subject, blocking, priority);
    const asked = preempt.length > 0 ? { preempt } : {};
    if (mine === null) return { mine: ahead === 0, ahead, ...revive, ...asked };
    const aheadIn = mine.map((lane) => ({ lane, ahead: blocking.filter((o) => { const l = laneList(o.lanes); return l === null || l.includes(lane); }).length }));
    return { mine: ahead === 0, ahead, aheadIn, ...revive, ...asked };
  });
  return tx.immediate();
}

/**
 * The landings under way among `blocking` that a P0 entry may ask to step back (BR-2724): only when `subject` is P0, and
 * only landings of a lower tier, holding their own turn (not a batch member), not in the gate that moves main, with a process to signal and not asked yet
 * this turn. The waiting entries of a lower tier need nothing: the P0 entry goes before them anyway (BR-2605).
 */
function preemptible(subject: string | null, blocking: readonly { id: number; subject: string | null; state: string; pid: number | null; pid_start: string | null; preempt: string | null; batch: number | null; gate_at: string | null }[], priority: Priority): Preemptible[] {
  if (tierIn(subject, priority) !== "P0") return [];
  return blocking
    .filter((o) => o.state === "landing" && o.batch === null && o.gate_at === null && o.preempt === null && o.pid !== null && o.pid_start !== null && tierIn(o.subject, priority) !== "P0")
    .map((o) => ({ id: o.id, pid: o.pid!, pidStart: o.pid_start!, subject: o.subject, by: subject }));
}

/** An entry's lanes (BR-2674): null for an entry queued while main had no lanes, which holds every lane. */
export function laneList(raw: string | null): string[] | null {
  return raw === null ? null : (JSON.parse(raw) as string[]);
}

/**
 * Whether two entries may not be in their segments at once (BR-2674): they share a lane, or one was queued without lanes
 * and so lands one at a time as before (it holds every lane, even against an entry that holds none).
 */
export function sharesLane(a: readonly string[] | null, b: readonly string[] | null): boolean {
  return a === null || b === null || a.some((l) => b.includes(l));
}

/**
 * Puts a landing that holds its lanes back to waiting at its place (same id, so same order), with `lanes` as the lanes it
 * occupies now (BR-2674: its lanes grew on the rebased tree; BR-2676: its lane result went stale). False when it no
 * longer held its turn.
 */
export function requeue(db: CoordDb, entryId: number, lanes: readonly string[]): boolean {
  return db.db.query("UPDATE queue SET state = 'waiting', gate_at = NULL, lanes = ?, heartbeat = ? WHERE id = ? AND state = 'landing'").run(JSON.stringify([...lanes]), iso(now()), entryId).changes > 0;
}

/** The lanes an entry occupies now (BR-2674); undefined for an entry queued while main had no lanes. */
export function lanesOf(db: CoordDb, entryId: number): string[] | undefined {
  const r = db.db.query<{ lanes: string | null }, [number]>("SELECT lanes FROM queue WHERE id = ?").get(entryId);
  return laneList(r?.lanes ?? null) ?? undefined;
}

/** Gives up the lanes a landing no longer occupies on its rebased tree (BR-2674): the next entry in them may start. */
export function narrowLanes(db: CoordDb, entryId: number, lanes: readonly string[]): void {
  db.db.query("UPDATE queue SET lanes = ? WHERE id = ? AND state = 'landing'").run(JSON.stringify([...lanes]), entryId);
}

/** Marks the landing as arrived at the gate (BR-2676); the gate takes landings in the order they arrive. */
export function enterGate(db: CoordDb, entryId: number): void {
  db.db.query("UPDATE queue SET gate_at = ? WHERE id = ? AND state = 'landing' AND gate_at IS NULL").run(iso(now()), entryId);
}

/** The outcome of one try for the gate: `lost` when this entry no longer holds its turn (BR-2144). */
export interface GateTurn {
  readonly mine: boolean;
  readonly ahead: number;
  readonly lost?: string;
}

/**
 * Whether this landing is the one in the gate (BR-2676): the earliest arrival among the landings at the gate that still
 * hold their turn. A landing at the gate whose lander is gone or stopped beating is marked abandoned, as tryTurn does,
 * so a dead one never holds the gate (BR-2044, BR-2144).
 */
export function tryGate(db: CoordDb, entryId: number, staleMs = QUEUE_STALE_MS, keep?: KeepAbandoned): GateTurn {
  const atGate = db.db
    .query<{ id: number; pid: number; pid_start: string }, [number]>("SELECT id, pid, pid_start FROM queue WHERE id != ? AND state = 'landing' AND gate_at IS NOT NULL AND pid IS NOT NULL AND pid_start IS NOT NULL")
    .all(entryId);
  const gone = atGate.filter((e) => isGone({ pid: e.pid, start: e.pid_start }) === true);
  return db.db
    .transaction((): GateTurn => {
      const own = db.db.query<{ state: string; result: string | null; gate_at: string | null }, [number]>("SELECT state, result, gate_at FROM queue WHERE id = ?").get(entryId);
      if (!own || own.state !== "landing" || own.gate_at === null) return { mine: false, ahead: 0, lost: own ? `${own.state}${own.result ? `: ${own.result}` : ""}` : "no such queue entry" };
      for (const e of gone) abandonGone(db, e.id, { pid: e.pid, start: e.pid_start }, keep);
      const stale = iso(new Date(now().getTime() - staleMs));
      const silent = db.db.query<{ id: number }, [string, number]>("SELECT id FROM queue WHERE state = 'landing' AND gate_at IS NOT NULL AND heartbeat < ? AND id != ?").all(stale, entryId);
      for (const e of silent) abandonSilent(db, e.id, keep);
      db.db.query("UPDATE queue SET heartbeat = ? WHERE id = ?").run(iso(now()), entryId);
      const ahead = db.db
        .query<{ n: number }, [number, string, string, number]>("SELECT COUNT(*) AS n FROM queue WHERE id != ? AND state = 'landing' AND gate_at IS NOT NULL AND (gate_at < ? OR (gate_at = ? AND id < ?))")
        .get(entryId, own.gate_at, own.gate_at, entryId)!.n;
      return { mine: ahead === 0, ahead };
    })
    .immediate();
}

/**
 * Marks an entry abandoned because the lander probed as gone, only while that lander still owns it: a landing that
 * took the entry back as its kept place meanwhile (BR-2177) is another, live lander (issue #45). False when it did not.
 */
export function abandonGone(db: CoordDb, entryId: number, probed: Proc, keep?: KeepAbandoned): boolean {
  const row = db.db.query<{ heartbeat: string; subject: string | null; worktree: string }, [number, number, string]>("SELECT heartbeat, subject, worktree FROM queue WHERE id = ? AND pid = ? AND pid_start = ? AND state IN ('waiting','landing')").get(entryId, probed.pid, probed.start);
  if (!row) return false;
  return abandon(db, entryId, row, "lander process gone", keep, "AND pid = ? AND pid_start = ?", [probed.pid, probed.start]);
}

/** Marks a silent entry abandoned (its heartbeat is stale); it keeps its place for the keep time after its last heartbeat (BR-2380). */
function abandonSilent(db: CoordDb, entryId: number, keep?: KeepAbandoned): boolean {
  const row = db.db.query<{ heartbeat: string; subject: string | null; worktree: string }, [number]>("SELECT heartbeat, subject, worktree FROM queue WHERE id = ? AND state IN ('waiting','landing')").get(entryId);
  return row ? abandon(db, entryId, row, "no heartbeat", keep, "", []) : false;
}

/**
 * Sets the entry abandoned and, with `keep`, `keep_until` = last heartbeat + keep time (BR-2380); `guard` repeats the
 * ownership check and the heartbeat just read, so an entry that beat or was taken back meanwhile is left alone (issue #45).
 */
function abandon(db: CoordDb, entryId: number, row: { heartbeat: string; subject: string | null; worktree: string }, result: string, keep: KeepAbandoned | undefined, guard: string, params: (string | number)[]): boolean {
  const until = keep ? keepUntilAfter(row.heartbeat, keep.ms) : null;
  const changed = db.db
    .query(`UPDATE queue SET state = 'abandoned', result = ?, keep_until = ? WHERE id = ? AND heartbeat = ? AND state IN ('waiting','landing') ${guard}`)
    .run(result, until, entryId, row.heartbeat, ...params).changes > 0;
  if (changed && keep) db.event(keep.actor, "queue.abandon", row.subject, { entry: entryId, worktree: row.worktree, reason: result, keeps_place_until: until });
  return changed;
}

/** Who holds a queue entry now and where it stands; undefined when there is no such entry. */
export function entryHolder(db: CoordDb, entryId: number): { readonly pid: number | null; readonly pidStart: string | null; readonly state: string; readonly result: string | null; readonly batch: number | null } | undefined {
  const r = db.db.query<{ pid: number | null; pid_start: string | null; state: string; result: string | null; batch: number | null }, [number]>("SELECT pid, pid_start, state, result, batch FROM queue WHERE id = ?").get(entryId);
  return r ? { pid: r.pid, pidStart: r.pid_start, state: r.state, result: r.result, batch: r.batch } : undefined;
}

/**
 * Beats a waiting entry while the lander pauses its tries for the turn to hand over (BR-2704): only while `owner` still
 * holds it, so the process that took it over is never beaten for (BR-2044).
 */
export function beatWaiting(db: CoordDb, entryId: number, owner: Proc): boolean {
  return db.db.query("UPDATE queue SET heartbeat = ? WHERE id = ? AND pid = ? AND pid_start = ? AND state = 'waiting'").run(iso(now()), entryId, owner.pid, owner.start).changes > 0;
}

/**
 * Moves a waiting entry that is in no batch from the lander process `from` to `to`, with the claim bound to `from`
 * (BR-2142), in one write transaction; `then` runs in it once the entry moved, to record what happened (BR-2704). The
 * entry keeps its id, so its place in the queue (BR-2020); it gets a fresh heartbeat, so no other lander takes it for
 * silent meanwhile (BR-2044). `claim` says whether the claim named `from` and now names `to`.
 */
export function moveEntry(db: CoordDb, entryId: number, from: Proc, to: Proc, holder: { readonly worktree: string; readonly actor: string }, then: () => void): { readonly moved: boolean; readonly claim: boolean } {
  return db.db
    .transaction(() => {
      const moved = db.db.query("UPDATE queue SET pid = ?, pid_start = ?, heartbeat = ? WHERE id = ? AND pid = ? AND pid_start = ? AND state = 'waiting' AND batch IS NULL").run(to.pid, to.start, iso(now()), entryId, from.pid, from.start).changes > 0;
      if (!moved) return { moved: false, claim: false };
      const claim = db.db.query("UPDATE claims SET pid = ?, pid_start = ?, version = version + 1 WHERE worktree = ? AND holder = ? AND pid = ? AND pid_start = ?").run(to.pid, to.start, holder.worktree, holder.actor, from.pid, from.start).changes > 0;
      then();
      return { moved: true, claim };
    })
    .immediate();
}

// ---- parking (D-197): a waiting entry held by the repository's landing dispatcher instead of its own landing process ----

/**
 * Asks the landing dispatcher to take this entry (BR-2707): marks it with the landing's run directory, only while
 * `owner` holds it, waiting and in no batch. False when it is not so any more.
 */
export function requestPark(db: CoordDb, entryId: number, owner: Proc, run: string): boolean {
  return db.db.query("UPDATE queue SET parked = ? WHERE id = ? AND pid = ? AND pid_start = ? AND state = 'waiting' AND batch IS NULL AND parked IS NULL").run(run, entryId, owner.pid, owner.start).changes > 0;
}

/** Takes the request back while `owner` still holds the entry (the dispatcher did not take it); false once it does not. */
export function withdrawPark(db: CoordDb, entryId: number, owner: Proc): boolean {
  return db.db.query("UPDATE queue SET parked = NULL WHERE id = ? AND pid = ? AND pid_start = ?").run(entryId, owner.pid, owner.start).changes > 0;
}

/** A parked entry as the landing dispatcher reads it. */
export interface ParkedRow {
  readonly id: number;
  readonly worktree: string;
  readonly subject: string | null;
  readonly state: string;
  readonly result: string | null;
  readonly pid: number | null;
  readonly pid_start: string | null;
  readonly parked: string;
  readonly batch: number | null;
  readonly keep_until: string | null;
}

/**
 * A parked entry whose landing is not over (D-197): waiting or landing, settled by a batch (landed or refused in it) and
 * not yet finished by a landing process, or marked abandoned while it still keeps its place (BR-2380). `?` is now.
 */
export const OPEN_PARKED = "parked IS NOT NULL AND (state IN ('waiting','landing','landed','failed') OR (state = 'abandoned' AND keep_until >= ?))";

/** Every open parked entry. */
export function parkedEntries(db: CoordDb): ParkedRow[] {
  return db.db
    .query<ParkedRow, [string]>(`SELECT id, worktree, subject, state, result, pid, pid_start, parked, batch, keep_until FROM queue WHERE ${OPEN_PARKED} ORDER BY id`)
    .all(iso(now()));
}

/** Whether the run's landing is parked and not over. */
export function parkedRun(db: CoordDb, run: string): boolean {
  return db.db.query(`SELECT 1 FROM queue WHERE parked = ? AND ${OPEN_PARKED} LIMIT 1`).get(run, iso(now())) !== null;
}

/** Whether a parked entry of this worktree is waiting or landing with a heartbeat newer than `staleMs` (BR-2142, D-197). */
export function parkedFresh(db: CoordDb, worktree: string, staleMs: (run: string) => number): boolean {
  const rows = db.db.query<{ parked: string; heartbeat: string }, [string]>("SELECT parked, heartbeat FROM queue WHERE worktree = ? AND parked IS NOT NULL AND state IN ('waiting','landing')").all(worktree);
  return rows.some((r) => Date.parse(r.heartbeat) >= now().getTime() - staleMs(r.parked));
}

const moveClaim = (db: CoordDb, from: Proc, to: Proc, holder: { readonly worktree: string; readonly actor: string }): boolean =>
  db.db.query("UPDATE claims SET pid = ?, pid_start = ?, version = version + 1 WHERE worktree = ? AND holder = ? AND pid = ? AND pid_start = ?").run(to.pid, to.start, holder.worktree, holder.actor, from.pid, from.start).changes > 0;

/**
 * The landing dispatcher takes a parked entry from `from` (the landing that asked, a dispatcher that is gone, or the one
 * it takes over from when a new canon is installed), with the claim bound to `from`, in one write transaction; `then`
 * runs in it once the entry moved (BR-2707, BR-2710). Only the holder changes, so an entry a leader batched meanwhile
 * stays in its batch; the heartbeat is refreshed so nobody takes it for silent meanwhile (BR-2044).
 */
export function adoptParked(db: CoordDb, entryId: number, from: Proc, to: Proc, holder: { readonly worktree: string; readonly actor: string }, then: () => void): { readonly moved: boolean; readonly claim: boolean } {
  return db.db
    .transaction(() => {
      // reason: an entry a batch settled keeps its heartbeat, which says when (BR-2177); it still needs a landing process to finish it
      const moved = db.db.query("UPDATE queue SET pid = ?, pid_start = ?, heartbeat = CASE WHEN state IN ('waiting','landing') THEN ? ELSE heartbeat END WHERE id = ? AND pid = ? AND pid_start = ? AND parked IS NOT NULL AND state IN ('waiting','landing','landed','failed')").run(to.pid, to.start, iso(now()), entryId, from.pid, from.start).changes > 0;
      if (!moved) return { moved: false, claim: false };
      const claim = moveClaim(db, from, to, holder);
      then();
      return { moved: true, claim };
    })
    .immediate();
}

/**
 * A new landing dispatcher takes back a parked entry another lander marked abandoned while no dispatcher held it, before
 * its kept place runs out (BR-2380, BR-2710): waiting again at the same id, so at the same place. Only while the claim of
 * its worktree is still its actor's; the claim moves along when it still names `from`.
 */
export function reclaimParked(db: CoordDb, entryId: number, from: Proc | null, to: Proc, holder: { readonly worktree: string; readonly actor: string }, then: () => void): boolean {
  return db.db
    .transaction(() => {
      const claimed = db.db.query("SELECT 1 FROM claims WHERE worktree = ? AND holder = ?").get(holder.worktree, holder.actor) !== null;
      if (!claimed) return false;
      const t = iso(now());
      const back = db.db.query("UPDATE queue SET state = 'waiting', result = NULL, keep_until = NULL, pid = ?, pid_start = ?, heartbeat = ? WHERE id = ? AND state = 'abandoned' AND parked IS NOT NULL AND keep_until >= ?").run(to.pid, to.start, t, entryId, t).changes > 0;
      if (!back) return false;
      if (from) moveClaim(db, from, to, holder);
      then();
      return true;
    })
    .immediate();
}

/**
 * The landing process the dispatcher started for a parked entry takes it over (BR-2709): the entry and the claim bound
 * to the dispatcher move to `to` and `parked` is cleared, in one write transaction; `then` runs in it. The entry may be
 * waiting, landing (the dispatcher took its turn for it) or already settled (a batch landed or refused it, another lander
 * skipped it): the landing then handles that with its own code. Undefined when the dispatcher no longer holds it parked.
 */
export function unparkEntry(db: CoordDb, entryId: number, from: Proc, to: Proc, holder: { readonly worktree: string; readonly actor: string }, then: () => void): { readonly state: string; readonly batch: number | null; readonly claim: boolean } | undefined {
  return db.db
    .transaction(() => {
      const row = db.db.query<{ state: string; batch: number | null }, [number, number, string]>("SELECT state, batch FROM queue WHERE id = ? AND pid = ? AND pid_start = ? AND parked IS NOT NULL").get(entryId, from.pid, from.start);
      if (!row) return undefined;
      // reason: a settled entry keeps its heartbeat, which says when it was refused or skipped (BR-2177, BR-2380)
      const active = row.state === "waiting" || row.state === "landing";
      db.db.query(`UPDATE queue SET pid = ?, pid_start = ?, parked = NULL${active ? ", heartbeat = ?" : ""} WHERE id = ?`).run(...(active ? [to.pid, to.start, iso(now()), entryId] : [to.pid, to.start, entryId]));
      const claim = moveClaim(db, from, to, holder);
      then();
      return { state: row.state, batch: row.batch, claim };
    })
    .immediate();
}

/**
 * Gives up a parked landing that `canon work land --stop` or its own landing's signal stops (BR-2099, BR-2393): failed as
 * `killed`, keeping its place for `keepMs` (BR-2368), `parked` cleared, unless a leader has it locked in a batch. Until when
 * it keeps its place, or false when it was not parked under `run` any more (it left for a landing process meanwhile).
 */
export function failParked(db: CoordDb, entryId: number, run: string, keepMs: number): { readonly until: string | null } | false {
  const t = now();
  const until = keepMs > 0 ? iso(new Date(t.getTime() + keepMs)) : null;
  const done = db.db.query("UPDATE queue SET state = 'failed', result = 'killed', heartbeat = ?, keep_until = ?, parked = NULL WHERE id = ? AND parked = ? AND state IN ('waiting','landing') AND NOT (state = 'landing' AND batch IS NOT NULL)").run(iso(t), until, entryId, run).changes > 0;
  return done ? { until } : false;
}

/** The dispatcher's beat for every entry it holds, waiting or with its turn taken and not yet handed on (BR-2044, BR-2049). */
export function beatHeld(db: CoordDb, self: Proc): number {
  return db.db.query("UPDATE queue SET heartbeat = ? WHERE pid = ? AND pid_start = ? AND state IN ('waiting','landing')").run(iso(now()), self.pid, self.start).changes;
}

/** Beats only while the entry is landing; false once another lander marked it abandoned (BR-2144). */
export function heartbeat(db: CoordDb, entryId: number): boolean {
  return db.db.query("UPDATE queue SET heartbeat = ? WHERE id = ? AND state = 'landing'").run(iso(now()), entryId).changes > 0;
}

/** Whether this entry still holds the turn: 'landing', not abandoned by a later lander meanwhile (BR-2144). */
export function holdsTurn(db: CoordDb, entryId: number): { readonly held: boolean; readonly state: string } {
  const r = db.db.query<{ state: string; result: string | null }, [number]>("SELECT state, result FROM queue WHERE id = ?").get(entryId);
  return { held: r?.state === "landing", state: r ? `${r.state}${r.result ? `: ${r.result}` : ""}` : "no such queue entry" };
}

/** Who queued an entry and the delegation epoch its claim had then (BR-2501); undefined for an entry an older canon queued. */
export function landerOf(db: CoordDb, entryId: number): { readonly actor: string; readonly epoch: number | null } | undefined {
  const r = db.db.query<{ actor: string | null; epoch: number | null }, [number]>("SELECT actor, epoch FROM queue WHERE id = ?").get(entryId);
  return r?.actor ? { actor: r.actor, epoch: r.epoch } : undefined;
}

export function finishEntry(db: CoordDb, entryId: number, state: "landed" | "failed", result: string): void {
  db.db.query("UPDATE queue SET state = ?, result = ?, heartbeat = ?, keep_until = NULL, gate_at = NULL WHERE id = ?").run(state, result, iso(now()), entryId);
  if (state === "landed") endMark(db, entryId);
}

/** A change that landed is no longer marked urgent (BR-2363). */
function endMark(db: CoordDb, entryId: number): void {
  db.db.query("DELETE FROM urgent WHERE change = (SELECT subject FROM queue WHERE id = ?)").run(entryId);
}

/**
 * Marks an entry failed only while it is still waiting or landing; false when it had already finished. With `owner`
 * (the lander that entered it, null when none was recorded), only while that lander still owns it: a later landing
 * may have taken the entry back as its kept place (BR-2177, issue #45).
 */
export function failIfActive(db: CoordDb, entryId: number, result: string, owner?: Proc | null, keepMs = 0): boolean {
  // reason: a member its leader locked in is about to be on main; giving it up now would reopen a change that lands (BR-2172, issue #42).
  const active = "id = ? AND state IN ('waiting','landing') AND NOT (state = 'landing' AND batch IS NOT NULL)";
  const t = now();
  // reason: a lander killed by a signal keeps its place for its own next landing, like a timeout (BR-2368, D-75); the keep time is set in the same statement that fails it.
  const until = keepMs > 0 ? iso(new Date(t.getTime() + keepMs)) : null;
  if (owner === undefined) return db.db.query(`UPDATE queue SET state = 'failed', result = ?, heartbeat = ?, keep_until = ? WHERE ${active}`).run(result, iso(t), until, entryId).changes > 0;
  return db.db.query(`UPDATE queue SET state = 'failed', result = ?, heartbeat = ?, keep_until = ? WHERE ${active} AND pid IS ? AND pid_start IS ?`).run(result, iso(t), until, entryId, owner?.pid ?? null, owner?.start ?? null).changes > 0;
}

/** Until when a failed entry keeps its place, or null (BR-2368). */
export function keptUntil(db: CoordDb, entryId: number): string | null {
  return db.db.query<{ keep_until: string | null }, [number]>("SELECT keep_until FROM queue WHERE id = ?").get(entryId)?.keep_until ?? null;
}

export function activeQueue(db: CoordDb): QueueEntry[] {
  return db.db.query<QueueEntry, []>("SELECT id, worktree, subject, state, enqueued_at, heartbeat, parked, target FROM queue WHERE state IN ('waiting','landing') ORDER BY id").all();
}

// ---- batches (D-26): the lander holding the turn tests the entries right behind it together ----

export interface BatchCandidate {
  readonly id: number;
  readonly worktree: string;
  readonly subject: string | null;
}

/**
 * The entries behind `leader` in queue order that may join its batch, at most `max`: each still waiting,
 * queued by a canon that knows batches and not marked to land on its own, with a live lander that beat within the stale time. Stops at the first entry
 * that may not, so no entry is tested ahead of an earlier one (BR-2020, BR-2172). An entry that took its kept place
 * back while the leader held the turn is earlier in order than the leader, and comes first (BR-2178).
 */
export function batchCandidates(db: CoordDb, leader: number, max: number, staleMs = QUEUE_STALE_MS, priority: Priority = NO_PRIORITY, lanes?: readonly string[], group?: ReadonlySet<string>): BatchCandidate[] {
  const rows = db.db
    .query<{ id: number; worktree: string; subject: string | null; state: string; batch: number | null; solo: number | null; heartbeat: string; pid: number | null; pid_start: string | null; lanes: string | null }, [number, number]>(
      // reason: a batch moves one branch, so only entries of the leader's target are members (BR-2718, D-207)
      "SELECT id, worktree, subject, state, batch, solo, heartbeat, pid, pid_start, lanes FROM queue WHERE id != ? AND state IN ('waiting','landing') AND target IS (SELECT target FROM queue WHERE id = ?) ORDER BY id",
    )
    .all(leader, leader)
    // reason: members are taken in landing order, priorities included, so none is tested ahead of one that lands before it (BR-2232).
    .sort((a, b) => (landsBefore(a, b, priority) ? -1 : landsBefore(b, a, priority) ? 1 : 0));
  const fresh = iso(new Date(now().getTime() - staleMs));
  const out: BatchCandidate[] = [];
  const same = (raw: string | null) => {
    const l = laneList(raw);
    return l !== null && lanes !== undefined && l.length === lanes.length && l.every((x) => lanes.includes(x));
  };
  for (const r of rows) {
    if (out.length >= max) break;
    // reason: under land_batch_max: agent the leader takes only its own group's members, passing over the entries between
    // them, and an ineligible member is passed over too instead of stopping the batch (BR-2695)
    if (group !== undefined) {
      if (r.subject === null || !group.has(r.subject)) continue;
      if (r.state !== "waiting" || r.batch !== null || r.solo !== 0 || r.heartbeat < fresh || r.pid === null || r.pid_start === null) continue;
      if (isGone({ pid: r.pid, start: r.pid_start }) !== false) continue;
      out.push({ id: r.id, worktree: r.worktree, subject: r.subject });
      continue;
    }
    // reason: with lanes the queue behind the leader is its lane's: an entry sharing no lane with it is in another lane's
    // queue and is passed over; one sharing a lane but not exactly the same lanes stops the batch, so none overtakes it (BR-2678, BR-2674)
    if (lanes !== undefined && !sharesLane(lanes, laneList(r.lanes))) continue;
    if (lanes !== undefined && !same(r.lanes)) break;
    if (r.state !== "waiting" || r.batch !== null || r.solo !== 0 || r.heartbeat < fresh || r.pid === null || r.pid_start === null) break;
    if (isGone({ pid: r.pid, start: r.pid_start }) !== false) break;
    out.push({ id: r.id, worktree: r.worktree, subject: r.subject });
  }
  return out;
}

/** Moves a waiting entry into `leader`'s batch, recording the HEAD it is tested at; false when it is no longer waiting. */
export function joinBatch(db: CoordDb, leader: number, entryId: number, head: string): boolean {
  return db.db.query("UPDATE queue SET batch = ?, head = ? WHERE id = ? AND state = 'waiting' AND batch IS NULL").run(leader, head, entryId).changes > 0;
}

/**
 * Sends a batched entry back to waiting at its place in the queue; it may join a later batch (BR-2173). False when
 * it had left meanwhile.
 */
export function leaveBatch(db: CoordDb, entryId: number): boolean {
  return db.db.query("UPDATE queue SET batch = NULL, head = NULL WHERE id = ? AND state = 'waiting' AND batch IS NOT NULL").run(entryId).changes > 0;
}

/** The batch refusal a leader left on this entry, if any (BR-2173): the message its own lander reports. */
export function batchRefusal(db: CoordDb, entryId: number): { readonly reason: BatchRefusalReason; readonly message: string } | undefined {
  const r = db.db.query<{ state: string; result: string | null }, [number]>("SELECT state, result FROM queue WHERE id = ?").get(entryId);
  return r?.state === "failed" ? readBatchRefusal(r.result) : undefined;
}

/**
 * Refuses a member of `leader`'s batch whose addition made the floor (BR-2173) or a lane's command (`check`, BR-2678)
 * fail; its own lander reads the message back on its next try for the turn. False when it had left the batch meanwhile.
 */
export function refuseInBatch(db: CoordDb, leader: number, entryId: number, message: string, reason: BatchRefusalReason = "floor"): boolean {
  const prefix = reason === "check" ? REFUSED_IN_LANE_BATCH : REFUSED_IN_BATCH;
  return db.db.query("UPDATE queue SET state = 'failed', result = ? WHERE id = ? AND state = 'waiting' AND batch = ?").run(`${prefix}${message}`, entryId, leader).changes > 0;
}

/** Whether an entry is still in a batch (not killed or abandoned meanwhile). */
export function inBatch(db: CoordDb, entryId: number, leader: number): boolean {
  const r = db.db.query<{ state: string; batch: number | null }, [number]>("SELECT state, batch FROM queue WHERE id = ?").get(entryId);
  return r?.state === "waiting" && r.batch === leader;
}

/**
 * Locks the members in just before the leader moves main, all or none, in one transaction: each must still be
 * waiting in this batch. A locked member's own signal handler no longer gives its entry up (BR-2172, issue #42).
 */
export function lockBatch(db: CoordDb, leader: number, members: readonly number[]): boolean {
  const tx = db.db.transaction((): boolean => {
    for (const id of members) if (!inBatch(db, id, leader)) return false;
    for (const id of members) db.db.query("UPDATE queue SET state = 'landing' WHERE id = ? AND state = 'waiting' AND batch = ?").run(id, leader);
    return true;
  });
  return tx.immediate();
}

/** Sends locked members back to waiting when main did not move after all (BR-2172). */
export function unlockBatch(db: CoordDb, leader: number, members: readonly number[]): void {
  for (const id of members) db.db.query("UPDATE queue SET state = 'waiting', batch = NULL, head = NULL WHERE id = ? AND state = 'landing' AND batch = ?").run(id, leader);
}

/**
 * Where a member stands that its leader has locked in (BR-2172), for its signal handler (BR-2099, issue #43):
 * "locked" while the leader is still landing, alive and beating, so main may still move with it, and its heartbeat is
 * renewed so no other lander takes it for silent; otherwise a still locked entry is sent back to waiting, as tryTurn
 * does (BR-2173), and "settled" says the batch has an outcome: the entry is landed, waiting again, or finished.
 */
export function settleLocked(db: CoordDb, entryId: number, staleMs = QUEUE_STALE_MS): "locked" | "settled" {
  const row = db.db.query<{ state: string; batch: number | null }, [number]>("SELECT state, batch FROM queue WHERE id = ?").get(entryId);
  if (row?.state !== "landing" || row.batch === null) return "settled";
  const leader = db.db.query<{ state: string; heartbeat: string; pid: number | null; pid_start: string | null }, [number]>("SELECT state, heartbeat, pid, pid_start FROM queue WHERE id = ?").get(row.batch);
  // reason: the process probe runs before the transaction, so it never holds the write lock (as in tryTurn). A leader
  // with no process recorded is judged by its heartbeat alone, as tryTurn does: it may be alive and moving main (issue #96).
  const gone = !leader || (leader.pid !== null && leader.pid_start !== null && isGone({ pid: leader.pid, start: leader.pid_start }) === true);
  const fresh = iso(new Date(now().getTime() - staleMs));
  return db.db
    .transaction((): "locked" | "settled" => {
      const held = db.db.query<{ state: string; heartbeat: string }, [number]>("SELECT state, heartbeat FROM queue WHERE id = ?").get(row.batch!);
      if (!gone && held?.state === "landing" && held.heartbeat >= fresh) {
        if (db.db.query("UPDATE queue SET heartbeat = ? WHERE id = ? AND state = 'landing' AND batch = ?").run(iso(now()), entryId, row.batch).changes > 0) return "locked";
        return "settled";
      }
      db.db.query("UPDATE queue SET state = 'waiting', batch = NULL, head = NULL WHERE id = ? AND state = 'landing' AND batch = ?").run(entryId, row.batch);
      return "settled";
    })
    .immediate();
}

/** Records a locked member as landed at `sha`, its own commit on main; false when it had left the batch. */
export function landBatched(db: CoordDb, entryId: number, sha: string): boolean {
  const landed = db.db.query("UPDATE queue SET state = 'landed', result = ?, heartbeat = ? WHERE id = ? AND state = 'landing' AND batch IS NOT NULL").run(sha, iso(now()), entryId).changes > 0;
  if (landed) endMark(db, entryId);
  return landed;
}


/** One lane of the landing queue as the agenda shows it (BR-2674): the landing in its segment or gate, and how many wait. */
export interface LaneView {
  readonly lane: string;
  readonly running: { readonly subject: string; readonly since: string } | null;
  readonly waiting: number;
}

/**
 * The landing queue lane by lane, in `lanes`' order (BR-2674), and the landing in the gate (BR-2676). `since` is when the
 * landing took its turn (its latest `land.turn`), else when it queued.
 */
export function laneView(db: CoordDb, lanes: readonly string[]): { readonly lanes: readonly LaneView[]; readonly gate: { readonly subject: string; readonly since: string } | null } {
  const rows = db.db.query<{ id: number; subject: string | null; state: string; lanes: string | null; enqueued_at: string; gate_at: string | null }, []>("SELECT id, subject, state, lanes, enqueued_at, gate_at FROM queue WHERE state IN ('waiting','landing') AND lanes IS NOT NULL ORDER BY id").all();
  const turnAt = (r: { id: number; enqueued_at: string }) => db.db.query<{ ts: string }, [number]>("SELECT ts FROM events WHERE kind = 'land.turn' AND json_extract(detail, '$.entry') = ? ORDER BY id DESC LIMIT 1").get(r.id)?.ts ?? r.enqueued_at;
  const view = lanes.map((lane): LaneView => {
    const holding = rows.filter((r) => laneList(r.lanes)!.includes(lane));
    const run = holding.find((r) => r.state === "landing");
    return { lane, running: run ? { subject: run.subject ?? `entry ${run.id}`, since: turnAt(run) } : null, waiting: holding.filter((r) => r.state === "waiting").length };
  });
  const atGate = rows.filter((r) => r.state === "landing" && r.gate_at !== null).sort((a, b) => (a.gate_at! < b.gate_at! ? -1 : a.gate_at! > b.gate_at! ? 1 : a.id - b.id))[0];
  return { lanes: view, gate: atGate ? { subject: atGate.subject ?? `entry ${atGate.id}`, since: atGate.gate_at! } : null };
}
