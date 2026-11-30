import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { git } from "../../kernel/git.ts";
import { err, ok, type Result } from "../../kernel/result.ts";
import type { CoordDb } from "../../work/db.ts";
import type { Say, Workspace } from "../../work/workspace.ts";
import type { Change, Corpus, Quality, Rule } from "../documents/model.ts";
import { isGone, selfProcess, type Proc } from "../../work/claims/liveness.ts";
import { logFile } from "../../work/hooks/hooks.ts";
import { canonCommand } from "../../work/watch/watch.ts";
import { reviewTree } from "../../work/land/checks/review-tree.ts";
import type { Running } from "../../work/land/outcome.ts";
import { corpusOf } from "../../work/session/session.ts";
import { coveredPaths, recordVerdict, standings, touches } from "../quality/verdicts.ts";
import { acceptSettingsOn } from "./config-keys.ts";
import { changedInForce, type Criticality } from "./criticality.ts";
import { behaviourHash } from "../documents/behaviour.ts";

/**
 * The acceptance after landing (BR-2544, BR-2667, BR-2668, D-173): a landing that is critical, sampled or touches a due
 * agent-judged quality standard queues one acceptance; one runner per clone runs them in queue order, one at a time, with
 * the project's `accept_command` (canon calls no model itself) in a temporary worktree at the landed commit.
 */

/** The environment variable that, set to 0, queues acceptances without starting the runner (tests start it themselves). */
export const NO_RUNNER_ENV = "CANON_ACCEPT_RUNNER";

/** The actor the runner records as: not the session that wrote the change, so its verdicts are not self-judged (BR-2668, BR-2588). */
export const ACCEPT_ACTOR = "agent:accept";

export type AcceptState = "queued" | "running" | "done" | "failed" | "skipped";

export interface Items {
  readonly rules: readonly string[];
  readonly quality: readonly string[];
}

export interface AcceptJob {
  readonly id: number;
  readonly landed: number;
  readonly entry: number;
  readonly change: string | null;
  readonly base: string;
  readonly head: string;
  readonly items: Items;
  readonly log: string;
  readonly state: AcceptState;
}

const COLS = "id, landed, entry, change, base, head, items, log, state";
type Row = Omit<AcceptJob, "items"> & { items: string };
const job = (r: Row): AcceptJob => ({ ...r, items: JSON.parse(r.items) as Items });

/** BR-2544: a normal landing is sampled when its commit's first 8 hex digits over 16^8 are below `accept_sample`. */
export function sampled(head: string, sample: number): boolean {
  return Number.parseInt(head.slice(0, 8), 16) / 16 ** 8 < sample;
}

const lines = (text: string): string[] => text.split("\n").filter((l) => l !== "");

/** BR-2668: the agent-judged standards in force, stale or never judged, whose covered paths `files` touch. */
function dueStandards(ws: Workspace, corpus: Corpus, files: readonly string[]): Result<Quality[]> {
  const all = standings(ws, corpus);
  if (!all.ok) return all;
  return ok(all.value.filter((s) => s.q.judge === "agent" && (s.state === "stale" || s.state === "unproven") && files.some((f) => touches(coveredPaths(corpus, s.q.covers), f))).map((s) => s.q));
}

/**
 * After a landing moved main (BR-2544, BR-2668): queues its acceptance and starts the runner, or says why it gets none. No
 * criticality (a landing recovered after an interruption, or one whose facts could not be read) queues nothing.
 */
