import { err, ok, type Result } from "../../kernel/result.ts";
import { configKey, optionalString, positiveNumber, positiveValue, stringValue, TUNABLE, optional, required } from "../../invocation/key.ts";
import { REPORT_PLACEHOLDER, REPORT_RECIPES } from "./report.ts";
import type { SlotLimit } from "./slot.ts";

/** Where `test_command` takes the test file's path (BR-2160). */
export const FILE_PLACEHOLDER = "{file}";
/** In `test_batch_command`: the test files of one group, quoted and separated by spaces (BR-2711). */
export const FILES_PLACEHOLDER = "{files}";
/** In `test_batch_command`: the directory the command writes `<file>.xml` reports into (BR-2711). */
export const REPORTS_PLACEHOLDER = "{reports}";

/** A host of `remote_hosts`: ssh gets it as an argument, so it is not empty, has no white space and does not start with `-` (BR-2689). */
export const REMOTE_HOST = /^[^\s-]\S*$/;

/** One machine of `remote_hosts` (BR-2689): without `slots`, canon works out how many run there from its idle CPUs (D-187). */
export interface RemoteHost {
  readonly host: string;
  readonly slots?: number;
}

function readRemoteHosts(v: unknown): Result<readonly RemoteHost[] | undefined> {
  if (v === null) return ok(undefined);
  if (!Array.isArray(v)) return err("invalid", "`remote_hosts` must be a list of `{host}` or `{host, slots}`");
  const out: RemoteHost[] = [];
  for (const [i, item] of v.entries()) {
    const at = `\`remote_hosts\` item ${i + 1}`;
    if (typeof item !== "object" || item === null || Array.isArray(item)) return err("invalid", `${at} must be a mapping of host and slots`);
    const extra = Object.keys(item).find((k) => k !== "host" && k !== "slots");
    if (extra !== undefined) return err("invalid", `${at}: unknown entry \`${extra}\` (known: host, slots)`);
    const { host, slots } = item as Record<string, unknown>;
    // reason: the host becomes an argument of ssh; one starting with `-` would be read as an option (BR-2689)
    if (typeof host !== "string" || !REMOTE_HOST.test(host)) return err("invalid", `${at}: \`host\` must be a name ssh connects to: not empty, no white space, not starting with \`-\`, got ${JSON.stringify(host)}`);
    if (slots === undefined) {
      out.push({ host });
      continue;
    }
    if (typeof slots !== "number" || !Number.isInteger(slots) || slots < 1) return err("invalid", `${at}: \`slots\` must be a whole number of at least 1, got ${JSON.stringify(slots)}`);
    out.push({ host, slots });
  }
  return ok(out);
}

