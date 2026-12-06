import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { project, sh, ws } from "../testkit.ts";
import { MarkerFilter, badPattern, worktreeTree } from "./remote-run.ts";
import { pickMachine } from "./heavy-run.ts";
import { heavyRunArgs } from "./commands.ts";

// reason: each case starts git, canon and fake ssh processes; a loaded machine took longer than bun's 5 s default
setDefaultTimeout(60_000);

const CLI = join(import.meta.dir, "../../invocation/main.ts");
const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

/**
 * A fake `ssh` first on PATH (D-191). It skips the `-o` options, logs `<host> <what>` to ssh.log (what: check, have?,
 * prepare, run, bring, kill, by the script it is given) and answers by the host's name: `down*` cannot be reached
 * (exit 255); `flaky*` answers the check of BR-2689 but nothing after it; any other host runs the command here with
 * HOME=<homes>/<host>, FAKE_WHERE=<host>, and fake getconf and sysctl reporting FAKE_CPUS_<host> CPUs (8 unset) at
 * load FAKE_LOAD_<host> (0.00 unset). FAKE_BRING=drop makes the fetch of --bring outputs lose its connection (exit
 * 255); FAKE_BRING=garbage makes it exit 0 with bytes that are not a tar. FAKE_PREPARE_TAIL=<text> sends that line after
 * the tree's tar on the prepare call's standard input, as a connection whose input goes on past the archive would.
 */
const FAKE_SSH = [
  "#!/bin/sh",
  'while [ "$1" = -o ]; do shift 2; done',
  'host=$1; cmd=$2',
  'case "$cmd" in',
  '  *--canon-measure--*) what=check ;;',
  '  *"tar xf - -C"*) what=prepare ;;',
  '  *"tar cf - -T"*) what=bring ;;',
  '  *"kill -TERM"*) what=kill ;;',
  '  *"exec sh -c"*) what=run ;;',
  '  *"echo have"*) what=have? ;;',
  '  *) what=other ;;',
  'esac',
  'printf "%s %s\\n" "$host" "$what" >> "$FAKE_SSH_LOG"',
  'eval "cpus=\\${FAKE_CPUS_$host-8}; load=\\${FAKE_LOAD_$host-0.00}"',
  'case "$host" in',
  '  down*) echo "ssh: connect to host $host port 22: Host is down" >&2; exit 255 ;;',
  '  flaky*) if [ "$what" != check ]; then echo "ssh: connect to host $host port 22: Connection refused" >&2; exit 255; fi ;;',
  'esac',
  'if [ "$what" = bring ]; then case "${FAKE_BRING-}" in',
  '  drop) echo "Connection to $host closed by remote host." >&2; exit 255 ;;',
  '  garbage) echo "not a tar archive"; exit 0 ;;',
  'esac; fi',
  'mkdir -p "$FAKE_HOMES/$host"',
  'run() { HOME="$FAKE_HOMES/$host" FAKE_WHERE=$host FAKE_CPUS=$cpus FAKE_LOAD=$load PATH="$FAKE_REMOTE_BIN:$PATH" exec sh -c "$cmd"; }',
  'if [ "$what" = prepare ] && [ -n "${FAKE_PREPARE_TAIL-}" ]; then { cat; printf "%s\\n" "$FAKE_PREPARE_TAIL"; } | run; else run; fi',
  "",
].join("\n");
const FAKE_GETCONF = '#!/bin/sh\n[ "$1" = _NPROCESSORS_ONLN ] && echo "$FAKE_CPUS"\n';
const FAKE_SYSCTL = '#!/bin/sh\ncase "$2" in vm.loadavg) echo "{ $FAKE_LOAD 0.00 0.00 }" ;; hw.ncpu) echo "$FAKE_CPUS" ;; *) exit 1 ;; esac\n';

