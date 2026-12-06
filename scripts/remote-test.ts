// Hands canon's own test files out to this machine and to the remote hosts canon gives a heavy step (BR-2689, D-187,
// C-831). scripts/test.sh starts it, with the same arguments, when CANON_SSHLOGINFILE names a remote host:
//
//   no file named      the whole run (the floor): every test file goes into one queue; this machine runs --parallel=<n>
//                      of them at once and each remote host <slots>, each taking the next file when its last one ends.
//                      The files' JUnit reports become the one --reporter-outfile.
//   one file named     canon work test and the land retry: the file runs on a remote host when one of its slots is
//                      free (slots are lock files shared by every scripts/test.sh on this machine), here otherwise.
//   several files      like the whole run, over those files.
//
// A remote host gets the tree under test (uncommitted changes included, no .git or node_modules) once per content, and
// its dependencies once per package.json and bun.lock, under ~/.cache/canon-remote/; there each file runs through the
// same scripts/test.sh with no remote hosts, so the timeout, TMPDIR and git config are the ones used here. A file whose
// remote run fails (ssh, preparing the tree) runs here instead; that is said, and is not a test failure.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

const TEST_SH = join(import.meta.dir, "test.sh");
// reason: BatchMode so a host that wants a password fails instead of waiting for a prompt nobody answers (BR-2689);
// the keep-alives end a run whose host vanished without a reset in about a minute, and that file then runs here
const SSH = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4"];
/** Trees a remote host keeps besides any used in the last hour. */
const KEEP_TREES = 5;
/** The pattern bun test finds test files by when no file is named. */
const TEST_FILE = /(^|\/)[^/]*[._](test|spec)\.[cm]?[jt]sx?$/;

type Host = { name: string; slots: number };
type Options = { files: string[]; parallel: number; outfile: string | undefined; pass: string[] };
type Outcome = { file: string; where: string; code: number; report: string | undefined; output: string; seconds: number };

const say = (line: string) => process.stderr.write(`test.sh: ${line}\n`);
const shq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
/** A command line for the remote login shell: the script runs in sh whatever that shell is, its arguments as $1... */
const remoteSh = (script: string, args: string[]) => ["sh", "-c", shq(script), "sh", ...args.map(shq)].join(" ");

// reason: the remote hosts are for this coordinator only; a file run here or there must not find them and start
// another coordinator (D-187)
const childEnv: Record<string, string | undefined> = { ...process.env };
delete childEnv["CANON_SSHLOGINFILE"];
delete childEnv["CANON_REMOTE_HOSTS"];

const children = new Set<ReturnType<typeof Bun.spawn>>();
const heldSlots = new Set<string>();

function releaseAll() {
  for (const s of heldSlots) release(s);
}
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
  process.on(signal, () => {
    for (const c of children) c.kill("SIGTERM");
    releaseAll();
    process.exit(code);
  });
}
process.on("exit", releaseAll);

