import { defineCommand } from "citty";
import { entry, EXIT, fail, must, say, workspace, type DomainCommands } from "../invocation/command.ts";
import { repoLocation } from "../kernel/git.ts";
import { REPORT_UPDATE_NOTE } from "../work/verify/report.ts";
import { AGENT_ARG } from "./targets.ts";
import { assetsStatus, WORKTREES_EXCLUDE } from "./update.ts";
import { skillsSource } from "./install.ts";
import { updateProject } from "./update-project.ts";
import { uninstall as uninstallProject } from "./uninstall.ts";

/** Discovery is automatic (brief, work start); updating happens only when someone asks for it (D-10). */
const update = defineCommand({
  meta: { description: "Update canon's project files to this canon's version as its own landed change; --check only reports" },
  args: {
    ...AGENT_ARG,
    check: { type: "boolean", description: "Only report what is out of date; exit 1 when something is" },
    force: { type: "boolean", description: "Overwrite skill files that were edited in this project" },
  },
  async run({ args }) {
    if (args.check) {
      // reason: --check only reads, so it does not open (and so create) the coordination database (BR-2084)
      const root = must(repoLocation(process.cwd(), "show-toplevel"));
      const st = must(assetsStatus(root, must(skillsSource()), args.agent));
      if (st.current) return say(`canon project files: up to date (version ${st.version})`);
      say(`canon project files are out of date (version ${st.version}):`);
      for (const o of st.outdated) say(`  ${o}${st.edited.some((e) => o === `skill ${e}`) ? "  (edited in this project)" : ""}`);
      process.exit(EXIT.refused);
    }
    const ws = workspace();
    const out = must(await updateProject(ws, must(skillsSource()), Boolean(args.force), ws.config.landTimeoutMs, say, args.agent));
    if (out.kind === "current") return say(`canon project files: up to date (version ${out.version})`);
    if (out.kind === "local") {
      const what = [out.guard ? "git hook installed: main moves only through canon work land" : "", out.exclude ? `git exclude: ${WORKTREES_EXCLUDE} added to info/exclude` : ""].filter(Boolean).join("; ");
      say(`${what}; canon project files are now up to date (version ${out.version})`);
      return say(REPORT_UPDATE_NOTE);
    }
    if (out.kind === "landed") {
      say(`updated to ${out.version} in ${out.change}, landed ${out.sha.slice(0, 9)}`);
      return say(REPORT_UPDATE_NOTE);
    }
    console.error(`canon: the update ${out.change} did not land: ${out.message}`);
    // reason: still queued is a timeout, not a refusal: the caller runs the landing again (BR-2022)
    process.exit(out.kind === "timeout" ? EXIT.timeout : EXIT.refused);
  },
});

/** Removes canon from the project (D-46): one landed change, then the local cleanup in each clone. */
const uninstall = defineCommand({
  meta: { description: "Remove canon from this project: lands one change deleting canon's skills, its host hook entries and managed instruction block and canon/config.yaml once no work is in flight, then removes the git hook, worktrees, coordination state and refs in this clone; in another clone after that change, only the local cleanup. canon/ documents and recovery refs stay unless asked" },
  args: {
    force: { type: "boolean", description: "Also delete canon skill files that were edited in this project" },
    "purge-recovery": { type: "boolean", description: "Also delete refs/canon/archive (work canon work drop kept) and refs/canon/snapshots" },
    "remove-knowledge": { type: "boolean", description: "Also remove canon/ (rules, decisions, changes, notes) from main in a commit of its own" },
    timeout: { type: "string", description: "Minutes to wait in the landing queue (default: land_timeout_minutes, 60)" },
  },
  async run({ args }) {
    const minutes = args.timeout === undefined ? undefined : Number(args.timeout);
    if (minutes !== undefined && (!Number.isFinite(minutes) || minutes <= 0)) fail({ code: "invalid", message: `--timeout must be a positive number of minutes, got ${JSON.stringify(args.timeout)}` });
    const out = must(await uninstallProject(process.cwd(), { force: Boolean(args.force), purgeRecovery: Boolean(args["purge-recovery"]), removeKnowledge: Boolean(args["remove-knowledge"]), timeoutMs: minutes === undefined ? undefined : minutes * 60_000 }, say));
    if (out.kind === "done") return say("canon is uninstalled from this clone");
    if (out.kind === "not-installed") return say("canon is not installed here");
    console.error(`canon: ${out.message}`);
    // reason: still queued or background commands still running is "later", not a refusal (BR-2022, BR-2283)
    process.exit(out.kind === "refused" ? EXIT.refused : EXIT.timeout);
  },
});

export const maintenanceCommands: DomainCommands = {
  commands: [entry("update", 170, update), entry("uninstall", 175, uninstall)],
};