export function queueAcceptance(ws: Workspace, say: Say, l: { entry: number; subject: string | null; base: string; head: string; landed: number; criticality: Criticality | undefined }): AcceptJob | undefined {
  if (!l.criticality) return undefined;
  const settings = acceptSettingsOn(ws.primary, l.base);
  if (!settings.ok) {
    say(`acceptance: canon/config.yaml on main before the landing cannot be read, so this landing gets no acceptance after landing: ${settings.error.message}`);
    return undefined;
  }
  const picked = l.criticality.level === "critical" || sampled(l.head, settings.value.sample);
  // reason: most landings are neither picked nor near a quality standard; reading the whole corpus for them would slow every landing
  const standardsAt = git(ws.primary, "ls-tree", "--name-only", `${l.head}:canon/quality`);
  if (!picked && !(standardsAt.ok && /^Q-\d+/m.test(standardsAt.value))) return undefined;
  const diff =git(ws.primary, "-c", "core.quotePath=false", "diff", "--name-only", "--no-renames", l.base, l.head);
  const corpus = corpusOf(ws, l.head);
  if (!diff.ok || !corpus.ok) {
    say(`acceptance: what the landing changed cannot be read, so it gets no acceptance after landing: ${!diff.ok ? diff.error.message : !corpus.ok ? corpus.error.message : ""}`);
    return undefined;
  }
  const files = lines(diff.value);
  let rules: string[] = [];
  if (picked) {
    const change = l.subject ? corpus.value.docs.find((d): d is Change => d.kind === "change" && d.id === l.subject) : undefined;
    const executed = new Set([...(change?.rules ?? []), ...changedInForce(ws, l.base, l.head, files).hashChanged]);
    const active = new Set(corpus.value.docs.filter((d): d is Rule => d.kind === "rule" && d.status === "active").map((r) => r.id));
    rules = [...executed].filter((id) => active.has(id)).sort();
  }
  const due = dueStandards(ws, corpus.value, files);
  // reason: a state that cannot be read is said, never taken as nothing due (BR-2591)
  if (!due.ok) say(`acceptance: the quality standards' verdicts could not be read, so none is judged after this landing: ${due.error.message}`);
  const quality = due.ok ? due.value.map((q) => q.id) : [];
  if (rules.length === 0 && quality.length === 0) {
    if (picked) say(`acceptance: this ${l.criticality.level} landing executes no active rule, so there is nothing to accept after it (BR-2544)`);
    return undefined;
  }
  if (settings.value.command === undefined) {
    say(`acceptance: none after this landing of ${[...rules, ...quality].join(", ")}: canon/config.yaml on main sets no accept_command; set one, a command that reads the acceptance prompt on stdin and prints {"results":[{"id":"<id>","result":"pass"|"fail","saw":"<what it did and saw>"}]} (BR-2544)`);
    return undefined;
  }
  const items: Items = { rules, quality };
  const log = logFile(ws.db, `accept-${l.entry}-${l.landed}.log`);
  // reason: one acceptance per land.ok, also when two processes queue it at once (BR-2667)
  const id = ws.db.db
    .transaction(() => {
      if (ws.db.db.query("SELECT 1 FROM acceptances WHERE landed = ?").get(l.landed)) return undefined;
      return Number(ws.db.db.query("INSERT INTO acceptances(landed, entry, change, base, head, items, log, state, queued_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?)").run(l.landed, l.entry, l.subject, l.base, l.head, JSON.stringify(items), log, new Date().toISOString()).lastInsertRowid);
    })
    .immediate();
  if (id === undefined) return undefined;
  say(`acceptance: ${[...rules, ...quality].join(", ")} are accepted after the landing, in the background (log: ${log})${l.subject ? `; canon work after-land --wait ${l.subject} reports it` : ""}`);
  ensureAcceptRunner(ws, say);
  return { id, landed: l.landed, entry: l.entry, change: l.subject, base: l.base, head: l.head, items, log, state: "queued" };
}

/** BR-2667: `canon work accept-landed --again <C-n>` queues the acceptance after the change's latest one again when it failed to run. */
export function requeueAcceptance(ws: Workspace, say: Say, change: string): Result<AcceptJob> {
  const retry = ws.db.db.transaction((): Result<AcceptJob> => {
    const last = ws.db.db.query<Row, [string]>(`SELECT ${COLS} FROM acceptances WHERE change = ? ORDER BY id DESC LIMIT 1`).get(change);
    if (!last) return err("not_found", `${change} has no landing with an acceptance after it`);
    if (last.state !== "failed") return err("conflict", `the acceptance after ${change}'s latest landing is ${last.state === "done" ? "done" : last.state === "skipped" ? "skipped (the landing was reverted)" : `${last.state} already`} (log: ${last.log}); only one that could not run is queued again`);
    const n = ws.db.db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM acceptances WHERE landed = ?").get(last.landed)!.n;
    const log = logFile(ws.db, `accept-${last.entry}-${last.landed}-again-${n}.log`);
    const id = Number(ws.db.db.query("INSERT INTO acceptances(landed, entry, change, base, head, items, log, state, queued_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?)").run(last.landed, last.entry, last.change, last.base, last.head, last.items, log, new Date().toISOString()).lastInsertRowid);
    return ok({ ...job(last), id, log, state: "queued" });
  }).immediate();
  if (!retry.ok) return retry;
  const { head, log } = retry.value;
  say(`acceptance: the acceptance after ${change}'s landing of ${head.slice(0, 9)} is queued again (log: ${log}); canon work after-land --wait ${change} reports it`);
  ensureAcceptRunner(ws, say);
  return retry;
}

