import { canonBuild } from "../kernel/build.ts";
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { locateFromFiles } from "../kernel/repo-location.ts";
import { err, ok, type Result } from "../kernel/result.ts";
import { spawnGit } from "../kernel/git-launch.ts";

/**
 * Coordination state: live, shared by every worktree of one checkout, never committed (design §2).
 * It lives in the git common dir so all linked worktrees see the same file, and every write is
 * immediately visible to every session (P4). Knowledge never goes here; it lives in files.
 */
/** The open review findings table and its index (BR-2434), also used to rebuild an older one (widenFindingsCheck). */
const FINDINGS_TABLE = `CREATE TABLE IF NOT EXISTS review_findings (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  identity     TEXT NOT NULL,           -- criterion, sorted named ids and quote hash (BR-2433)
  criterion    TEXT NOT NULL,
  ids          TEXT NOT NULL,           -- JSON list of the document ids the text names, sorted
  docs         TEXT NOT NULL,           -- JSON list of the documents it is attached to
  text         TEXT NOT NULL,
  change       TEXT,                    -- the change whose review gave it, when there was one
  event        INTEGER NOT NULL,        -- the event that recorded the review it came from
  sha          TEXT,                    -- the commit that review saw
  opened_at    TEXT NOT NULL,
  closed_at    TEXT,
  closed_how   TEXT CHECK (closed_how IN ('retired', 'spurious', 'fixed', 'no-longer-holds')),
  closed_event INTEGER                  -- the event that closed it: the landing, the verdict, the finding.close or an older re-asking
);
CREATE UNIQUE INDEX IF NOT EXISTS review_findings_open ON review_findings(identity) WHERE closed_at IS NULL;`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ids (
  prefix TEXT PRIMARY KEY,
  next   INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS claims (
  subject    TEXT PRIMARY KEY,          -- change id, e.g. C-12
  holder     TEXT NOT NULL,             -- run id
  worktree   TEXT,
  expires_at TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS delegations (
  subject    TEXT PRIMARY KEY,
  worker     TEXT NOT NULL,
  owner      TEXT NOT NULL,
  revision   TEXT NOT NULL,
  epoch      INTEGER NOT NULL,
  acceptor   TEXT,
  manifest   TEXT NOT NULL,
  task_hash  TEXT NOT NULL
);
-- The worker profile each worker session started with, written once by the session-start hook (BR-2633, D-162); profile is NULL when the launcher set none.
CREATE TABLE IF NOT EXISTS worker_profiles (
  session TEXT PRIMARY KEY,           -- agent:<session>, the session part of a worker's actor (BR-2023)
  profile TEXT
);
CREATE TABLE IF NOT EXISTS queue (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  worktree    TEXT NOT NULL,
  subject     TEXT,                    -- change id when landing a change
  state       TEXT NOT NULL CHECK (state IN ('waiting','landing','landed','failed','abandoned')),
  enqueued_at TEXT NOT NULL,
  heartbeat   TEXT NOT NULL,
  result      TEXT
);
CREATE TABLE IF NOT EXISTS handoffs (
  subject    TEXT PRIMARY KEY,          -- change id
  worktree   TEXT,
  actor      TEXT NOT NULL,
  next       TEXT NOT NULL,
  note       TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS questions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  subject     TEXT,
  asked_by    TEXT NOT NULL,
  question    TEXT NOT NULL,
  options     TEXT NOT NULL DEFAULT '[]',
  answer      TEXT,
  answered_by TEXT,
  relayed     TEXT,                    -- the human's words when an agent relayed the answer
  asked_at    TEXT NOT NULL,
  answered_at TEXT
);
CREATE TABLE IF NOT EXISTS events (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  ts      TEXT NOT NULL,
  actor   TEXT NOT NULL,
  kind    TEXT NOT NULL,               -- e.g. id.allocate, claim.take, check.refuse
  subject TEXT,
  detail  TEXT NOT NULL DEFAULT '{}'   -- JSON; a refusal carries its reason
);
-- A claim that failed is recorded once per change, claim version and kind (BR-2360, D-66); also added to old databases by this statement.
CREATE UNIQUE INDEX IF NOT EXISTS events_claim_lapse ON events(subject, kind, json_extract(detail, '$.version')) WHERE kind IN ('claim.expired', 'claim.holder-gone');
-- A passed rule review is found by the hash of its prompts, to be reused (BR-2361, D-70).
-- (the index of an earlier version covered only review.ok; the newest verdict of a hash must see blocks too)
DROP INDEX IF EXISTS events_review_hash;
CREATE INDEX IF NOT EXISTS events_review_verdict_hash ON events(json_extract(detail, '$.hash')) WHERE kind IN ('review.ok', 'review.block');
CREATE INDEX IF NOT EXISTS events_preview_hash ON events(json_extract(detail, '$.hash')) WHERE kind = 'review.preview';
-- The one \`canon floor watch\` running for this repository, by pid and process start (BR-2219, D-11).
CREATE TABLE IF NOT EXISTS watcher (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  pid        INTEGER NOT NULL,
  pid_start  TEXT NOT NULL,
  sha        TEXT,                     -- the commit it is testing
  started_at TEXT NOT NULL
);
-- The one post-land code review running for this repository, by pid and process start (BR-2314, D-11).
CREATE TABLE IF NOT EXISTS code_reviewer (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  pid        INTEGER NOT NULL,
  pid_start  TEXT NOT NULL,
  started_at TEXT NOT NULL
);
-- The one process waiting for the due post-land code review, by pid and process start (BR-2314, D-68).
CREATE TABLE IF NOT EXISTS code_review_waiter (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  pid        INTEGER NOT NULL,
  pid_start  TEXT NOT NULL,
  started_at TEXT NOT NULL
);
-- "main is failing": at most one row, from the background floor's last failure until it passes (BR-2220, BR-2221).
CREATE TABLE IF NOT EXISTS red_main (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  sha        TEXT NOT NULL,            -- the latest failing commit
  first_sha  TEXT NOT NULL,            -- the commit main first failed on
  log        TEXT NOT NULL,
  tail       TEXT NOT NULL,            -- the last 40 lines of the floor's output
  since      TEXT NOT NULL,            -- when it first failed
  green      TEXT,                     -- refs/canon/green at the first failure
  change     TEXT,                     -- the fix change (canon work start --fix-main)
  fix_pid    INTEGER,                  -- the process opening the fix change, while it does
  fix_start  TEXT,
  updated_at TEXT NOT NULL
);
-- The owner's priority for a change, set with canon backlog urgent and gone when the change lands or it is cleared (BR-2363, D-73).
CREATE TABLE IF NOT EXISTS urgent (
  change TEXT PRIMARY KEY,
  words  TEXT NOT NULL,                -- the owner's own words the relaying actor passed on, for the record only
  actor  TEXT NOT NULL,                -- who relayed them
  at     TEXT NOT NULL
);
-- A change's priority tier set with canon priority set (BR-2602, D-155); no row is the default P2. A canon backlog urgent
-- mark with no row here is the owner's P1. Read on every use, so a tier set counts at once in every worktree.
CREATE TABLE IF NOT EXISTS priorities (
  change      TEXT PRIMARY KEY,
  tier        TEXT NOT NULL CHECK (tier IN ('P0','P1','P2','P3')),
  set_by      TEXT NOT NULL CHECK (set_by IN ('owner','main-agent')),
  words       TEXT NOT NULL,           -- the main agent's reason, or the owner's words as relayed (not checked, D-73)
  actor       TEXT NOT NULL,
  at          TEXT NOT NULL,
  owner_tier  TEXT,                    -- the owner's tier, kept as the floor after the main agent raised it
  owner_words TEXT
);
-- What each test file held when a report was read: one row per path and git blob hash, the last few per path kept (BR-2337, D-64).
CREATE TABLE IF NOT EXISTS test_reports (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  path        TEXT NOT NULL,
  blob        TEXT NOT NULL,           -- git blob hash of the file's content
  cases       TEXT NOT NULL,           -- JSON list of testcases: suites, classname, name, runs, line
  source      TEXT NOT NULL CHECK (source IN ('test_command','floor')),
  recorded_at TEXT NOT NULL,
  UNIQUE (path, blob)
);
-- Open review findings (BR-2434, D-97): one row per finding identity while it is open, attached to every document it names;
-- closed only explicitly (BR-2435, BR-2438, BR-2453; older rows by re-asking). A closed row stays as the record of how and by which event it closed.
${FINDINGS_TABLE}
-- The rule and duplicate reviews of landed commits, queued by the landing and run one at a time after it (BR-2441, D-89).
CREATE TABLE IF NOT EXISTS landed_reviews (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,  -- queue order
  entry       INTEGER NOT NULL,         -- the landing's queue entry, as after_land batches are found by (BR-2166)
  change      TEXT,
  base        TEXT NOT NULL,            -- main before the landing: its config decides how the review runs (BR-2074)
  head        TEXT NOT NULL,            -- the landed commit the review reads
  landed      INTEGER NOT NULL,         -- the land.ok event
  log         TEXT NOT NULL,
  state       TEXT NOT NULL CHECK (state IN ('queued', 'running', 'done', 'failed')),
  queued_at   TEXT NOT NULL,
  finished_at TEXT
);
-- The one process running the queued landed reviews, by pid and process start (BR-2441, D-11, D-83).
CREATE TABLE IF NOT EXISTS landed_reviewer (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  pid        INTEGER NOT NULL,
  pid_start  TEXT NOT NULL,
  started_at TEXT NOT NULL
);
-- The one landing dispatcher of this clone, waiting for every parked landing: its process, build and last round (D-197, BR-2706).
CREATE TABLE IF NOT EXISTS land_dispatcher (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  pid        INTEGER NOT NULL,
  pid_start  TEXT NOT NULL,
  build      TEXT NOT NULL,
  beat       TEXT NOT NULL,
  started_at TEXT NOT NULL
);
-- The acceptances after landing, queued by the landing and run one at a time by one runner (BR-2544, BR-2667, D-173).
CREATE TABLE IF NOT EXISTS acceptances (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,  -- queue order
  landed      INTEGER NOT NULL,         -- the land.ok event
  entry       INTEGER NOT NULL,         -- the landing's queue entry, as after_land batches are found by (BR-2166)
  change      TEXT,
  base        TEXT NOT NULL,            -- main before the landing: its config decides the command (BR-2074)
  head        TEXT NOT NULL,            -- the landed commit accepted
  items       TEXT NOT NULL,            -- JSON {"rules": [ids], "quality": [ids]}
  log         TEXT NOT NULL,
  state       TEXT NOT NULL CHECK (state IN ('queued', 'running', 'done', 'failed', 'skipped')),
  queued_at   TEXT NOT NULL,
  finished_at TEXT
);
-- The one process running the queued acceptances, by pid and process start (BR-2667, D-11).
CREATE TABLE IF NOT EXISTS accept_runner (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  pid        INTEGER NOT NULL,
  pid_start  TEXT NOT NULL,
  started_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS finding_advice (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  finding  INTEGER NOT NULL,
  session  TEXT NOT NULL,              -- the advising host session (runtime:id), or human:<name> outside one (BR-2479)
  actor    TEXT NOT NULL,
  verdict  TEXT NOT NULL CHECK (verdict IN ('support', 'oppose')),
  how      TEXT NOT NULL CHECK (how IN ('fixed', 'spurious')),
  target   TEXT NOT NULL,              -- the full fixing commit, or the squashed quote
  reason   TEXT NOT NULL,
  at       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS finding_asks (
  question INTEGER PRIMARY KEY,        -- the owner question canon finding ask recorded (BR-2480)
  finding  INTEGER NOT NULL,
  how      TEXT NOT NULL CHECK (how IN ('fixed', 'spurious')),
  target   TEXT NOT NULL
);
-- Design requests a worker hands back to the change's design owner (BR-2499, D-128): they belong to the change, not to a person.
CREATE TABLE IF NOT EXISTS design_requests (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  subject     TEXT NOT NULL,
  asked_by    TEXT NOT NULL,
  request     TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('pending', 'answered')),
  answer      TEXT,
  answered_by TEXT,
  main        TEXT,                    -- the main commit when the answer was recorded
  asked_at    TEXT NOT NULL,
  answered_at TEXT
);
-- A session's goal mode (BR-2518, D-132): the releases it works toward, and what the Stop hook saw when it last held the session.
CREATE TABLE IF NOT EXISTS goals (
  actor       TEXT PRIMARY KEY,
  releases    TEXT NOT NULL,           -- JSON array of release ids
  started_at  TEXT NOT NULL,
  marker      TEXT,                    -- main, the worktree's HEAD and its status when last held (BR-2519)
  stalls      INTEGER NOT NULL DEFAULT 0
);
-- The owner inbox (BR-2692, BR-2693, D-178): each message the owner sent in a main session, kept only here, and where it was pointed.
CREATE TABLE IF NOT EXISTS owner_messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          TEXT NOT NULL,
  session     TEXT NOT NULL,           -- the host's session id, as the hook input names it
  text        TEXT NOT NULL,           -- the message exactly as sent
  target      TEXT,                    -- C-n, D-n, BR-n, #n or none: <reason>; null while unresolved
  resolved_at TEXT,
  resolved_by TEXT
);
-- Landing groups the main session set with canon work batch (BR-2695, D-186): under land_batch_max: agent a leader takes only its own group's members.
-- A change is in one group at a time; group numbers come from ids under the prefix land-group and are never reused.
CREATE TABLE IF NOT EXISTS land_groups (
  change TEXT PRIMARY KEY,           -- C-n
  grp    INTEGER NOT NULL,
  actor  TEXT NOT NULL,              -- who grouped it
  at     TEXT NOT NULL
);
-- The main session's setting for a remote_hosts host (BR-2689, D-187), set with canon machine remote: a fixed number of slots or off.
-- No row means the host is used as remote_hosts declares it; a row whose until has passed counts as no row.
CREATE TABLE IF NOT EXISTS remote_settings (
  host   TEXT PRIMARY KEY,
  slots  INTEGER,                    -- the fixed slots; null when the host is turned off
  until  TEXT,                       -- when the setting ends; null for no end
  actor  TEXT NOT NULL,              -- who set it
  at     TEXT NOT NULL
);
-- A session's dispatch check at its stops (BR-2655, BR-2660, D-170): turned off, and what the check saw when it last held the session.
CREATE TABLE IF NOT EXISTS dispatch_state (
  actor   TEXT PRIMARY KEY,
  off     INTEGER NOT NULL DEFAULT 0,
  marker  TEXT                         -- its own latest event, the worktree's HEAD and its status when last held
);
`;

/** Columns added after the first schema, as `table`, `column definition`. */
const ADDED_COLUMNS: readonly (readonly [string, string])[] = [
  ["claims", "delegation_epoch INTEGER"],
  // When the design owner took the change back (BR-2500): the delegation has ended until it is delegated again.
  ["delegations", "ended TEXT"],
  ["questions", "relayed TEXT"],
  // The process behind a claim (its Claude Code session) and behind a queue entry (the lander), by pid and start time (D-11).
  ["claims", "pid INTEGER"],
  ["claims", "pid_start TEXT"],
  ["queue", "pid INTEGER"],
  ["queue", "pid_start TEXT"],
  // The worktree each event was run from: with session-level actors, it is what tells a session's agents apart (BR-2131, D-18).
  ["events", "worktree TEXT"],
  // Batched landings (D-26): the leader entry testing this one, the HEAD this entry had when it joined, and
  // whether it must land on its own after a failed batch (BR-2172, BR-2173).
  ["queue", "batch INTEGER"],
  ["queue", "head TEXT"],
  ["queue", "solo INTEGER"],
  // Until when an entry refused for a conflict keeps its place for its own next landing (BR-2177, D-29).
  ["queue", "keep_until TEXT"],
  // Whether a relayed answer matched the session's latest record from Claude Code's question tool (BR-2276, D-45).
  ["questions", "witness TEXT"],
  // Whether the question was asked as multi-select, so a relayed answer may name several of its options (BR-2021, issue #130).
  ["questions", "multi INTEGER NOT NULL DEFAULT 0"],
  // Whether the entry runs a floor scope's command instead of the floor, so it goes ahead of full-floor landings (BR-2399, D-82).
  ["queue", "scoped INTEGER"],
  // The owner-verdict question two opposed findings await, written by canon finding reconcile (BR-2461, D-103).
  ["review_findings", "question INTEGER"],
  // The canon build that wrote the event: the released commit, or "dev" from source (BR-2475, D-116).
  ["events", "canon TEXT"],
  // The main commit whose review settings and review command a rerun uses; null runs the landing's own base (BR-2449, #215).
  ["landed_reviews", "reviewer TEXT"],
  // Who may settle a finding: A the session, B with an advisor's support, C the owner; null until triaged (BR-2477, D-118).
  ["review_findings", "tier TEXT"],
  ["review_findings", "tier_reason TEXT"],
  // The versions on main of the finding's documents that advice or an owner question judged, `doc=blob` lines (#226).
  ["finding_advice", "docs_at TEXT"],
  ["finding_asks", "docs_at TEXT"],
  // Who queued the landing and the delegation epoch its claim had then, read once at enqueue (BR-2501, D-128).
  ["queue", "actor TEXT"],
  ["queue", "epoch INTEGER"],
  // Why a session stopped, one of HANDOFF_REASONS, and what an `owner` reason waits on (BR-2025, D-151); null on a handoff written before.
  ["handoffs", "reason TEXT"],
  ["handoffs", "on_ref TEXT"],
  // The test files the background floor's last failure named, a JSON array, and why it is empty: `no-report` or `before-tests` (BR-2599, D-155).
  ["red_main", "files TEXT"],
  ["red_main", "files_unknown TEXT"],
  // Which background runs are failing, a JSON array of `floor` and `full-run`, null on a record the floor wrote before; and the landing the
  // project's full run found by bisection (BR-2713, D-201).
  ["red_main", "sources TEXT"],
  ["red_main", "culprit TEXT"],
  // Why a question was taken back unanswered, superseded or no longer needed; null while it stands (BR-2628, #299).
  ["questions", "withdrawn TEXT"],
  // Why a delegation is light: its worker runs no tests or builds, so the machine's load does not stop delegating it; null for a heavy one (BR-2632, D-161).
  ["delegations", "light TEXT"],
  // A provisional answer the main session or a person gave while the owner has not answered, who gave it, why and when (BR-2636, D-163).
  ["questions", "provisional TEXT"],
  ["questions", "provisional_by TEXT"],
  ["questions", "provisional_reason TEXT"],
  ["questions", "provisional_at TEXT"],
  // The agenda keys a session let go at its last stop without progress, a JSON array; the dispatch check holds again only for a key not in it (BR-2655).
  ["dispatch_state", "left TEXT"],
  // The lanes a landing occupies, a JSON array of lane names, null when main had no lanes when it queued (BR-2673, BR-2674, D-174).
  ["queue", "lanes TEXT"],
  // When the landing reached the gate that moves main one at a time; null while it is not there (BR-2676, D-174).
  ["queue", "gate_at TEXT"],
  // The run directory of a waiting landing parked with the landing dispatcher, null while its own process holds it (D-197, BR-2707).
  ["queue", "parked TEXT"],
  // The line branch a landing moves (BR-2718, D-207); null for main. Entries of different targets never wait for each other.
  ["queue", "target TEXT"],
  // A P0 entry asked the landing holding this entry's turn to step back ('requested'), or the landing said no for this turn
  // ('declined'); null otherwise, and cleared when an entry takes its turn (BR-2724, D-209).
  ["queue", "preempt TEXT"],
];

/**
 * Brings an older DB up to the current schema (BR-2078). SQLite has no ADD COLUMN IF NOT EXISTS, and checking
 * first races with another session opening the same DB, so every ALTER is attempted and "duplicate column"
 * (someone else added it first) is the expected answer, not an error.
 */
export function addColumns(db: Database): void {
  for (const [table, column] of ADDED_COLUMNS) {
    try {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`);
    } catch (e) {
      if (!/duplicate column name/i.test((e as Error).message)) throw e;
    }
  }
}

/**
 * Lets `review_findings.closed_how` hold `fixed` (BR-2453, D-99) in a DB created before it could. SQLite cannot change a
 * CHECK in place, so the table is rebuilt once, in one immediate transaction that looks again inside it: two sessions
 * opening the same old DB rebuild it once. Older canon builds keep working on the rebuilt table: it only accepts more.
 */
export function widenFindingsCheck(db: Database): void {
  const old = (): boolean => {
    const row = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'review_findings'").get();
    return row !== null && !row.sql.includes("'fixed'");
  };
  if (!old()) return;
  db.transaction(() => {
    if (!old()) return;
    db.exec(`ALTER TABLE review_findings RENAME TO review_findings_old;
DROP INDEX IF EXISTS review_findings_open;
${FINDINGS_TABLE}
INSERT INTO review_findings SELECT id, identity, criterion, ids, docs, text, change, event, sha, opened_at, closed_at, closed_how, closed_event FROM review_findings_old;
DROP TABLE review_findings_old;`);
  }).immediate();
}

/** Recover the reviewed files from the original review event in databases predating #271. */
function restoreDuplicateReviewDocs(db: Database): void {
  const version = () => db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
  if (version() >= 1) return;
  db.transaction(() => {
    if (version() >= 1) return;
    const rows = db.query<{ id: number; docs: string; reviewed: string }, []>(
      `SELECT f.id, f.docs, json_extract(e.detail, '$.reviewed') AS reviewed
       FROM review_findings f JOIN events e ON e.id = f.event
       WHERE f.criterion = 'duplication' AND json_extract(e.detail, '$.review') = 'duplicate'
       AND json_type(e.detail, '$.reviewed') = 'array'`,
    ).all();
    const update = db.query("UPDATE review_findings SET docs = ? WHERE id = ?");
    for (const row of rows) {
      const reviewed = (JSON.parse(row.reviewed) as unknown[]).filter((v): v is string => typeof v === "string");
      const docs = [...new Set([...(JSON.parse(row.docs) as string[]), ...reviewed])].sort();
      update.run(JSON.stringify(docs), row.id);
    }
    db.exec("PRAGMA user_version = 1");
  }).immediate();
}

/**
 * Switches the DB to WAL. SQLite answers "database is locked" at once, without calling the busy handler, when
 * another connection is switching the same fresh file at the same moment, so the switch is retried until the
 * busy timeout is spent; any other error, or a lock that outlasts it, still fails the open.
 */
// reason: BR-2132 — concurrent first `canon work start`s failed to open the DB on this switch (2 of 10 runs of 8).
function enableWal(db: Database): void {
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      db.exec("PRAGMA journal_mode = WAL;");
      return;
    } catch (e) {
      if (!/database is locked/i.test((e as Error).message) || Date.now() > deadline) throw e;
      Bun.sleepSync(5 + Math.random() * 20);
    }
  }
}

/**
 * Whether `e` says the state directory cannot be written: a sandbox (Codex's read-only or workspace-write) or file
 * permissions refuse SQLite's writes (D-181). Such a failure is the environment, not a bug in canon (BR-2022).
 */
export function isUnwritable(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  if (code === "SQLITE_READONLY" || code === "SQLITE_CANTOPEN" || code === "SQLITE_PERM") return true;
  return e instanceof Error && e.name === "SQLiteError" && /readonly database|unable to open database file/i.test(e.message);
}

/** A file-system refusal, as creating the state directory meets in a sandbox. */
const fsRefused = (e: unknown): boolean => ["EPERM", "EACCES", "EROFS"].includes(String((e as { code?: unknown } | null)?.code));

/** What to say when the state directory `dir` cannot be written: which directory to make writable, and how in Codex (D-181, BR-2479). */
export function unwritableHint(dir: string): string {
  return `canon cannot write its state directory ${dir}, so nothing was recorded; a sandbox or file permissions forbid it: make that directory writable (in Codex: codex exec -s workspace-write --add-dir ${dir}, or -c 'sandbox_workspace_write.writable_roots=["${dir}"]')`;
}

export class CoordDb {
  /** `worktree`: the toplevel of the worktree the command runs in, recorded on every event (BR-2131). */
  private constructor(
    readonly db: Database,
    private readonly worktree: string | null,
  ) {}

  static open(path: string, worktree?: string): Result<CoordDb> {
    try {
      mkdirSync(dirname(path), { recursive: true });
      const db = new Database(path, { create: true, strict: true });
      db.exec("PRAGMA busy_timeout = 5000;");
      enableWal(db);
      db.exec(SCHEMA);
      // reason: widenFindingsCheck rebuilds review_findings with FINDINGS_TABLE's columns only, so added columns must come after it (BR-2461)
      widenFindingsCheck(db);
      addColumns(db);
      restoreDuplicateReviewDocs(db);
      return ok(new CoordDb(db, worktree ?? null));
    } catch (e) {
      // reason: a sandboxed session (Codex) cannot open the database for writing; say which directory to make writable (D-181)
      if (isUnwritable(e) || fsRefused(e)) return err("io", `cannot open coordination DB at ${path}: ${(e as Error).message}; ${unwritableHint(dirname(path))}`);
      return err("io", `cannot open coordination DB at ${path}: ${(e as Error).message}`);
    }
  }

  /** `<git common dir>/canon/state.db` for the repository containing `cwd`. */
  static pathFor(cwd: string): Result<string> {
    let common = locateFromFiles(cwd, "git-common-dir");
    if (common === undefined) {
      const r = spawnGit(["rev-parse", "--git-common-dir"], { cwd, stdout: "pipe", stderr: "pipe" });
      if (r.exitCode !== 0) return err("io", `not inside a git repository: ${r.stderr.toString().trim()}`);
      common = r.stdout.toString().trim();
    }
    return ok(join(isAbsolute(common) ? common : join(cwd, common), "canon", "state.db"));
  }

  /**
   * Allocates the next id for a prefix. `floor` is the highest number already used in the files,
   * so an id is never reused even when the DB is new or was reset (ids are permanent, P1).
   */
  allocate(prefix: string, floor: number, actor: string): string {
    const tx = this.db.transaction(() => {
      const row = this.db.query<{ next: number }, [string]>("SELECT next FROM ids WHERE prefix = ?").get(prefix);
      const n = Math.max(row?.next ?? 1, floor + 1);
      this.db.query("INSERT INTO ids(prefix, next) VALUES (?, ?) ON CONFLICT(prefix) DO UPDATE SET next = excluded.next").run(prefix, n + 1);
      const id = `${prefix}-${n}`;
      this.event(actor, "id.allocate", id, {});
      return id;
    });
    return tx.immediate();
  }

  /** Writes one event; returns its id. */
  event(actor: string, kind: string, subject: string | null, detail: Record<string, unknown>): number {
    return Number(
      this.db
        .query("INSERT INTO events(ts, actor, kind, subject, detail, worktree, canon) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(new Date().toISOString(), actor, kind, subject, JSON.stringify(detail), this.worktree, canonBuild()).lastInsertRowid,
    );
  }

  /**
   * Writes one event as recorded from `worktree`: the landing dispatcher records an entry's events under the worktree it
   * waits for, not under the checkout it runs in, so the readers that find a landing by its worktree find them (D-197).
   */
  eventAt(worktree: string, actor: string, kind: string, subject: string | null, detail: Record<string, unknown>): number {
    return Number(
      this.db
        .query("INSERT INTO events(ts, actor, kind, subject, detail, worktree, canon) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(new Date().toISOString(), actor, kind, subject, JSON.stringify(detail), worktree, canonBuild()).lastInsertRowid,
    );
  }

  /** Writes the event unless an identical one is already recorded under a unique index on events; true when it wrote (BR-2360). */
  eventOnce(actor: string, kind: string, subject: string | null, detail: Record<string, unknown>): boolean {
    // reason: a read first, so a lapse already recorded takes no write lock each time a command judges it again (BR-2360).
    const seen = this.db
      .query("SELECT 1 FROM events WHERE subject IS ? AND kind = ? AND json_extract(detail, '$.version') IS ? AND kind IN ('claim.expired', 'claim.holder-gone') LIMIT 1")
      .get(subject, kind, (detail["version"] as number | undefined) ?? null);
    if (seen) return false;
    return (
      this.db
        .query("INSERT OR IGNORE INTO events(ts, actor, kind, subject, detail, worktree, canon) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(new Date().toISOString(), actor, kind, subject, JSON.stringify(detail), this.worktree, canonBuild()).changes > 0
    );
  }

  close(): void {
    this.db.close();
  }
}
