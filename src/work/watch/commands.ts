import { defineCommand } from "citty";
import { entry, EXIT, must, say, workspace, type DomainCommands } from "../../invocation/command.ts";
import { watch } from "./watch.ts";
import { fullRun } from "./full-run.ts";

/** `canon floor watch`: the background floor of merge-then-test (D-31). */

const watchCmd = defineCommand({
  meta: { description: "With floor_timing: after, test main's latest commit in a temporary worktree once the untested landings are due (floor_quiet_minutes, floor_max_untested, floor_max_age_minutes); one at a time, latest commit only (landings and canon brief start it). --now tests at once" },
  args: { now: { type: "boolean", description: "Test main's latest commit now, whatever the thresholds say; waits for a test in progress and returns when main's latest commit is tested" } },
  async run({ args }) {
    const ws = workspace();
    const r = must(await watch(ws, say, { now: Boolean(args.now) }));
    // reason: exit 1 when the last commit it tested failed, as a refusing check exits (D-4); the result is also in floor.fail.
    if (r.tested.at(-1)?.passed === false) process.exit(EXIT.refused);
  },
});

const fullRunCmd = defineCommand({
  meta: { description: "Record the project's own background full test run on main: --result fail puts main's failure in the failing-main record (canon brief, canon work due, --fix-main); --result pass takes it off (BR-2713)" },
  args: {
    result: { type: "string", required: true, description: "fail or pass" },
    commit: { type: "string", required: true, description: "The commit of main the full run tested" },
    log: { type: "string", description: "fail: the full run's log; its last 40 lines go into the record" },
    files: { type: "string", description: "fail: the failing test files, comma-separated" },
    "last-pass": { type: "string", description: "fail: the last commit of main the full run passed on" },
    culprit: { type: "string", description: "fail: the landing the full run found by bisection" },
  },
  run({ args }) {
    const ws = workspace();
    const s = (v: unknown) => (typeof v === "string" ? v : undefined);
    must(fullRun(ws, { result: s(args.result), commit: s(args.commit), log: s(args.log), files: s(args.files), lastPass: s(args["last-pass"]), culprit: s(args.culprit) }, say));
  },
});

export const watchCommands: DomainCommands = {
  groups: [{ name: "floor", rank: 125, meta: { description: "The tests run in the background on main: canon's floor (floor_timing: after, D-31) and the project's own full run (BR-2713)" } }],
  commands: [entry("watch", 10, watchCmd, "floor"), entry("full-run", 20, fullRunCmd, "floor")],
};