function fixture(config: string, local: string) {
  const root = realpathSync(project()); roots.push(root);
  if (config !== "") {
    writeFileSync(join(root, "canon/config.yaml"), `${readFileSync(join(root, "canon/config.yaml"), "utf8")}${config}`);
    sh(root, "add", "-A"); sh(root, "commit", "-qm", "remote config");
  }
  mkdirSync(join(root, ".git", "canon"), { recursive: true });
  writeFileSync(join(root, ".git", "canon", "local.yaml"), local);
  const bin = mkdtempSync(join(tmpdir(), "canon-fake-ssh-")); roots.push(bin);
  writeFileSync(join(bin, "ssh"), FAKE_SSH);
  chmodSync(join(bin, "ssh"), 0o755);
  const there = join(bin, "remote");
  mkdirSync(there);
  for (const [name, text] of [["getconf", FAKE_GETCONF], ["sysctl", FAKE_SYSCTL]] as const) {
    writeFileSync(join(there, name), text);
    chmodSync(join(there, name), 0o755);
  }
  const homes = join(bin, "homes");
  return { root, log: join(bin, "ssh.log"), homes, env: { PATH: `${bin}:${process.env["PATH"]}`, FAKE_SSH_LOG: join(bin, "ssh.log"), FAKE_REMOTE_BIN: there, FAKE_HOMES: homes } as Record<string, string> };
}

type Fixture = ReturnType<typeof fixture>;
const cliEnv = (f: Fixture, env: Record<string, string>) => ({ ...process.env, CANON_ACTOR: "agent:s1", CANON_MACHINE: "normal,7,8", ...f.env, ...env });
function cli(f: Fixture, args: string[], env: Record<string, string> = {}) {
  const p = Bun.spawnSync(["bun", CLI, ...args], { cwd: f.root, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: cliEnv(f, env) });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}
const calls = (f: Fixture) => (existsSync(f.log) ? readFileSync(f.log, "utf8").trim().split("\n").filter(Boolean) : []);
const events = (root: string, kind: string) => ws(root, "agent:s1").db.db.query<{ detail: string }, [string]>("SELECT detail FROM events WHERE kind = ? ORDER BY id").all(kind).map((e) => JSON.parse(e.detail) as Record<string, unknown>);
/** Where the command ran: the fake ssh's host, `here` when it ran on this machine. */
const WHERE = 'echo "ran on ${FAKE_WHERE-here}"';
const TWO = "remote_hosts:\n  - host: macbook\n  - host: studio2\n";

describe("--host auto runs the command on the machine with the most free", () => {
  test("BR-2700 BR-2630: macbook with 6 idle CPUs beats studio2's 4 and this machine's 1; output, standard error and exit code come back, the marker line does not; a remote run does not pass this machine's load gate", () => {
    const f = fixture("", TWO);
    const r = cli(f, ["heavy", "run", "--host", "auto", "--", "sh", "-c", `${WHERE}; echo to-stderr >&2; exit 5`], { FAKE_LOAD_macbook: "2.00", FAKE_CPUS_studio2: "4" });
    expect(r.code).toBe(5);
    expect(r.out).toBe("ran on macbook\n");
    expect(r.err).toContain("to-stderr\n");
    expect(r.err).toContain("canon heavy run: on macbook (6 of 6 slots free there; 1 idle CPU(s) here)");
    expect(r.err).not.toContain("canon-heavy-");
    expect(events(f.root, "heavy.remote.start")).toMatchObject([{ host: "macbook", command: "'sh' '-c' 'echo \"ran on ${FAKE_WHERE-here}\"; echo to-stderr >&2; exit 5'" }]);
    expect(events(f.root, "heavy.remote.end")).toMatchObject([{ host: "macbook", code: 5, ms: expect.any(Number) }]);
    // BR-2630: the load gate is for running here; with this machine far over its limit and no idle CPU, a run on
    // macbook starts at once instead of waiting in the load queue
    const busy = cli(f, ["heavy", "run", "--host", "macbook", "--", "sh", "-c", WHERE], { CANON_MACHINE: "normal,20,8", CANON_MACHINE_IDLE: "0" });
    expect(busy).toMatchObject({ code: 0, out: "ran on macbook\n" });
    expect(busy.err).not.toContain("waiting for the machine load");
  });

  test("BR-2700: this machine with 7 idle CPUs beats macbook's 2: the command runs here after the load gate and no tree is sent", () => {
    const f = fixture("", "remote_hosts:\n  - host: macbook\n");
    const r = cli(f, ["heavy", "run", "--host", "auto", "--", "sh", "-c", WHERE], { CANON_MACHINE: "normal,1,8", FAKE_LOAD_macbook: "6.00" });
    expect(r).toMatchObject({ code: 0, out: "ran on here\n" });
    expect(calls(f)).toEqual(["macbook check"]);
    expect(events(f.root, "heavy.remote.start")).toEqual([]);
  });

  test("BR-2700: a tie stays here", () => {
    expect(pickMachine(3, [{ host: "macbook", free: 3 }])).toBe("local");
    expect(pickMachine(3, [{ host: "macbook", free: 4 }, { host: "studio2", free: 4 }])).toBe("macbook");
    expect(pickMachine(undefined, [{ host: "macbook", free: 1 }])).toBe("macbook");
    expect(pickMachine(undefined, [{ host: "macbook", free: 0 }])).toBe("local");
  });

  test("BR-2700 BR-2631: without --host, and with --host local, the command runs here as before; without remote_hosts --host auto runs here with no ssh", () => {
    const f = fixture("", "remote_hosts:\n  - host: macbook\n");
    for (const args of [["heavy", "run", "--", "sh", "-c", WHERE], ["heavy", "run", "--host", "local", "--", "sh", "-c", WHERE]]) {
      expect(cli(f, args, { CANON_MACHINE: "normal,7.9,8" })).toMatchObject({ code: 0, out: "ran on here\n" });
    }
    // BR-2689's check still runs once per process, nothing more
    expect(calls(f)).toEqual(["macbook check", "macbook check"]);
    const bare = fixture("", "");
    expect(cli(bare, ["heavy", "run", "--host", "auto", "--", "sh", "-c", WHERE])).toMatchObject({ code: 0, out: "ran on here\n" });
    expect(calls(bare)).toEqual([]);
  });
});