interface RunnerRow {
  readonly pid: number;
  readonly pid_start: string;
}

function liveRunner(db: CoordDb): boolean {
  const row = db.db.query<RunnerRow, []>("SELECT pid, pid_start FROM accept_runner WHERE id = 1").get();
  return row !== null && isGone({ pid: row.pid, start: row.pid_start }) !== true;
}

const waiting = (db: CoordDb): boolean => db.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM acceptances WHERE state IN ('queued', 'running')").get()!.n > 0;

/** Starts `canon work accept-landed` in the background when an acceptance waits and no runner is alive (BR-2667); never waits for it. */
export function ensureAcceptRunner(ws: Workspace, say: Say): void {
  if (process.env[NO_RUNNER_ENV] === "0") return;
  if (!waiting(ws.db) || liveRunner(ws.db)) return;
  const log = logFile(ws.db, "accept-runner.log");
  mkdirSync(dirname(log), { recursive: true });
  const fd = openSync(log, "a");
  // reason: the runner records as agent:accept, so CANON_SUBAGENT from the lander would name a second actor (BR-2495, BR-2668)
  const { CANON_SUBAGENT: _worker, ...env } = process.env as Record<string, string>;
  try {
    // reason: its own process group, so a signal to the landing or the session that started it does not stop it (BR-2667)
    const p = Bun.spawn([...canonCommand(), "work", "accept-landed"], { cwd: ws.primary, stdout: fd, stderr: fd, stdin: "ignore", detached: true, env: { ...env, CANON_ACTOR: ACCEPT_ACTOR } });
    p.unref();
  } catch (e) {
    throw new Error(`cannot start \`canon work accept-landed\` in the background: ${(e as Error).message}`);
  } finally {
    closeSync(fd);
  }
  say(`acceptance: started the background runner (log: ${log})`);
}

/** Becomes the one runner, taking over from one whose process is gone; a job it left `running` is queued again (BR-2667). */
function claimRunner(db: CoordDb, self: Proc): boolean {
  return db.db
    .transaction(() => {
      const row = db.db.query<RunnerRow, []>("SELECT pid, pid_start FROM accept_runner WHERE id = 1").get();
      if (row && !(row.pid === self.pid && row.pid_start === self.start) && isGone({ pid: row.pid, start: row.pid_start }) !== true) return false;
      db.db.query("INSERT OR REPLACE INTO accept_runner(id, pid, pid_start, started_at) VALUES (1, ?, ?, ?)").run(self.pid, self.start, new Date().toISOString());
      db.db.query("UPDATE acceptances SET state = 'queued' WHERE state = 'running'").run();
      return true;
    })
    .immediate();
}

/** The next queued acceptance, marked running; with none, the runner's place is given up in the same transaction (BR-2667). */
function nextOrRelease(db: CoordDb, self: Proc): AcceptJob | undefined {
  return db.db
    .transaction((): AcceptJob | undefined => {
      const row = db.db.query<Row, []>(`SELECT ${COLS} FROM acceptances WHERE state = 'queued' ORDER BY id LIMIT 1`).get();
      if (!row) {
        db.db.query("DELETE FROM accept_runner WHERE id = 1 AND pid = ? AND pid_start = ?").run(self.pid, self.start);
        return undefined;
      }
      db.db.query("UPDATE acceptances SET state = 'running' WHERE id = ?").run(row.id);
      return job({ ...row, state: "running" });
    })
    .immediate();
}

function finish(db: CoordDb, id: number, state: "done" | "failed" | "skipped"): void {
  db.db.query("UPDATE acceptances SET state = ?, finished_at = ? WHERE id = ?").run(state, new Date().toISOString(), id);
}

