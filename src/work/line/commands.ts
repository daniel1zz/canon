import { defineCommand } from "citty";
import { entry, json, workspace, type DomainCommands } from "../../invocation/command.ts";
import { git } from "../../kernel/git.ts";
import type { Workspace } from "../workspace.ts";
import type { Line } from "./config.ts";

/** One line as `canon line list` shows it (BR-2715): its declaration, and its branch's tip when the branch exists. */
export interface LineState extends Line {
  readonly tip: string | null;
}

/** The lines this checkout's canon/config.yaml declares, each with its branch's tip or null when the branch does not exist yet. */
export function lineStates(ws: Workspace): LineState[] {
  return ws.config.lines.map((l) => {
    const r = git(ws.root, "rev-parse", "--verify", "--quiet", `refs/heads/${l.branch}^{commit}`);
    return { ...l, tip: r.ok && r.value.trim() !== "" ? r.value.trim() : null };
  });
}

/** `canon line list` (BR-2715). */
const list = defineCommand({
  meta: { description: "The lines canon/config.yaml declares (D-207): each long-lived branch other than main, the paths it owns, how main is synced into it, and its branch's tip" },
  args: { json: { type: "boolean", description: "Print JSON" } },
  run({ args }) {
    const ws = workspace();
    const lines = lineStates(ws);
    if (args.json) return json(lines);
    if (lines.length === 0) {
      console.log("no lines: canon/config.yaml declares no `lines`; every change lands on main (D-207)");
      return;
    }
    for (const l of lines) {
      console.log(`${l.name}  ${l.branch}  ${l.tip === null ? "(no branch yet)" : l.tip.slice(0, 8)}  sync: ${l.sync}`);
      console.log(`  paths: ${l.paths.join(", ")}`);
    }
  },
});

export const lineCommands: DomainCommands = {
  groups: [{ name: "line", rank: 130, meta: { description: "Lines: long-lived branches other than main that own a set of paths (D-207)" } }],
  commands: [entry("list", 10, list, "line")],
};