function git(...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString().trim()}`);
  return r.stdout.toString().trim();
}

function readLoginFile(path: string): { local: boolean; hosts: Host[] } {
  let local = false;
  const hosts: Host[] = [];
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    const line = raw.trim();
    if (line === "") continue;
    if (line === ":") {
      local = true;
      continue;
    }
    const m = /^(\d+)\/([^\s/]+)$/.exec(line);
    if (!m || Number(m[1]) < 1) throw new Error(`${path}: expected ':' or '<slots>/<host>' (BR-2689), got ${JSON.stringify(line)}`);
    hosts.push({ name: m[2]!, slots: Number(m[1]) });
  }
  return { local, hosts };
}

/** The arguments this script understands, or why it does not. */
function readOptions(argv: string[]): Options | string {
  const o: Options = { files: [], parallel: 1, outfile: undefined, pass: [] };
  for (const a of argv) {
    if (a.startsWith("--parallel=")) {
      const n = Number(a.slice("--parallel=".length));
      if (!Number.isInteger(n) || n < 1) return `${a} is not a positive whole number`;
      o.parallel = n;
    } else if (a === "--reporter=junit") {
      // the file runs always write JUnit; this run writes the merged one only when given an outfile
    } else if (a.startsWith("--reporter-outfile=")) {
      o.outfile = resolve(a.slice("--reporter-outfile=".length));
    } else if (a.startsWith("--reporter=")) {
      return `${a}: only --reporter=junit can be merged`;
    } else if (a.startsWith("--")) {
      // reason: an option with its value in the next argument would read as a file; only the --name or --name=value
      // forms pass through to each file's run, the next argument is checked as a file below (C-831)
      o.pass.push(a);
    } else if (a.startsWith("-")) {
      return `${a}: short options are not handed out`;
    } else if (TEST_FILE.test(a) && existsSync(a)) {
      o.files.push(a);
    } else {
      return `${a} is not a test file (bun test would read it as a filter)`;
    }
  }
  return o;
}

/** Runs this script's file run here: scripts/test.sh without remote hosts. */
async function runHere(args: string[], capture: boolean): Promise<{ code: number; output: string }> {
  const p = Bun.spawn(["sh", TEST_SH, ...args], { env: childEnv, stdin: "ignore", stdout: capture ? "pipe" : "inherit", stderr: capture ? "pipe" : "inherit" });
  children.add(p);
  const [out, err] = capture ? await Promise.all([new Response(p.stdout as ReadableStream).text(), new Response(p.stderr as ReadableStream).text()]) : ["", ""];
  const code = await p.exited;
  children.delete(p);
  return { code, output: out + err };
}

async function runLocalFile(file: string, pass: string[], scratch: string): Promise<Outcome> {
  const start = performance.now();
  const report = join(scratch, `${createHash("sha256").update(file).digest("hex").slice(0, 16)}.xml`);
  rmSync(report, { force: true });
  const r = await runHere([file, ...pass, "--reporter=junit", `--reporter-outfile=${report}`], true);
  return { file, where: "here", code: r.code, report: existsSync(report) ? readFileSync(report, "utf8") : undefined, output: r.output, seconds: (performance.now() - start) / 1000 };
}

// ---- slots: one lock file per remote slot, shared by every scripts/test.sh on this machine ----

let slotDirCache: string | undefined;
function slotDir(): string {
  if (slotDirCache) return slotDirCache;
  // reason: in the git common directory so every worktree's scripts/test.sh shares the same slots (C-831)
  const dir = join(git("rev-parse", "--path-format=absolute", "--git-common-dir"), "canon", "remote", "slots");
  mkdirSync(dir, { recursive: true });
  return (slotDirCache = dir);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Takes a free slot of `host`, or undefined when every one is held by a live process. */
function acquire(host: Host): string | undefined {
  for (let i = 0; i < host.slots; i++) {
    const path = join(slotDir(), `${host.name}.${i}`);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        writeFileSync(path, `${process.pid}\n`, { flag: "wx" });
        heldSlots.add(path);
        return path;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
      const pid = Number(readFileSync(path, "utf8").trim());
      // reason: a lock whose process is gone (killed with SIGKILL, no exit handler) is void (C-831); two processes
      // clearing the same stale lock at once can both take the slot, which costs one extra run on that host, no result
      if (pid > 0 && alive(pid)) break;
      rmSync(path, { force: true });
    }
  }
  return undefined;
}

function release(path: string) {
  heldSlots.delete(path);
  try {
    if (readFileSync(path, "utf8").trim() === String(process.pid)) unlinkSync(path);
  } catch {
    // already gone
  }
}

// ---- the tree under test, prepared once per host ----

let keysCache: { tree: string; deps: string } | undefined;
/** The content key of the tree under test (git's tree hash of the worktree as it is) and of its dependencies. */
function keys(scratch: string): { tree: string; deps: string } {
  if (keysCache) return keysCache;
  // reason: a copy of the index takes every change, tracked or new, and git's own ignore rules keep node_modules out;
  // the real index is not touched (C-831)
  const index = join(scratch, "index");
  const real = resolve(git("rev-parse", "--git-path", "index"));
  if (existsSync(real)) writeFileSync(index, readFileSync(real));
  const env = { ...process.env, GIT_INDEX_FILE: index };
  const add = Bun.spawnSync(["git", "add", "-A"], { env, stdout: "pipe", stderr: "pipe" });
  if (add.exitCode !== 0) throw new Error(`git add -A into a copy of the index failed: ${add.stderr.toString().trim()}`);
  const tree = Bun.spawnSync(["git", "write-tree"], { env, stdout: "pipe", stderr: "pipe" });
  if (tree.exitCode !== 0) throw new Error(`git write-tree failed: ${tree.stderr.toString().trim()}`);
  const h = createHash("sha256");
  for (const f of ["package.json", "bun.lock"]) h.update(`${f}\0${existsSync(f) ? readFileSync(f) : ""}\0`);
  return (keysCache = { tree: tree.stdout.toString().trim(), deps: existsSync("bun.lock") ? h.digest("hex").slice(0, 32) : "-" });
}

const CHECK = `t="$HOME/.cache/canon-remote/trees/$1"
if [ -f "$t/.canon-ready" ]; then touch "$t/.canon-ready"; echo have; else echo need; fi`;

// reason: one lock per host so two coordinators never unpack or install into the same place at once; a lock whose
// process is gone is void, like the slots here (C-831)
const PREPARE = `set -eu
b="$HOME/.cache/canon-remote"; k=$1; h=$2
mkdir -p "$b/trees" "$b/deps" "$b/tmp"
PATH="$HOME/.bun/bin:$PATH"; export PATH
l="$b/lock"; n=0
while ! mkdir "$l" 2>/dev/null; do
  p=$(cat "$l/pid" 2>/dev/null || true)
  if [ -n "$p" ] && ! kill -0 "$p" 2>/dev/null; then rm -rf "$l"; continue; fi
  if [ -z "$p" ] && [ -n "$(find "$l" -maxdepth 0 -mmin +2 2>/dev/null || true)" ]; then rm -rf "$l"; continue; fi
  n=$((n + 1))
  if [ "$n" -ge 900 ]; then echo "canon-remote: $l held for 900 s by process $p" >&2; exit 1; fi
  sleep 1