/** The prompt `accept_command` reads on stdin (BR-2544, BR-2668). */
export function acceptPrompt(j: AcceptJob, rules: readonly Rule[], quality: readonly Quality[]): string {
  const out = [
    "# Acceptance after landing",
    "",
    `You are an independent acceptance agent, not the session that wrote this change. The working directory is a checkout of commit ${j.head}${j.change ? `, which landed change ${j.change}` : ""}.`,
    "For each rule below, drive the product from its real entry point (the command line as a user types it, or the web page), following the rule's examples, and judge whether the product does what the rule says. For each quality standard, judge its threshold (门槛) the same way.",
    "Do not edit any file in this checkout.",
    "",
    'Answer with JSON only, one entry per id listed below, in this format: {"results":[{"id":"<id>","result":"pass"|"fail","saw":"<what you did and what you saw>"}]}',
    '"pass" means the product did what the rule or threshold says in every example you tried; "fail" means it did not in at least one. "saw" is your evidence and must not be empty.',
    "",
  ];
  for (const r of rules) out.push(`## ${r.id} ${r.title}`, "", r.body.trim(), "");
  for (const q of quality) out.push(`## ${q.id} ${q.title} (quality standard, aspect ${q.aspect})`, "", q.body.trim(), "");
  return out.join("\n");
}

export interface Answer {
  readonly id: string;
  readonly result: "pass" | "fail";
  readonly saw: string;
}

/** BR-2544: the answer for every id, or why the output is not one (no JSON, an id without pass or fail, an empty `saw`). */
export function readAnswer(out: string, ids: readonly string[]): Result<Answer[]> {
  const match = out.match(/\{[\s\S]*\}/);
  if (!match) return err("invalid", `accept_command printed no JSON: ${out.trim().slice(0, 300) || "no output"}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[0]);
  } catch (e) {
    return err("invalid", `accept_command's JSON does not parse: ${(e as Error).message}`);
  }
  const results = parsed !== null && typeof parsed === "object" ? (parsed as { results?: unknown }).results : undefined;
  if (!Array.isArray(results)) return err("invalid", 'accept_command\'s JSON has no "results" list');
  const answers: Answer[] = [];
  const missing: string[] = [];
  for (const id of ids) {
    const a = results.find((x): x is Record<string, unknown> => x !== null && typeof x === "object" && (x as { id?: unknown }).id === id);
    const result = a?.["result"];
    const saw = typeof a?.["saw"] === "string" ? (a["saw"] as string).trim() : "";
    if ((result !== "pass" && result !== "fail") || saw === "") missing.push(id);
    else answers.push({ id, result, saw });
  }
  if (missing.length > 0) return err("invalid", `accept_command gave no answer (result pass or fail with a non-empty saw) for ${missing.join(", ")}`);
  return ok(answers);
}

/** Runs `command` with `prompt` on stdin in its own process group, stopped with its children after `timeoutMs` (BR-2544). */
async function runCommand(command: string, cwd: string, prompt: string, env: Record<string, string>, timeoutMs: number): Promise<Result<string>> {
  const proc = Bun.spawn(["sh", "-c", command], { cwd, stdin: new Blob([prompt]), stdout: "pipe", stderr: "pipe", detached: true, env: { ...(process.env as Record<string, string>), ...env } });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      // reason: the group is already gone; nothing is left to stop
    }
  }, timeoutMs);
  let out: string, errText: string, code: number;
  try {
    [out, errText, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  } finally {
    clearTimeout(timer);
  }
  if (timedOut) return err("io", `accept_command did not finish within ${timeoutMs / 60_000} minute(s) (accept_timeout_minutes) and was stopped with its children`);
  if (code !== 0) return err("io", `accept_command exited ${code}: ${(errText.trim() || out.trim()).slice(-500) || "no output"}`);
  return ok(out);
}

const reverted = (db: CoordDb, head: string): boolean => db.db.query<{ detail: string }, []>("SELECT detail FROM events WHERE kind = 'land.revert'").all().some((e) => (JSON.parse(e.detail) as { landing?: unknown }).landing === head);