describe("the tree goes to a host once per content and remote_prepare runs once per tree", () => {
  test("BR-2701: the second run of the same tree sends nothing and prepares nothing; an uncommitted change makes a new tree that is sent and prepared, and the command sees the change", () => {
    const f = fixture('remote_prepare: "echo prepared >> $HOME/prepare.log"\n', "remote_hosts:\n  - host: macbook\n");
    const run = () => cli(f, ["heavy", "run", "--host", "macbook", "--", "sh", "-c", "cat note.txt 2>/dev/null || echo no-note"]);
    const first = run();
    expect(first).toMatchObject({ code: 0, out: "no-note\n" });
    expect(first.err).toContain("canon heavy run: sending the tree ");
    const second = run();
    expect(second).toMatchObject({ code: 0, out: "no-note\n" });
    expect(second.err).not.toContain("sending the tree");
    writeFileSync(join(f.root, "note.txt"), "not committed\n");
    const third = run();
    expect(third).toMatchObject({ code: 0, out: "not committed\n" });
    expect(third.err).toContain("sending the tree");
    expect(readFileSync(join(f.homes, "macbook", "prepare.log"), "utf8")).toBe("prepared\nprepared\n");
    expect(calls(f).filter((c) => c.endsWith(" prepare"))).toEqual(["macbook prepare", "macbook prepare"]);
    expect(events(f.root, "heavy.remote.tree")).toHaveLength(2);
  });

  test("BR-2701: preparing a new tree records a heavy.remote.tree event with the host, the tree and remote_prepare; a tree already there records none", () => {
    const prepare = "echo prepared >> $HOME/prepare.log";
    const f = fixture(`remote_prepare: "${prepare}"\n`, "remote_hosts:\n  - host: macbook\n");
    const scratch = mkdtempSync(join(tmpdir(), "canon-tree-")); roots.push(scratch);
    const tree = worktreeTree(f.root, scratch);
    expect(cli(f, ["heavy", "run", "--host", "macbook", "--", "true"]).code).toBe(0);
    expect(events(f.root, "heavy.remote.tree")).toEqual([{ host: "macbook", tree, prepare }]);
    expect(cli(f, ["heavy", "run", "--host", "macbook", "--", "true"]).code).toBe(0);
    expect(events(f.root, "heavy.remote.tree")).toHaveLength(1);
    // without remote_prepare the event says there was none
    const bare = fixture("", "remote_hosts:\n  - host: macbook\n");
    expect(cli(bare, ["heavy", "run", "--host", "macbook", "--", "true"]).code).toBe(0);
    expect(events(bare.root, "heavy.remote.tree")).toEqual([{ host: "macbook", tree: worktreeTree(bare.root, scratch), prepare: null }]);
  });

  test("BR-2701: preparing a new tree keeps the 5 most recent trees and any used in the last hour, and removes the other ready trees and unfinished ones over an hour old", () => {
    const f = fixture("", "remote_hosts:\n  - host: macbook\n");
    const trees = join(f.homes, "macbook", ".cache", "canon", "heavy", "trees");
    mkdirSync(trees, { recursive: true });
    // old0 is the oldest; each next one a minute newer, all over an hour ago; recent was used 10 minutes ago
    const old = (name: string, minutesAgo: number, ready = true) => {
      mkdirSync(join(trees, name));
      const stamp = new Date(Date.now() - minutesAgo * 60_000);
      if (ready) writeFileSync(join(trees, name, ".canon-ready"), "");
      for (const p of [...(ready ? [join(trees, name, ".canon-ready")] : []), join(trees, name)]) utimesSync(p, stamp, stamp);
    };
    for (let i = 0; i < 6; i++) old(`old${i}`, 200 - i);
    old("recent", 10);
    old("half", 120, false);
    expect(cli(f, ["heavy", "run", "--host", "macbook", "--", "true"]).code).toBe(0);
    const left = Bun.spawnSync(["ls", trees]).stdout.toString().trim().split("\n").filter((n) => !n.includes(".")).sort();
    // the new tree, recent and the 3 newest old ones are the 5 most recent; recent is also within the hour
    expect(left.filter((n) => n.startsWith("old") || n === "recent" || n === "half")).toEqual(["old3", "old4", "old5", "recent"]);
    expect(left).toHaveLength(5);
    // four more used within the hour: with a second new tree, seven trees are kept, all of them used in the last hour
    for (let i = 2; i <= 5; i++) old(`recent${i}`, 10 * i);
    writeFileSync(join(f.root, "change.txt"), "x\n");
    expect(cli(f, ["heavy", "run", "--host", "macbook", "--", "true"]).code).toBe(0);
    const after = Bun.spawnSync(["ls", trees]).stdout.toString().trim().split("\n").filter((n) => !n.includes("."));
    expect(after.filter((n) => n.startsWith("old"))).toEqual([]);
    expect(after).toHaveLength(7);
  });

  test("BR-2701: remote_prepare reads an empty standard input, what it writes to standard output and standard error shows in canon heavy run's standard error and not its standard output, and it runs in the tree's root", () => {
    const f = fixture('remote_prepare: "cat > $HOME/stdin.txt; pwd -P > $HOME/pwd.txt; echo prep-out; echo prep-err >&2"\n', "remote_hosts:\n  - host: macbook\n");
    const scratch = mkdtempSync(join(tmpdir(), "canon-tree-")); roots.push(scratch);
    const tree = worktreeTree(f.root, scratch);
    const r = cli(f, ["heavy", "run", "--host", "macbook", "--", "echo", "cmd-out"], { FAKE_PREPARE_TAIL: "past-the-archive" });
    expect(r).toMatchObject({ code: 0, out: "cmd-out\n" });
    expect(r.err).toContain("prep-out\n");
    expect(r.err).toContain("prep-err\n");
    const home = join(f.homes, "macbook");
    expect(readFileSync(join(home, "stdin.txt"), "utf8")).toBe("");
    expect(readFileSync(join(home, "pwd.txt"), "utf8")).toBe(`${realpathSync(join(home, ".cache", "canon", "heavy", "trees", tree))}\n`);
  });

  test("BR-2701: what git ignores and .git are not sent: the remote tree's git repository has none of this worktree's history", () => {
    const f = fixture("", "remote_hosts:\n  - host: macbook\n");
    writeFileSync(join(f.root, ".gitignore"), "secret.txt\n");
    writeFileSync(join(f.root, "secret.txt"), "x\n");
    const r = cli(f, ["heavy", "run", "--host", "macbook", "--", "sh", "-c", "ls -a | grep -c -e '^secret.txt$' || true; git rev-list --all | wc -l | tr -d ' '; git log --format=%s"]);
    const local = sh(f.root, "rev-parse", "HEAD");
    expect(r).toMatchObject({ code: 0 });
    const [secret, commits, subject] = r.out.trim().split("\n");
    expect([secret, commits]).toEqual(["0", "1"]);
    expect(subject).toStartWith("canon: the tree ");
    expect(r.out).not.toContain(local);
  });

  test("BR-2701 C-840: the remote tree is a git repository on the project's main whose tree is the worktree's current one, nothing untracked even after remote_prepare; a second run does not make it again", () => {
    const f = fixture('main: trunk\nremote_prepare: "mkdir -p build && echo x > build/out && echo y > \'odd [name]*.txt\'"\n', "remote_hosts:\n  - host: macbook\n");
    sh(f.root, "branch", "-m", "main", "trunk");
    writeFileSync(join(f.root, "note.txt"), "not committed\n");
    const probe = ["heavy", "run", "--host", "macbook", "--", "sh", "-c", "git rev-parse --is-inside-work-tree; git symbolic-ref --short HEAD; git rev-parse 'HEAD^{tree}'; git status --porcelain"];
    const scratch = mkdtempSync(join(tmpdir(), "canon-tree-")); roots.push(scratch);
    const tree = worktreeTree(f.root, scratch);
    const first = cli(f, probe);
    expect(first).toMatchObject({ code: 0, out: `true\ntrunk\n${tree}\n` });
    expect(first.err).toContain("sending the tree");
    const repo = join(f.homes, "macbook", ".cache", "canon", "heavy", "trees", tree, ".git");
    expect(existsSync(join(f.homes, "macbook", ".cache", "canon", "heavy", "trees", tree, "build", "out"))).toBe(true);
    writeFileSync(join(repo, "made-once"), "");
    const second = cli(f, probe);
    expect(second).toMatchObject({ code: 0, out: `true\ntrunk\n${tree}\n` });
    expect(second.err).not.toContain("sending the tree");
    expect(existsSync(join(repo, "made-once"))).toBe(true);
    expect(calls(f).filter((c) => c === "macbook prepare")).toHaveLength(1);
  });
});

