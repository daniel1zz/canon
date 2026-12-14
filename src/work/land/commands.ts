import { agentSession } from "../../kernel/agent.ts";
import { codexHookStatus } from "../../install/codex.ts";
import { defineCommand } from "citty";
import { AS_ARG, entry, EXIT, fail, say, workspace, type DomainCommands } from "../../invocation/command.ts";
import { WORKFLOW_GUIDE } from "../../invocation/guide.ts";
import { LESSON_REMINDER } from "../session/session.ts";
import { redMainLandingLines } from "../watch/redmain.ts";
import { hookStatus } from "../../install/hook.ts";
import { land } from "./land.ts";
import { backgroundRun, installedFile, landArgs, landInBackground, recordExit, stopLanding } from "./detach.ts";
import { handoverFile, installedAt, readHandover } from "./reexec.ts";
import { runDispatcher } from "./dispatcher.ts";
import { STALL_LIMIT, unstall } from "./stall.ts";
import { choreIn, isChore } from "../session/subject.ts";
import { isWorker } from "../delegation/worker.ts";
import { afterLandLines } from "../reminders/related.ts";
import { changeStates } from "../../knowledge/changes/state.ts";
import { normalizeSubject } from "../session/subject.ts";
import { recordVerdict, type Verdict } from "./owner-gate.ts";
import { declaredLine } from "../line/sync.ts";
import { takesMany } from "../../invocation/strict.ts";
import { isClosed } from "../../knowledge/changes/state.ts";
import { batchMaxText } from "./config-keys.ts";
import { clearGroups, formGroup, landGroups, queuedUngrouped } from "./batch/groups.ts";

/** `canon work land`. */

