import { readFileSync } from "node:fs";
import { defineCommand } from "citty";
import { fail, must, say, workspace } from "../../invocation/command.ts";
import { takesMany } from "../../invocation/strict.ts";
import { isWorker } from "../delegation/worker.ts";
import { checkMessages, messages, parseNumbers, parsePrompt, parseTarget, recordMessage, renderInbox, resolveMessages, targetExists, targetText } from "./inbox.ts";

/** One systemMessage line on stdout and exit 0: the hook never blocks the owner's message, and tells the owner why (BR-2692). */
const notRecorded = (why: string): void => { process.stdout.write(`${JSON.stringify({ systemMessage: `canon owner record: ${why}; this message was not recorded` })}\n`); };

const record = defineCommand({
  meta: { description: "Record the message the owner just sent into the owner inbox (run by the UserPromptSubmit hook, reads its data on stdin)" },
  args: { hook: { type: "boolean", description: "Read the hook input from stdin" } },
  run({ args }) {
    if (!args.hook) fail({ code: "invalid", message: "`canon owner record` is run by the UserPromptSubmit hook: pass --hook, the hook input comes on stdin" });
    let raw: string;
    try { raw = readFileSync(0, "utf8"); } catch (e) { return notRecorded(`cannot read stdin (${(e as Error).message})`); }
    const parsed = parsePrompt(raw, process.env);
    if (!parsed.ok) return notRecorded(parsed.error.message);
    if (parsed.value.kind === "skip") return;
    // reason: anything that goes wrong while writing is reported the same way, never as a failing exit that could block the message (BR-2692)
    try {
      const r = recordMessage(parsed.value.cwd ?? process.cwd(), parsed.value.session, parsed.value.text);
      if (!r.ok) notRecorded(r.error.message);
    } catch (e) { notRecorded((e as Error).message); }
  },
});

const list = defineCommand({
  meta: { description: "List the owner's messages no session has resolved yet, oldest first (--all: the resolved ones too)" },
  args: {
    all: { type: "boolean", description: "Also list the resolved messages, with their targets" },
    full: { type: "boolean", description: "Print each message's whole text below its line" },
  },
  run({ args }) {
    const ws = workspace();
    for (const line of renderInbox(messages(ws.db, args.all === true), args.full === true)) say(line);
  },
});

const resolve = takesMany(defineCommand({
  meta: { description: "Point owner messages at tracked work canon finds (C-n, D-n, BR-n on main or a change branch, an issue #n gh finds), or say they ask for nothing with none:\"<reason>\"; all or none, and a resolved message keeps its target" },
  args: {
    messages: { type: "positional", required: false, description: "Message numbers as canon owner list shows them (#<n>)" },
    to: { type: "string", description: "C-n, D-n, BR-n, #n or none:\"<reason>\"" },
  },
  run({ args, rawArgs }) {
    // reason: the order of refusals is BR-2693's: usage (2), a worker (1), unknown message (3), already resolved (5), then the target (3, 4)
    const given = positionals(rawArgs);
    const ids = must(parseNumbers(given));
    if (typeof args.to !== "string") fail({ code: "invalid", message: `--to is required: C-n, D-n, BR-n, #n or none:"<reason>"` });
    const ws = workspace();
    const target = must(parseTarget(args.to, ws.config.types));
    // reason: the main session puts the owner's messages on tracked work, as a worker does not withdraw the owner's questions (BR-2693, BR-2628)
    if (isWorker(ws.actor)) fail({ code: "refused", message: `${ws.actor} is a worker: owner messages are resolved by the main session or a person; nothing resolved` });
    must(checkMessages(ws.db, ids));
    must(targetExists(ws, target));
    const text = targetText(target);
    must(resolveMessages(ws.db, ws.actor, ids, text));
    for (const id of ids) say(`#${id} → ${text}`);
  },
}));

/** The positional words of `canon owner resolve`: everything but --to and its value. */
function positionals(raw: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const a = raw[i]!;
    if (a === "--to") { i++; continue; }
    if (a.startsWith("--to=")) continue;
    out.push(a);
  }
  return out;
}

export const owner = defineCommand({
  meta: { description: "The owner inbox: what the owner said in the main session, each pointed at tracked work or marked as asking for nothing (D-178)" },
  subCommands: { list, record, resolve },
});
