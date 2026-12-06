import { mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../../kernel/git.ts";
import type { Workspace } from "../workspace.ts";
import { remoteSettings } from "./remote-settings.ts";

/**
 * The remote machines a heavy step's project command may hand shards to (BR-2689, D-184): this clone's local.yaml
 * declares them as `remote_hosts`; the first heavy step of a process checks every host at once over ssh, and every
 * project command a heavy step of this process starts gets the usable ones in CANON_REMOTE_HOSTS and CANON_SSHLOGINFILE.
 * canon only checks and hands over: it copies no file and runs no project command on another machine.
 */

export const REMOTE_HOSTS_ENV = "CANON_REMOTE_HOSTS";
export const SSHLOGINFILE_ENV = "CANON_SSHLOGINFILE";
/** The longest one host's check, or the local remote_version_command, may take (BR-2689). */
export const HOST_LIMIT_MS = 15_000;
/** Under `<git common dir>/canon/`: the directory of the sshlogin files, one per canon process. */
export const REMOTE_DIR = "remote";
/** `sshloginfile-<pid>`: the hosts in GNU Parallel's --sshloginfile format (BR-2689). */
export const SSHLOGINFILE = "sshloginfile-";
/** A file of REMOTE_DIR and the pid of the process that wrote it, its temporary file's too. */
const LOGIN_NAME = /^sshloginfile-(\d+)(?:\.tmp)?$/;

export interface ProbeDeps {
  /** How long one host's check, or the local remote_version_command, may take; HOST_LIMIT_MS but in tests. */
  readonly limitMs: number;
}

export type RemoteContext = Pick<Workspace, "root" | "db" | "actor"> & { readonly config: Pick<Workspace["config"], "remoteHosts" | "remoteVersionCommand"> };

interface Ran {
  readonly code: number | "timeout";
  readonly out: string;
  readonly err: string;
}

async function run(argv: readonly string[], cwd: string, limitMs: number): Promise<Ran> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    // reason: stdin ignored, or ssh would read the step's own input (BR-2689); the env given, since Bun otherwise looks
    // the program up on the PATH the process started with
    proc = Bun.spawn([...argv], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env } });
  } catch (e) {
    return { code: 127, out: "", err: (e as Error).message };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), limitMs);
  });
  const done = Promise.all([new Response(proc.stdout as ReadableStream).text(), new Response(proc.stderr as ReadableStream).text(), proc.exited]);
  const r = await Promise.race([done, timedOut]);
  clearTimeout(timer);
  if (r === "timeout") {
    // reason: a host that does not answer leaves no ssh behind (BR-2689)
    proc.kill("SIGKILL");
    await proc.exited;
    return { code: "timeout", out: "", err: "" };
  }
  return { code: r[2], out: r[0], err: r[1] };
}

const lastLine = (text: string): string => text.trim().split("\n").at(-1)?.trim() ?? "";
const failure = (what: string, r: Ran, limitMs: number): string => {
  if (r.code === "timeout") return `${what} timed out after ${limitMs} ms`;
  const last = lastLine(r.err);
  return `${what} exited ${r.code}${last === "" ? "" : `: ${last}`}`;
};

/** Whether a process with this pid exists: signal 0 is refused with ESRCH only when there is none. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** The sshlogin files this process wrote, removed when it exits. */
const written = new Set<string>();
const removeWritten = () => {
  for (const f of written) rmSync(f, { force: true });
};

/**
 * Writes this process's sshlogin file under `<git common dir>/canon/remote/` and returns its path: one per process, so
 * canon processes with different answers never overwrite each other's (BR-2689). Files of processes that are gone (a
 * SIGKILL runs no exit handler) are removed first; this one goes when the process exits.
 */