describe("--bring fetches the outputs back", () => {
  test("BR-2701: the named output comes back into the worktree over the file there; a second run of the same tree that writes nothing finds nothing, since the old output was removed first, and exits 1", () => {
    const f = fixture("", "remote_hosts:\n  - host: macbook\n");
    mkdirSync(join(f.root, "out"));
    writeFileSync(join(f.root, "out", "r.txt"), "old\n");
    const r = cli(f, ["heavy", "run", "--host", "macbook", "--bring", "out/*.txt", "--bring", "log.txt", "--", "sh", "-c", 'mkdir -p out && echo "from $FAKE_WHERE" > out/r.txt && echo done > log.txt']);
    expect(r.code).toBe(0);
    expect(readFileSync(join(f.root, "out", "r.txt"), "utf8")).toBe("from macbook\n");
    expect(readFileSync(join(f.root, "log.txt"), "utf8")).toBe("done\n");
    expect(r.err).toContain("canon heavy run: brought out/*.txt, log.txt back from macbook");
    rmSync(join(f.root, "log.txt"));
    rmSync(join(f.root, "out"), { recursive: true });
    const again = cli(f, ["heavy", "run", "--host", "macbook", "--bring", "out/r.txt", "--", "true"]);
    expect(again.code).toBe(1);
    expect(again.err).toContain('canon heavy run: on macbook nothing matched "out/r.txt", so it did not come back');
    expect(existsSync(join(f.root, "out", "r.txt"))).toBe(false);
  });

  test("BR-2701: a failing command keeps its own exit code when its output is missing; a bad --bring path and --bring without --host are usage errors", () => {
    const f = fixture("", "remote_hosts:\n  - host: macbook\n");
    expect(cli(f, ["heavy", "run", "--host", "macbook", "--bring", "nothing", "--", "sh", "-c", "exit 4"]).code).toBe(4);
    for (const bad of ["/etc/passwd", "../up", "-x"]) {
      const r = cli(f, ["heavy", "run", "--host", "macbook", `--bring=${bad}`, "--", "true"]);
      expect([bad, r.code]).toEqual([bad, 2]);
    }
    const local = cli(f, ["heavy", "run", "--bring", "out", "--", "true"]);
    expect(local.code).toBe(2);
    expect(local.err).toContain("--bring is for a run on another machine");
    expect(badPattern("out/*.png")).toBeUndefined();
  });

  test("BR-2701 BR-2022: when the command exits 0 there but fetching its outputs fails, over ssh or unpacking here, canon says why and exits 4; a failing command keeps its own exit code", () => {
    const f = fixture("", "remote_hosts:\n  - host: macbook\n");
    const run = (code: number, how: string) => cli(f, ["heavy", "run", "--host", "macbook", "--bring", "log.txt", "--", "sh", "-c", `echo done > log.txt; exit ${code}`], { FAKE_BRING: how });
    const dropped = run(0, "drop");
    expect(dropped.code).toBe(4);
    expect(dropped.err).toContain("canon heavy run: the outputs (log.txt) did not come back from macbook: ssh exited 255: Connection to macbook closed by remote host.");
    const garbled = run(0, "garbage");
    expect(garbled.code).toBe(4);
    expect(garbled.err).toContain("canon heavy run: the outputs (log.txt) did not come back from macbook: unpacking here failed: ");
    expect(existsSync(join(f.root, "log.txt"))).toBe(false);
    for (const how of ["drop", "garbage"]) {
      const failing = run(6, how);
      expect([how, failing.code]).toEqual([how, 6]);
      expect(failing.err).toContain("did not come back from macbook");
    }
  });
});

