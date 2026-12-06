import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { git, repoLocation } from "../../kernel/git.ts";
import type { CoordDb } from "../db.ts";
import { nowMs } from "../../kernel/clock.ts";
import { spawnGit } from "../../kernel/git-launch.ts";

/**
 * Runs one heavy command on a remote_hosts host (BR-2700, BR-2701, D-191): the worktree's tree as it is now goes to a
 * cache directory on the host keyed by its git tree hash, once per content; the project's remote_prepare runs once in
 * each new tree; the command runs there with sh -c, its input and output joined to this process and its exit code
 * brought back; the outputs the project names with --bring come back into the worktree. canon knows machines, trees,
 * commands and outputs, nothing of any project's tools.
 */

/** The ssh options of every call: BatchMode so a host wanting a password fails at once (BR-2689); the keep-alives end a call whose host vanished in about a minute. */
export const RUN_SSH: readonly string[] = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4"];
/** Trees a host keeps besides those used in the last hour (BR-2701). */
export const KEEP_TREES = 5;
/** Under `<git common dir>/canon/remote/`: one lock file per remote slot in use, `<host>.<i>` holding the pid; shared with scripts/remote-test.ts (C-831). */
export const SLOTS_DIR = "slots";

const shq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
/** A command line for the host's login shell: the script runs in sh whatever that shell is, its arguments as $1… */
export const remoteSh = (script: string, args: readonly string[]): string => ["sh", "-c", shq(script), "sh", ...args.map(shq)].join(" ");
const lastLine = (s: string) => s.trim().split("\n").at(-1)?.trim() ?? "";

// ---------------------------------------------------------------- slots

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function slotDir(root: string): string {
  const common = repoLocation(root, "absolute-git-common-dir");
  if (!common.ok) throw new Error(`canon heavy run: cannot find the git common directory of ${root}: ${common.error.message}`);
  // reason: in the git common directory so every worktree of the clone, and scripts/remote-test.ts, share the slots (D-191)
  const dir = join(common.value, "canon", "remote", SLOTS_DIR);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** The lock files of `host` held by a live process; a lock whose process is gone (SIGKILL runs no exit handler) is removed. */
export function slotsInUse(root: string, host: string): number {
  const dir = slotDir(root);
  let n = 0;
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(`${host}.`) || !/^\d+$/.test(name.slice(host.length + 1))) continue;
    const path = join(dir, name);
    let pid = 0;
    try {
      pid = Number(readFileSync(path, "utf8").trim());
    } catch {
      continue;
    }
    if (pid > 0 && alive(pid)) n++;
    else rmSync(path, { force: true });
  }
  return n;
}

const held = new Set<string>();
const releaseHeld = () => {
  for (const p of held) release(p);
};

/** Takes one of the `slots` slots of `host` for this process, or undefined when they are all in use (BR-2700). */
export function takeSlot(root: string, host: string, slots: number): string | undefined {
  const inUse = slotsInUse(root, host);
  if (inUse >= slots) return undefined;
  const dir = slotDir(root);
  for (let i = 0; i < slots + inUse; i++) {
    const path = join(dir, `${host}.${i}`);
    try {
      writeFileSync(path, `${process.pid}\n`, { flag: "wx" });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw e;
    }
    if (held.size === 0) process.on("exit", releaseHeld);
    held.add(path);
    return path;
  }
  return undefined;
}

export function release(path: string): void {
  held.delete(path);
  try {
    if (readFileSync(path, "utf8").trim() === String(process.pid)) rmSync(path, { force: true });
  } catch {
    // reason: already gone; nothing to give back
  }
}

// ---------------------------------------------------------------- the tree

/**
 * The git tree hash of the worktree as it is now: every tracked and new file, changes not committed included, without
 * what git ignores and without .git (BR-2701). Written through a copy of the index, so the real index is not touched.
 */
