/**
 * Process liveness probes (D-11). A process is named by its pid and its start time, so a pid the OS reused for
 * another process never passes for the original. The probes read the process table through `ps`, which macOS and
 * Linux both ship.
 */
import { basename } from "node:path";
import { agentSession } from "../../kernel/agent.ts";

export interface Proc {
  readonly pid: number;
  /** `ps -o lstart` of the process, in the C locale and UTC. */
  readonly start: string;
}

function ps(args: readonly string[], zone: "utc" | "local" = "utc"): { code: number; out: string } | undefined {
  try {
    // reason: lstart is printed in the caller's time zone; fixing locale and zone makes two sessions read one string (BR-2100).
    const env = zone === "utc" ? { ...process.env, LC_ALL: "C", TZ: "UTC" } : { ...process.env, LC_ALL: "C" };
    const r = Bun.spawnSync(["ps", ...args], { stdout: "pipe", stderr: "pipe", env });
    return { code: r.exitCode ?? -1, out: r.stdout.toString() };
  } catch {
    return undefined;
  }
}

/**
 * Whether a child process has ended, read from the process table: no such process, or one that ended and waits to be
 * reaped (state Z). For a caller that waits synchronously, whose event loop never runs to record the child's exit
 * (BR-2724). Undefined when the table cannot be read.
 */
export function childEnded(pid: number): boolean | undefined {
  const r = ps(["-o", "stat=", "-p", String(pid)]);
  if (!r) return undefined;
  const stat = r.out.trim();
  return r.code !== 0 || stat === "" || stat.startsWith("Z");
}

/** The start time of a live process; null when no process has this pid; undefined when the table cannot be read. */
export function processStart(pid: number, zone: "utc" | "local" = "utc"): string | null | undefined {
  const r = ps(["-o", "lstart=", "-p", String(pid)], zone);
  if (!r) return undefined;
  const start = r.out.trim().replace(/\s+/g, " ");
  if (start !== "") return start;
  // reason: ps exits 1 with no output when the pid is not in the table; anything else is an unreadable table.
  return r.code === 1 ? null : undefined;
}

/** One process table: each pid's `ps -o lstart`, whitespace collapsed; undefined when the table cannot be read. */
export type StartTable = ReadonlyMap<number, string> | undefined;

/** The whole process table in one `ps`, so a round that checks many pids spawns one process, not one per pid (C-836). */
export function readStartTable(zone: "utc" | "local"): StartTable {
  const r = ps(["-A", "-o", "pid=,lstart="], zone);
  if (!r || r.code !== 0) return undefined;
  const table = new Map<number, string>();
  for (const line of r.out.split("\n")) {
    const row = /^\s*(\d+)\s+(\S.*)$/.exec(line);
    if (row) table.set(Number(row[1]), row[2]!.trim().replace(/\s+/g, " "));
  }
  return table;
}

/** `kill(pid, 0)`: "gone" on ESRCH, "alive" when it exists (EPERM: another user's process), undefined on anything else. */
export function signalProbe(pid: number): "gone" | "alive" | undefined {
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === "ESRCH" ? "gone" : code === "EPERM" ? "alive" : undefined;
  }
}

/** How long a process table read is reused by later probes in this process (C-836). */
export const TABLE_REUSE_MS = 1000;

export interface StartReaderDeps {
  readonly signal: (pid: number) => "gone" | "alive" | undefined;
  readonly table: (zone: "utc" | "local") => StartTable;
  readonly now: () => number;
}

/**
 * A reader with processStart's answers that spawns as little as it can (C-836): `kill(pid, 0)` settles a pid that no
 * process has without any `ps`; a live pid is looked up in one whole-table read, reused for {@link TABLE_REUSE_MS}.
 */
export type StartRead = (pid: number, zone: "utc" | "local", expected?: string) => string | null | undefined;

export function startReader(deps: StartReaderDeps): StartRead {
  const cache = new Map<"utc" | "local", { at: number; table: StartTable }>();
  const fresh = (zone: "utc" | "local"): StartTable => {
    const table = deps.table(zone);
    if (table) cache.set(zone, { at: deps.now(), table });
    return table;
  };
  return (pid, zone, expected) => {
    if (deps.signal(pid) === "gone") return null;
    const hit = cache.get(zone);
    if (hit && deps.now() - hit.at < TABLE_REUSE_MS) {
      const start = hit.table!.get(pid);
      // reason: a reused table only confirms; a pid it lacks or shows with another start than `expected` may have started since
      // it was read, so anything else is read again before the process counts as gone (D-11, C-836)
      if (start !== undefined && (expected === undefined || start === expected)) return start;
    }
    const table = fresh(zone);
    if (!table) return undefined;
    return table.get(pid) ?? null;
  };
}