describe("a remote failure before the command starts", () => {
  test("BR-2700: under auto a host that cannot be reached after the check runs the command here, saying why, with a heavy.remote.fallback event", () => {
    const f = fixture("", "remote_hosts:\n  - host: flakybox\n");
    const r = cli(f, ["heavy", "run", "--host", "auto", "--", "sh", "-c", WHERE], { CANON_MACHINE: "normal,7.5,8" });
    expect(r).toMatchObject({ code: 0, out: "ran on here\n" });
    expect(r.err).toContain("canon heavy run: running here instead: flakybox: ssh exited 255: ssh: connect to host flakybox port 22: Connection refused");
    expect(events(f.root, "heavy.remote.fallback")).toMatchObject([{ host: "flakybox" }]);
  });

  test("BR-2700 BR-2022: a named host that fails, is left out by the check, or fails remote_prepare ends with exit 4 and the command does not run anywhere; an undeclared host is exit 2", () => {
    const f = fixture('remote_prepare: "echo cannot >&2; exit 3"\n', "remote_hosts:\n  - host: flakybox\n  - host: downbox\n  - host: macbook\n");
    const marker = join(f.root, "ran");
    const cmd = ["--", "sh", "-c", `touch ${marker}`];
    const flaky = cli(f, ["heavy", "run", "--host", "flakybox", ...cmd]);
    expect(flaky.code).toBe(4);
    expect(flaky.err).toContain("canon heavy run --host flakybox: ssh exited 255");
    const down = cli(f, ["heavy", "run", "--host", "downbox", ...cmd]);
    expect(down.code).toBe(4);
    expect(down.err).toContain("downbox is not usable: ssh exited 255");
    const prep = cli(f, ["heavy", "run", "--host", "macbook", ...cmd]);
    expect(prep.code).toBe(4);
    expect(prep.err).toContain("preparing the tree failed (exit 1): canon: remote_prepare exited 3");
    expect(prep.err).toContain("cannot\n");
    expect(existsSync(marker)).toBe(false);
    // the failed tree is not kept, so the next run prepares again
    expect(cli(f, ["heavy", "run", "--host", "macbook", ...cmd]).err).toContain("sending the tree");
    const undeclared = cli(f, ["heavy", "run", "--host", "studio9", ...cmd]);
    expect(undeclared.code).toBe(2);
    expect(undeclared.err).toContain("studio9 is not in remote_hosts (flakybox, downbox, macbook)");
  });

  test("BR-2700: under auto a remote_prepare that fails runs the command here", () => {
    const f = fixture('remote_prepare: "exit 3"\n', "remote_hosts:\n  - host: macbook\n");
    const r = cli(f, ["heavy", "run", "--host", "auto", "--", "sh", "-c", WHERE]);
    expect(r).toMatchObject({ code: 0, out: "ran on here\n" });
    expect(r.err).toContain("running here instead: macbook: preparing the tree failed");
  });

  test("BR-2701 BR-2700: a remote_prepare that fails removes the tree's directory on the host, records no heavy.remote.tree, and the next run sends and prepares the tree again", () => {
    const f = fixture('remote_prepare: "echo try >> $HOME/prepare.log; echo half > half.txt; [ -f $HOME/ok ] || exit 3"\n', "remote_hosts:\n  - host: macbook\n");
    const scratch = mkdtempSync(join(tmpdir(), "canon-tree-")); roots.push(scratch);
    const dir = join(f.homes, "macbook", ".cache", "canon", "heavy", "trees", worktreeTree(f.root, scratch));
    const failed = cli(f, ["heavy", "run", "--host", "macbook", "--", "sh", "-c", WHERE]);
    expect(failed).toMatchObject({ code: 4, out: "" });
    expect(failed.err).toContain("canon: remote_prepare exited 3");
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(`${dir}.lock`)).toBe(false);
    expect(events(f.root, "heavy.remote.tree")).toEqual([]);
    expect(events(f.root, "heavy.remote.start")).toEqual([]);
    writeFileSync(join(f.homes, "macbook", "ok"), "");
    const next = cli(f, ["heavy", "run", "--host", "macbook", "--", "sh", "-c", WHERE]);
    expect(next).toMatchObject({ code: 0, out: "ran on macbook\n" });
    expect(next.err).toContain("canon heavy run: sending the tree ");
    expect(readFileSync(join(f.homes, "macbook", "prepare.log"), "utf8")).toBe("try\ntry\n");
    expect(existsSync(join(dir, ".canon-ready"))).toBe(true);
    expect(calls(f).filter((c) => c === "macbook prepare")).toHaveLength(2);
  });
});

