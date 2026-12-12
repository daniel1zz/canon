import { defineCommand } from "citty";
import { entry, EXIT, fail, json, say, workspace, type DomainCommands } from "../../invocation/command.ts";
import { declaredLine, syncLine } from "./sync.ts";
import { landLine } from "./land-line.ts";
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
      if (l.domains.length > 0) console.log(`  domains: ${l.domains.join(", ")}`);
    }
  },
});

/** `canon line sync` (BR-2720). */
const sync = defineCommand({
  meta: { description: "Sync main into a line (D-207): in the line's own queue, merge main into the line's tip with a merge commit, run canon check and the floor on it, and move the line's branch; a conflict or a failing check leaves a worktree to finish with --continue" },
  args: {
    line: { type: "positional", required: true, description: "The line's name, as main's canon/config.yaml declares it" },
    continue: { type: "boolean", description: "Finish the sync that waits in its worktree: after resolving the conflict (or fixing and committing what failed)" },
    why: { type: "string", description: "Why this sync runs, said in its output (daily, a dependency)" },
  },
  async run({ args }) {
    const ws = workspace();
    const found = declaredLine(ws, String(args.line));
    if ("message" in found) fail({ code: "not_found", message: found.message });
    const out = await syncLine(ws, found.main, found.line, say, { continue: Boolean(args.continue), ...(typeof args.why === "string" ? { why: args.why } : {}) });
    const name = found.line.name;
    switch (out.kind) {
      case "synced":
        return say(`sync: ${found.line.branch} moved ${out.from.slice(0, 9)} → ${out.to.slice(0, 9)} with ${found.main} merged in`);
      case "made":
        return say(`sync: ${found.line.branch} did not exist; made it at ${found.main} ${out.to.slice(0, 9)}`);
      case "up-to-date":
        return say(`sync: ${found.line.branch} already has everything on ${found.main}`);
      case "pending":
        console.error(`canon: a sync of line ${name} waits in ${out.dir}: resolve or fix it there, commit, then canon line sync ${name} --continue`);
        process.exit(EXIT.refused);
      case "conflict":
        console.error(`canon: merging ${found.main} into ${found.line.branch} conflicts in: ${out.files.join(", ")}\nResolve them in ${out.dir}, then canon line sync ${name} --continue; ${found.line.branch} has not moved`);
        process.exit(EXIT.refused);
      case "failed":
        console.error(`canon: the merged tree fails ${out.stage === "check" ? "canon check" : "the floor"} (log: ${out.log}); ${found.line.branch} has not moved. Fix it in ${out.dir} (on the line's paths, or on ${found.main} when the cause is there), commit, then canon line sync ${name} --continue`);
        process.exit(EXIT.refused);
      case "error":
        fail({ code: "io", message: out.message });
    }
  },
});

/** `canon line land` (BR-2721). */
const landCmd = defineCommand({
  meta: { description: "Land a whole line into main (D-207) once the owner approved it (canon human ask \"approve line-<name>: land line <name> into main?\"): in main's queue, sync main into the line, check that the line changes only its paths and canon's documents, and fast-forward main to the line's tip" },
  args: { line: { type: "positional", required: true, description: "The line's name, as main's canon/config.yaml declares it" } },
  async run({ args }) {
    const ws = workspace();
    const found = declaredLine(ws, String(args.line));
    if ("message" in found) fail({ code: "not_found", message: found.message });
    const out = await landLine(ws, found.main, found.line, say);
    if (out.kind === "landed") return say(`line ${found.line.name} landed: ${found.main} moved ${out.from.slice(0, 9)} → ${out.to.slice(0, 9)}; ${found.line.branch} goes on from there`);
    if (out.kind === "nothing") return say(`line ${found.line.name} has nothing ${found.main} lacks; ${found.main} stays at ${out.to.slice(0, 9)}`);
    console.error(`canon: ${out.message}`);
    process.exit(EXIT.refused);
  },
});

export const lineCommands: DomainCommands = {
  groups: [{ name: "line", rank: 130, meta: { description: "Lines: long-lived branches other than main that own a set of paths (D-207)" } }],
  commands: [entry("list", 10, list, "line"), entry("sync", 20, sync, "line"), entry("land", 30, landCmd, "line")],
};
