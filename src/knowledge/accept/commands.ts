import { defineCommand } from "citty";
import { corpusOf, entry, EXIT, fail, must, say, workspace, type DomainCommands } from "../../invocation/command.ts";
import { accept } from "./accept.ts";
import { requeueAcceptance, runAcceptances } from "./landed.ts";
import { isChore, normalizeSubject } from "../../work/session/subject.ts";

/** `canon accept`: the owner's acceptance of main's current commit (BR-2462, D-89, D-104). */
const acceptCmd = defineCommand({
  meta: { description: "Accept main's current commit: canon check clean, every rule and decision changed since the last acceptance accepted (no open finding or suspect reference on it), every landed review done, the commit tested; moves refs/canon/accepted" },
  async run() {
    const ws = workspace();
    const read = corpusOf(ws);
    const r = must(await accept(ws, say, read));
    if (r.verdicts.length > 0) {
      say("awaiting the owner's verdict:");
      for (const v of r.verdicts) say(`  #${v.finding} (question #${v.question}, canon human pending): ${v.text}`);
    }
    for (const reason of r.reasons) say(`not accepted: ${reason}`);
    for (const w of r.waiting) say(`not finished: ${w}`);
    if (r.older) say(r.older);
    if (r.reasons.length > 0) process.exit(EXIT.refused);
    if (r.waiting.length > 0) process.exit(EXIT.timeout);
    say(`accepted ${r.commit}`);
  },
});

/** `canon work accept-landed`: the background runner of the acceptances after landing (BR-2667); each landing that needs one starts it. */
const acceptLanded = defineCommand({
  meta: { description: "Run the queued acceptances after landing (the project's accept_command judging the rules and due quality standards of a landed commit) one at a time until none is left; each landing that needs one starts it in the background, and canon work after-land reports the results. --again <C-n> queues the acceptance after that change's latest landing again when it could not run" },
  args: { again: { type: "string", description: "Change id: queue the acceptance after its latest landing again (only when it could not run) and start the runner" } },
  async run({ args }) {
    if (args.again !== undefined) {
      const change = normalizeSubject(String(args.again).trim());
      if (!/^C-\d+$/.test(change) && !isChore(change)) {
        console.error(`canon: --again takes a change id (C-n), got ${JSON.stringify(args.again)}`);
        process.exit(EXIT.usage);
      }
      const q = requeueAcceptance(workspace(), say, change);
      if (!q.ok) fail(q.error);
      return;
    }
    const r = await runAcceptances(workspace(), say);
    if (!r.ok) fail(r.error);
  },
});

export const acceptCommands: DomainCommands = { commands: [entry("accept", 46, acceptCmd), entry("accept-landed", 73, acceptLanded, "work")] };
