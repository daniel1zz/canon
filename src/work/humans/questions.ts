import { agentSession, sessionActor, type AgentRuntime } from "../../kernel/agent.ts";
import { currentActor, launcherSubagent } from "../workspace.ts";
import { err, ok, type Result } from "../../kernel/result.ts";
import type { CoordDb } from "../db.ts";

/**
 * Live coordination operations (design §2). Each is one transaction on the shared DB, so two sessions
 * racing for the same claim or queue slot see a consistent answer (P4).
 */

const now = () => new Date();
const iso = (d: Date) => d.toISOString();

// ---- questions reserved for a human (P7) ----

export interface Question {
  readonly id: number;
  readonly subject: string | null;
  readonly asked_by: string;
  readonly question: string;
  readonly options: readonly string[];
  /** Asked as multi-select (`--multi`): a relayed answer may name several of the options (BR-2021). */
  readonly multi: boolean;
  readonly answer: string | null;
  readonly answered_by: string | null;
  /** The human's own words when an agent relayed the answer (BR-2021); null for a direct answer. */
  readonly relayed: string | null;
  /** For a relayed answer: how the words compare with the session's question-tool records of this question (BR-2276); null when not checked. */
  readonly witness: Witness | null;
  readonly asked_at: string;
  /** Why it was withdrawn unanswered (BR-2628); null while it stands. */
  readonly withdrawn: string | null;
  /** The provisional answer given while the owner has not answered, with who gave it and why (BR-2636, D-163); null when none. */
  readonly provisional: string | null;
  readonly provisional_by: string | null;
  readonly provisional_reason: string | null;
}

export function ask(db: CoordDb, actor: string, subject: string | null, question: string, options: readonly string[], multi = false): number {
  const r = db.db.query("INSERT INTO questions(subject, asked_by, question, options, multi, asked_at) VALUES (?, ?, ?, ?, ?, ?)").run(subject, actor, question, JSON.stringify(options), multi ? 1 : 0, iso(now()));
  const id = Number(r.lastInsertRowid);
  // reason: canon work watch names the question number in its line, so the event carries it (BR-2528)
  db.event(actor, "human.ask", subject, { question, id });
  return id;
}

/** The SQL condition of a question still waiting for the human: not answered and not withdrawn (BR-2628). */
export const PENDING = "answer IS NULL AND withdrawn IS NULL";

/** Whether question `id` still waits for the human's answer (BR-2628): it exists, unanswered and not withdrawn. */
export function awaiting(db: CoordDb, id: number): boolean {
  return db.db.query<{ n: number }, [number]>(`SELECT COUNT(*) AS n FROM questions WHERE id = ? AND ${PENDING}`).get(id)!.n > 0;
}

/**
 * BR-2628: takes back a question nobody needs answered any more (a later question superseded it, or another one
 * answered it), so it leaves `canon human pending` and the change's waiting-owner. The reason is kept on the question
 * and in a `human.withdraw` event. A worker cannot, as it cannot ask the owner either.
 */
export function withdraw(db: CoordDb, actor: string, id: number, reason: string, supersededBy: number | undefined, worker: boolean): Result<string> {
  const why = reason.trim();
  if (why === "") return err("invalid", "--reason is required: say why the question no longer needs an answer");
  if (worker) return err("refused", `${actor} is a worker: only the main session or a person withdraws a question to the owner (BR-2628)`);
  if (supersededBy === id) return err("invalid", `question #${id} cannot supersede itself`);
  return db.db.transaction((): Result<string> => {
    const q = db.db.query<{ answer: string | null; withdrawn: string | null }, [number]>("SELECT answer, withdrawn FROM questions WHERE id = ?").get(id);
    if (!q) return err("not_found", `no question #${id}`);
    if (q.answer !== null) return err("conflict", `question #${id} is already answered (${JSON.stringify(q.answer)}); an answer is not withdrawn`);
    if (q.withdrawn !== null) return err("conflict", `question #${id} is already withdrawn: ${q.withdrawn}`);
    if (supersededBy !== undefined && !db.db.query("SELECT 1 FROM questions WHERE id = ?").get(supersededBy)) return err("not_found", `--superseded-by #${supersededBy}: no such question`);
    const text = supersededBy !== undefined ? `superseded by #${supersededBy}: ${why}` : why;
    db.db.query("UPDATE questions SET withdrawn = ? WHERE id = ?").run(text, id);
    db.event(actor, "human.withdraw", String(id), { reason: why, ...(supersededBy !== undefined ? { superseded_by: supersededBy } : {}) });
    return ok(text);
  }).immediate();
}