done
echo $$ > "$l/pid"
trap 'rm -rf "$l"' EXIT
t="$b/trees/$k"
if [ -f "$t/.canon-ready" ]; then
  cat > /dev/null
else
  rm -rf "$t" "$t.part"; mkdir "$t.part"
  tar xf - -C "$t.part"
  if [ "$h" != - ]; then
    d="$b/deps/$h"
    if [ ! -f "$d/.canon-ready" ]; then
      rm -rf "$d" "$d.part"; mkdir "$d.part"
      cp "$t.part/package.json" "$t.part/bun.lock" "$d.part/"
      (cd "$d.part" && BUN_INSTALL_CACHE_DIR="$b/bun-cache" bun install --frozen-lockfile >&2)
      : > "$d.part/.canon-ready"; mv "$d.part" "$d"
    fi
    touch "$d/.canon-ready"
    ln -s "../../deps/$h/node_modules" "$t.part/node_modules"
  fi
  : > "$t.part/.canon-ready"; mv "$t.part" "$t"
fi
touch "$t/.canon-ready"
cd "$b/trees"
i=0
for r in $(ls -t -- */.canon-ready 2>/dev/null || true); do
  i=$((i + 1))
  if [ "$i" -le ${KEEP_TREES} ] || [ -n "$(find "$r" -mmin -60)" ]; then continue; fi
  rm -rf "\${r%/.canon-ready}"
done
for x in *.part; do
  if [ -d "$x" ] && [ -n "$(find "$x" -maxdepth 0 -mmin +60)" ]; then rm -rf "$x"; fi
done
cd "$b/deps"
for x in *; do
  if [ ! -d "$x" ] || [ -n "$(find "$x" -maxdepth 1 -name .canon-ready -mmin -60)" ]; then continue; fi
  used=0
  for m in ../trees/*/node_modules; do
    if [ "$(readlink "$m" 2>/dev/null || true)" = "../../deps/$x/node_modules" ]; then used=1; fi
  done
  if [ "$used" = 0 ]; then rm -rf "$x"; fi
done
find "$b/tmp" -type f -mmin +60 -exec rm -f {} + 2>/dev/null || true
echo ready`;

const lastLine = (s: string) => s.trim().split("\n").at(-1) ?? "";

async function ssh(host: string, command: string, stdin?: string): Promise<{ code: number; out: string; err: string }> {
  const p = Bun.spawn([...SSH, host, command], { env: childEnv, stdin: stdin ? Bun.file(stdin) : "ignore", stdout: "pipe", stderr: "pipe" });
  children.add(p);
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  const code = await p.exited;
  children.delete(p);
  return { code, out, err };
}

const prepared = new Map<string, Promise<string | undefined>>();
/** Makes the tree under test ready on `host`; undefined when ready, otherwise why it is not. */
function prepare(host: string, scratch: string): Promise<string | undefined> {
  let p = prepared.get(host);
  if (!p) {
    p = (async () => {
      const k = keys(scratch);
      const check = await ssh(host, remoteSh(CHECK, [k.tree]));
      if (check.code !== 0) return `ssh exited ${check.code}: ${lastLine(check.err)}`;
      if (check.out.trim() === "have") return undefined;
      const tar = join(scratch, `${k.tree}.tar`);
      if (!existsSync(tar)) git("archive", "--format=tar", "-o", tar, k.tree);
      const r = await ssh(host, remoteSh(PREPARE, [k.tree, k.deps]), tar);
      if (r.code !== 0 || r.out.trim().split("\n").at(-1) !== "ready") return `preparing the tree failed (exit ${r.code}): ${lastLine(r.err)}`;
      return undefined;
    })().catch((e: Error) => e.message);
    prepared.set(host, p);
  }
  return p;
}

