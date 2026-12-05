import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { boundedLoop, project, quiet, sh, ws } from "../testkit.ts";
import { probeHosts } from "./remote-hosts.ts";
import { watch } from "../watch/watch.ts";

// reason: each case starts git and canon processes; a loaded machine took longer than bun's 5 s default
setDefaultTimeout(60_000);

const CLI = join(import.meta.dir, "../../invocation/main.ts");
const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

/**
 * A fake `ssh` first on PATH: it appends its arguments to ssh.log and answers by the host's name. `down*` cannot be
 * reached (exit 255, as ssh does), nor can any host while FAKE_SSH_DOWN is set; `slow*` writes its pid next to the log
 * and never answers; `old*` prints an older version; any other host runs the command it is given here.
 */
const FAKE_SSH = [
  "#!/bin/sh",
  'echo "$*" >> "$FAKE_SSH_LOG"',
  'host=$5; cmd=$6',
  'if [ -n "${FAKE_SSH_DOWN-}" ]; then echo "ssh: connect to host $host port 22: Host is down" >&2; exit 255; fi',
  'case "$host" in',
  '  slow*) echo $$ > "$FAKE_SSH_LOG.$host.pid"; exec sleep 30 ;;',
  '  down*) echo "debug1: trying" >&2; echo "ssh: connect to host $host port 22: Host is down" >&2; exit 255 ;;',
  '  old*) echo "4.7.1.stable"; exit 0 ;;',
  '  *) exec sh -c "$cmd" ;;',
  "esac",
  "",
].join("\n");

function fixture(config = "", local?: string) {
  const root = realpathSync(project()); roots.push(root);
  if (config !== "") {
    // reason: a key the fixture's config already has is replaced, since YAML refuses it twice
    const keys = new Set([...config.matchAll(/^(\w+):/gm)].map((m) => m[1]));
    const kept = readFileSync(join(root, "canon/config.yaml"), "utf8").split("\n").filter((l) => l !== "" && !keys.has(l.split(":")[0]));
    writeFileSync(join(root, "canon/config.yaml"), `${kept.join("\n")}\n${config}`);
    sh(root, "add", "-A"); sh(root, "commit", "-qm", "remote config");
  }
  if (local !== undefined) {
    mkdirSync(join(root, ".git", "canon"), { recursive: true });
    writeFileSync(join(root, ".git", "canon", "local.yaml"), local);
  }
  const bin = mkdtempSync(join(tmpdir(), "canon-fake-ssh-")); roots.push(bin);
  writeFileSync(join(bin, "ssh"), FAKE_SSH);
  chmodSync(join(bin, "ssh"), 0o755);
  return { root, log: join(bin, "ssh.log"), env: { PATH: `${bin}:${process.env["PATH"]}`, FAKE_SSH_LOG: join(bin, "ssh.log") } };
}

function cli(cwd: string, args: string[], env: Record<string, string>) {
  const p = Bun.spawnSync(["bun", CLI, ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, CANON_ACTOR: "agent:s1", CANON_MACHINE: "normal,1,8", ...env } });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}

/** What the project command saw: the hosts variable between brackets, then the sshlogin file, or `unset` for each. */
const SHOW = 'echo "hosts=[${CANON_REMOTE_HOSTS-unset}]"; echo "file=${CANON_SSHLOGINFILE-unset}"; if [ -n "${CANON_SSHLOGINFILE-}" ]; then cat "$CANON_SSHLOGINFILE"; fi';
const heavy = (f: ReturnType<typeof fixture>) => cli(f.root, ["heavy", "run", "--", "sh", "-c", SHOW], f.env);
const sshCalls = (log: string) => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
const skips = (root: string) => ws(root, "agent:s1").db.db.query<{ detail: string }, []>("SELECT detail FROM events WHERE kind = 'remote.skip' ORDER BY id").all().map((e) => JSON.parse(e.detail));
const remoteDir = (root: string) => join(root, ".git", "canon", "remote");
/** The sshlogin file the command was given, which is the probing process's own: `sshloginfile-<its pid>`. */
const fileIn = (root: string, out: string) => new RegExp(`^file=(${remoteDir(root)}/sshloginfile-\\d+)$`, "m").exec(out)?.[1];
/** The command's output with that file's path as <file>. */
const norm = (root: string, out: string) => { const file = fileIn(root, out); return file === undefined ? out : out.replace(file, "<file>"); };

