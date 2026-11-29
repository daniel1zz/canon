import { agentSession } from "../../kernel/agent.ts";
import { codexHookStatus } from "../../install/codex.ts";
import { defineCommand } from "citty";
import { AS_ARG, entry, EXIT, fail, say, workspace, type DomainCommands } from "../../invocation/command.ts";
import { WORKFLOW_GUIDE } from "../../invocation/guide.ts";
import { LESSON_REMINDER } from "../session/session.ts";
import { redMainLandingLines } from "../watch/redmain.ts";
import { hookStatus } from "../../install/hook.ts";
import { land } from "./land.ts";
import { backgroundRun, landArgs, landInBackground, recordExit, stopLanding } from "./detach.ts";
import { STALL_LIMIT, unstall } from "./stall.ts";
import { choreIn, isChore } from "../session/subject.ts";
import { isWorker } from "../delegation/worker.ts";
import { afterLandLines } from "../reminders/related.ts";
import { changeStates } from "../../knowledge/changes/state.ts";
import { normalizeSubject } from "../session/subject.ts";
import { keepApproval } from "./owner-gate.ts";

/** `canon work land`. */

function landingCommand(chore: boolean) { return defineCommand({
  meta: { description: "Land this worktree's branch on main: queue → rebase → floor → canon check → main" },
  args: {
    finish: { type: "boolean", description: "Also close the change and release it" },
    timeout: { type: "string", description: "Minutes to wait in the queue (default: land_timeout_minutes, 60)" },
    stop: { type: "boolean", description: "Stop this worktree's landing running in the background; it gives its turn up" },
    critical: { type: "string", description: "Raise this landing to critical with the reason: it is then always accepted after landing (BR-2543); nothing lowers it" },
    ...AS_ARG,
  },
  async run({ args }) {
    const run = backgroundRun();
    const minutes = args.timeout === undefined ? undefined : Number(args.timeout);
    if (minutes !== undefined && (!Number.isFinite(minutes) || minutes <= 0)) fail({ code: "invalid", message: `--timeout must be a positive number of minutes, got ${JSON.stringify(args.timeout)}` });
    // reason: an empty reason would record a raise nobody can read (BR-2543)
    if (args.critical !== undefined && String(args.critical).trim() === "") fail({ code: "invalid", message: "--critical needs the reason this landing is critical, e.g. --critical \"touches the queue lock\"" });
    if (args.stop && (args.finish || args.timeout !== undefined || args.critical !== undefined)) fail({ code: "invalid", message: "--stop takes no other option than --as" });
    const ws = workspace(args.as);
    if (chore) {
      const own = choreIn(ws);
      if (!own.ok) fail(own.error);
      if (!own.value) fail({ code: "invalid", message: "chore land needs a chore worktree; start or resume it first" });
    }
    const finish = chore || Boolean(args.finish);
    const timeoutMs = minutes === undefined ? ws.config.landTimeoutMs : minutes * 60_000;
    if (run === undefined) {
      if (args.stop) {
        const stopped = await stopLanding(ws);
        if (!stopped.ok) fail({ code: stopped.code, message: stopped.message });
        process.exit(stopped.code);
      }
      // reason: in Claude Code a project without the --as check hook has no protection for subagents; said here, where the agent lands (BR-2342, D-62)
      const runtime = agentSession()?.runtime;
      if (runtime) {
        const hooks = runtime === "codex" ? codexHookStatus(ws.root) : hookStatus(ws.root);
        const path = runtime === "codex" ? ".codex/hooks.json" : ".claude/settings.json";
        if (hooks.ok && !hooks.value.checkAs) say(`this project's ${path} has no canon check-as hook: --as is not checked for subagents; run canon update`);
      }
      // The landing runs in its own background process; this one only follows it and exits with its code (D-80, BR-2390).
      process.exit(await landInBackground(ws, landArgs({ finish, timeout: args.timeout, as: args.as, ...(args.critical !== undefined ? { critical: String(args.critical).trim() } : {}) })));
    }
    if (args.stop) fail({ code: "invalid", message: "--stop is not for the background landing itself" });
    recordExit(run);
    const out = await land(ws, { finish, timeoutMs, guide: WORKFLOW_GUIDE, run, ...(args.critical !== undefined ? { critical: String(args.critical).trim() } : {}) }, say);
    if (out.kind === "landed") {
      // reason: the main session hears the agenda where its landing ends; a worker's main session hears it through watch (BR-2584, BR-2528).
      // It comes before the red-main lines, which end the output with the lessons reminder last (BR-2306, BR-2163).
      if (!isWorker(ws.actor)) for (const line of afterLandLines(ws, out)) say(line);
      for (const line of redMainLandingLines(ws.db, ws.actor)) say(line);
      if (out.finished && !isChore(out.change)) say(LESSON_REMINDER);
      return;
    }
    if (out.kind === "timeout") {
      console.error(`canon: still ${out.ahead} landing(s) ahead after ${timeoutMs / 60_000} min; run again${out.keepsPlaceUntil ? ` (this landing keeps its place in the queue until ${out.keepsPlaceUntil}: landing again from this worktree before then puts it back ahead of the landings queued after it)` : ""}`);
      process.exit(EXIT.timeout);
    }
    console.error(`canon: land refused (${out.reason}): ${out.message}`);
    for (const f of out.findings ?? []) console.error(`  ${f.rule.padEnd(18)} ${f.path}: ${f.message}`);
    for (const line of redMainLandingLines(ws.db, ws.actor)) console.error(line);
    if (out.reason === "claimed") process.exit(EXIT.conflict);
    if (out.reason === "environment") process.exit(EXIT.env);
    process.exit(out.reason === "dirty" || out.reason === "on-main" || out.reason === "no-floor" || out.reason === "no-claim" || out.reason === "bad-config" ? EXIT.usage : EXIT.refused);
  },
}); }
const landCmd = landingCommand(false);
const choreLandCmd = landingCommand(true);