/** processStart for liveness probes: kill 0 first, then a shared, briefly reused process table (C-836). */
export const probedStart: StartRead = startReader({ signal: signalProbe, table: readStartTable, now: () => Date.now() });

export function processOf(pid: number): Proc | undefined {
  const start = processStart(pid);
  return start ? { pid, start } : undefined;
}

/**
 * True only when the process is provably gone: no process has its pid, or the pid now belongs to a process that
 * started at another time. False while it runs; undefined when the table cannot be read, so the caller falls back
 * to the time-based lease instead of guessing.
 */
export function isGone(p: Proc, read: StartRead = probedStart): boolean | undefined {
  const start = read(p.pid, "utc", p.start);
  if (start === undefined) return undefined;
  if (start === null) return true;
  if (start === p.start) return false;
  // reason: records written before C-74 hold the start in the writer's local zone; read it that way too before calling it gone (BR-2100).
  const local = read(p.pid, "local", p.start);
  if (local === undefined) return undefined; // an unreadable table proves nothing (D-11)
  return local !== p.start;
}

/** This canon process. */
export function selfProcess(): Proc | undefined {
  return processOf(process.pid);
}

/**
 * The host process this command runs under: Codex uses its nearest codex ancestor; Claude uses CLAUDE_PID, believed only when it is an
 * ancestor of this process (an inherited, stale value from another session is ignored). Every agent of one Claude
 * Code session, subagents included, runs under the same process, so this names the session, not the agent (D-11).
 */
export function sessionProcess(env: Record<string, string | undefined> = process.env): Proc | undefined {
  if (agentSession(env)?.runtime === "codex") {
    const r = ps(["-axo", "pid=,ppid=,comm="]);
    if (!r || r.code !== 0) return undefined;
    const table = new Map<number, { parent: number; command: string }>();
    for (const line of r.out.split("\n")) {
      const row = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
      if (row) table.set(Number(row[1]), { parent: Number(row[2]), command: row[3]!.trim() });
    }
    for (let pid = table.get(process.pid)?.parent, i = 0; pid !== undefined && pid > 1 && i < 128; pid = table.get(pid)?.parent, i++) {
      const row = table.get(pid);
      if (row && basename(row.command) === "codex") return processOf(pid);
    }
    return undefined;
  }
  if (env["CLAUDECODE"] !== "1") return undefined;
  const claimed = Number(env["CLAUDE_PID"]);
  if (!Number.isInteger(claimed) || claimed <= 1) return undefined;
  const r = ps(["-axo", "pid=,ppid="]);
  if (!r || r.code !== 0) return undefined;
  const parent = new Map<number, number>();
  for (const line of r.out.split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (pid !== undefined && ppid !== undefined && Number.isInteger(pid) && Number.isInteger(ppid)) parent.set(pid, ppid);
  }
  for (let p: number | undefined = process.pid, i = 0; p !== undefined && p > 1 && i < 128; p = parent.get(p), i++) {
    if (p === claimed) return processOf(claimed);
  }
  return undefined;
}

/**
 * Whether this process runs inside a Claude Code session that another Claude Code session started (BR-2468, D-111):
 * walking up from this process, a process named `claude` is found above the first one. A worker that a delegation
 * tool starts with `claude -p` from the main session's Bash is one; its hook input has no `agent_id`. Undefined when
 * the process table cannot be read.
 */
export function startedBySession(pid: number = process.pid): boolean | undefined {
  const r = ps(["-axo", "pid=,ppid=,comm="]);
  if (!r || r.code !== 0) return undefined;
  return nestedIn(r.out, pid);
}

/** The walk of {@link startedBySession} over a `ps -axo pid=,ppid=,comm=` table. */
export function nestedIn(table: string, pid: number): boolean {
  const up = new Map<number, { ppid: number; name: string }>();
  for (const line of table.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*?)\s*$/.exec(line);
    if (m) up.set(Number(m[1]), { ppid: Number(m[2]), name: m[3]!.split("/").pop()! });
  }
  let sessions = 0;
  for (let p: number | undefined = pid, i = 0; p !== undefined && p > 1 && i < 128; p = up.get(p)?.ppid, i++) {
    if (up.get(p)?.name === "claude" && ++sessions === 2) return true;
  }
  return false;
}