describe("canon heavy run hands the usable remote hosts to the command", () => {
  test("BR-2689: a host that answers is in CANON_REMOTE_HOSTS and in the sshlogin file after the `:` line, checked with BatchMode and ConnectTimeout 5", () => {
    const f = fixture("", "remote_hosts:\n  - host: macbook\n    slots: 8\n  - host: studio2\n    slots: 3\n");
    const r = heavy(f);
    expect(r.code).toBe(0);
    expect(norm(f.root, r.out)).toBe("hosts=[macbook studio2]\nfile=<file>\n:\n8/macbook\n3/studio2\n");
    // the file belongs to the canon process that wrote it and goes when that process exits
    expect(existsSync(fileIn(f.root, r.out)!)).toBe(false);
    expect(r.err).not.toContain("machine:");
    expect(sshCalls(f.log).sort()).toEqual(["-o BatchMode=yes -o ConnectTimeout=5 macbook true", "-o BatchMode=yes -o ConnectTimeout=5 studio2 true"]);
    expect(skips(f.root)).toEqual([]);
  });

  test("BR-2689: a host ssh cannot reach (exit 255) is left out with a machine: line naming the exit code and ssh's last line, and a remote.skip event; the command still runs", () => {
    const f = fixture("", "remote_hosts:\n  - host: downbox\n    slots: 8\n");
    const r = heavy(f);
    expect(r.code).toBe(0);
    expect(norm(f.root, r.out)).toBe("hosts=[]\nfile=<file>\n:\n");
    const reason = "ssh exited 255: ssh: connect to host downbox port 22: Host is down";
    expect(r.err).toContain(`machine: downbox left out: ${reason}\n`);
    expect(skips(f.root)).toEqual([{ host: "downbox", reason }]);
  });

  test("BR-2689: with remote_version_command, a host printing another version is left out with both outputs; one printing the same is used", () => {
    const f = fixture('remote_version_command: "echo 4.7.2.stable"\n', "remote_hosts:\n  - host: oldbook\n    slots: 8\n  - host: macbook\n    slots: 2\n");
    const r = heavy(f);
    expect(r.code).toBe(0);
    expect(norm(f.root, r.out)).toBe("hosts=[macbook]\nfile=<file>\n:\n2/macbook\n");
    const reason = 'remote_version_command printed "4.7.1.stable" there and "4.7.2.stable" here';
    expect(r.err).toContain(`machine: oldbook left out: ${reason}\n`);
    expect(skips(f.root)).toEqual([{ host: "oldbook", reason }]);
    expect(sshCalls(f.log).sort()).toEqual(["-o BatchMode=yes -o ConnectTimeout=5 macbook echo 4.7.2.stable", "-o BatchMode=yes -o ConnectTimeout=5 oldbook echo 4.7.2.stable"]);
  });

  test("BR-2689: when remote_version_command fails here, every host is left out saying the local command failed", () => {
    const f = fixture("remote_version_command: \"echo nope >&2; exit 3\"\n", "remote_hosts:\n  - host: macbook\n    slots: 8\n  - host: studio2\n    slots: 1\n");
    const r = heavy(f);
    expect(r.code).toBe(0);
    expect(norm(f.root, r.out)).toBe("hosts=[]\nfile=<file>\n:\n");
    const reason = "remote_version_command failed here: sh -c exited 3: nope";
    expect(r.err).toContain(`machine: macbook left out: ${reason}\n`);
    expect(r.err).toContain(`machine: studio2 left out: ${reason}\n`);
    expect(skips(f.root)).toEqual([{ host: "macbook", reason }, { host: "studio2", reason }]);
  });

  test("BR-2689: without remote_hosts no ssh runs and the command gets neither variable", () => {
    const f = fixture('remote_version_command: "echo 4.7.2.stable"\n');
    const r = heavy(f);
    expect(r.code).toBe(0);
    expect(r.out).toBe("hosts=[unset]\nfile=unset\n");
    expect(sshCalls(f.log)).toEqual([]);
    expect(existsSync(remoteDir(f.root))).toBe(false);
  });
});