describe("slots on a host", () => {
  const holdSlot = (f: Fixture, host: string, i: number) => {
    const dir = join(f.root, ".git", "canon", "remote", "slots");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${host}.${i}`), `${process.pid}\n`);
    return join(dir, `${host}.${i}`);
  };

  test("BR-2700: with macbook's only slot held by a live process, auto puts nothing more there and goes to studio2; a lock of a process that is gone counts as free", () => {
    const f = fixture("", "remote_hosts:\n  - host: macbook\n    slots: 1\n  - host: studio2\n    slots: 1\n");
    holdSlot(f, "macbook", 0);
    expect(cli(f, ["heavy", "run", "--host", "auto", "--", "sh", "-c", WHERE], { CANON_MACHINE: "normal,8,8" })).toMatchObject({ code: 0, out: "ran on studio2\n" });
    holdSlot(f, "studio2", 0);
    expect(cli(f, ["heavy", "run", "--host", "auto", "--", "sh", "-c", WHERE], { CANON_MACHINE: "normal,8,8" })).toMatchObject({ code: 0, out: "ran on here\n" });
    writeFileSync(join(f.root, ".git", "canon", "remote", "slots", "macbook.0"), "999999\n");
    expect(cli(f, ["heavy", "run", "--host", "auto", "--", "sh", "-c", WHERE], { CANON_MACHINE: "normal,8,8" })).toMatchObject({ code: 0, out: "ran on macbook\n" });
  });

  test("BR-2700: a run for a named host whose slots are all in use waits for one, saying so, and runs once it is free", async () => {
    const f = fixture("", "remote_hosts:\n  - host: macbook\n    slots: 1\n");
    const lock = holdSlot(f, "macbook", 0);
    const p = Bun.spawn(["bun", CLI, "heavy", "run", "--host", "macbook", "--", "sh", "-c", WHERE], { cwd: f.root, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: cliEnv(f, {}) });
    const out = new Response(p.stdout).text();
    for (let i = 0; i < 100 && !calls(f).includes("macbook check"); i++) await Bun.sleep(50);
    await Bun.sleep(500);
    expect(calls(f)).toEqual(["macbook check"]);
    rmSync(lock);
    expect(await p.exited).toBe(0);
    expect(await out).toBe("canon: waiting for a slot on macbook: all 1 in use\nran on macbook\n");
  });
});

describe("the main agent sees what runs where", () => {
  test("BR-2700 BR-2699 BR-2192: while a command runs on macbook, canon machine remote and canon work status list it with how long it has run; once it ends it is gone", async () => {
    const f = fixture("", "remote_hosts:\n  - host: macbook\n");
    const go = join(f.root, "..", `go-${Date.now()}`);
    roots.push(go);
    const p = Bun.spawn(["bun", CLI, "heavy", "run", "--host", "macbook", "--", "sh", "-c", `while [ ! -f ${go} ]; do sleep 0.1; done`], { cwd: f.root, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: cliEnv(f, {}) });
    for (let i = 0; i < 200 && !calls(f).includes("macbook run"); i++) await Bun.sleep(50);
    const list = cli(f, ["machine", "remote"]).out;
    expect(list).toMatch(/^macbook: declared idle CPUs; checked \S+: 8 CPUs, load 0, used 8; no setting; running unclaimed for \d+ s: 'sh' '-c' 'while/);
    const data = JSON.parse(cli(f, ["work", "status", "--json"]).out) as { remote_hosts: { running: unknown[] }[] };
    expect(data.remote_hosts[0]!.running).toMatchObject([{ subject: null, command: expect.stringContaining("while"), seconds: expect.any(Number) }]);
    writeFileSync(go, "");
    expect(await p.exited).toBe(0);
    expect(cli(f, ["machine", "remote"]).out).not.toContain("running");
  });

  test("BR-2700 BR-2631: a SIGTERM to canon heavy run while the command runs on a host ends the command there and canon exits with 143", async () => {
    const f = fixture("", "remote_hosts:\n  - host: macbook\n");
    const pidfile = join(f.root, "..", `sleeper-${Date.now()}`);
    roots.push(pidfile);
    const p = Bun.spawn(["bun", CLI, "heavy", "run", "--host", "macbook", "--", "sh", "-c", `sleep 100 & echo $! > ${pidfile}; wait`], { cwd: f.root, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: cliEnv(f, {}) });
    for (let i = 0; i < 200 && !existsSync(pidfile); i++) await Bun.sleep(50);
    expect(existsSync(pidfile)).toBe(true);
    const sleeper = Number(readFileSync(pidfile, "utf8").trim());
    process.kill(p.pid, "SIGTERM");
    expect(await p.exited).toBe(143);
    let alive = true;
    for (let i = 0; i < 100 && alive; i++) {
      try { process.kill(sleeper, 0); await Bun.sleep(50); } catch { alive = false; }
    }
    expect(alive).toBe(false);
    expect(calls(f)).toContain("macbook kill");
    expect(events(f.root, "heavy.remote.end")).toMatchObject([{ host: "macbook", signal: "SIGTERM" }]);
  });
});

describe("pieces", () => {
  test("BR-2700: the marker line is taken out of standard error wherever the chunks split it, and its exit code read", () => {
    const marker = "canon-heavy-abc";
    for (const chunks of [["a\nb", "\ncanon-heavy-abc 7\n"], ["a\nbcanon-he", "avy-abc 7", "\n"], ["a\n", "b", "canon-heavy-abc 7\n"]]) {
      let out = "";
      const f = new MarkerFilter(marker, (s) => { out += s; });
      for (const c of chunks) f.push(c);
      f.end();
      expect([chunks, out, f.code]).toEqual([chunks, chunks.join("").replace("canon-heavy-abc 7\n", ""), 7]);
    }
    let out = "";
    const f = new MarkerFilter(marker, (s) => { out += s; });
    f.push("canon-he");
    f.end();
    expect([out, f.code]).toEqual(["canon-he", undefined]);
  });

  test("BR-2700 BR-2631: --host and --bring in front of the command, each also as --name=value and --bring more than once; everything after -- or the first other word is the command", () => {
    expect(heavyRunArgs(["--host", "auto", "--bring", "a", "--bring=b/*", "--", "sh", "-c", "x --host y"])).toEqual({ host: "auto", bring: ["a", "b/*"], argv: ["sh", "-c", "x --host y"] });
    expect(heavyRunArgs(["--host=macbook", "make", "--bring", "z"])).toEqual({ host: "macbook", bring: [], argv: ["make", "--bring", "z"] });
    expect(heavyRunArgs(["--", "true"])).toEqual({ bring: [], argv: ["true"] });
  });
});