/** An `approve C-n:` question: the owner's own approval of an owner_gate (BR-2616), never answered provisionally (BR-2636). */
const APPROVAL = /approve\s+C-\d+\s*[:：]/i;

/**
 * Gives an unanswered question a provisional answer (BR-2636, D-163): it stays the owner's to answer, but the change it
 * is about no longer waits on it. Not for a worker, an owner approval or a finding's verdict waiting on the owner.
 */
export function provisional(db: CoordDb, actor: string, id: number, text: string, reason: string, worker: boolean): Result<void> {
  const answer = text.trim();
  const why = reason.trim();
  if (answer === "") return err("invalid", "the provisional answer is empty");
  if (why === "") return err("invalid", "--reason is required: say what the provisional answer rests on and who weighed it");
  if (worker) return err("refused", `${actor} is a worker: only the main session or a person gives a provisional answer to the owner's question (BR-2636)`);
  return db.db.transaction((): Result<void> => {
    const q = db.db.query<{ question: string; answer: string | null; withdrawn: string | null; provisional: string | null }, [number]>("SELECT question, answer, withdrawn, provisional FROM questions WHERE id = ?").get(id);
    if (!q) return err("not_found", `no question #${id}`);
    if (q.answer !== null) return err("conflict", `question #${id} is already answered (${JSON.stringify(q.answer)})`);
    if (q.withdrawn !== null) return err("conflict", `question #${id} is withdrawn: ${q.withdrawn}`);
    if (q.provisional !== null) return err("conflict", `question #${id} already has the provisional answer ${JSON.stringify(q.provisional)}; it stands until the owner answers or the question is withdrawn`);
    // reason: an owner_gate approval is a block the owner asked for; deciding it for them would bypass it (BR-2636, D-158)
    if (APPROVAL.test(q.question)) return err("refused", `question #${id} asks the owner to approve an owner_gate (BR-2616): only the owner answers it, never provisionally (BR-2636)`);
    // reason: a tier-C finding's verdict is the owner's (D-118); its question is not decided for them (BR-2636)
    if (db.db.query("SELECT 1 FROM review_findings WHERE question = ? AND closed_at IS NULL").get(id)) return err("refused", `question #${id} asks the owner's verdict on a review finding (BR-2461): only the owner answers it, never provisionally (BR-2636)`);
    db.db.query("UPDATE questions SET provisional = ?, provisional_by = ?, provisional_reason = ?, provisional_at = ? WHERE id = ?").run(answer, actor, why, iso(now()), id);
    db.event(actor, "human.provisional", String(id), { answer, reason: why });
    return ok(undefined);
  }).immediate();
}

/** The questions whose owner answer differed from the provisional one, latest event each (BR-2637). */
export function overturned(db: CoordDb): { id: number; ts: string; provisional: string; answer: string; subject: string | null }[] {
  return db.db
    .query<{ subject: string; ts: string; detail: string }, []>("SELECT subject, ts, detail FROM events WHERE id IN (SELECT MAX(id) FROM events WHERE kind = 'human.provisional.overturned' GROUP BY subject) ORDER BY id")
    .all()
    .map((r) => { const d = JSON.parse(r.detail) as { provisional: string; answer: string; change: string | null }; return { id: Number(r.subject), ts: r.ts, provisional: d.provisional, answer: d.answer, subject: d.change }; });
}

export function questions(db: CoordDb, which: "pending" | "all"): Question[] {
  const rows = db.db
    .query<Omit<Question, "options" | "multi"> & { options: string; multi: number }, []>(`SELECT id, subject, asked_by, question, options, multi, answer, answered_by, relayed, witness, asked_at, withdrawn, provisional, provisional_by, provisional_reason FROM questions ${which === "pending" ? `WHERE ${PENDING}` : ""} ORDER BY id`)
    .all();
  return rows.map((r) => ({ ...r, options: JSON.parse(r.options) as string[], multi: r.multi === 1 }));
}