describe("each canon process has its own sshlogin file", () => {
  test("BR-2689: two canon processes with different answers each get their own file with their own hosts, and neither file is left once they exit", async () => {
    const f = fixture("", "remote_hosts:\n  - host: macbook\n    slots: 8\n");
    const started = join(f.root, "a-started");
    const done = join(f.root, "b-done");
    // reason: A checks the hosts first and reads its file only after B has checked and written its own
    const a = Bun.spawn(["bun", CLI, "heavy", "run", "--", "sh", "-c", `touch ${started}; ${boundedLoop(`[ ! -e ${done} ]`)}; ${SHOW}`], { cwd: f.root, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, CANON_ACTOR: "agent:s1", CANON_MACHINE: "normal,1,8", ...f.env } });
    for (let i = 0; i < 400 && !existsSync(started); i++) await Bun.sleep(50);
    expect(existsSync(started)).toBe(true);
    const b = cli(f.root, ["heavy", "run", "--", "sh", "-c", `${SHOW}; touch ${done}`], { ...f.env, FAKE_SSH_DOWN: "1" });
    const aOut = await new Response(a.stdout).text();
    expect(await a.exited).toBe(0);
    expect(b.code).toBe(0);
    expect(norm(f.root, b.out)).toBe("hosts=[]\nfile=<file>\n:\n");
    expect(norm(f.root, aOut)).toBe("hosts=[macbook]\nfile=<file>\n:\n8/macbook\n");
    expect(fileIn(f.root, aOut)).not.toBe(fileIn(f.root, b.out));
    expect(existsSync(fileIn(f.root, aOut)!)).toBe(false);
    expect(existsSync(fileIn(f.root, b.out)!)).toBe(false);
  });

  test("BR-2689: the next probe removes the sshlogin files of processes that are gone, and keeps a live one's", () => {
    const f = fixture("", "remote_hosts:\n  - host: macbook\n    slots: 8\n");
    const gone = Bun.spawnSync(["sh", "-c", "echo $$"], { stdout: "pipe" }).stdout.toString().trim();
    mkdirSync(remoteDir(f.root), { recursive: true });
    const stale = [`sshloginfile-${gone}`, `sshloginfile-${gone}.tmp`].map((n) => join(remoteDir(f.root), n));
    const live = join(remoteDir(f.root), `sshloginfile-${process.pid}`);
    for (const p of [...stale, live]) writeFileSync(p, ":\n");
    expect(heavy(f).code).toBe(0);
    expect(stale.map((p) => existsSync(p))).toEqual([false, false]);
    expect(existsSync(live)).toBe(true);
  });
});

describe("a host that does not answer in time", () => {
  test("BR-2689: a host whose ssh outlasts the limit is left out as timed out after the limit, and its ssh is killed", async () => {
    const f = fixture("", "remote_hosts:\n  - host: slowbox\n    slots: 2\n  - host: macbook\n    slots: 1\n");
    const before = { PATH: process.env["PATH"], FAKE_SSH_LOG: process.env["FAKE_SSH_LOG"] };
    // reason: the probe runs in this process with a 300 ms limit, so the fake ssh goes first on this process's PATH
    Object.assign(process.env, f.env);
    try {
      const w = ws(f.root, "agent:s1");
      const said: string[] = [];
      const t0 = performance.now();
      const env = await probeHosts({ ...w, config: w.config }, (l) => said.push(l), { limitMs: 300 });
      expect(performance.now() - t0).toBeLessThan(10_000);
      expect(env["CANON_REMOTE_HOSTS"]).toBe("macbook");
      expect(said).toEqual(["machine: slowbox left out: ssh timed out after 300 ms"]);
      expect(skips(f.root)).toEqual([{ host: "slowbox", reason: "ssh timed out after 300 ms" }]);
      const pid = Number(readFileSync(`${f.env.FAKE_SSH_LOG}.slowbox.pid`, "utf8").trim());
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      process.env["PATH"] = before.PATH;
      if (before.FAKE_SSH_LOG === undefined) delete process.env["FAKE_SSH_LOG"]; else process.env["FAKE_SSH_LOG"] = before.FAKE_SSH_LOG;
    }
  });
});

describe("canon work test checks the hosts once for all its project commands", () => {
  test("BR-2689: one canon work test running a type check and three test files asks each host once, and every command gets the same hosts", () => {
    const f = fixture(
      'tests: ["t/*.sh"]\ntest_command: "sh run.sh {file} {report}"\ntypecheck_command: "sh run.sh typecheck /dev/null"\n',
      "remote_hosts:\n  - host: macbook\n    slots: 8\n  - host: downbox\n    slots: 4\n",
    );
    for (const [p, text] of Object.entries({
      "run.sh": `echo "$1 [$CANON_REMOTE_HOSTS] $(tr '\\n' ' ' < "$CANON_SSHLOGINFILE")" >> seen.log\nprintf '<testsuites><testsuite name="t"><testcase name="x" classname=""/></testsuite></testsuites>' > "$2"\n`,
      "t/a.sh": "a\n", "t/b.sh": "b\n", "t/c.sh": "c\n", ".gitignore": "seen.log\n",
    })) {
      mkdirSync(join(f.root, p, ".."), { recursive: true });
      writeFileSync(join(f.root, p), text);
    }
    sh(f.root, "add", "-A"); sh(f.root, "commit", "-qm", "tests");
    const r = cli(f.root, ["work", "test", "--all"], f.env);
    expect([r.code, r.err]).toEqual([0, expect.any(String)]);
    expect(sshCalls(f.log).sort()).toEqual(["-o BatchMode=yes -o ConnectTimeout=5 downbox true", "-o BatchMode=yes -o ConnectTimeout=5 macbook true"]);
    expect(`${r.out}${r.err}`.match(/machine: downbox left out/g)).toHaveLength(1);
    const seen = readFileSync(join(f.root, "seen.log"), "utf8").trim().split("\n").map((l) => l.trim()).sort();
    expect(seen).toEqual(["t/a.sh [macbook] : 8/macbook", "t/b.sh [macbook] : 8/macbook", "t/c.sh [macbook] : 8/macbook", "typecheck [macbook] : 8/macbook"]);
    expect(skips(f.root)).toHaveLength(1);
  });
});

