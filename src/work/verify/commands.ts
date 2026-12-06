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
import { isWorker } from "../delegation/worker.ts";
import { duration } from "../reminders/handled.ts";
import { localConfigPath } from "../../invocation/config.ts";
import { clearRemote, remoteLines, setRemote, settingText } from "./remote-settings.ts";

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

/**
 * The options in front of the command of `canon heavy run`: `--host <h>` and any number of `--bring <path>`, each also as
 * `--name=value`, up to `--` or the first word that is not one of them (BR-2631, BR-2700). Everything after is the
 * command, its own options included.
 */
export function heavyRunArgs(raw: readonly string[]): { host?: string; bring: string[]; argv: string[] } {
  const bring: string[] = [];
  let host: string | undefined;
  let i = 0;
  for (; i < raw.length; i++) {
    const a = raw[i]!;
    if (a === "--") {
      i++;
      break;
    }
    const m = /^--(host|bring)(?:=(.*))?$/s.exec(a);
    if (m === null) break;
    const value = m[2] ?? raw[++i];
    if (value === undefined) fail({ code: "invalid", message: `--${m[1]} needs a value (BR-2700)` });
    if (m[1] === "host") host = value;
    else bring.push(value!);
  }
  return { ...(host === undefined ? {} : { host }), bring, argv: raw.slice(i) };
}

/** `canon heavy run [--host auto|local|<host>] [--bring <path>]… [--] <command> [args…]` (BR-2631, BR-2700). */
const heavyRunCmd = takesMany(defineCommand({
  meta: { description: "Run a heavy command (recording, export, build) after waiting for the machine load like canon work test does; --host auto runs it on the idlest machine, remote_hosts included, --bring names outputs to fetch back; a compound command goes in sh -c '…'" },
  args: {
    host: { type: "string", description: "Where to run: local (the default: here, after the load gate), auto (the machine with the most free CPUs, this one included) or a host remote_hosts declares" },
    bring: { type: "string", description: "A path or pattern, relative to the worktree, to fetch back from a remote run; give it once per path" },
    command: { type: "positional", required: false, description: "The command and its arguments; put -- before them when they hold options" },
  },
  async run({ rawArgs }) {
    const ws = workspace();
    const { host, bring, argv } = heavyRunArgs(rawArgs);
    process.exit(must(await heavyRun(ws, argv, say, {}, { ...(host === undefined ? {} : { host }), bring })));
  },
}));

/** `canon machine remote [<host> --slots <n>|--off|--auto [--for <30m|4h|2d>]]`: the main session's say over a remote_hosts host (BR-2689, D-187). */
const remoteCmd = defineCommand({
  meta: { description: "List each remote_hosts host's last measured CPUs, load and slots and the setting in force; with a host, --slots <n> fixes its slots, --off stops using it, --auto goes back to remote_hosts, --for <30m|4h|2d> ends the setting by itself (main session or a person only)" },
  args: {
    host: { type: "positional", required: false, description: "A host remote_hosts declares" },
    slots: { type: "string", description: "Use this many slots on the host, whatever its load (it must still answer and match remote_version_command)" },
    off: { type: "boolean", description: "Do not use the host" },
    auto: { type: "boolean", description: "Drop the setting: use the host as remote_hosts declares it" },
    for: { type: "string", description: "With --slots or --off: for how long, 30m, 4h or 2d; then the host goes back to remote_hosts" },
  },
  run({ args }) {
    const ws = workspace();
    const hosts = ws.config.remoteHosts ?? [];
    const given = [args.slots !== undefined, Boolean(args.off), Boolean(args.auto)].filter(Boolean).length;
    if (args.host === undefined) {
      if (given > 0 || args.for !== undefined) fail({ code: "invalid", message: "name the host to set: canon machine remote <host> --slots <n>|--off|--auto [--for <30m|4h|2d>]" });
      if (hosts.length === 0) return say(`no remote_hosts declared in ${localConfigPath(ws.root) ?? "this clone's local.yaml"}`);
      for (const line of remoteLines(ws.db, hosts)) say(line);
      return;
    }
    // Refusals change nothing; usage first, then who runs it, then the host (BR-2699).
    const host = String(args.host);
    if (given !== 1) fail({ code: "invalid", message: "give exactly one of --slots <n>, --off or --auto" });
    if (args.for !== undefined && args.auto) fail({ code: "invalid", message: "--for goes with --slots or --off; --auto has no end" });
    const slots = args.slots === undefined ? undefined : Number(args.slots);
    if (slots !== undefined && !(/^[1-9]\d*$/.test(String(args.slots).trim()))) fail({ code: "invalid", message: `--slots takes a whole number of at least 1, got ${JSON.stringify(args.slots)}; --off stops using the host` });
    const forMs = args.for === undefined ? undefined : duration(String(args.for));
    if (args.for !== undefined && forMs === undefined) fail({ code: "invalid", message: `--for takes a whole number with m, h or d (30m, 4h, 2d), got ${JSON.stringify(args.for)}` });
    // reason: exit 1 like canon work batch: how much of another machine a run takes is the main session's call (D-187, BR-2022)
    if (isWorker(ws.actor)) fail({ code: "refused", message: `${ws.actor} is a worker: the remote hosts' slots are the main session's and the owner's to set (D-187), so nothing was set` });
    if (!hosts.some((h) => h.host === host)) fail({ code: "invalid", message: `${host} is not in remote_hosts (${hosts.length === 0 ? "none declared" : hosts.map((h) => h.host).join(", ")}): declare it in ${localConfigPath(ws.root) ?? "this clone's local.yaml"} first` });
    if (args.auto) {
      say(clearRemote(ws.db, ws.actor, host) ? `${host}: setting dropped; the next heavy step uses it as remote_hosts declares it` : `${host}: had no setting; used as remote_hosts declares it`);
      return;
    }
    const s = setRemote(ws.db, ws.actor, host, slots, forMs);
    say(`${host}: ${settingText(s)}; the next heavy step uses it${s.until === undefined ? "" : `, and after that it goes back to remote_hosts`}`);
  },
});

export const verifyCommands: DomainCommands = {
  groups: [{ name: "machine", rank: 123, meta: { description: "This machine's remote hosts: what canon measured on them and the main session's settings" } }],
  commands: [entry("test", 30, test, "work"), entry("run", 1, heavyRunCmd, "heavy"), entry("remote", 1, remoteCmd, "machine")],
};
