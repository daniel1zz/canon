import { err, ok, type Result } from "../../kernel/result.ts";
import { sessionActor } from "../../kernel/agent.ts";
import { CoordDb } from "../db.ts";
import { workerByEnv } from "../claims/as-hook.ts";
import { SUBAGENT_ENV, type Workspace } from "../workspace.ts";
import { git } from "../../kernel/git.ts";
import type { Corpus } from "../../knowledge/documents/model.ts";
import { changeOffMain, corpusOf, mainCorpus } from "../session/session.ts";
import { issueExists } from "../issues/issues.ts";

/**
 * The owner inbox (D-178): every message the owner sends in a main session is recorded here by the UserPromptSubmit
 * hook (BR-2692), and stays unresolved until a session points it at tracked work or says it asks for nothing
 * (BR-2693). The text lives only in the coordination database, never in the repository or the event log.
 */

export interface OwnerMessage {
  readonly id: number;
  readonly at: string;
  readonly session: string;
  readonly text: string;
  readonly target: string | null;
  readonly resolved_at: string | null;
  readonly resolved_by: string | null;
}

/** What the hook found in its input: a message to record, or a reason to record nothing without saying anything. */
export type Prompt = { readonly kind: "record"; readonly session: string; readonly text: string; readonly cwd: string | undefined } | { readonly kind: "skip" };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** How a background task's completion notice that Claude Code submits as a prompt begins (BR-2692, #404). */
export const TASK_NOTICE = "<task-notification>";

/**
 * Reads Claude Code's UserPromptSubmit input (BR-2692). Workers and subagents are skipped, as is a blank prompt;
 * input that cannot be read is an error the hook reports to the owner in a systemMessage.
 */
export function parsePrompt(raw: string, env: Record<string, string | undefined>): Result<Prompt> {
  let data: unknown;
  try { data = JSON.parse(raw); } catch { return err("invalid", "the hook input on stdin is not JSON"); }
  if (!isObject(data)) return err("invalid", "the hook input must be a JSON object");
  if (data["hook_event_name"] !== "UserPromptSubmit") return err("invalid", `the hook input is for ${JSON.stringify(data["hook_event_name"])}, not UserPromptSubmit`);
  // reason: a delegated worker or a subagent is not the owner talking (BR-2692, BR-2468, BR-2495)
  if (workerByEnv(env) || env[SUBAGENT_ENV]?.trim()) return ok({ kind: "skip" });
  if (typeof data["agent_id"] === "string" && data["agent_id"] !== "") return ok({ kind: "skip" });
  const session = typeof data["session_id"] === "string" ? data["session_id"].trim() : "";
  if (!session) return err("invalid", "the hook input has no session_id");
  const text = data["prompt"];
  if (typeof text !== "string") return err("invalid", "the hook input's prompt is not a string");
  if (text.trim() === "") return ok({ kind: "skip" });
  // reason: Claude Code submits a background task's completion notice as a prompt; it starts with this tag, which the owner
  // does not type, so it is not the owner talking (BR-2692, #404)
  if (text.trimStart().startsWith(TASK_NOTICE)) return ok({ kind: "skip" });
  const cwd = typeof data["cwd"] === "string" && data["cwd"] !== "" ? data["cwd"] : undefined;
  return ok({ kind: "record", session, text, cwd });
}

/** Writes one message into the inbox of the checkout at `cwd`; returns its number. */
export function recordMessage(cwd: string, session: string, text: string): Result<number> {
  const path = CoordDb.pathFor(cwd);
  if (!path.ok) return path;
  const opened = CoordDb.open(path.value, cwd);
  if (!opened.ok) return opened;
  try {
    const id = opened.value.db.query("INSERT INTO owner_messages(at, session, text) VALUES (?, ?, ?)").run(new Date().toISOString(), session, text).lastInsertRowid;
    return ok(Number(id));
  } catch (e) {
    return err("io", `cannot write the owner inbox: ${(e as Error).message}`);
  } finally { opened.value.db.close(); }
}

/** The inbox, oldest first: only the unresolved messages unless `all`. */
export function messages(db: CoordDb, all: boolean): OwnerMessage[] {
  return db.db.query<OwnerMessage, []>(`SELECT id, at, session, text, target, resolved_at, resolved_by FROM owner_messages${all ? "" : " WHERE target IS NULL"} ORDER BY id`).all();
}