describe("the background floor hands the hosts to its command", () => {
  test("BR-2689: the background floor's command gets CANON_REMOTE_HOSTS and the sshlogin file, and a host left out is said in the floor's log", async () => {
    const out = mkdtempSync(join(tmpdir(), "canon-remote-floor-")); roots.push(out);
    writeFileSync(join(out, "floor.sh"), `{ ${SHOW}; } > ${join(out, "seen")}\n`);
    const f = fixture(`floor: "sh ${join(out, "floor.sh")}"\nfloor_timing: after\nfloor_quiet_minutes: 0\n`, "remote_hosts:\n  - host: macbook\n    slots: 8\n  - host: downbox\n    slots: 2\n");
    const before = { PATH: process.env["PATH"], FAKE_SSH_LOG: process.env["FAKE_SSH_LOG"] };
    // reason: the floor runs in this process, so the fake ssh goes first on this process's PATH while it runs
    Object.assign(process.env, f.env);
    try {
      const sha = sh(f.root, "rev-parse", "main");
      const r = await watch(ws(f.root, "agent:s1"), quiet);
      expect(r.ok && r.value.tested.map((t) => t.passed)).toEqual([true]);
      expect(readFileSync(join(out, "seen"), "utf8")).toBe(`hosts=[macbook]\nfile=${join(remoteDir(f.root), `sshloginfile-${process.pid}`)}\n:\n8/macbook\n`);
      const log = join(dirname(ws(f.root, "agent:s1").db.db.filename), "logs", `watch-${sha.slice(0, 12)}.log`);
      expect(readFileSync(log, "utf8")).toContain("machine: downbox left out: ssh exited 255: ssh: connect to host downbox port 22: Host is down\n");
      expect(skips(f.root).map((s) => s.host)).toEqual(["downbox"]);
    } finally {
      process.env["PATH"] = before.PATH;
      if (before.FAKE_SSH_LOG === undefined) delete process.env["FAKE_SSH_LOG"]; else process.env["FAKE_SSH_LOG"] = before.FAKE_SSH_LOG;
    }
  });
});

describe("remote_hosts is read from local.yaml only", () => {
  test("BR-2688 BR-2689: remote_hosts in canon/config.yaml, slots 0, or a host starting with `-` fail every command with exit 2; local.yaml errors start with its path", () => {
    const inConfig = fixture("remote_hosts:\n  - host: macbook\n    slots: 8\n");
    const r = cli(inConfig.root, ["show", ["C", 1].join("-")], inConfig.env);
    expect(r.code).toBe(2);
    expect(r.err).toContain("canon/config.yaml: `remote_hosts` can only be set in local.yaml");
    for (const [yaml, message] of [
      ["remote_hosts:\n  - host: macbook\n    slots: 0\n", "`slots` must be a whole number of at least 1, got 0"],
      ['remote_hosts:\n  - host: "-oProxyCommand=x"\n    slots: 2\n', "`host` must be a name ssh connects to"],
      ["remote_hosts:\n  - host: mac book\n    slots: 2\n", "`host` must be a name ssh connects to"],
      ["remote_hosts:\n  - host: macbook\n    slots: 2\n    user: me\n", "unknown entry `user`"],
      ["remote_hosts: macbook\n", "`remote_hosts` must be a list"],
    ] as const) {
      const f = fixture("", yaml);
      const r = cli(f.root, ["heavy", "run", "--", "true"], f.env);
      expect([yaml, r.code]).toEqual([yaml, 2]);
      expect(r.err).toStartWith(`canon: ${join(f.root, ".git", "canon", "local.yaml")}: `);
      expect(r.err).toContain(message);
      expect(sshCalls(f.log)).toEqual([]);
    }
  });
});