/**
 * Records the answer to a question reserved for a human (BR-2021, D-6). A `human:` actor answers directly, at a
 * terminal. An agent may record an answer only as a relay of what the human said in its session, with the human's
 * own words: canon cannot tell a relay from an invention (an agent can also fake its identity through the
 * environment), so it does not pretend to prevent one; it records which kind of answer this is, so the record
 * never says "the human answered" when an agent wrote it.
 *
 * Every refusal is decided here and written as a `human.answer.refuse` event with its own reason (BR-2026): the
 * command passes whether stdin is a terminal instead of refusing before this runs (issue #57). `relayed` is
 * undefined only when `--relayed` was not given: an empty `--relayed ""` from a human is still a relay flag, not a
 * direct answer (issue #56).
 *
 * The write is atomic: two answers racing for one question cannot both succeed (BR-2040). A relay is compared with the
 * question tool's records of the relaying session (`ctx`, BR-2276); the comparison never refuses. A question with options
 * takes a relay only when the words name its options and the answer is those same options, or when the words name none
 * of them and the answer is the words exactly (BR-2021).
 */
export function answer(db: CoordDb, id: number, text: string, by: string, relayed: string | undefined, tty: boolean, ctx: WitnessContext): Result<Answered> {
  const quote = relayed?.trim();
  const refuse = (reason: string, code: "invalid" | "not_found" | "conflict" | "refused", message: string): Result<Answered> => {
    db.event(by, "human.answer.refuse", String(id), { reason });
    return err(code, message);
  };
  if (by.startsWith("human:")) {
    if (relayed !== undefined) return refuse("human-relayed", "invalid", "--relayed is for an agent passing on a human's answer; a human answers directly, at a terminal");
    if (!tty) return refuse("no-tty", "invalid", 'answer at a terminal, or as an agent relay the human\'s words with --relayed "<what they said>"');
  } else if (!quote) {
    return refuse("not-human-no-relay", "invalid", `${by} is not a human; an agent records a human's answer only with --relayed "<the human's own words>" (BR-2021)`);
  }
  let conflictReason = "answered";
  const tx = db.db.transaction((): Result<Answered> => {
    const q = db.db.query<{ answer: string | null; relayed: string | null; witness: string | null; question: string; options: string; multi: number; withdrawn: string | null; provisional: string | null; subject: string | null }, [number]>("SELECT answer, relayed, witness, question, options, multi, withdrawn, provisional, subject FROM questions WHERE id = ?").get(id);
    if (!q) return err("not_found", `no question #${id}`);
    // reason: a withdrawn question is not shown to anyone as waiting; an answer to it would back nothing the asker still needs (BR-2628)
    if (q.withdrawn !== null && q.answer === null) return (conflictReason = "withdrawn"), err("conflict", `question #${id} was withdrawn (${q.withdrawn}); ask again with canon human ask if it still needs an answer`);
    // reason: the answer an agent types is its own claim; with options it must be the option the human's words name, or a relayed no could be stored as yes (BR-2021)
    const options = JSON.parse(q.options) as string[];
    // reason: a relay canon could not tie to the question tool's record of this question is not yet the owner's answer;
    // a later relay that matches the latest word-for-word ask may replace it, or a mistyped first ask locks the question (BR-2040, #337)
    const replaceable = q.answer !== null && q.relayed !== null && q.witness !== "match" && quote !== undefined && quote !== "" && !by.startsWith("human:");
    if (q.answer !== null && !replaceable) return err("conflict", `question #${id} is already answered`);
    // reason: an answered question stays exit 5 unless this relay matches the record, before the option check (BR-2040, BR-2021)
    const witness = quote ? witnessFor(db, q.question, quote, ctx) : null;
    if (replaceable && witness !== "match") {
      return err("conflict", `question #${id} is already answered (${JSON.stringify(q.answer)}, relayed ${JSON.stringify(q.relayed)}, not matched to the question tool's record: ${q.witness ?? "not checked"}); only a relay that matches the question tool's record of this question asked word for word replaces it (this one: ${witness}), so ask the owner the question again word for word, then relay their words (BR-2040)`);
    }
    if (quote && !by.startsWith("human:") && (q.answer === null || replaceable) && options.length > 0) {
      const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
      // reason: the question tool joins a multi-select answer's labels with ", ", and a label may hold a comma itself
      // (--option takes \, for one), so the parts are matched against the options, not split blindly (BR-2021, issues #130, #401)
      const named = (t: string) => optionParts(options, t).map((p) => p.option);
      const bad = (hint: string) => err("refused", `question #${id} offers the options ${options.join(" | ")}: ${hint} (answer ${JSON.stringify(text)}, relayed ${JSON.stringify(quote)}); nothing recorded`);
      if (isFreeAnswer(options, quote)) {
        // reason: the human typed their own words instead of an option (the question tool's "Other"); the agent records them as said, never rewritten into an option (BR-2021)
        if (text.trim() !== quote) return bad("the human's words are not one of the options, so the recorded answer must be those words exactly");
      } else if (q.multi === 1) {
        const a = named(text);
        const w = named(quote);
        const sameSet = a.length === w.length && a.every((o) => o !== undefined && w.includes(o)) && new Set(a).size === a.length;
        if (!a.every((o) => o !== undefined) || !w.every((o) => o !== undefined) || !sameSet) {
          return bad("the recorded answer must be one or more of the options, each once, separated by commas, and the human's words must name the same options");
        }
      } else if (!options.some((o) => same(o, quote)) || !same(text, quote)) {
        const several = named(quote).length > 1 && named(quote).every((o) => o !== undefined);
        return bad(several ? "the question was not asked with --multi, so it takes one option only" : "the recorded answer must be the option the human's words name, and the words must be that option");
      }
    }
    const replaces = replaceable ? { answer: q.answer!, relayed: q.relayed!, witness: q.witness } : undefined;
    const guard = replaceable ? "answer IS NOT NULL AND relayed IS NOT NULL AND COALESCE(witness, '') <> 'match'" : "answer IS NULL";
    const r = db.db.query(`UPDATE questions SET answer = ?, answered_by = ?, relayed = ?, witness = ?, answered_at = ? WHERE id = ? AND ${guard}`).run(text, by, quote || null, witness, iso(now()), id);
    if (r.changes === 0) return err("conflict", `question #${id} is already answered`);
    db.event(by, "human.answer", String(id), { answer: text, ...(quote ? { relayed: quote, witness } : {}), ...(replaces ? { replaces } : {}) });
    // reason: work done on a provisional answer the owner did not give must be looked at again (BR-2637, D-163)
    if (q.provisional !== null && q.provisional.trim().toLowerCase() !== text.trim().toLowerCase()) db.event(by, "human.provisional.overturned", String(id), { provisional: q.provisional, answer: text, change: q.subject });
    return ok({ replaced: replaces ?? null });
  });
  const done = tx.immediate();
  if (!done.ok) {
    const { code } = done.error;
    return code === "refused" ? refuse("option-mismatch", "refused", done.error.message) : refuse(code === "not_found" ? "not-found" : conflictReason, code === "not_found" ? "not_found" : "conflict", done.error.message);
  }
  return done;
}

