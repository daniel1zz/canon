import { isWorker } from "../delegation/worker.ts";
import { docOnLines } from "../line/target.ts";
import { effectiveAgentSession } from "../agent-session.ts";
import { agentSession, readRuntime } from "../../kernel/agent.ts";
import { codexHookStatus } from "../../install/codex.ts";
import { defineCommand } from "citty";
import { entry, fail, json, list, must, RUNTIME_ARG, say, workspace, type DomainCommands } from "../../invocation/command.ts";
import { err, ok, type Result } from "../../kernel/result.ts";
import { findDoc } from "../../knowledge/query/query.ts";
import { claimOfWorktree } from "../claims/claims.ts";
import { changeOffMain, mainCorpus } from "../session/session.ts";
import type { Workspace } from "../workspace.ts";
import { hookStatus } from "../../install/hook.ts";
import { approvalOf, askLine, askedGate } from "../land/owner-gate.ts";
import { owner } from "./inbox-commands.ts";
import { answer, answeredBy, ask, askOptions, isFreeAnswer, parseAsked, provisional, questions, recordActor, recordAsked, refuseRecord, withdraw, witnessMark } from "./questions.ts";

/**
 * The change `--change` names, as its id: a change on main or on its own change branch, matched in any case as
 * `canon work start` matches it. Not found when it is neither, so a question is never attached to nothing (BR-2075).
 */
export function namedChange(ws: Workspace, name: string): Result<string> {
  const onMain = mainCorpus(ws);
  if (!onMain.ok) return onMain;
  const doc = findDoc(onMain.value, name);
  if (doc?.kind === "change") return ok(doc.id);
  const off = changeOffMain(ws, name.toUpperCase());
  if (!off.ok) return off;
  if (off.value) return ok(off.value.doc.id);
  // reason: a change landed on a line has its file on the line's branch only (BR-2717, D-207)
  const onLine = docOnLines(ws.primary, ws.mainline ?? ws.config.main, ws.config.main, name);
  if (!onLine.ok) return onLine;
  if (onLine.value && onLine.value.path.startsWith("canon/changes/")) return ok(name.toUpperCase());
  return err("not_found", `${name} is not a change on ${ws.config.main}, on a change/${name.toUpperCase()} branch or on a line's branch; the question was not recorded`);
}

/** The owner_gate of change `id`: its change branch's copy when it has one (what land --finish reads), else main's. */
function ownerGateOf(ws: Workspace, id: string): string | undefined {
  const off = must(changeOffMain(ws, id));
  if (off) return off.doc.ownerGate;
  const doc = findDoc(must(mainCorpus(ws)), id);
  return doc?.kind === "change" ? doc.ownerGate : undefined;
}

/**
 * BR-2669: the line `canon human ask --change` adds when the change's owner_gate is not approved and question `n` is not
 * in the gate's own wording; undefined otherwise. Only a reminder: the gate still counts only its own wording (BR-2616).
 */
export function gateHint(ws: Workspace, id: string, question: string, n: number): string | undefined {
  const gate = ownerGateOf(ws, id);
  if (gate === undefined || askedGate(id, question) === gate.trim()) return undefined;
  const a = approvalOf(ws.db, id, gate);
  if (a.approved) return undefined;
  const withdraw = `then canon human withdraw ${n} --reason "asked in the owner_gate wording"`;
  const how = a.pending !== undefined ? `ask question #${a.pending} instead, word for word, ${withdraw}` : `ask this instead: ${askLine(id, gate)}, ${withdraw}`;
  return `owner gate: ${id} needs the owner's approval of "${gate}" (BR-2616), and only an answer to "approve ${id}: ${gate}?" counts; if question #${n} asks for that approval, ${how}`;
}

/** `canon human`: questions only a human can answer. */

