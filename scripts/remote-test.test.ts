import { describe, expect, test } from "bun:test";
import { accessSync, chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeJunit, PRUNE } from "./remote-test.ts";
import { spawnGit } from "../src/kernel/git-launch.ts";

// C-831, D-187: with remote hosts from canon (BR-2689) scripts/test.sh hands test files to them. A fake ssh runs the
// remote command here, in a directory standing in for the remote home; a fake bun records where each test file ran.

const HOST = "fakehost";

// reason: the fixture decides whether PATH has a canon (C-837), so the PATH it starts from has none, whatever this
// machine (or a remote host running this file) has installed
const isExec = (p: string) => {
  try {
    accessSync(p, constants.X_OK);
    return statSync(p).isFile();
  } catch {
    return false;
  }
};
const PATH_WITHOUT_CANON = (process.env["PATH"] ?? "").split(":").filter((d) => d !== "" && !isExec(join(d, "canon"))).join(":");

function fixture(slots = 2) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "canon-remote-test-")));
  const repo = join(dir, "repo");
  const bin = join(dir, "bin");
  const home = join(dir, "home");
  const root = join(dir, "root");
  for (const d of [join(repo, "scripts"), join(repo, "t"), bin, home, root]) mkdirSync(d, { recursive: true });
  for (const f of ["test.sh", "reap-test-procs.sh", "remote-test.ts"]) copyFileSync(join(import.meta.dir, f), join(repo, "scripts", f));
  writeFileSync(join(repo, "package.json"), '{"name":"x"}\n');
  writeFileSync(join(repo, "bun.lock"), "{}\n");
  writeFileSync(join(repo, ".gitignore"), "node_modules\n");
  const log = join(dir, "ran.log");
  const installs = join(dir, "install.log");
  writeFileSync(
    join(bin, "bun"),
    `#!/bin/sh
if [ "$1" = test ]; then
  shift 3
  file=$1; out=
  for a in "$@"; do case $a in --reporter-outfile=*) out=\${a#--reporter-outfile=} ;; esac; done
  where=local; case $PWD in "$FAKE_REMOTE_HOME"/*) where=remote ;; esac
  echo "$file $where" >> "$RAN_LOG"
  c=$(command -v canon || echo none); sum=-; said=-
  if [ "$c" != none ]; then sum=$(cksum < "$c" | cut -d' ' -f1); fi
  if [ "$c" != none ] && [ -n "\${FAKE_RUN_CANON:-}" ]; then said=$(canon 2>&1 | tr ' ' _); fi
  echo "$where $c $sum $said" >> "$CANON_LOG"
  if [ -n "\${FAKE_GIT_LOG:-}" ]; then
    { echo "inside=$(git rev-parse --is-inside-work-tree 2>&1)"; echo "branch=$(git symbolic-ref --short HEAD 2>&1)"; echo "status=$(git status --porcelain 2>&1 | tr '\\n' '|')"; } >> "$FAKE_GIT_LOG"
  fi
  sleep "\${FAKE_TEST_SLEEP:-0}"
  fail=0; case $file in *fail*) fail=1 ;; esac
  if [ -n "$out" ]; then
    printf '<?xml version="1.0" encoding="UTF-8"?>\\n<testsuites name="bun test" tests="1" assertions="1" failures="%s" skipped="0" time="0.5">\\n  <testsuite name="%s" file="%s" tests="1" failures="%s">\\n    <testcase name="t" classname="" time="0.5" file="%s" line="1" assertions="1" />\\n  </testsuite>\\n</testsuites>\\n' $fail "$file" "$file" $fail "$file" > "$out"
  fi
  echo "ran $file" >&2
  exit $fail
fi
if [ "$1" = install ]; then echo "$PWD" >> "$INSTALL_LOG"; mkdir node_modules; exit 0; fi
exec ${JSON.stringify(process.execPath)} "$@"
`,
  );
  writeFileSync(
    join(bin, "ssh"),
    `#!/bin/sh
while [ $# -gt 0 ]; do case $1 in -o) shift 2 ;; -*) shift ;; *) break ;; esac; done
echo "$1" >> "$SSH_LOG"
shift
echo "$*" >> "$SSH_LOG.commands"
if [ -n "\${FAKE_SSH_FAIL:-}" ]; then echo "ssh: connect to host: Connection refused" >&2; exit 255; fi
if [ -n "\${FAKE_REMOTE_UNAME:-}" ]; then PATH="$FAKE_REMOTE_BIN:$PATH"; fi
cd "$FAKE_REMOTE_HOME" && HOME="$FAKE_REMOTE_HOME" exec sh -c "$*"
`,
  );
  const remoteBin = join(dir, "remote-bin");
  mkdirSync(remoteBin);
  writeFileSync(join(remoteBin, "uname"), '#!/bin/sh\necho "$FAKE_REMOTE_UNAME"\n');
  for (const f of [join(bin, "bun"), join(bin, "ssh"), join(remoteBin, "uname")]) chmodSync(f, 0o755);
  const git = (...args: string[]) => {
    const r = spawnGit(["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  };
  git("init", "-q", "-b", "main");
  const loginFile = join(dir, "sshloginfile");
  writeFileSync(loginFile, `:\n${slots}/${HOST}\n`);
  const addTests = (...names: string[]) => {
    for (const n of names) writeFileSync(join(repo, "t", n), "// stands in for a test file\n");
  };
  const commit = () => {
    git("add", "-A");
    git("commit", "-q", "-m", "x");
  };
  const run = (args: string[], env: Record<string, string> = {}) => {
    const r = Bun.spawnSync(["sh", "scripts/test.sh", ...args], {
      cwd: repo,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        PATH: `${bin}:${PATH_WITHOUT_CANON}`,
        CANON_SSHLOGINFILE: loginFile,
        CANON_REMOTE_HOSTS: HOST,
        CANON_TEST_TMP_ROOT: root,
        FAKE_REMOTE_HOME: home,
        RAN_LOG: log,
        INSTALL_LOG: installs,
        SSH_LOG: join(dir, "ssh.log"),
        CANON_LOG: join(dir, "canon.log"),
        FAKE_REMOTE_BIN: remoteBin,
        ...env,
      },
    });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  const ran = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  const slotDir = join(repo, ".git", "canon", "remote", "slots");
  const lines = (f: string) => (existsSync(f) ? readFileSync(f, "utf8").trim().split("\n") : []);
  /** What each test run found as canon: where it ran, `command -v canon` (or none), its cksum, what it printed. */
  const canonSeen = () => lines(join(dir, "canon.log")).map((l) => l.split(" "));
  /** How many times a canon copy was sent to the host. */
  const canonSent = () => lines(join(dir, "ssh.log.commands")).filter((l) => l.includes("receives the canon on PATH here")).length;
  return { dir, repo, home, bin, loginFile, slotDir, installs, addTests, commit, run, ran, canonSeen, canonSent };
}

const filesIn = (xml: string) => [...xml.matchAll(/<testsuite name="([^"]+)"/g)].map((m) => m[1]).sort();

describe("scripts/test.sh with remote hosts", () => {
  test("C-831: a whole run hands files to this machine and the remote host, and the merged report has every file", () => {
    const f = fixture(2);
    const names = ["a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts", "e.test.ts", "f.test.ts"];
    f.addTests(...names);
    f.commit();
    const report = join(f.dir, "report.xml");
    const r = f.run(["--parallel=1", "--reporter=junit", `--reporter-outfile=${report}`], { FAKE_TEST_SLEEP: "1" });
    expect(r.err).toContain("6 files in");
    expect(r.code).toBe(0);
    const xml = readFileSync(report, "utf8");
    expect(filesIn(xml)).toEqual(names.map((n) => `t/${n}`));
    expect(xml).toContain('<testsuites name="bun test" tests="6" assertions="6" failures="0" skipped="0" time="3.000000">');
    const where = f.ran().map((l) => l.split(" ")[1]);
    expect(where).toContain("local");
    expect(where).toContain("remote");
    expect(r.err).toMatch(/t\/\w\.test\.ts ran on fakehost in/);
    expect(r.err).toMatch(/t\/\w\.test\.ts ran here in/);
  });

  test("C-831: a whole run with one failing file exits nonzero, names it, and still reports every file", () => {
    const f = fixture(1);
    f.addTests("a.test.ts", "b-fail.test.ts", "c.test.ts", "d.test.ts");
    f.commit();
    const report = join(f.dir, "report.xml");
    const r = f.run(["--parallel=1", "--reporter=junit", `--reporter-outfile=${report}`], { FAKE_TEST_SLEEP: "0.5" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("failed: t/b-fail.test.ts");
    expect(filesIn(readFileSync(report, "utf8"))).toEqual(["t/a.test.ts", "t/b-fail.test.ts", "t/c.test.ts", "t/d.test.ts"]);
  });

  test("C-831: one file runs on the remote host when a slot is free, uncommitted files included, and its report comes back", () => {
    const f = fixture(1);
    f.addTests("a.test.ts");
    f.commit();
    f.addTests("new.test.ts");
    const report = join(f.dir, "one.xml");
    const r = f.run(["t/new.test.ts", "--reporter=junit", `--reporter-outfile=${report}`]);
    expect(r.code).toBe(0);
    expect(f.ran()).toEqual(["t/new.test.ts remote"]);
    expect(r.err).toContain("t/new.test.ts ran on fakehost");
    expect(filesIn(readFileSync(report, "utf8"))).toEqual(["t/new.test.ts"]);
    // the dependencies are installed once per bun.lock, the tree once per content, and the slot is given back
    expect(f.run(["t/a.test.ts", "--reporter=junit", `--reporter-outfile=${report}`]).code).toBe(0);
    expect(readFileSync(f.installs, "utf8").trim().split("\n")).toHaveLength(1);
    const trees = join(f.home, ".cache", "canon-remote", "trees");
    const [tree] = readdirSync(trees);
    expect(readdirSync(trees)).toHaveLength(1);
    expect(readlinkSync(join(trees, tree!, "node_modules"))).toMatch(/^\.\.\/\.\.\/deps\/\w+\/node_modules$/);
    expect(existsSync(join(trees, tree!, ".git"))).toBe(true);
    expect(readdirSync(f.slotDir)).toEqual([]);
  });

  test("C-840: the remote tree is a git repository on the project's main, nothing untracked, its tree the one here; a second run does not make it again", () => {
    const f = fixture(1);
    f.addTests("a.test.ts", "b.test.ts");
    mkdirSync(join(f.repo, "canon"));
    writeFileSync(join(f.repo, "canon", "config.yaml"), "version: 1\nmain: trunk\n");
    writeFileSync(join(f.repo, ".gitignore"), "node_modules\n*.log\n");
    writeFileSync(join(f.repo, "kept.log"), "tracked though ignored\n");
    f.commit();
    spawnGit(["add", "-f", "kept.log"], { cwd: f.repo });
    writeFileSync(join(f.repo, "new.txt"), "not committed\n");
    writeFileSync(join(f.repo, "skip.log"), "ignored, not sent\n");
    const gitLog = join(f.dir, "git.log");
    expect(f.run(["t/a.test.ts"], { FAKE_GIT_LOG: gitLog }).code).toBe(0);
    expect(f.ran()).toEqual(["t/a.test.ts remote"]);
    expect(readFileSync(gitLog, "utf8")).toBe("inside=true\nbranch=trunk\nstatus=\n");
    const trees = join(f.home, ".cache", "canon-remote", "trees");
    const [tree] = readdirSync(trees);
    const there = (...args: string[]) => spawnGit([...args], { cwd: join(trees, tree!), stdout: "pipe", stderr: "pipe" }).stdout.toString().trim();
    // the commit's tree is the hash the tree is kept under: the files sent, the force-added ignored one included
    expect(there("rev-parse", "HEAD^{tree}")).toBe(tree!);
    expect(there("ls-files").split("\n")).toEqual(expect.arrayContaining(["kept.log", "new.txt", "t/a.test.ts"]));
    expect(there("ls-files")).not.toContain("skip.log");
    expect(there("log", "--format=%an <%ae> %ad %cn <%ce> %cd", "--date=iso-strict")).toMatch(/^canon <canon@localhost> 2000-01-01T00:00:00Z canon <canon@localhost> 2000-01-01T00:00:00Z$/);
    const head = there("rev-parse", "HEAD");
    writeFileSync(join(trees, tree!, ".git", "made-once"), "");
    expect(f.run(["t/b.test.ts"], { FAKE_GIT_LOG: gitLog }).code).toBe(0);
    expect(f.ran()).toEqual(["t/a.test.ts remote", "t/b.test.ts remote"]);
    expect(readFileSync(gitLog, "utf8")).toBe("inside=true\nbranch=trunk\nstatus=\n".repeat(2));
    expect(existsSync(join(trees, tree!, ".git", "made-once"))).toBe(true);
    expect(there("rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(join(f.dir, "ssh.log.commands"), "utf8").split("mkrepo \"$t.part\"").length - 1).toBe(1);
  });

  test("C-840: without main in canon/config.yaml the remote tree's branch is main", () => {
    const f = fixture(1);
    f.addTests("a.test.ts");
    f.commit();
    const gitLog = join(f.dir, "git.log");
    expect(f.run(["t/a.test.ts"], { FAKE_GIT_LOG: gitLog }).code).toBe(0);
    expect(readFileSync(gitLog, "utf8")).toBe("inside=true\nbranch=main\nstatus=\n");
  });

  test("C-831: one file runs here when every remote slot is held by a live process, and on the host when the holder is gone", () => {
    const f = fixture(1);
    f.addTests("a.test.ts");
    f.commit();
    mkdirSync(f.slotDir, { recursive: true });
    writeFileSync(join(f.slotDir, `${HOST}.0`), `${process.pid}\n`);
    const held = f.run(["t/a.test.ts"]);
    expect(held.code).toBe(0);
    expect(held.err).toContain("every remote slot is taken, running it here");
    expect(f.ran()).toEqual(["t/a.test.ts local"]);
    writeFileSync(join(f.slotDir, `${HOST}.0`), "999999999\n");
    expect(f.run(["t/a.test.ts"]).code).toBe(0);
    expect(f.ran()).toEqual(["t/a.test.ts local", "t/a.test.ts remote"]);
  });

  test("C-831: when ssh fails the file runs here instead, the reason is said, and the run passes", () => {
    const f = fixture(1);
    f.addTests("a.test.ts", "b.test.ts");
    f.commit();
    const report = join(f.dir, "r.xml");
    const one = f.run(["t/a.test.ts", "--reporter=junit", `--reporter-outfile=${report}`], { FAKE_SSH_FAIL: "1" });
    expect(one.code).toBe(0);
    expect(one.err).toContain("running it here instead: fakehost failed: ssh exited 255: ssh: connect to host: Connection refused");
    expect(filesIn(readFileSync(report, "utf8"))).toEqual(["t/a.test.ts"]);
    const all = f.run(["--reporter=junit", `--reporter-outfile=${report}`], { FAKE_SSH_FAIL: "1" });
    expect(all.code).toBe(0);
    expect(all.err).toContain("fakehost not used: ssh exited 255");
    expect(filesIn(readFileSync(report, "utf8"))).toEqual(["t/a.test.ts", "t/b.test.ts"]);
    expect(f.ran().every((l) => l.endsWith(" local"))).toBe(true);
  });

  test("C-831: without a remote host the arguments reach one bun test unchanged, as before", () => {
    const f = fixture(1);
    f.addTests("a.test.ts", "b.test.ts");
    f.commit();
    writeFileSync(f.loginFile, ":\n");
    for (const env of [{}, { CANON_SSHLOGINFILE: "", CANON_REMOTE_HOSTS: "" }]) {
      const r = f.run(["t/a.test.ts", "t/b.test.ts", "--parallel=4"], env);
      expect(r.code).toBe(0);
      expect(r.err).not.toContain("test.sh:");
    }
    // the fake bun logs only its first file argument: both runs were one bun test given every argument
    expect(f.ran()).toEqual(["t/a.test.ts local", "t/a.test.ts local"]);
    expect(existsSync(join(f.home, ".cache"))).toBe(false);
  });
});

describe("scripts/test.sh with remote hosts and a canon on PATH", () => {
  const cksum = (p: string) => Bun.spawnSync(["sh", "-c", 'cksum < "$1" | cut -d" " -f1', "sh", p]).stdout.toString().trim();
  /** A native-looking canon program (ELF magic, never run) with skills beside it, as a release publishes it. */
  const published = (dir: string) => {
    const pub = join(dir, "pub");
    mkdirSync(join(pub, "skills", "canon-x"), { recursive: true });
    writeFileSync(join(pub, "skills", "canon-x", "SKILL.md"), "a skill\n");
    writeFileSync(join(pub, "canon"), Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), randomBytes(64)]));
    chmodSync(join(pub, "canon"), 0o755);
    return pub;
  };

  test("C-837: a launcher's canon is first on the remote PATH with the same content and skills, and is sent once", () => {
    const f = fixture(1);
    f.addTests("a.test.ts", "b.test.ts");
    f.commit();
    const pub = published(f.dir);
    // a launcher like the installed one: the branch whose test holds runs, the other names a program that is not there
    const launch = join(f.dir, "launch");
    mkdirSync(launch);
    writeFileSync(join(launch, "canon"), `#!/bin/sh\nif [ -d /nonexistent-canon-dir ]; then\n  exec /nonexistent/bun /nonexistent/canon.js "$@"\nfi\nexec ${pub}/canon "$@"\n`);
    chmodSync(join(launch, "canon"), 0o755);
    const env = { PATH: `${f.bin}:${launch}:${PATH_WITHOUT_CANON}` };
    expect(f.run(["t/a.test.ts"], env).code).toBe(0);
    expect(f.run(["t/b.test.ts"], env).code).toBe(0);
    expect(f.ran()).toEqual(["t/a.test.ts remote", "t/b.test.ts remote"]);
    const seen = f.canonSeen();
    expect(seen).toHaveLength(2);
    for (const [where, path, sum] of seen) {
      expect(where).toBe("remote");
      expect(path).toMatch(new RegExp(`^${f.home}/\\.cache/canon-remote/canon/\\w+/canon$`));
      expect(sum).toBe(cksum(join(pub, "canon")));
      expect(readFileSync(join(path!, "..", "skills", "canon-x", "SKILL.md"), "utf8")).toBe("a skill\n");
    }
    expect(f.canonSent()).toBe(1);
    // a whole run here sees the canon PATH has here
    expect(f.run(["--parallel=1"], { ...env, FAKE_TEST_SLEEP: "0.5" }).code).toBe(0);
    const here = f.canonSeen().filter(([w]) => w === "local");
    expect(here.length).toBeGreaterThan(0);
    for (const [, path] of here) expect(path).toBe(join(launch, "canon"));
    expect(f.canonSent()).toBe(1);
  });

  test("C-837: a canon run as \`bun <file>.js\` goes as that file, run there by the host's bun", () => {
    const f = fixture(1);
    f.addTests("a.test.ts");
    f.commit();
    const js = join(f.dir, "dist", "canon.js");
    mkdirSync(join(f.dir, "dist"));
    writeFileSync(js, 'console.log("js canon ran");\n');
    const launch = join(f.dir, "launch");
    mkdirSync(launch);
    writeFileSync(join(launch, "canon"), `#!/bin/sh\nexec ${f.bin}/bun ${js} "$@"\n`);
    chmodSync(join(launch, "canon"), 0o755);
    const r = f.run(["t/a.test.ts"], { PATH: `${f.bin}:${launch}:${PATH_WITHOUT_CANON}`, FAKE_RUN_CANON: "1" });
    expect(r.code).toBe(0);
    const [[where, path, , said]] = f.canonSeen() as [string[]];
    expect(where).toBe("remote");
    expect(said).toBe("js_canon_ran");
    expect(readFileSync(join(path!, "..", "canon.js"), "utf8")).toBe(readFileSync(js, "utf8"));
  });

  test("C-837: with no canon on PATH here the remote run has none either", () => {
    const f = fixture(1);
    f.addTests("a.test.ts");
    f.commit();
    expect(f.run(["t/a.test.ts"]).code).toBe(0);
    expect(f.canonSeen()).toEqual([["remote", "none", "-", "-"]]);
    expect(f.canonSent()).toBe(0);
    expect(existsSync(join(f.home, ".cache", "canon-remote", "canon")) && readdirSync(join(f.home, ".cache", "canon-remote", "canon")).length > 0).toBe(false);
  });

  test("C-837: a native canon for another system than the host's runs every file here and says why", () => {
    const f = fixture(1);
    f.addTests("a.test.ts", "b.test.ts");
    f.commit();
    const pub = published(f.dir);
    const env = { PATH: `${f.bin}:${pub}:${PATH_WITHOUT_CANON}`, FAKE_REMOTE_UNAME: "Plan9 mips" };
    const one = f.run(["t/a.test.ts"], env);
    expect(one.code).toBe(0);
    expect(one.err).toContain("running it here instead: fakehost failed: it is Plan9 mips, and the canon on PATH here is an executable for");
    const all = f.run(["--parallel=1"], env);
    expect(all.code).toBe(0);
    expect(all.err).toContain("fakehost not used: it is Plan9 mips");
    expect(f.ran().every((l) => l.endsWith(" local"))).toBe(true);
    expect(f.canonSent()).toBe(0);
  });

  test("C-837: a canon whose program cannot be told runs every file here and says why", () => {
    const f = fixture(1);
    f.addTests("a.test.ts");
    f.commit();
    const launch = join(f.dir, "launch");
    mkdirSync(launch);
    writeFileSync(join(launch, "canon"), "#!/bin/sh\necho not a launcher\n");
    chmodSync(join(launch, "canon"), 0o755);
    const r = f.run(["t/a.test.ts"], { PATH: `${f.bin}:${launch}:${PATH_WITHOUT_CANON}` });
    expect(r.code).toBe(0);
    expect(r.err).toContain(`remote hosts not used: cannot tell which program the canon on PATH here (${join(launch, "canon")}) runs`);
    expect(f.ran()).toEqual(["t/a.test.ts local"]);
    expect(existsSync(join(f.home, ".cache"))).toBe(false);
  });
});

describe("mergeJunit", () => {
  test("C-831: sums the totals of every report and keeps every test suite", () => {
    const one = (file: string, failures: number) =>
      `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="bun test" tests="2" assertions="3" failures="${failures}" skipped="1" time="0.25">\n  <testsuite name="${file}" file="${file}">\n  </testsuite>\n</testsuites>\n`;
    const merged = mergeJunit([one("a.test.ts", 0), one("b.test.ts", 1), '<testsuites name="bun test" tests="0" />']);
    expect(merged).toContain('<testsuites name="bun test" tests="4" assertions="6" failures="1" skipped="2" time="0.500000">');
    expect(filesIn(merged)).toEqual(["a.test.ts", "b.test.ts"]);
    expect(() => mergeJunit(["not xml"])).toThrow("no <testsuites>");
  });
});

// #374: a run marks a copy in use by touching its .canon-ready without the host lock. A fake find stands for the run
// arriving between prune's check and its removal: it answers "not used for an hour" for the copy, then touches it.
test("#374: pruning keeps a copy a run started using between the check and the removal, and still removes the idle ones", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "canon-prune-")));
  const trees = join(dir, "trees");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const names = ["n1", "n2", "n3", "n4", "n5", "old-a", "old-b"];
  names.forEach((n, i) => {
    mkdirSync(join(trees, n), { recursive: true });
    writeFileSync(join(trees, n, "f"), n);
    const ready = join(trees, n, ".canon-ready");
    writeFileSync(ready, "");
    // the five newest were used minutes ago, the last two two hours ago
    const age = n.startsWith("old") ? 2 * 3600 + i : 60 + i;
    const t = new Date(Date.now() - age * 1000);
    Bun.spawnSync(["touch", "-t", `${t.getFullYear()}${String(t.getMonth() + 1).padStart(2, "0")}${String(t.getDate()).padStart(2, "0")}${String(t.getHours()).padStart(2, "0")}${String(t.getMinutes()).padStart(2, "0")}.${String(t.getSeconds()).padStart(2, "0")}`, ready]);
  });
  const realFind = Bun.spawnSync(["sh", "-c", "command -v find"]).stdout.toString().trim();
  writeFileSync(join(bin, "find"), `#!/bin/sh\nif [ "$1" = "old-a/.canon-ready" ] && [ ! -e "${dir}/raced" ]; then : > "${dir}/raced"; touch old-a/.canon-ready; exit 0; fi\nexec ${realFind} "$@"\n`);
  chmodSync(join(bin, "find"), 0o755);
  const p = Bun.spawnSync(["sh", "-c", `${PRUNE}\nprune "$1"`, "prune", trees], { env: { ...process.env, PATH: `${bin}:${process.env["PATH"]}` }, stdout: "pipe", stderr: "pipe" });
  expect(p.stderr.toString()).toBe("");
  expect(p.exitCode).toBe(0);
  expect(existsSync(join(dir, "raced"))).toBe(true);
  expect(readdirSync(trees).sort()).toEqual(["n1", "n2", "n3", "n4", "n5", "old-a"]);
  expect(readFileSync(join(trees, "old-a", "f"), "utf8")).toBe("old-a");
});