/** What a recorded answer replaced: an earlier relay not matched to the question tool's record (BR-2040), or null. */
export interface Answered {
  readonly replaced: { readonly answer: string; readonly relayed: string; readonly witness: string | null } | null;
}

/** The words hold a non-empty part that names none of the options: the human answered in their own words (BR-2021). */
export function isFreeAnswer(options: readonly string[], words: string): boolean {
  return optionParts(options, words).some((p) => p.option === undefined && p.text !== "");
}

/**
 * The words as the options they name, in order (BR-2021, #401): split on commas, where a run of consecutive parts that,
 * joined back with their commas, is an option holding a comma counts as that one option (the longest run first). Each
 * comparison ignores case and the spaces at the ends and around commas. A part naming no option, an empty one too,
 * keeps its text with `option` undefined.
 */
export function optionParts(options: readonly string[], words: string): { readonly text: string; readonly option?: string }[] {
  const norm = (s: string) => s.trim().toLowerCase().replace(/\s*,\s*/g, ",");
  const pieces = words.split(",");
  const out: { text: string; option?: string }[] = [];
  for (let i = 0; i < pieces.length; ) {
    let end = 0;
    let option: string | undefined;
    for (let j = pieces.length; j > i && option === undefined; j--) {
      const run = norm(pieces.slice(i, j).join(","));
      option = run === "" ? undefined : options.find((o) => norm(o) === run);
      if (option !== undefined) end = j;
    }
    if (option !== undefined) {
      out.push({ text: pieces.slice(i, end).join(",").trim(), option });
      i = end;
      continue;
    }
    out.push({ text: pieces[i]!.trim() });
    i++;
  }
  return out;
}