export function worktreeTree(root: string, scratch: string): string {
  const real = git(root, "rev-parse", "--git-path", "index");
  if (!real.ok) throw new Error(`cannot find the index of ${root}: ${real.error.message}`);
  const index = join(scratch, "index");
  const path = resolve(root, real.value);
  if (existsSync(path)) writeFileSync(index, readFileSync(path));
  const env = { ...process.env, GIT_INDEX_FILE: index };
  for (const args of [["add", "-A"], ["write-tree"]]) {
    const r = spawnGit(args, { cwd: root, env, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} into a copy of the index failed: ${r.stderr.toString().trim()}`);
    if (args[0] === "write-tree") return r.stdout.toString().trim();
  }
  throw new Error("unreachable");
}

/** The cache on a host: `trees/<tree hash>` with `.canon-ready` once unpacked and prepared, `.canon-files` listing what was synced. */
const BASE = 'b="$HOME/.cache/canon/heavy"';

// reason: a tree prepared before C-840 has no .git; it counts as not ready, so it is prepared again as a repository (BR-2701)
const CHECK = `${BASE}; t="$b/trees/$1"
if [ -f "$t/.canon-ready" ] && [ -d "$t/.git" ]; then touch "$t/.canon-ready"; echo have; else echo need; fi`;

/**
 * Makes the unpacked tree in the current directory a git repository (BR-2701, C-840): every file in it, ignored or not,
 * in one commit on branch $2 with a fixed author, committer and date; its tree must be $1, the hash computed here, or
 * the repository is refused. The host's git settings that could change what is stored or run are overridden.
 */
const MAKE_REPO = `mkrepo() (
  g() { git -c core.autocrlf=false -c core.safecrlf=false -c core.hooksPath=/dev/null -c commit.gpgsign=false -c core.fsmonitor=false "$@"; }
  g init -q && g symbolic-ref HEAD "refs/heads/$2" && g config core.autocrlf false || exit 1
  g add -A -f || exit 1
  w=$(g write-tree) || exit 1
  if [ "$w" != "$1" ]; then echo "canon: the unpacked tree is $w, not $1" >&2; exit 1; fi
  GIT_AUTHOR_NAME=canon GIT_AUTHOR_EMAIL=canon@localhost GIT_AUTHOR_DATE=2000-01-01T00:00:00Z
  GIT_COMMITTER_NAME=canon GIT_COMMITTER_EMAIL=canon@localhost GIT_COMMITTER_DATE=2000-01-01T00:00:00Z
  export GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_AUTHOR_DATE GIT_COMMITTER_NAME GIT_COMMITTER_EMAIL GIT_COMMITTER_DATE
  g commit -q --no-verify -m "canon: the tree $1" || exit 1
  mkdir -p .git/info && printf '%s\\n' /.canon-ready /.canon-files >> .git/info/exclude
)`;

/**
 * Hides from git status what remote_prepare left in the tree that git would list as untracked (BR-2701, C-840): each
 * such path, its pattern characters escaped, goes into .git/info/exclude.
 */
const EXCLUDE_UNTRACKED = `u=$(git -c core.quotePath=false ls-files -o --exclude-standard --directory) && { [ -z "$u" ] || printf '%s\\n' "$u" | sed 's/[][*?\\\\!#]/\\\\&/g; s|^|/|' >> .git/info/exclude; }`;

/**
 * Unpacks the tree sent on standard input into `trees/<key>` unless it is ready, makes it a git repository on branch $3,
 * runs remote_prepare ($2, empty for none) in it once, marks it ready and prunes old trees. A lock per tree, so two canon processes never unpack the same
 * tree at once; a lock whose process is gone is void. The tree is unpacked in place, not renamed afterwards, so what
 * remote_prepare writes with absolute paths stays right (BR-2701).
 */
export const PREPARE = `set -u
${BASE}; k=$1; p=$2; br=$3
${MAKE_REPO}
mkdir -p "$b/trees" || exit 1
t="$b/trees/$k"; l="$t.lock"; n=0
while ! mkdir "$l" 2>/dev/null; do
  o=$(cat "$l/pid" 2>/dev/null || true)
  if [ -n "$o" ] && ! kill -0 "$o" 2>/dev/null; then rm -rf "$l"; continue; fi
  if [ -z "$o" ] && [ -n "$(find "$l" -maxdepth 0 -mmin +2 2>/dev/null)" ]; then rm -rf "$l"; continue; fi
  n=$((n + 1))
  if [ "$n" -ge 3600 ]; then echo "canon: $l held for an hour by process $o" >&2; exit 1; fi
  sleep 1
done
echo $$ > "$l/pid"
trap 'rm -rf "$l"' EXIT
if [ -f "$t/.canon-ready" ] && [ -d "$t/.git" ]; then
  cat > /dev/null
else
  rm -rf "$t" && mkdir -p "$t" || exit 1
  if ! tar xf - -C "$t"; then echo "canon: unpacking the tree failed" >&2; rm -rf "$t"; exit 1; fi
  if ! (cd "$t" && mkrepo "$k" "$br"); then echo "canon: making the tree a git repository failed" >&2; rm -rf "$t"; exit 1; fi
  (cd "$t" && find . -path ./.git -prune -o \\( -type f -o -type l \\) -print | sed 's|^\\./||' > .canon-files) || exit 1
  if [ -n "$p" ]; then
    (cd "$t" && sh -c "$p" < /dev/null >&2)
    c=$?
    if [ "$c" != 0 ]; then echo "canon: remote_prepare exited $c" >&2; rm -rf "$t"; exit 1; fi
  fi
  (cd "$t" && ${EXCLUDE_UNTRACKED}) || { echo "canon: listing what remote_prepare left untracked failed" >&2; rm -rf "$t"; exit 1; }
  : > "$t/.canon-ready"
fi
touch "$t/.canon-ready"
cd "$b/trees" || exit 1
busy() {
  for u in "$1".run.*; do
    [ -f "$u" ] || continue
    q=$(cut -d' ' -f1 < "$u" 2>/dev/null)
    if [ -n "$q" ] && kill -0 "$q" 2>/dev/null; then return 0; fi
    rm -f "$u"
  done
  [ -d "$1.lock" ]
}
i=0
for r in $(ls -t -- */.canon-ready 2>/dev/null); do
  i=$((i + 1)); d=\${r%/.canon-ready}
  if [ "$i" -le ${KEEP_TREES} ] || [ -n "$(find "$r" -mmin -60)" ] || busy "$d"; then continue; fi
  rm -rf "$d"
done
for d in *; do
  case $d in *.lock|*.run.*) continue ;; esac
  if [ ! -d "$d" ] || [ -f "$d/.canon-ready" ] || busy "$d"; then continue; fi
  if [ -n "$(find "$d" -maxdepth 0 -mmin +60)" ]; then rm -rf "$d"; fi
done
echo ready`;

/**
 * Runs the command ($4) in the tree ($1) from the directory $3 within it; $2 is a marker no command prints, written with
 * the exit code on standard error at the end; $5… are the --bring patterns. `trees/<key>.run.<marker>` holds this
 * shell's pid and process group while it runs, so pruning leaves the tree alone and a signal can end the group.
 * Before the run the files the patterns match that were not synced are removed, so what comes back is this run's.
 */
export const RUN = `${BASE}; t="$b/trees/$1"; m=$2; w=$3; c=$4; shift 4
if [ ! -f "$t/.canon-ready" ]; then echo "canon: the tree $t is not ready" >&2; exit 255; fi
u="$t.run.$m"
echo "$$ $(ps -o pgid= -p $$ | tr -d ' ')" > "$u"
trap 'rm -f "$u"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
cd "$t" || exit 255
touch .canon-ready
IFS='
'
for p in "$@"; do
  for f in $p; do
    if [ -e "$f" ] || [ -L "$f" ]; then
      find "$f" \\( -type f -o -type l \\) -print | grep -Fxv -f .canon-files | while read -r x; do rm -f "$x"; done
    fi
  done
done
unset IFS
(cd "$w" && CANON_HEAVY_STEP=1 exec sh -c "$c")
s=$?
printf '%s %s\\n' "$m" "$s" >&2
exit 0`;

/** Packs what the patterns ($2…) match in the tree ($1) as a tar on standard output; a pattern matching nothing is printed on standard error and nothing is packed (exit 3). */
export const BRING = `${BASE}; t="$b/trees/$1"; shift
cd "$t" || exit 4
IFS='
'
miss=0; list=""
for p in "$@"; do
  n=0
  for f in $p; do
    if [ -e "$f" ] || [ -L "$f" ]; then list="$list$f
"; n=1; fi
  done
  if [ "$n" = 0 ]; then echo "$p" >&2; miss=1; fi
done
if [ "$miss" != 0 ]; then exit 3; fi
printf '%s' "$list" | tar cf - -T -`;

/** Ends the process group of the run with this marker ($2) in the tree ($1). */
export const KILL = `${BASE}; u="$b/trees/$1.run.$2"
g=$(cut -d' ' -f2 < "$u" 2>/dev/null)
if [ -n "$g" ]; then kill -TERM -- "-$g" 2>/dev/null; fi
exit 0`;

/** Why a --bring pattern is refused, or undefined: a path relative to the worktree, no `..`, not starting with `-` (BR-2701). */
export function badPattern(p: string): string | undefined {
  if (p.trim() === "") return "is empty";
  if (p.startsWith("/")) return "is absolute; give a path relative to the worktree";
  if (p.startsWith("-")) return "starts with -";
  if (p.split("/").includes("..")) return "goes above the worktree with ..";
  if (p.includes("\n")) return "holds a line break";
  return undefined;
}

// ---------------------------------------------------------------- the run

interface Ran {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

async function ssh(host: string, command: string, opts: { stdin?: string; stdout?: string } = {}): Promise<Ran> {
  let p: ReturnType<typeof Bun.spawn>;
  try {
    p = Bun.spawn([...RUN_SSH, host, command], { stdin: opts.stdin === undefined ? "ignore" : Bun.file(opts.stdin), stdout: opts.stdout === undefined ? "pipe" : Bun.file(opts.stdout), stderr: "pipe", env: { ...process.env } });
  } catch (e) {
    return { code: 127, out: "", err: (e as Error).message };
  }
  const [out, err] = await Promise.all([opts.stdout === undefined ? new Response(p.stdout as ReadableStream).text() : Promise.resolve(""), new Response(p.stderr as ReadableStream).text()]);
  return { code: await p.exited, out, err };
}

/**
 * Passes the command's standard error through, holding back only what could still turn into the marker line, and
 * takes the exit code from that line (BR-2700): without it the run did not finish there, whatever ssh exited with.
 */
export class MarkerFilter {
  private pending = "";
  code: number | undefined;
  constructor(private readonly marker: string, private readonly write: (s: string) => void) {}
  push(chunk: string): void {
    this.pending += chunk;
    for (;;) {
      const at = this.pending.indexOf(`${this.marker} `);
      if (at >= 0) {
        const nl = this.pending.indexOf("\n", at);
        this.flush(at);
        if (nl < 0) return;
        const digits = this.pending.slice(this.marker.length + 1, nl - at);
        if (/^\d+$/.test(digits)) this.code = Number(digits);
        this.pending = this.pending.slice(nl - at + 1);
        continue;
      }
      // reason: a tail that is a prefix of the marker may be its start; everything before it goes out now
      let keep = 0;
      for (let n = Math.min(this.marker.length, this.pending.length); n > 0; n--) {
        if (this.marker.startsWith(this.pending.slice(-n))) {
          keep = n;
          break;
        }
      }
      this.flush(this.pending.length - keep);
      return;
    }
  }
  end(): void {
    this.flush(this.pending.length);
  }
  private flush(n: number): void {
    if (n <= 0) return;
    this.write(this.pending.slice(0, n));
    this.pending = this.pending.slice(n);
  }
}

export type RemoteOutcome =
  /** The command ran there; its exit code, and the --bring patterns that matched nothing. */
  | { readonly kind: "ran"; readonly code: number; readonly missing: readonly string[]; readonly fetchFailed?: string }
  /** Nothing ran: the host could not be reached, the tree not sent or not prepared. */
  | { readonly kind: "not-started"; readonly reason: string }
  /** The command started but the run ended without its exit code (the connection was lost). */
  | { readonly kind: "lost"; readonly reason: string }
  /** A signal stopped canon while the command ran; the remote group was told to end. */
  | { readonly kind: "signalled"; readonly signal: NodeJS.Signals };

export interface RemoteJob {
  readonly root: string;
  readonly host: string;
  readonly cwd: string;
  readonly command: readonly string[];
  readonly bring: readonly string[];
  readonly prepare: string | undefined;
  /** The project's main branch: the remote tree's git repository has its one commit there (BR-2701, C-840). */
  readonly main: string;
  readonly db: CoordDb;
  readonly actor: string;
  readonly subject: string | null;
  readonly note: (line: string) => void;
}

const SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

/** The command line as sh -c gets it: each word quoted, so `canon heavy run --host h -- sh -c 'a; b'` runs the same as here. */
export const commandLine = (argv: readonly string[]): string => argv.map(shq).join(" ");

/** Runs the job on its host (BR-2700, BR-2701); the caller holds the host's slot. */
export async function runRemote(job: RemoteJob): Promise<RemoteOutcome> {
  const scratch = mkdtempSync(join(tmpdir(), "canon-heavy-remote-"));
  try {
    return await runIn(job, scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function runIn(job: RemoteJob, scratch: string): Promise<RemoteOutcome> {
  let tree: string;
  try {
    tree = worktreeTree(job.root, scratch);
  } catch (e) {
    return { kind: "not-started", reason: (e as Error).message };
  }
  const check = await ssh(job.host, remoteSh(CHECK, [tree]));
  if (check.code !== 0) return { kind: "not-started", reason: `ssh exited ${check.code}${lastLine(check.err) === "" ? "" : `: ${lastLine(check.err)}`}` };
  if (check.out.trim() !== "have") {
    const tar = join(scratch, "tree.tar");
    const archived = git(job.root, "archive", "--format=tar", "-o", tar, tree);
    if (!archived.ok) return { kind: "not-started", reason: `git archive failed: ${archived.error.message}` };
    job.note(`canon heavy run: sending the tree ${tree.slice(0, 12)} to ${job.host}${job.prepare === undefined ? "" : " and running remote_prepare there"}`);
    const prepared = await ssh(job.host, remoteSh(PREPARE, [tree, job.prepare ?? "", job.main]), { stdin: tar });
    if (prepared.err.trim() !== "") process.stderr.write(prepared.err.endsWith("\n") ? prepared.err : `${prepared.err}\n`);
    if (prepared.code !== 0 || prepared.out.trim().split("\n").at(-1) !== "ready") return { kind: "not-started", reason: `preparing the tree failed (exit ${prepared.code})${lastLine(prepared.err) === "" ? "" : `: ${lastLine(prepared.err)}`}` };
    job.db.event(job.actor, "heavy.remote.tree", job.subject, { host: job.host, tree, prepare: job.prepare ?? null });
  }
  const rel = job.cwd === job.root ? "." : job.cwd.startsWith(`${job.root}/`) ? job.cwd.slice(job.root.length + 1) : ".";
  const marker = `canon-heavy-${randomBytes(12).toString("hex")}`;
  const line = commandLine(job.command);
  const started = Date.now();
  job.db.event(job.actor, "heavy.remote.start", job.subject, { host: job.host, command: line, tree, run: marker, pid: process.pid, worktree: job.root });
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    // reason: a process group of its own, like the local command, so a signal to canon's group does not cut ssh before the remote group is told to end (BR-2631)
    proc = Bun.spawn([...RUN_SSH, job.host, remoteSh(RUN, [tree, marker, rel, line, ...job.bring])], { stdin: "inherit", stdout: "inherit", stderr: "pipe", detached: true, env: { ...process.env } });
  } catch (e) {
    return { kind: "not-started", reason: `cannot start ssh: ${(e as Error).message}` };
  }
  let stopped: NodeJS.Signals | undefined;
  const onSignal = (sig: NodeJS.Signals) => {
    if (stopped !== undefined) return;
    stopped = sig;
    // reason: the remote group is ended through a second ssh, since closing this one does not end a command without a terminal (BR-2700)
    void ssh(job.host, remoteSh(KILL, [tree, marker])).finally(() => {
      try {
        process.kill(-proc.pid, "SIGTERM");
      } catch {
        // reason: ssh ended meanwhile
      }
    });
  };
  for (const s of SIGNALS) process.on(s, onSignal);
  const filter = new MarkerFilter(marker, (s) => process.stderr.write(s));
  const decoder = new TextDecoder();
  for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) filter.push(decoder.decode(chunk, { stream: true }));
  filter.end();
  const sshCode = await proc.exited;
  for (const s of SIGNALS) process.off(s, onSignal);
  const ms = Date.now() - started;
  if (stopped !== undefined) {
    job.db.event(job.actor, "heavy.remote.end", job.subject, { host: job.host, run: marker, ms, signal: stopped });
    return { kind: "signalled", signal: stopped };
  }
  if (filter.code === undefined) {
    const reason = `the connection to ${job.host} ended before the command did (ssh exited ${sshCode})`;
    job.db.event(job.actor, "heavy.remote.end", job.subject, { host: job.host, run: marker, ms, lost: reason });
    return { kind: "lost", reason };
  }
  job.db.event(job.actor, "heavy.remote.end", job.subject, { host: job.host, run: marker, ms, code: filter.code });
  if (job.bring.length === 0) return { kind: "ran", code: filter.code, missing: [] };
  const tar = join(scratch, "bring.tar");
  const fetched = await ssh(job.host, remoteSh(BRING, [tree, ...job.bring]), { stdout: tar });
  if (fetched.code === 3) return { kind: "ran", code: filter.code, missing: fetched.err.trim().split("\n").filter(Boolean) };
  if (fetched.code !== 0) return { kind: "ran", code: filter.code, missing: [], fetchFailed: `ssh exited ${fetched.code}${lastLine(fetched.err) === "" ? "" : `: ${lastLine(fetched.err)}`}` };
  // reason: tar replaces files of the same name, so what came back overwrites the worktree's copies (BR-2701)
  const x = Bun.spawnSync(["tar", "xf", tar, "-C", job.root], { stdout: "pipe", stderr: "pipe" });
  if (x.exitCode !== 0) return { kind: "ran", code: filter.code, missing: [], fetchFailed: `unpacking here failed: ${x.stderr.toString().trim()}` };
  const size = existsSync(tar) ? statSync(tar).size : 0;
  job.note(`canon heavy run: brought ${job.bring.join(", ")} back from ${job.host} (${size} bytes)`);
  return { kind: "ran", code: filter.code, missing: [] };
}

// ---------------------------------------------------------------- what runs now

/** A command running on a host now, for canon work status and canon machine remote (BR-2700). */
export interface RunningRemote {
  readonly host: string;
  readonly subject: string | null;
  readonly command: string;
  readonly startedAt: string;
  readonly seconds: number;
}

/** The heavy.remote.start events of the last day with no heavy.remote.end whose canon process is still alive. */
export function runningRemote(db: CoordDb, now: number = nowMs()): RunningRemote[] {
  const since = new Date(now - 24 * 3600_000).toISOString();
  const rows = db.db.query<{ ts: string; kind: string; subject: string | null; detail: string }, [string]>("SELECT ts, kind, subject, detail FROM events WHERE kind IN ('heavy.remote.start', 'heavy.remote.end') AND ts >= ? ORDER BY id").all(since);
  const ended = new Set(rows.filter((r) => r.kind === "heavy.remote.end").map((r) => (JSON.parse(r.detail) as { run: string }).run));
  const out: RunningRemote[] = [];
  for (const r of rows) {
    if (r.kind !== "heavy.remote.start") continue;
    const d = JSON.parse(r.detail) as { host: string; command: string; run: string; pid: number };
    if (ended.has(d.run) || !alive(d.pid)) continue;
    out.push({ host: d.host, subject: r.subject, command: d.command, startedAt: r.ts, seconds: Math.max(0, Math.round((now - Date.parse(r.ts)) / 1000)) });
  }
  return out;
}