const human = defineCommand({
  meta: { description: "Questions only a human can answer (direction and reserved decisions)" },
  subCommands: {
    ask: defineCommand({
      meta: { description: "Ask the human; work that does not depend on the answer continues" },
      args: { question: { type: "positional", required: true }, option: { type: "string", description: "Comma-separated options; write \\, for a comma inside an option" }, multi: { type: "boolean", description: "The human may pick several of the options (needs --option)" }, change: { type: "string" } },
      run({ args }) {
        const ws = workspace();
        // reason: without --change the question goes to the change this worktree belongs to, even when its claim
        // expired: the worktree is still that change's (BR-2075)
        const subject = typeof args.change === "string" ? must(namedChange(ws, args.change)) : (claimOfWorktree(ws.db, ws.root)?.subject ?? null);
        // reason: an option may hold a comma as the question tool allows, written \, (BR-2075, #401)
        const options = askOptions(args.option);
        // reason: multi-select only means something for a question with options; usage error, nothing recorded (BR-2021, issue #130)
        if (args.multi && options.length === 0) fail({ code: "invalid", message: "--multi needs --option: only a question with options can be answered with several of them" });
        const id = ask(ws.db, ws.actor, subject, String(args.question), options, args.multi === true);
        say(`question #${id} recorded; \`canon human pending\` shows it${args.multi ? "; ask it with multiSelect: true in the question tool" : ""}`);
        // reason: how to ask and record it is said when the question is recorded, instead of in every session's guide (BR-2654, D-169)
        say(`ask it in the question tool with this text word for word as the question, then record their exact words in this session: canon human answer ${id} <answer> --relayed "<their words>"`);
        // reason: an owner_gate counts only an answer to its own wording (BR-2616); saying so when the question is asked spares the owner a second answer (BR-2669, #336)
        if (subject !== null && typeof args.change === "string") {
          const hint = gateHint(ws, subject, String(args.question), id);
          if (hint) say(hint);
        } else if (args.change === undefined) {
          const question = String(args.question);
          const target = /^approve (C-\d+)\s*[:：]/i.exec(question.trim())?.[1]?.toUpperCase();
          if (target && target !== subject && askedGate(target, question) === ownerGateOf(ws, target)?.trim()) {
            say(`owner gate: question #${id} can be answered as recorded; use --change ${target} to attach future questions to ${target}`);
          }
        }
      },
    }),
    pending: defineCommand({
      meta: { description: "Questions waiting for an answer" },
      args: { all: { type: "boolean" }, json: { type: "boolean" } },
      run({ args }) {
        const ws = workspace();
        const qs = questions(ws.db, args.all ? "all" : "pending");
        if (args.json) return json(qs);
        for (const q of qs) say(`#${q.id} [${q.subject ?? "-"}] ${q.question}${q.options.length ? `  (${q.options.join(" | ")}${q.multi ? "; multi-select: ask with multiSelect: true" : ""})` : ""}${q.answer ? `\n    → ${q.answer} (${answeredBy(q)})${q.options.length && isFreeAnswer(q.options, q.answer) ? " [not one of the options]" : ""}${witnessMark(q)}` : q.withdrawn ? `\n    → withdrawn: ${q.withdrawn}` : q.provisional ? `\n    → provisional: ${q.provisional} (${q.provisional_by}: ${q.provisional_reason}); still the owner's to answer` : ""}`);
        if (qs.length === 0) say("(nothing waiting)");
      },
    }),
    record: defineCommand({
      meta: { description: "Record what the human answered in the host's question tool (run by the PostToolUse hook, reads its data on stdin)" },
      args: { ...RUNTIME_ARG },
      async run({ args }) {
        const runtime = must(readRuntime(args.runtime));
        const parsed = parseAsked(await Bun.stdin.text(), runtime);
        const actor = must(recordActor(parsed.ok ? parsed.record.session : parsed.failure.session, process.env, runtime, parsed.ok ? parsed.record.agent_id : undefined));
        const ws = workspace();
        if (parsed.ok) return recordAsked(ws.db, actor, parsed.record);
        // reason: a failed record is kept with its session, so a later relay can say the record failed instead of "no record" (BR-2275, BR-2276, D-47)
        refuseRecord(ws.db, actor, parsed.failure);
        fail({ code: "invalid", message: parsed.failure.message });
      },
    }),
    withdraw: defineCommand({
      meta: { description: "Take back an unanswered question that a later one superseded or that no longer needs an answer (main session or a person)" },
      args: {
        id: { type: "positional", required: true },
        reason: { type: "string", required: true, description: "Why it no longer needs an answer" },
        "superseded-by": { type: "string", description: "The question that replaced it (#<n>)" },
      },
      run({ args }) {
        const num = (v: string, what: string) => { const t = v.replace(/^#/, ""); if (!/^\d+$/.test(t)) fail({ code: "invalid", message: `${what} must be a question number (#<n>), got ${JSON.stringify(v)}` }); return Number(t); };
        const id = num(String(args.id), "the question");
        const by = typeof args["superseded-by"] === "string" ? num(args["superseded-by"], "--superseded-by") : undefined;
        const ws = workspace();
        const text = must(withdraw(ws.db, ws.actor, id, String(args.reason), by, isWorker(ws.actor)));
        say(`#${id} withdrawn (${text}); it no longer shows in canon human pending or as waiting-owner`);
      },
    }),
    provisional: defineCommand({
      meta: { description: "Give an unanswered question a provisional answer so the work waiting on it goes on; it stays the owner's to answer (main session or a person; not an owner approval)" },
      args: {
        id: { type: "positional", required: true },
        text: { type: "positional", required: true },
        reason: { type: "string", required: true, description: "What the provisional answer rests on, and who weighed it" },
      },
      run({ args }) {
        const t = String(args.id).replace(/^#/, "");
        // reason: an id that is not a number is a usage error, as for answer (BR-2636, BR-2022)
        if (!/^\d+$/.test(t)) fail({ code: "invalid", message: `question id must be a number (#<n>); got ${String(args.id)}` });
        const ws = workspace();
        must(provisional(ws.db, ws.actor, Number(t), String(args.text), String(args.reason), isWorker(ws.actor)));
        say(`#${t}: provisional answer recorded; the change it is about no longer waits on it, and it stays in canon human pending until the owner answers (if the owner answers otherwise, canon work due says so)`);
      },
    }),
    answer: defineCommand({
      meta: { description: "Answer a question: a human at a terminal, or an agent passing on the human's own words with --relayed" },
      args: {
        id: { type: "positional", required: true },
        text: { type: "positional", required: true },
        relayed: { type: "string", description: "Agent only: the human's own words this answer passes on (recorded as a relay)" },
      },
      run({ args }) {
        const relayed = typeof args.relayed === "string" ? args.relayed : undefined;
        // reason: an id that is not a number is a usage error, not an unknown question: exit 2, nothing recorded (BR-2040, BR-2022)
        if (!/^\d+$/.test(String(args.id))) fail({ code: "invalid", message: `question id must be a number, as \`canon human pending\` shows it (#<n>); got ${String(args.id)}` });
        const ws = workspace();
        // reason: the terminal check runs inside answer(), so its refusal is recorded too (BR-2026, issue #57)
        // reason: the relaying session, not the actor, ties a relay to the question tool's record; the hook that writes
        // the record is looked for where Claude Code reads it, the primary checkout (BR-2276, D-47)
        const context = must(effectiveAgentSession(process.env, ws.root));
        const ctx = { session: context?.runtime === "codex" ? context.id : process.env["CLAUDE_CODE_SESSION_ID"]?.trim() || null, hookInstalled: () => { const h = agentSession()?.runtime === "codex" ? codexHookStatus(ws.primary) : hookStatus(ws.primary); return h.ok && h.value.record; } };
        const done = must(answer(ws.db, Number(args.id), String(args.text), ws.actor, relayed, process.stdin.isTTY === true, ctx));
        const was = done.replaced;
        say(`#${args.id} answered${relayed ? ` (relayed by ${ws.actor})` : ""}${was ? `; replaces the earlier answer ${JSON.stringify(was.answer)} (relayed ${JSON.stringify(was.relayed)}, ${was.witness ?? "not checked"}), which did not match the question tool's record (BR-2040)` : ""}`);
      },
    }),
  },
});

export const humanCommands: DomainCommands = { commands: [entry("human", 130, human), entry("owner", 131, owner)] };
