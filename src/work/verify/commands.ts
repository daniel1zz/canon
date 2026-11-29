import { defineCommand } from "citty";
import { entry, EXIT, fail, must, say, workspace, type DomainCommands } from "../../invocation/command.ts";
import { takesMany } from "../../invocation/strict.ts";
import { workTest, workTestFailed } from "./verify.ts";
import { heavyRun } from "./heavy-run.ts";
import { backgroundRun, recordExit } from "../land/detach.ts";
import { stopTest, testInBackground, TEST_RUN } from "./background.ts";
import { failingOnMainToo, redMainTestLines } from "../watch/redmain.ts";
import { testActor } from "./test-actor.ts";
import { combinedTest } from "./combined.ts";

/** `canon work test`. */

export { testActor } from "./test-actor.ts";

const test = takesMany(defineCommand({
  meta: { description: "Run the test files related to this change (changed tests, tests importing changed files, tests naming touched rules), one file per test_command run; --all runs every test file; named files run instead of selecting" },
  args: {
    all: { type: "boolean", description: "Run every test file, not only the related ones" },
    files: { type: "positional", required: false, description: "Test files to run instead of selecting; their reports are recorded (BR-2344)" },
    stop: { type: "boolean", description: "Stop this worktree's test run going on in the background and print how it ended" },
    changes: { type: "string", description: "Test several open changes together: C-1,C-2,… (each claimed, its worktree committed); their selections run once on main with their commits applied in this order" },
  },
  async run({ args }) {
    const started = workspace();
    const only = args._.map(String);
    if (args.all && only.length > 0) fail({ code: "invalid", message: "name test files or pass --all, not both" });
    const changes = args.changes === undefined ? undefined : String(args.changes).split(",").map((c) => c.trim()).filter(Boolean);
    // reason: a combined run tests what each change selects; it names no files and is not --all (BR-2679)
    if (changes !== undefined && (args.all || only.length > 0 || args.stop)) fail({ code: "invalid", message: "--changes takes no test files, no --all and no --stop" });
    const run = backgroundRun(process.env, process.ppid, TEST_RUN.env);
    if (run === undefined) {
      if (args.stop) {
        if (args.all || only.length > 0) fail({ code: "invalid", message: "--stop takes no test files and no --all" });
        const stopped = await stopTest(started);
        if (!stopped.ok) fail({ code: stopped.code, message: stopped.message });
        process.exit(stopped.ok ? stopped.code : EXIT.ok);
      }
      // The run goes on in its own background process; this one only follows it and exits with its code (BR-2467).
      process.exit(await testInBackground(started, [...(args.all ? ["--all"] : []), ...(changes !== undefined ? ["--changes", changes.join(",")] : []), ...only]));
    }
    if (args.stop) fail({ code: "invalid", message: "--stop is not for the background test run itself" });
    recordExit(run);
    const ws = testActor(started);
    // A failing main is said before the run and again after it, on standard error, never changing the exit code (BR-2600).
    for (const line of redMainTestLines(ws.db, ws.actor)) console.error(line);
    const r = must(changes !== undefined ? await combinedTest(ws, changes, say) : await workTest(ws, Boolean(args.all), say, undefined, only));
    const onMain = failingOnMainToo(ws.db, r.failedFiles ?? []);
    if (onMain.length > 0) console.error(`failing on main too: ${onMain.join(", ")} (main's failures, not caused by this change)`);
    for (const line of redMainTestLines(ws.db, ws.actor)) console.error(line);
    if (workTestFailed(r)) process.exit(EXIT.refused);
  },
}));

/** `canon heavy run [--] <command> [args…]` (BR-2631). */
const heavyRunCmd = takesMany(defineCommand({
  meta: { description: "Run a heavy command (recording, export, build) after waiting for the machine load like canon work test does; a compound command goes in sh -c '…'" },
  args: { command: { type: "positional", required: false, description: "The command and its arguments; put -- before them when they hold options" } },
  async run({ rawArgs }) {
    const ws = workspace();
    const argv = rawArgs[0] === "--" ? rawArgs.slice(1) : [...rawArgs];
    process.exit(must(await heavyRun(ws, argv, say)));
  },
}));

export const verifyCommands: DomainCommands = { commands: [entry("test", 30, test, "work"), entry("run", 1, heavyRunCmd, "heavy")] };