/** How many characters of a message `canon owner list` shows on its line (BR-2694). */
export const LINE_CHARS = 120;
export const RESOLVE_HINT = `canon owner resolve <n…> --to C-n|#n|D-n|BR-n|none:"<reason>"`;

/** The lines `canon owner list` prints (BR-2694). */
export function renderInbox(list: readonly OwnerMessage[], full: boolean): string[] {
  const open = list.filter((m) => m.target === null).length;
  if (open === 0 && list.length === 0) return ["(no unresolved owner messages)"];
  const out: string[] = [];
  for (const m of list) {
    const flat = [...m.text.trim().replace(/\s+/g, " ")];
    const head = flat.length > LINE_CHARS ? `${flat.slice(0, LINE_CHARS).join("")}…` : flat.join("");
    const to = m.target === null ? "" : ` → ${m.target}`;
    out.push(`#${m.id}  ${m.at}  ${sessionActor("claude", m.session)}  ${head}${to}`);
    if (full) for (const line of m.text.split("\n")) out.push(`    ${line}`);
  }
  out.push(open === 0 ? "(no unresolved owner messages)" : `${open} unresolved; point each at tracked work: ${RESOLVE_HINT}`);
  return out;
}

/** Where a message is pointed (BR-2693): a change, decision or rule, a GitHub issue, or nothing with a reason. */
export type Target =
  | { readonly kind: "doc"; readonly type: "change" | "decision" | "rule"; readonly id: string }
  | { readonly kind: "issue"; readonly n: number }
  | { readonly kind: "none"; readonly reason: string };

export const targetText = (t: Target): string => (t.kind === "doc" ? t.id : t.kind === "issue" ? `#${t.n}` : `none: ${t.reason}`);

/** Reads `--to`: C-n, D-n, BR-n (the project's prefixes, any case), #n, or none:<reason> with a reason that is not blank. */
export function parseTarget(raw: string, types: readonly { readonly name: string; readonly prefix: string }[]): Result<Target> {
  const forms = `C-n, D-n, BR-n, #n or none:"<reason>"`;
  const none = /^none:([\s\S]*)$/i.exec(raw.trim());
  if (none) {
    const reason = none[1]!.trim();
    return reason ? ok({ kind: "none", reason }) : err("invalid", `--to none: needs a reason after the colon (why the message asks for nothing)`);
  }
  const issue = /^#([1-9]\d*)$/.exec(raw.trim());
  if (issue) return ok({ kind: "issue", n: Number(issue[1]) });
  const doc = /^([A-Za-z]+)-([1-9]\d*)$/.exec(raw.trim());
  if (doc) {
    const prefix = doc[1]!.toUpperCase();
    for (const type of ["change", "decision", "rule"] as const) {
      if (types.find((t) => t.name === type)?.prefix === prefix) return ok({ kind: "doc", type, id: `${prefix}-${doc[2]}` });
    }
  }
  return err("invalid", `--to ${JSON.stringify(raw)}: the target is one of ${forms}`);
}

/** The message numbers `<n…>` name, each once, in the order given: `3` or `#3`, a positive whole number. */
export function parseNumbers(raw: readonly string[]): Result<number[]> {
  if (raw.length === 0) return err("invalid", "name the messages to resolve, as canon owner list shows them (#<n>)");
  const out: number[] = [];
  for (const r of raw) {
    const m = /^#?([1-9]\d*)$/.exec(r.trim());
    if (!m) return err("invalid", `${JSON.stringify(r)} is not a message number; canon owner list shows them as #<n>`);
    if (!out.includes(Number(m[1]))) out.push(Number(m[1]));
  }
  return ok(out);
}