const RUN = `b="$HOME/.cache/canon-remote"; t="$b/trees/$1"; m=$2; shift 2
cd "$t" || exit 255
touch .canon-ready
PATH="$HOME/.bun/bin:$PATH"; export PATH
unset CANON_SSHLOGINFILE CANON_REMOTE_HOSTS
mkdir -p "$b/tmp"; r=$(mktemp "$b/tmp/report.XXXXXX") || exit 255
sh scripts/test.sh "$@" --reporter=junit --reporter-outfile="$r" </dev/null
c=$?
printf '\\n%s %s\\n' "$m" "$c"
cat "$r" 2>/dev/null; rm -f "$r"`;

/** Runs `file` on `host`; the outcome, or why the run failed there (not a test failure). */
async function runRemoteFile(host: string, file: string, pass: string[], scratch: string, stream: boolean): Promise<Outcome | string> {
  const start = performance.now();
  // reason: the remote run's stdout carries the test output, then a line no test prints, its exit code and the JUnit
  // report; without that line the run did not finish there, whatever ssh's exit code says (C-831)
  const marker = `canon-remote-${randomBytes(12).toString("hex")}`;
  const p = Bun.spawn([...SSH, host, remoteSh(RUN, [keys(scratch).tree, marker, file, ...pass])], { env: childEnv, stdin: "ignore", stdout: "pipe", stderr: stream ? "inherit" : "pipe" });
  children.add(p);
  const [out, err] = await Promise.all([new Response(p.stdout).text(), stream ? Promise.resolve("") : new Response(p.stderr as ReadableStream).text()]);
  const sshCode = await p.exited;
  children.delete(p);
  const at = out.lastIndexOf(`\n${marker} `);
  if (at < 0) return `ssh exited ${sshCode}${err.trim() ? `: ${lastLine(err)}` : ""}`;
  const rest = out.slice(at + marker.length + 2);
  const nl = rest.indexOf("\n");
  const code = Number(rest.slice(0, nl < 0 ? undefined : nl));
  const report = nl < 0 ? "" : rest.slice(nl + 1);
  return { file, where: host, code, report: report.trim() ? report : undefined, output: out.slice(0, at) + err, seconds: (performance.now() - start) / 1000 };
}

// ---- JUnit ----

const SUMMED = ["tests", "assertions", "failures", "errors", "skipped", "time"] as const;