/** `canon human ask --option` (BR-2075, #401): options separated by commas; `\,` is a comma inside an option. Blank options are left out. */
export function askOptions(v: unknown): string[] {
  if (typeof v !== "string") return [];
  return v.split(/(?<!\\),/).map((o) => o.replace(/\\,/g, ",").trim()).filter(Boolean);
}

/** Who answered, in words: the human, or an agent relaying the human's own words. */
export function answeredBy(q: Pick<Question, "answered_by" | "relayed">): string {
  return q.relayed ? `${q.answered_by} relaying the human: "${q.relayed}"` : (q.answered_by ?? "");
}

// ---- what Claude Code's question tool recorded (BR-2275, BR-2276, BR-2289, D-45, D-47) ----

/**
 * How a relayed answer compares with the question tool's records of the relaying session (BR-2276, D-47), in the
 * order it is decided. `none` is the single mark D-45 stored before the marks were split; it is only ever read back.
 */
export type Witness = "match" | "differs" | "record-failed" | "unasked" | "no-hook" | "no-record" | "no-session" | "none";

const MARKS: Record<Witness, string> = {
  match: " [the human's words match Claude Code's record]",
  differs: " [the human's words differ from Claude Code's record of this question]",
  "record-failed": " [Claude Code's record failed in this session]",
  unasked: " [this question is not in Claude Code's records of this session]",
  "no-hook": " [no Claude Code record: the record hook is not installed]",
  "no-record": " [no Claude Code record in this session]",
  "no-session": " [no Claude Code session to check against]",
  none: " [no matching Claude Code record]",
};

/** The mark `canon human pending --all` prints after a relayed answer (BR-2289); nothing for an answer that was not checked. */
export function witnessMark(q: Pick<Question, "witness">): string {
  return q.witness ? (MARKS[q.witness] ?? "") : "";
}

/** One question of a question-tool call: its text, what the human chose or wrote for it, and the note on it. */
export interface AskedQuestion {
  readonly question: string;
  readonly answer: string | null;
  readonly note: string | null;
}

/** What `human.asked` keeps from one AskUserQuestion call (BR-2275). */
export interface AskedRecord {
  readonly session: string;
  readonly agent_id?: string;
  readonly tool_use_id: string | null;
  readonly transcript_path: string | null;
  readonly questions: readonly AskedQuestion[];
  readonly response: string | null;
  readonly afk_timeout_ms: number | null;
}

/** Why `canon human record` recorded nothing (BR-2275), written as `human.asked.refuse` with the session when it is known. */
export type RecordRefusal = "invalid-json" | "not-object" | "not-question-tool" | "no-session" | "malformed";