/** Refusals 2 and 3 of BR-2693, checked before the target: an unknown number, or a message already resolved. */
export function checkMessages(db: CoordDb, ids: readonly number[]): Result<void> {
  const rows = ids.map((id) => db.db.query<OwnerMessage, [number]>("SELECT id, at, session, text, target, resolved_at, resolved_by FROM owner_messages WHERE id = ?").get(id));
  const unknown = ids.filter((_, i) => rows[i] === null);
  if (unknown.length > 0) return err("not_found", `no owner message ${unknown.map((n) => `#${n}`).join(", ")} in the inbox; canon owner list --all shows them; nothing resolved`);
  const done = rows.filter((r): r is OwnerMessage => r !== null && r.target !== null);
  // reason: a resolution is the evidence for "handed to canon", so it is never re-pointed (BR-2693, D-178)
  if (done.length > 0) return err("conflict", `${done.map((r) => `#${r.id} was already resolved to ${r.target} at ${r.resolved_at} by ${r.resolved_by}`).join("; ")}; a resolved message keeps its target; nothing resolved`);
  return ok(undefined);
}

/**
 * Points every message in `ids` at `target`, all or none (BR-2693): looked at again inside the write, so a session
 * resolving the same message at the same moment gets the conflict instead of a second resolution. One `owner.resolve` event.
 */
export function resolveMessages(db: CoordDb, actor: string, ids: readonly number[], target: string): Result<void> {
  return db.db.transaction((): Result<void> => {
    const checked = checkMessages(db, ids);
    if (!checked.ok) return checked;
    const at = new Date().toISOString();
    const update = db.db.query("UPDATE owner_messages SET target = ?, resolved_at = ?, resolved_by = ? WHERE id = ? AND target IS NULL");
    for (const id of ids) update.run(target, at, actor, id);
    db.event(actor, "owner.resolve", null, { messages: [...ids], target });
    return ok(undefined);
  }).immediate();
}

/**
 * Whether `target` exists (BR-2693): a change on main or on its own change branch; a decision or rule of that kind on
 * main or on any local change branch; an issue gh finds. Not found names the target and where it was looked for.
 */
export function targetExists(ws: Workspace, target: Target): Result<void> {
  if (target.kind === "none") return ok(undefined);
  if (target.kind === "issue") return issueExists(ws.primary, target.n);
  const found = (corpus: Corpus) => corpus.docs.some((d) => d.id === target.id && d.kind === target.type);
  const main = mainCorpus(ws);
  if (!main.ok) return main;
  if (found(main.value)) return ok(undefined);
  if (target.type === "change") {
    const off = changeOffMain(ws, target.id);
    if (!off.ok) return off;
    if (off.value) return ok(undefined);
    return err("not_found", `${target.id} is not a change on ${ws.config.main} or on a change/${target.id} branch; nothing resolved`);
  }
  const refs = git(ws.primary, "for-each-ref", "--format=%(refname:short)", "refs/heads/change/");
  if (!refs.ok) return refs;
  for (const branch of refs.value.split("\n").filter(Boolean)) {
    const corpus = corpusOf(ws, branch);
    if (!corpus.ok) return corpus;
    if (found(corpus.value)) return ok(undefined);
  }
  return err("not_found", `${target.id} is not a ${target.type} on ${ws.config.main} or on any change branch; nothing resolved`);
}

/** The unresolved messages the main session is shown (D-178): how many, and the oldest few. */
export interface InboxView {
  readonly count: number;
  readonly oldest: readonly OwnerMessage[];
}

/** How many of the oldest unresolved messages the agenda, the brief and the Stop reminder name (BR-2527, BR-2024, BR-2655). */
export const INBOX_SHOWN = 3;

/** The unresolved messages: their count and the oldest `shown`. */
export function inboxView(db: CoordDb, shown = INBOX_SHOWN): InboxView {
  // reason: the count and the listed messages come from one read snapshot, so a message recorded or resolved by another session in between cannot make them disagree (BR-2527, #371)
  return db.db.transaction((): InboxView => {
    const count = db.db.query<{ n: number }, []>("SELECT count(*) AS n FROM owner_messages WHERE target IS NULL").get()!.n;
    const oldest = db.db.query<OwnerMessage, [number]>("SELECT id, at, session, text, target, resolved_at, resolved_by FROM owner_messages WHERE target IS NULL ORDER BY id LIMIT ?").all(shown);
    return { count, oldest };
  })();
}

/** The unresolved messages one session recorded (its host session id, as the hook input names it), oldest first (BR-2655). */
export function unresolvedOf(db: CoordDb, session: string): OwnerMessage[] {
  return db.db.query<OwnerMessage, [string]>("SELECT id, at, session, text, target, resolved_at, resolved_by FROM owner_messages WHERE target IS NULL AND session = ? ORDER BY id").all(session);
}

/** A message's text on one line, cut to `n` characters with …. */
export function messageHead(text: string, n = 80): string {
  const flat = [...text.trim().replace(/\s+/g, " ")];
  return flat.length > n ? `${flat.slice(0, n).join("")}…` : flat.join("");
}