/** Runs one acceptance; its lines go to its log. */
async function runOne(ws: Workspace, j: AcceptJob, line: (text: string) => void): Promise<void> {
  if (reverted(ws.db, j.head)) {
    ws.db.event(ws.actor, "accept.skip", j.change, { landed: j.landed, commit: j.head, reason: "reverted" });
    line("acceptance: skipped, the landing was reverted");
    finish(ws.db, j.id, "skipped");
    return;
  }
  const failed = (reason: string) => {
    ws.db.event(ws.actor, "accept.fail", j.change, { landed: j.landed, commit: j.head, reason: reason.slice(0, 2000) });
    line(`${COULD_NOT}${reason}`);
    finish(ws.db, j.id, "failed");
  };
  const settings = acceptSettingsOn(ws.primary, j.base);
  if (!settings.ok) return failed(settings.error.message);
  if (settings.value.command === undefined) return failed(`canon/config.yaml at ${j.base.slice(0, 9)} sets no accept_command`);
  const corpus = corpusOf(ws, j.head);
  if (!corpus.ok) return failed(corpus.error.message);
  const rules = corpus.value.docs.filter((d): d is Rule => d.kind === "rule" && j.items.rules.includes(d.id));
  const quality = corpus.value.docs.filter((d): d is Quality => d.kind === "quality" && j.items.quality.includes(d.id));
  const found = new Set([...rules, ...quality].map((d) => d.id));
  const gone = [...j.items.rules, ...j.items.quality].filter((id) => !found.has(id));
  if (gone.length > 0) return failed(`${gone.join(", ")} not found at ${j.head.slice(0, 9)}`);
  const running: Running = {};
  const tree = reviewTree(ws, running, j.head);
  const dir = tree.get();
  if (!dir.ok) return failed(dir.error.message);
  try {
    const out = await runCommand(settings.value.command, dir.value, acceptPrompt(j, rules, quality), { CANON_ACCEPT_CHANGE: j.change ?? "", CANON_ACCEPT_COMMIT: j.head }, settings.value.timeoutMs);
    if (!out.ok) return failed(out.error.message);
    const answers = readAnswer(out.value, [...j.items.rules, ...j.items.quality]);
    if (!answers.ok) return failed(answers.error.message);
    const ruleAnswers = answers.value.filter((a) => j.items.rules.includes(a.id));
    ws.db.event(ws.actor, "accept.landed", j.change, { landed: j.landed, commit: j.head, results: ruleAnswers });
    for (const a of answers.value) line(`${a.id}: ${a.result} — ${a.saw.replace(/\s+/g, " ").slice(0, 500)}`);
    for (const a of answers.value.filter((x) => j.items.quality.includes(x.id))) {
      // reason: the standard's verdict is the acceptance agent's, recorded as any verdict is (BR-2668, BR-2586)
      const v = recordVerdict(ws, corpus.value, { id: a.id, result: a.result, evidence: j.log, commit: j.head, by: "agent" });
      line(v.ok ? `acceptance: ${v.value.line}` : `acceptance: the verdict on ${a.id} was not recorded: ${v.error.message}`);
    }
    line("acceptance: done");
    finish(ws.db, j.id, "done");
  } finally {
    const removed = tree.release();
    if (!removed.ok) line(`acceptance: ${removed.error.message}`);
  }
}

/** `canon work accept-landed` (BR-2667): unless another runner is alive, runs the queued acceptances one at a time until none is left. */
export async function runAcceptances(ws: Workspace, say: Say): Promise<Result<number>> {
  const self = selfProcess();
  if (!self) return err("io", "cannot read this process's start time from ps, so this runner cannot record itself");
  if (!claimRunner(ws.db, self)) {
    say("acceptance: another runner is running the queued acceptances");
    return ok(0);
  }
  let n = 0;
  for (;;) {
    const j = nextOrRelease(ws.db, self);
    if (!j) return ok(n);
    mkdirSync(dirname(j.log), { recursive: true });
    const line = (text: string) => {
      appendFileSync(j.log, `${text}\n`);
      say(text);
    };
    line(`acceptance of ${j.change ?? j.head.slice(0, 9)}: landed ${j.head.slice(0, 9)}; ${[...j.items.rules, ...j.items.quality].join(", ")}`);
    try {
      await runOne(ws, j, line);
    } catch (e) {
      ws.db.event(ws.actor, "accept.fail", j.change, { landed: j.landed, commit: j.head, reason: (e as Error).message.slice(0, 2000) });
      line(`${COULD_NOT}${(e as Error).message}`);
      finish(ws.db, j.id, "failed");
    }
    n++;
  }
}