/** `canon work unstall`: the main session or a person lets a subagent's change stopped by refusals land again (BR-2455). */
const unstallCmd = defineCommand({
  meta: { description: `Let a subagent's change refused ${STALL_LIMIT} times in a row land again (main session or a person only)` },
  args: {
    change: { type: "positional", required: true, description: "The stopped change (C-n)" },
    reason: { type: "string", description: "What the main agent did about the refusals" },
  },
  run({ args }) {
    const ws = workspace();
    const r = unstall(ws.db, ws.actor, String(args.change), typeof args.reason === "string" ? args.reason : "");
    if (!r.ok) fail({ code: r.code, message: r.message });
    say(`${String(args.change)} may land again; its count of refusals in a row starts from zero`);
  },
});

/** `canon work keep-approval`: the main session keeps the owner's approval of an earlier owner_gate text for the current one (BR-2626). */
const keepApprovalCmd = defineCommand({
  meta: { description: "Keep the owner's approval of an earlier owner_gate text after a wording fix (main session or a person only)" },
  args: {
    change: { type: "positional", required: true, description: "The gated change (C-n)" },
    question: { type: "string", required: true, description: "The approve question the owner answered about the earlier text" },
    reason: { type: "string", required: true, description: "Why the new text asks nothing the owner did not approve" },
  },
  run({ args }) {
    const ws = workspace();
    const id = normalizeSubject(String(args.change));
    const question = Number(String(args.question).replace(/^#/, ""));
    if (!Number.isInteger(question) || question <= 0) fail({ code: "invalid", message: `--question must be a question number, got ${JSON.stringify(args.question)}` });
    const states = changeStates(ws, { delegatable: false });
    if (!states.ok) fail(states.error);
    const state = states.value.states.find((s) => s.id === id);
    if (!state?.change) fail({ code: "not_found", message: `${id}: no such change` });
    const gate = state.change.ownerGate;
    if (gate === undefined) fail({ code: "refused", message: `${id} has no owner_gate to approve` });
    const r = keepApproval(ws.db, ws.actor, id, gate, question, String(args.reason));
    if (!r.ok) fail({ code: r.code, message: r.message });
    say(`${id}: the owner's approval in question #${question} of ${JSON.stringify(r.from)} now covers ${JSON.stringify(gate)}; canon overview lists it for the owner to check`);
  },
});

export const landCommands: DomainCommands = { commands: [entry("land", 20, landCmd, "work"), entry("land", 20, choreLandCmd, "chore"), entry("unstall", 21, unstallCmd, "work"), entry("keep-approval", 22, keepApprovalCmd, "work")] };