/** canon/config.yaml keys of `canon work test` (C-135). */
export const verifyKeys = {
  testCommand: configKey<string | undefined>({
    key: "test_command",
    doc: "Shell command `canon work test` runs once per selected test file: `{file}` is replaced by its path and `{report}` by the path the command writes a JUnit XML report to, which canon records per test file (BR-2160, BR-2337, D-23, D-64).",
    default: undefined,
    schema: { anyOf: [{ type: "null" }, { type: "string", maxLength: 0 }, { type: "string", allOf: [{ pattern: "\\{file\\}" }, { pattern: "\\{report\\}" }] }] },
    read: (v) => {
      const s = stringValue("test_command")(v);
      if (s.ok && s.value !== undefined) {
        if (!s.value.includes(FILE_PLACEHOLDER)) return err("invalid", `\`test_command\` must contain ${FILE_PLACEHOLDER}, where the test file's path goes, and ${REPORT_PLACEHOLDER}, where the command writes its JUnit XML report\n${REPORT_RECIPES}`);
        if (!s.value.includes(REPORT_PLACEHOLDER)) return err("invalid", `\`test_command\` must contain ${REPORT_PLACEHOLDER}, where the command writes its JUnit XML report: canon reads which tests a file has and whether they run from it (D-64)\n${REPORT_RECIPES}`);
      }
      return s;
    },
    commands: (v) => (v === undefined ? [] : [v]),
    flow: {
      steps: ["test.run"],
      role: required("没有它就不记录测试报告，canon check 找不到任何规则的测试"),
    },
    listed: 40,
    checked: 60,
  }),
  testBatchCommand: configKey<string | undefined>({
    key: "test_batch_command",
    doc: "Optional shell command the landing's test runs (its own tests and the cross tests) give several test files at once, so a runner with a high start-up cost starts once per group: `{files}` is replaced by the files' paths, quoted and separated by spaces, and `{reports}` by a directory where the command writes each file's JUnit XML report at `<{reports}>/<file>.xml`; canon reads and records each file's report as for `test_command` (BR-2711, D-199).",
    default: undefined,
    schema: { anyOf: [{ type: "null" }, { type: "string", maxLength: 0 }, { type: "string", allOf: [{ pattern: "\\{files\\}" }, { pattern: "\\{reports\\}" }] }] },
    read: (v) => {
      const s = stringValue("test_batch_command")(v);
      if (s.ok && s.value !== undefined && (!s.value.includes(FILES_PLACEHOLDER) || !s.value.includes(REPORTS_PLACEHOLDER))) {
        return err("invalid", `\`test_batch_command\` must contain ${FILES_PLACEHOLDER}, where the test files' paths go, and ${REPORTS_PLACEHOLDER}, the directory where it writes each file's JUnit XML report as <${REPORTS_PLACEHOLDER}>/<file>.xml`);
      }
      return s;
    },
    commands: (v) => (v === undefined ? [] : [v]),
    flow: {
      steps: ["test.run"],
      role: optional("不写：合入跑的每个测试文件各自用 test_command 启动一次"),
    },
    listed: 41,
    checked: 61,
  }),
  testSelectCommand: configKey<string | undefined>({
    key: "test_select_command",
    doc: "Shell command `canon work test` and the floor skip (BR-2164) ask which test files a change can break: it gets the changed repository paths on standard input, one per line, deleted ones included, and prints one test file per line, optionally a tab and why; empty output means none (BR-2346, D-64).",
    default: undefined,
    schema: optionalString,
    read: stringValue("test_select_command"),
    commands: (v) => (v === undefined ? [] : [v]),
    flow: {
      steps: ["test.select"],
      role: optional("不写：只挑改过的测试和点名了改过规则的测试"),
    },
    listed: 42,
    checked: 62,
  }),
  typecheckCommand: configKey<string | undefined>({
    key: "typecheck_command",
    doc: "Shell command `canon work test` runs once before the selected test files, such as the floor's type-check step; unset runs none (BR-2226).",
    default: undefined,
    schema: optionalString,
    read: stringValue("typecheck_command"),
    commands: (v) => (v === undefined ? [] : [v]),
    flow: {
      steps: ["test.typecheck"],
      role: optional("不写：不做类型检查"),
      idle: (v) => (v === undefined ? "typecheck_command 没写" : undefined),
    },
    listed: 45,
    checked: 65,
  }),
  testJobs: configKey<number | "auto">({
    key: "test_jobs",
    doc: "The most test files `canon work test` runs at once: a whole number of at least 1, or `auto` (half of the CPUs); another file is started only while a CPU is idle, so 1 means one at a time (BR-2302, D-56).",
    default: "auto",
    schema: { anyOf: [{ type: "integer", minimum: 1 }, { enum: ["auto"] }, { type: "null" }], default: "auto" },
    read: (v) => (v === null || v === "auto" ? ok("auto") : typeof v === "number" && Number.isInteger(v) && v >= 1 ? ok(v) : err("invalid", "`test_jobs` must be a whole number of at least 1, or `auto`")),
    flow: {
      steps: ["test.run"],
      role: TUNABLE,
    },
    listed: 46,
    checked: 66,
  }),
  alwaysTests: configKey<readonly string[]>({
    key: "always_tests",
    doc: "Globs of test files (among those `tests` finds) that `canon work test` selects on every run, reason `always`: tests a change can break without being imported by it or naming its rules, such as ones that read the whole source tree (BR-2297).",
    default: [],
    schema: { type: ["array", "null"], items: { type: "string", minLength: 1 }, default: [] },
    read: (v) => {
      if (v === null) return ok([]);
      if (!Array.isArray(v) || v.some((g) => typeof g !== "string" || g === "")) return err("invalid", "`always_tests` must be a list of test file globs, each a non-empty string");
      return ok(v as string[]);
    },
    flow: {
      steps: ["test.select"],
      role: optional("[]（默认）：没有每次都跑的测试"),
    },
    listed: 47,
    checked: 67,
  }),
  testTimeoutMinutes: configKey<number>({
    key: "test_timeout_minutes",
    doc: "How long one `canon work test` may run in all, in minutes (fractions allowed); past it the run stops like a signal stops it and fails, naming the slowest files and the machine load, since a run that long means the suite or the machine needs looking at (BR-2466). Default 30.",
    default: 30,
    schema: { type: ["number", "null"], exclusiveMinimum: 0, default: 30 },
    read: (v) => (v === null ? ok(30) : typeof v === "number" && v > 0 && Number.isFinite(v) ? ok(v) : err("invalid", "`test_timeout_minutes` must be a number of minutes greater than 0")),
    flow: {
      steps: ["test.run"],
      role: TUNABLE,
    },
    listed: 220,
    checked: 220,
  }),
  fullTestSlots: configKey<SlotLimit>({
    key: "full_test_slots",
    local: true,
    doc: "How many full test runs (`canon work test` with no test file named, and the background floor of main) go on at once on this machine, counting every worktree and every project using canon here; the others wait in line and say how many are ahead. `auto` (the default) does not count them: a full run goes when the machine load gate would let a step go now, auto runs in queue order, one at a time and an interval apart; a whole number of at least 1 caps them, 1 runs one at a time. Read again while a run waits (BR-2579).",
    default: "auto",
    schema: { anyOf: [{ type: "integer", minimum: 1 }, { enum: ["auto"] }, { type: "null" }], default: "auto" },
    // reason: the owner chose auto as the default on 2026-12-06 (BR-2579, D-194)
    read: (v) => (v === null || v === "auto" ? ok("auto") : typeof v === "number" && Number.isInteger(v) && v >= 1 ? ok(v) : err("invalid", "`full_test_slots` must be `auto` or a whole number of at least 1")),
    flow: {
      steps: ["test.run"],
      role: TUNABLE,
    },
    listed: 223,
    checked: 223,
  }),
  heavyMaxLoadPerCpu: configKey<number>({
    key: "heavy_max_load_per_cpu",
    local: true,
    doc: "The 5-minute load average per CPU at which heavy steps (canon work test, a landing's floor and test files, the background floor, canon heavy run) wait in the machine's load queue, and at which a failed background floor counts as failed under overload. Separate from delegate_max_load_per_cpu, which only limits delegating; default 2 (BR-2630, BR-2665, BR-2666, D-172).",
    default: 2,
    schema: positiveNumber(2),
    read: positiveValue("heavy_max_load_per_cpu", 1),
    flow: {
      steps: ["test.run"],
      role: TUNABLE,
    },
    listed: 234,
    checked: 234,
  }),
  heavyMinIdlePercent: configKey<number>({
    key: "heavy_min_idle_percent",
    local: true,
    doc: "When the 5-minute load is at heavy_max_load_per_cpu's limit, a heavy step still goes if the CPU measured over 5 seconds is at least this percent idle: on macOS the load average also counts threads that use no CPU. 0 turns the measurement off, so only the load counts; default 25 (BR-2630, BR-2665, D-183).",
    default: 25,
    schema: { type: ["number", "null"], minimum: 0, maximum: 100, default: 25 },
    read: (v) => (v === null ? ok(25) : typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100 ? ok(v) : err("invalid", "`heavy_min_idle_percent` must be a number from 0 to 100")),
    flow: {
      steps: ["test.run"],
      role: TUNABLE,
    },
    listed: 234.5,
    checked: 234.5,
  }),
  remoteHosts: configKey<readonly RemoteHost[] | undefined>({
    key: "remote_hosts",
    local: "only",
    doc: "This machine's other machines a heavy step's project command may hand test shards to: a list of `{host, slots}`, host a name ssh connects to, slots how many run there at once; without slots, as many as the host has idle CPUs when canon checks it (CPUs minus the 1-minute load, rounded down). Only in this clone's local.yaml. canon checks once per process which hosts answer (and print what remote_version_command prints here) and gives the command CANON_REMOTE_HOSTS and CANON_SSHLOGINFILE; canon machine remote overrides a host for a while; unset, no ssh runs (BR-2689, D-184, D-187).",
    default: undefined,
    schema: { type: ["array", "null"], items: { type: "object", additionalProperties: false, required: ["host"], properties: { host: { type: "string", pattern: REMOTE_HOST.source }, slots: { type: "integer", minimum: 1 } } } },
    read: readRemoteHosts,
    flow: {
      steps: ["test.run"],
      role: optional("不写：重步骤的命令拿不到远程主机，不跑 ssh"),
    },
    listed: 234.6,
    checked: 234.6,
  }),
  remoteVersionCommand: configKey<string | undefined>({
    key: "remote_version_command",
    doc: "Shell command whose output must be the same here and on a remote_hosts host for that host to be used, such as `godot --version`: run with sh -c in the repository and over ssh on each host, compared with white space trimmed at both ends. Unset, a host that answers ssh is used (BR-2689).",
    default: undefined,
    schema: optionalString,
    read: stringValue("remote_version_command"),
    flow: {
      steps: ["test.run"],
      role: optional("不写：连得上的远程主机就用，不核对版本"),
    },
    listed: 234.7,
    checked: 234.7,
  }),
  remotePrepare: configKey<string | undefined>({
    key: "remote_prepare",
    doc: "Shell command `canon heavy run --host` runs once in each new tree it sends to a remote_hosts host, before the command: install dependencies, import assets. Run with sh -c in the tree on the host; when it fails the tree is dropped and nothing runs there. Unset, nothing is prepared (BR-2701, D-191).",
    default: undefined,
    schema: optionalString,
    read: stringValue("remote_prepare"),
    flow: {
      steps: ["test.run"],
      role: optional("不写：远程的新树不做准备，直接跑命令"),
    },
    listed: 234.8,
    checked: 234.8,
  }),
  heavyCommands: configKey<readonly string[]>({
    key: "heavy_commands",
    doc: "Regular expressions (JavaScript syntax) that recognise this project's heavy commands (recording, export, build): while the 5-minute load is at the limit, the Bash hook refuses a matching command that does not run as `canon heavy run -- <command>`, which waits for the load like `canon work test` does (BR-2631, D-161). Default none.",
    default: [],
    schema: { type: ["array", "null"], items: { type: "string", minLength: 1 }, default: [] },
    read: (v) => {
      if (v === null) return ok([]);
      if (!Array.isArray(v) || v.some((p) => typeof p !== "string")) return err("invalid", "`heavy_commands` must be a list of regular expressions, each a string");
      for (const [i, p] of v.entries()) {
        try {
          new RegExp(p as string);
        } catch (e) {
          return err("invalid", `\`heavy_commands\` item ${i + 1} (${JSON.stringify(p)}) is not a valid regular expression: ${(e as Error).message}`);
        }
      }
      return ok(v as string[]);
    },
    flow: {
      steps: ["test.run"],
      role: optional("[]（默认）：Bash 前的 hook 不拦任何命令"),
    },
    listed: 232,
    checked: 232,
  }),
};