export interface RecordFailure {
  readonly reason: RecordRefusal;
  readonly session: string | null;
  readonly message: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const optString = (v: unknown): v is string | undefined | null => v === undefined || v === null || typeof v === "string";

/**
 * Reads Claude Code's PostToolUse data for AskUserQuestion (BR-2275). The fields are those of AskUserQuestionOutput:
 * `questions` lists the questions, `answers` maps a question's text to the chosen label (labels joined by commas for
 * multi-select), `response` is a freeform reply and `annotations[q].notes` a note. Anything else is invalid: nothing is
 * recorded from a guess. On failure the session is returned when the data names one, so the refusal can be tied to it.
 */
export function parseAsked(input: string, runtime: AgentRuntime = "claude"): { ok: true; record: AskedRecord } | { ok: false; failure: RecordFailure } {
  const fail = (reason: RecordRefusal, session: string | null, message: string) => ({ ok: false as const, failure: { reason, session, message } });
  let data: unknown;
  try {
    data = JSON.parse(input);
  } catch (e) {
    return fail("invalid-json", null, `canon human record reads Claude Code's PostToolUse data as JSON on stdin; got invalid JSON (${(e as Error).message})`);
  }
  if (!isObject(data)) return fail("not-object", null, "canon human record: the PostToolUse data must be a JSON object");
  const session = typeof data["session_id"] === "string" && data["session_id"].trim() ? data["session_id"].trim() : null;
  const expected = runtime === "codex" ? "request_user_input" : "AskUserQuestion";
  if (data["tool_name"] !== expected) return fail("not-question-tool", session, `canon human record records only ${expected}; got tool_name ${JSON.stringify(data["tool_name"])}`);
  if (!session) return fail("no-session", null, "canon human record: the PostToolUse data has no session_id");
  const bad = (what: string) => fail("malformed", session, `canon human record: ${what}; nothing recorded`);
  if (runtime === "codex") return parseCodexAsked(data, session);
  const out = data["tool_response"];
  if (!isObject(out) || !isObject(out["answers"])) return bad("tool_response.answers is missing");
  const asked = out["questions"];
  if (!Array.isArray(asked) || !asked.every((q) => isObject(q) && typeof q["question"] === "string")) return bad("tool_response.questions is not a list of questions with their text");
  const answers = new Map<string, string>();
  for (const [question, answer] of Object.entries(out["answers"])) {
    // reason: an Agent SDK app may hand multi-select labels back as an array; the tool joins them with ", " (BR-2275, D-47)
    if (Array.isArray(answer) && answer.every((a) => typeof a === "string")) answers.set(question, answer.join(", "));
    else if (typeof answer === "string") answers.set(question, answer);
    else return bad(`the answer to ${JSON.stringify(question)} is not a string`);
  }
  const notes = new Map<string, string>();
  const annotations = isObject(out["annotations"]) ? out["annotations"] : {};
  for (const [question, a] of Object.entries(annotations)) {
    if (!isObject(a) || a["notes"] === undefined) continue;
    if (typeof a["notes"] !== "string") return bad("a note in tool_response.annotations is not a string");
    notes.set(question, a["notes"]);
  }
  const toolUse = data["tool_use_id"];
  if (!optString(toolUse)) return bad("tool_use_id is not a string");
  const transcript = data["transcript_path"];
  if (!optString(transcript)) return bad("transcript_path is not a string");
  const response = out["response"];
  if (!optString(response)) return bad("tool_response.response is not a string");
  const afk = out["afkTimeoutMs"];
  if (afk !== undefined && afk !== null && typeof afk !== "number") return bad("tool_response.afkTimeoutMs is not a number");
  const texts = [...asked.map((q) => (q as { question: string }).question)];
  for (const q of answers.keys()) if (!texts.includes(q)) texts.push(q);
  const questions = texts.map((question) => ({ question, answer: answers.get(question) ?? null, note: notes.get(question) ?? null }));
  return {
    ok: true,
    record: { session, tool_use_id: toolUse ?? null, transcript_path: transcript ?? null, questions, response: response ?? null, afk_timeout_ms: afk ?? null },
  };
}

/** Native Codex response schema: codex-rs/protocol/src/request_user_input.rs, rust-v0.167.2. */
function parseCodexAsked(data: Record<string, unknown>, session: string): ReturnType<typeof parseAsked> {
  const bad = (message: string): ReturnType<typeof parseAsked> => ({ ok: false, failure: { reason: "malformed", session, message: `canon human record: ${message}; nothing recorded` } });
  const input = data["tool_input"];
  let out = data["tool_response"];
  if (typeof out === "string") {
    try { out = JSON.parse(out) as unknown; } catch { return bad("tool_response is not a JSON response"); }
  }
  if (!isObject(input) || !Array.isArray(input["questions"]) || !isObject(out) || !isObject(out["answers"])) return bad("Codex question input or answers are missing");
  const asked = input["questions"];
  const ids = new Set<string>();
  for (const q of asked) {
    if (!isObject(q) || typeof q["id"] !== "string" || !q["id"] || typeof q["question"] !== "string" || ids.has(q["id"]) || (q["isSecret"] !== undefined && typeof q["isSecret"] !== "boolean")) return bad("Codex questions need unique ids, text and a boolean isSecret when given");
    ids.add(q["id"]);
  }
  const answers = new Map<string, string | null>();
  for (const [id, entry] of Object.entries(out["answers"])) {
    if (!ids.has(id) || !isObject(entry) || !Array.isArray(entry["answers"]) || !entry["answers"].every((a) => typeof a === "string")) return bad("Codex answers must name a known question id and contain a string array");
    answers.set(id, entry["answers"].length ? entry["answers"].join(", ") : null);
  }
  const toolUse = data["tool_use_id"];
  const transcript = data["transcript_path"];
  if (!optString(toolUse) || !optString(transcript) || !optString(data["agent_id"])) return bad("tool_use_id, transcript_path and agent_id must be strings when given");
  const questions = asked.map((v) => {
    const q = v as Record<string, unknown>;
    return { question: q["question"] as string, answer: q["isSecret"] === true ? null : answers.get(q["id"] as string) ?? null, note: null };
  });
  return { ok: true, record: { session, ...(typeof data["agent_id"] === "string" && data["agent_id"] ? { agent_id: data["agent_id"] } : {}), tool_use_id: toolUse ?? null, transcript_path: transcript ?? null, questions, response: null, afk_timeout_ms: null } };
}

/**
 * Who `canon human record` writes as (BR-2275): BR-2023's order with the session id taken from the data, so the hook's
 * record carries the same actor as the session's own commands; without a session in the data, BR-2023 as it stands.
 */
export function recordActor(session: string | null, env: Record<string, string | undefined> = process.env, runtime: AgentRuntime = agentSession(env)?.runtime ?? "claude", childId?: string): Result<string> {
  // reason: CLAUDECODE is not consulted when the data names a session: it comes from Claude Code's hook, so an agent wrote it (BR-2275)
  if (env["CANON_ACTOR"]?.trim() || !session) return currentActor(runtime === "codex" && session ? { ...env, CODEX_SESSION_ID: session } : env);
  // reason: a worker its launcher named records the owner's answers under the same name as its other commands (BR-2495)
  const launched = launcherSubagent(env);
  if (!launched.ok) return launched;
  return ok(sessionActor(runtime, session, runtime === "codex" && childId !== undefined ? childId : launched.value));
}

/** Writes one `human.asked` event: what the human answered in Claude Code's question tool (BR-2275). */
export function recordAsked(db: CoordDb, actor: string, record: AskedRecord): void {
  db.event(actor, "human.asked", null, { ...record });
}

/** Writes why a question-tool record was not kept, tied to its session when the data named one (BR-2275, BR-2026). */
export function refuseRecord(db: CoordDb, actor: string, failure: RecordFailure): void {
  db.event(actor, "human.asked.refuse", null, { reason: failure.reason, session: failure.session });
}

/** A record as stored: D-47's `questions`, or D-45's `answers` whose unattributed notes are left out (BR-2276). */
function storedQuestions(detail: string): { questions: AskedQuestion[]; response: string | null } {
  const r = JSON.parse(detail) as { questions?: AskedQuestion[]; answers?: { question: string; answer: string }[]; response?: string | null };
  const questions = r.questions ?? (r.answers ?? []).map((a) => ({ question: a.question, answer: a.answer, note: null }));
  return { questions, response: r.response ?? null };
}

/** What the relay needs to know beyond the question tool's records: the relaying session and whether the record hook is installed. */
export interface WitnessContext {
  readonly session: string | null;
  readonly hookInstalled: () => boolean;
}

/**
 * How `quote`, relayed as the answer to question `text`, compares with the records of the relaying session (BR-2276,
 * D-47): the first mark in BR-2276's order that holds. A record counts only for the same question, so a short option
 * label answered to some other question never makes a match.
 */
export function witnessFor(db: CoordDb, text: string, quote: string, ctx: WitnessContext): Witness {
  if (!ctx.session) return "no-session";
  const rows = db.db
    .query<{ kind: string; detail: string }, [string]>("SELECT kind, detail FROM events WHERE kind IN ('human.asked', 'human.asked.refuse') AND json_extract(detail, '$.session') = ? ORDER BY id DESC")
    .all(ctx.session);
  const asked = text.trim();
  for (const row of rows) {
    if (row.kind !== "human.asked") continue;
    const r = storedQuestions(row.detail);
    const q = r.questions.find((x) => x.question.trim() === asked);
    if (!q) continue;
    // reason: the freeform reply answers the whole call, not one question, so it counts only when the call asked just this one (BR-2276, D-47)
    const said = [q.answer, q.note, r.questions.length === 1 ? r.response : null].filter((s): s is string => typeof s === "string").map((s) => s.trim());
    return said.includes(quote) ? "match" : "differs";
  }
  if (rows.some((r) => r.kind === "human.asked.refuse")) return "record-failed";
  if (rows.length > 0) return "unasked";
  return ctx.hookInstalled() ? "no-record" : "no-hook";
}