function landingCommand(chore: boolean) { return defineCommand({
  meta: { description: "Land this worktree's branch on main: queue → rebase → floor → canon check → main" },
  args: {
    finish: { type: "boolean", description: "Also close the change and release it" },
    timeout: { type: "string", description: "Minutes to wait in the queue (default: land_timeout_minutes, 60)" },
    stop: { type: "boolean", description: "Stop this worktree's landing running in the background; it gives its turn up" },
    critical: { type: "string", description: "Raise this landing to critical with the reason: it is then always accepted after landing (BR-2543); nothing lowers it" },
    ...AS_ARG,
    ...(chore ? {} : { dispatch: { type: "boolean" as const, description: "Internal, started by canon itself: wait for this repository's parked landings (D-197)" } }),
  },
  async run({ args }) {
    if ("dispatch" in args && args.dispatch) {
      if (args.finish || args.timeout !== undefined || args.critical !== undefined || args.stop || args.as !== undefined) fail({ code: "invalid", message: "--dispatch takes no other option" });
      // reason: the dispatcher runs in the primary checkout and reads no worktree's config for the entries it holds (D-197, BR-2706)
      const here = workspace();
      if (here.root !== here.primary) process.chdir(here.primary);
      const ws = here.root === here.primary ? here : workspace();
      process.exit(await runDispatcher(ws));
    }
    const run = backgroundRun();
    // reason: read first, so a canon installed while this one loads is still seen as newer than the one it runs (BR-2704)
    const installed = run !== undefined ? installedAt(installedFile()) : undefined;
    const handoverPath = run !== undefined ? handoverFile() : undefined;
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
    const argv = landArgs({ finish, timeout: args.timeout, as: args.as, ...(args.critical !== undefined ? { critical: String(args.critical).trim() } : {}) });
    // reason: a landing started to take another one over writes no exit code until it took the queue entry: until then the
    // run and its exit code are the old landing's, which keeps waiting when this one fails (BR-2704)
    const handover = handoverPath !== undefined ? readHandover(handoverPath) : undefined;
    if (handover && !handover.ok) fail(handover.error);
    if (!handover) recordExit(run);
    const background = { argv, installed, ...(handover ? { handover: handover.value } : {}) };
    const out = await land(ws, { finish, timeoutMs, guide: WORKFLOW_GUIDE, run, background, ...(args.critical !== undefined ? { critical: String(args.critical).trim() } : {}) }, say);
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

/**
 * `canon approve` and `canon reject` (BR-2725, D-212): the main session or a person records the owner's verdict on a gated
 * change or on landing a line, once it understood the owner; no text is asked or kept.
 */
function verdictCmd(verdict: Verdict) {
  return defineCommand({
    meta: { description: verdict === "approve" ? "Record that the owner approved a change's owner_gate (C-n) or landing a line (line-<name>), once they said so (main session or a person only)" : "Record that the owner did not approve a change's owner_gate (C-n) or landing a line (line-<name>) (main session or a person only)" },
    args: { subject: { type: "positional", required: true, description: "The gated change (C-n), or line-<name> for landing a line" } },
    run({ args }) {
      const ws = workspace();
      const raw = String(args.subject);
      let subject: string;
      if (/^line-/i.test(raw)) {
        const found = declaredLine(ws, raw.slice("line-".length));
        if ("message" in found) fail({ code: "not_found", message: found.message });
        subject = `line-${found.line.name}`;
      } else {
        subject = normalizeSubject(raw);
        const states = changeStates(ws, { delegatable: false });
        if (!states.ok) fail(states.error);
        const state = states.value.states.find((s) => s.id === subject);
        if (!state?.change) fail({ code: "not_found", message: `${subject}: no such change` });
        if (state.change.ownerGate === undefined) fail({ code: "invalid", message: `${subject} has no owner_gate${state.change.ownerGateNone !== undefined ? ` (none: ${state.change.ownerGateNone})` : ""}: it needs no owner approval` });
      }
      const r = recordVerdict(ws.db, ws.actor, subject, verdict);
      if (!r.ok) fail({ code: r.code, message: r.message });
      say(`${subject}: the owner's ${verdict === "approve" ? "approval" : "no"} is recorded (event ${r.event}); canon overview lists it for the owner to check`);
    },
  });
}

const approveCmd = verdictCmd("approve");
const rejectCmd = verdictCmd("reject");

/** `canon work batch`: the main session chooses which queued changes are tested together under `land_batch_max: agent` (BR-2695, D-186). */
const batchCmd = takesMany(defineCommand({
  meta: { description: "Under land_batch_max: agent, put changes in one landing group (tested together when the first lands); --clear takes them out; no changes lists the groups (main session or a person only)" },
  args: {
    changes: { type: "positional", required: false, description: "The changes (C-n), at least two to group" },
    clear: { type: "boolean", description: "Take the named changes out of their groups" },
  },
  run({ args }) {
    const named = args._.map((c) => normalizeSubject(String(c)));
    const ws = workspace();
    if (named.length === 0 && !args.clear) {
      const groups = landGroups(ws.db);
      const free = queuedUngrouped(ws.db).map((q) => q.change);
      for (const g of groups) say(`group ${g.id}: ${g.members.join(", ")}`);
      if (free.length > 0) say(`queued in no group: ${free.join(", ")}`);
      if (groups.length === 0 && free.length === 0) say("no landing groups and nothing queued");
      if (ws.config.landBatchMax !== "agent") say(`land_batch_max is ${batchMaxText(ws.config.landBatchMax)}: groups count only under land_batch_max: agent`);
      return;
    }
    // Refusals change nothing (BR-2695); usage first, then who runs it and the config, then the changes themselves.
    const least = args.clear ? 1 : 2;
    if (named.length < least) fail({ code: "invalid", message: args.clear ? "--clear needs the changes to take out of their groups: canon work batch --clear <C-n>…" : "a landing group needs at least two changes: canon work batch <C-n> <C-m>…" });
    const bad = named.find((c) => !/^C-\d+$/.test(c));
    if (bad !== undefined) fail({ code: "invalid", message: `a landing group holds changes C-<number>, got ${JSON.stringify(bad)}` });
    const twice = named.find((c, i) => named.indexOf(c) !== i);
    if (twice !== undefined) fail({ code: "invalid", message: `${twice} is named twice` });
    if (isWorker(ws.actor)) fail({ code: "refused", message: `${ws.actor} is a worker: landing groups are the main session's and the owner's to choose (D-186); land with canon work land and let the main session group it` });
    if (ws.config.landBatchMax !== "agent") fail({ code: "refused", message: `land_batch_max is ${batchMaxText(ws.config.landBatchMax)}: landing groups count only under land_batch_max: agent (canon/config.yaml), so nothing was grouped` });
    if (args.clear) {
      const r = clearGroups(ws.db, ws.actor, named);
      const out = named.filter((c) => !r.left.includes(c));
      say(r.left.length > 0 ? `left their groups: ${r.left.join(", ")}${r.dissolved.length > 0 ? `; group ${r.dissolved.join(", ")} void (one member left)` : ""}` : "none of them was in a group");
      if (r.left.length > 0 && out.length > 0) say(`in no group already: ${out.join(", ")}`);
      return;
    }
    const states = changeStates(ws, { delegatable: false });
    if (!states.ok) fail(states.error);
    const missing = named.find((c) => !states.value.states.some((s) => s.id === c));
    if (missing !== undefined) fail({ code: "not_found", message: `${missing}: no such change` });
    const closed = named.find((c) => isClosed(states.value.states.find((s) => s.id === c)!));
    if (closed !== undefined) fail({ code: "conflict", message: `${closed} is closed: only open changes land, so nothing was grouped` });
    const g = formGroup(ws.db, ws.actor, named);
    say(`group ${g.id}: ${g.members.join(", ")}`);
  },
}));

export const landCommands: DomainCommands = { commands: [entry("land", 20, landCmd, "work"), entry("land", 20, choreLandCmd, "chore"), entry("unstall", 21, unstallCmd, "work"), entry("approve", 48, approveCmd), entry("reject", 49, rejectCmd), entry("batch", 23, batchCmd, "work")] };