function writeLoginFile(root: string, lines: readonly string[]): string {
  const common = git(root, "rev-parse", "--path-format=absolute", "--git-common-dir");
  if (!common.ok) throw new Error(`remote_hosts: cannot find the git common directory of ${root}: ${common.error.message}`);
  const dir = join(common.value, "canon", REMOTE_DIR);
  mkdirSync(dir, { recursive: true });
  for (const name of readdirSync(dir)) {
    const pid = Number(LOGIN_NAME.exec(name)?.[1]);
    if (pid > 0 && !alive(pid)) rmSync(join(dir, name), { force: true });
  }
  const file = join(dir, `${SSHLOGINFILE}${process.pid}`);
  // reason: a signal handler ends canon through process.exit, which runs the exit handlers, so this covers SIGINT and SIGTERM too
  if (written.size === 0) process.on("exit", removeWritten);
  written.add(file);
  // reason: written to a temporary file and renamed, so a command reading it never sees half of it (BR-2689)
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${lines.join("\n")}\n`);
  renameSync(tmp, file);
  return file;
}

/** Separates the remote command's own output from the CPU count and load canon reads after it (BR-2689, D-187). */
export const MEASURE_MARK = "--canon-measure--";

/**
 * What runs on a host over ssh: the remote_version_command (or `true`), then the host's CPU count and 1-minute load
 * after MEASURE_MARK, keeping the command's exit code (BR-2689, D-187). The command runs in a subshell, so an `exit` in
 * it ends only the command. CPUs: getconf on macOS and Linux; load: sysctl vm.loadavg on macOS, /proc/loadavg on Linux.
 */
export const remoteCommand = (command: string | undefined): string =>
  `(${command ?? "true"}); s=$?; n=$(getconf _NPROCESSORS_ONLN 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null); l=$(sysctl -n vm.loadavg 2>/dev/null || cat /proc/loadavg 2>/dev/null); printf '\\n%s\\n%s\\n%s\\n' '${MEASURE_MARK}' "$n" "$l"; exit $s`;

/** The command's own output, and the CPUs and load after the mark; a number that cannot be read is undefined. */
export function splitMeasure(out: string): { own: string; cpus: number | undefined; load: number | undefined } {
  const at = out.lastIndexOf(`\n${MEASURE_MARK}\n`);
  if (at < 0) return { own: out, cpus: undefined, load: undefined };
  const [n = "", l = ""] = out.slice(at + MEASURE_MARK.length + 2).split("\n");
  const cpus = /^\s*([1-9]\d*)\s*$/.exec(n)?.[1];
  // reason: macOS prints `{ 4.70 3.20 2.10 }`, Linux `4.70 3.20 2.10 1/123 4567`; the first number is the 1-minute load
  const load = /^\s*\{?\s*(\d+(?:\.\d+)?)\b/.exec(l)?.[1];
  return { own: out.slice(0, at), cpus: cpus === undefined ? undefined : Number(cpus), load: load === undefined ? undefined : Number(load) };
}

/**
 * Checks every declared host at once and writes the sshlogin file (BR-2689); remoteEnv calls it once per process.
 * A host the main session turned off with canon machine remote is left out unasked; one it set slots for is checked
 * and uses those slots; one remote_hosts gives no slots uses its idle CPUs, measured in the same ssh call (D-187).
 * Exported for the tests that give it a shorter limit.
 */
export async function probeHosts(ctx: RemoteContext, say: (line: string) => void, deps: ProbeDeps = { limitMs: HOST_LIMIT_MS }): Promise<Record<string, string>> {
  return (await probe(ctx, say, deps)).env;
}

/** A host the check found usable and the slots it settled on (BR-2689, D-187). */
export interface UsableHost {
  readonly host: string;
  readonly slots: number;
}

/** What one check of the hosts answers: the command's variables and the usable hosts with their slots. */
export interface Probed {
  readonly env: Record<string, string>;
  readonly usable: readonly UsableHost[];
  /** Why each declared host that is not usable was left out. */
  readonly left: ReadonlyMap<string, string>;
}

async function probe(ctx: RemoteContext, say: (line: string) => void, deps: ProbeDeps): Promise<Probed> {
  const limit = deps.limitMs;
  const settings = remoteSettings(ctx.db);
  const hosts = ctx.config.remoteHosts!;
  const command = ctx.config.remoteVersionCommand;
  const asked = hosts.filter((h) => settings.get(h.host)?.slots !== undefined || !settings.has(h.host));
  const ssh = (host: string) => run(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", host, remoteCommand(command)], ctx.root, limit);
  // reason: the local command and the hosts are asked at once, so the probe takes as long as its slowest host (BR-2689)
  const [local, ...checks] = await Promise.all([
    command === undefined ? Promise.resolve(undefined) : run(["sh", "-c", command], ctx.root, limit),
    ...asked.map((h) => ssh(h.host)),
  ]);
  const localFailed = local !== undefined && local.code !== 0 ? `remote_version_command failed here: ${failure("sh -c", local, limit)}` : undefined;
  const here = local?.out.trim();
  const usable: { host: string; slots: number }[] = [];
  const left = new Map<string, string>();
  const leave = (host: string, reason: string, measured: { cpus?: number; load?: number } = {}) => {
    left.set(host, reason);
    say(`machine: ${host} left out: ${reason}`);
    ctx.db.event(ctx.actor, "remote.skip", null, { host, reason, ...measured });
  };
  for (const h of hosts) {
    const set = settings.get(h.host);
    if (set !== undefined && set.slots === undefined) {
      leave(h.host, `turned off by the main session (${set.actor}${set.until === undefined ? "" : ` until ${set.until}`}); canon machine remote ${h.host} --auto uses it again`);
      continue;
    }
    const r = checks[asked.indexOf(h)] as Ran;
    const m = splitMeasure(r.out);
    const there = m.own.trim();
    const measured = { ...(m.cpus === undefined ? {} : { cpus: m.cpus }), ...(m.load === undefined ? {} : { load: m.load }) };
    const why = localFailed ?? (r.code !== 0 ? failure("ssh", r, limit) : here !== undefined && there !== here ? `remote_version_command printed ${JSON.stringify(there)} there and ${JSON.stringify(here)} here` : undefined);
    if (why !== undefined) {
      leave(h.host, why, measured);
      continue;
    }
    // reason: the main session's slots win over remote_hosts, and written slots over the measurement (D-187)
    const fixed = set?.slots ?? h.slots;
    if (fixed !== undefined) {
      usable.push({ host: h.host, slots: fixed });
      ctx.db.event(ctx.actor, "remote.ok", null, { host: h.host, ...measured, slots: fixed, by: set === undefined ? "remote_hosts" : "setting" });
      continue;
    }
    if (m.cpus === undefined || m.load === undefined) {
      leave(h.host, `could not read its ${m.cpus === undefined ? "CPU count" : "load"}: remote_hosts gives it no slots`, measured);
      continue;
    }
    const idle = Math.max(0, Math.floor(m.cpus - m.load));
    if (idle === 0) {
      leave(h.host, `no idle CPU (${m.cpus} CPUs, load ${m.load})`, measured);
      continue;
    }
    usable.push({ host: h.host, slots: idle });
    ctx.db.event(ctx.actor, "remote.ok", null, { host: h.host, ...measured, slots: idle, by: "idle CPUs" });
  }
  const file = writeLoginFile(ctx.root, [":", ...usable.map((h) => `${h.slots}/${h.host}`)]);
  return { env: { [REMOTE_HOSTS_ENV]: usable.map((h) => h.host).join(" "), [SSHLOGINFILE_ENV]: file }, usable, left };
}

let once: Promise<Probed> | undefined;

/**
 * The variables a heavy step's project command gets for the remote hosts (BR-2689): none when remote_hosts is not
 * declared, and then no ssh runs. The first call in a process checks the hosts, writing why one is left out to `say`,
 * standard error unless the step's output goes to a log; every later call in the process gets the same answer.
 */
export function remoteEnv(ctx: RemoteContext, say: (line: string) => void = (line) => console.error(line)): Promise<Record<string, string>> {
  if (ctx.config.remoteHosts === undefined) return Promise.resolve({});
  return checkedHosts(ctx, say).then((p) => p.env);
}

/**
 * The one check of this process (BR-2689), for canon heavy run --host, which also needs each usable host's slots and
 * why a host was left out (BR-NEW1). Nothing usable, and no ssh, when remote_hosts is not declared.
 */
export function checkedHosts(ctx: RemoteContext, say: (line: string) => void = (line) => console.error(line)): Promise<Probed> {
  if (ctx.config.remoteHosts === undefined) return Promise.resolve({ env: {}, usable: [], left: new Map() });
  return (once ??= probe(ctx, say, { limitMs: HOST_LIMIT_MS }));
}