/** The acceptance `canon work after-land` reports (BR-2667): of queue entry `entry`, else the latest of `change` (or of all), with its log's lines. */
export function landedAcceptance(db: CoordDb, by: { entry?: number; change?: string }): (AcceptJob & { readonly lines: readonly string[] }) | undefined {
  const row =
    by.entry !== undefined
      ? db.db.query<Row, [number]>(`SELECT ${COLS} FROM acceptances WHERE entry = ? ORDER BY id DESC LIMIT 1`).get(by.entry)
      : db.db.query<Row, [string | null]>(`SELECT ${COLS} FROM acceptances WHERE (?1 IS NULL OR change = ?1) ORDER BY entry DESC, id DESC LIMIT 1`).get(by.change ?? null);
  if (!row) return undefined;
  const text = existsSync(row.log) ? readFileSync(row.log, "utf8") : "";
  return { ...job(row), lines: lines(text) };
}

const COULD_NOT = "acceptance: could not run: ";

/** BR-2667: the acceptance's lines in `canon work after-land`. */
export function renderAcceptance(j: AcceptJob & { readonly lines: readonly string[] }): string[] {
  const of = j.change ? ` of ${j.change}` : "";
  const reason = j.lines.findLast((l) => l.startsWith(COULD_NOT))?.slice(COULD_NOT.length) ?? "the reason is not in its log";
  const state = { queued: "queued, not started yet", running: "running", done: "finished", skipped: "skipped (reverted)", failed: `could not run: ${reason}` }[j.state];
  const out = [`acceptance after the landing${of} (log: ${j.log}): ${state}`];
  if (j.state === "done") out.push(...j.lines.filter((l) => /^[A-Z][A-Z0-9]*-\d+: (pass|fail) — /.test(l) || l.startsWith("acceptance: recorded") || l.startsWith("acceptance: the verdict")).map((l) => `  ${l}`));
  if (j.state === "failed") out.push(`  canon work accept-landed --again ${j.change ?? "<C-n>"}`);
  return out;
}

export interface FailedAcceptance {
  readonly change: string;
  readonly since: string;
  /** Who landed it: the `land.ok` event's actor. */
  readonly lander: string;
  readonly failed: readonly Answer[];
}

/**
 * BR-2544: per change, the rules its latest failing acceptance found failing that are still open: not passed in a later
 * acceptance, not given a pass record of their current text by a change landed after it, and the landing not reverted.
 */
export function failedAcceptances(ws: Workspace, corpus: Corpus): FailedAcceptance[] {
  const rows = ws.db.db.query<{ id: number; ts: string; subject: string | null; detail: string }, []>("SELECT id, ts, subject, detail FROM events WHERE kind = 'accept.landed' ORDER BY id").all();
  if (rows.length === 0) return [];
  const runs = rows.map((r) => ({ ...r, d: JSON.parse(r.detail) as { landed?: number; commit?: string; results?: Answer[] } }));
  const hash = new Map(corpus.docs.filter((d): d is Rule => d.kind === "rule").map((r) => [r.id, behaviourHash(r.body)]));
  const landedAt = new Map<string, number>();
  for (const e of ws.db.db.query<{ id: number; subject: string }, []>("SELECT id, subject FROM events WHERE kind = 'land.ok' AND subject IS NOT NULL ORDER BY id").all()) landedAt.set(e.subject, e.id);
  const done = corpus.docs.filter((d): d is Change => d.kind === "change" && d.status === "done");
  const latest = new Map<string, (typeof runs)[number]>();
  for (const r of runs) if (r.subject && (r.d.results ?? []).some((a) => a.result === "fail")) latest.set(r.subject, r);
  const out: FailedAcceptance[] = [];
  for (const [change, r] of latest) {
    if (typeof r.d.commit === "string" && reverted(ws.db, r.d.commit)) continue;
    const open = (r.d.results ?? []).filter((a) => {
      if (a.result !== "fail") return false;
      if (runs.some((x) => x.id > r.id && (x.d.results ?? []).some((b) => b.id === a.id && b.result === "pass"))) return false;
      const current = hash.get(a.id);
      return !done.some((c) => c.id !== change && current !== undefined && c.passes[a.id]?.hash === current && (landedAt.get(c.id) ?? 0) > r.id);
    });
    if (open.length === 0) continue;
    const lander = ws.db.db.query<{ actor: string }, [number]>("SELECT actor FROM events WHERE id = ?").get(r.d.landed ?? -1)?.actor ?? "unknown";
    out.push({ change, since: r.ts, lander, failed: open });
  }
  return out;
}