export function mergeJunit(reports: string[]): string {
  const totals = new Map<string, number>();
  const bodies: string[] = [];
  for (const r of reports) {
    const m = /<testsuites\b([^>]*?)(\/>|>([\s\S]*)<\/testsuites>)/.exec(r);
    if (!m) throw new Error(`a test file's JUnit report has no <testsuites> element: ${r.slice(0, 200)}`);
    for (const a of SUMMED) {
      const v = new RegExp(`\\b${a}="([^"]*)"`).exec(m[1]!)?.[1];
      if (v !== undefined) totals.set(a, (totals.get(a) ?? 0) + Number(v));
    }
    const body = (m[3] ?? "").replace(/^\n+|\s+$/g, "");
    if (body) bodies.push(body);
  }
  const attrs = SUMMED.filter((a) => totals.has(a)).map((a) => ` ${a}="${a === "time" ? totals.get(a)!.toFixed(6) : totals.get(a)}"`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="bun test"${attrs}>\n${bodies.map((b) => `${b}\n`).join("")}</testsuites>\n`;
}

// ---- the two modes ----

async function single(file: string, o: Options, hosts: Host[], args: string[], scratch: string): Promise<number> {
  let slot: string | undefined;
  let host: Host | undefined;
  for (const h of hosts) {
    slot = acquire(h);
    if (slot) {
      host = h;
      break;
    }
  }
  if (!slot || !host) {
    say(`${file}: every remote slot is taken, running it here`);
    return (await runHere(args, false)).code;
  }
  const why = await prepare(host.name, scratch);
  const r = why ?? (await runRemoteFile(host.name, file, o.pass, scratch, true));
  release(slot);
  if (typeof r === "string") {
    say(`${file}: running it here instead: ${host.name} failed: ${r}`);
    return (await runHere(args, false)).code;
  }
  process.stdout.write(r.output);
  if (o.outfile) {
    if (r.report === undefined) say(`${file}: ${host.name} returned no JUnit report`);
    else writeFileSync(o.outfile, r.report);
  }
  say(`${file} ran on ${host.name} in ${r.seconds.toFixed(1)} s, exit ${r.code}`);
  return r.code;
}

async function queueRun(files: string[], o: Options, local: boolean, hosts: Host[], scratch: string): Promise<number> {
  const start = performance.now();
  const queue = [...files];
  const done: Outcome[] = [];
  const finish = (r: Outcome) => {
    done.push(r);
    say(`${r.file} ran ${r.where === "here" ? "here" : `on ${r.where}`} in ${r.seconds.toFixed(1)} s: ${r.code === 0 ? "pass" : `FAIL (exit ${r.code})`}`);
    if (r.output) process.stderr.write(r.output.endsWith("\n") ? r.output : `${r.output}\n`);
  };
  const localWorker = async () => {
    for (let f = queue.shift(); f !== undefined; f = queue.shift()) finish(await runLocalFile(f, o.pass, scratch));
  };
  const bad = new Set<string>();
  const remoteWorker = async (host: Host) => {
    while (queue.length > 0 && !bad.has(host.name)) {
      const slot = acquire(host);
      if (!slot) {
        // reason: the host's slots are shared with other scripts/test.sh runs on this machine (C-831); wait for one
        await Bun.sleep(1000);
        continue;
      }
      const why = await prepare(host.name, scratch);
      if (why) {
        release(slot);
        if (!bad.has(host.name)) say(`${host.name} not used: ${why}`);
        bad.add(host.name);
        return;
      }
      const f = queue.shift();
      if (f === undefined) {
        release(slot);
        return;
      }
      const r = await runRemoteFile(host.name, f, o.pass, scratch, false);
      release(slot);
      if (typeof r === "string") {
        say(`${f}: running it here instead: ${host.name} failed: ${r}`);
        bad.add(host.name);
        queue.unshift(f);
        return;
      }
      finish(r);
    }
  };
  const workers: Promise<void>[] = [];
  for (let i = 0; local && i < o.parallel; i++) workers.push(localWorker());
  for (const h of hosts) for (let i = 0; i < h.slots; i++) workers.push(remoteWorker(h));
  await Promise.all(workers);
  // files left when no local worker runs and every host failed
  await localWorker();

  const failed = done.filter((r) => r.code !== 0 || r.report === undefined);
  if (o.outfile) writeFileSync(o.outfile, mergeJunit(done.flatMap((r) => (r.report === undefined ? [] : [r.report]))));
  const counts = new Map<string, number>();
  for (const r of done) counts.set(r.where, (counts.get(r.where) ?? 0) + 1);
  const where = [...counts].map(([w, n]) => `${n} ${w === "here" ? "here" : `on ${w}`}`).join(", ");
  say(`${done.length} files in ${((performance.now() - start) / 1000).toFixed(1)} s: ${where}${failed.length ? `; failed: ${failed.map((r) => (r.report === undefined && r.code === 0 ? `${r.file} (no report)` : r.file)).join(", ")}` : ""}`);
  return failed.length ? 1 : 0;
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const loginFile = process.env["CANON_SSHLOGINFILE"];
  if (!loginFile) throw new Error("scripts/remote-test.ts runs only from scripts/test.sh with CANON_SSHLOGINFILE set (BR-2689)");
  const { local, hosts } = readLoginFile(loginFile);
  const o = readOptions(args);
  const top = git("rev-parse", "--show-toplevel");
  const notUsed = typeof o === "string" ? o : resolve(process.cwd()) !== resolve(top) ? `run from ${relative(top, process.cwd())}, not the repository root` : undefined;
  if (notUsed !== undefined || typeof o === "string") {
    say(`remote hosts not used: ${notUsed}`);
    return (await runHere(args, false)).code;
  }
  const scratch = mkdtempSync(join(tmpdir(), "canon-remote-test."));
  try {
    if (o.files.length === 1) return await single(o.files[0]!, o, hosts, args, scratch);
    const files = o.files.length > 0 ? o.files : git("ls-files", "-co", "--exclude-standard").split("\n").filter((f) => TEST_FILE.test(f) && existsSync(f));
    return await queueRun(files, o, local, hosts, scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  main().then(
    (code) => process.exit(code),
    (e: Error) => {
      say(`error: ${e.message}`);
      process.exit(2);
    },
  );
}
