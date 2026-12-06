import { describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeJunit } from "./remote-test.ts";

// C-831, D-187: with remote hosts from canon (BR-2689) scripts/test.sh hands test files to them. A fake ssh runs the
// remote command here, in a directory standing in for the remote home; a fake bun records where each test file ran.

const HOST = "fakehost";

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
if [ -n "\${FAKE_SSH_FAIL:-}" ]; then echo "ssh: connect to host: Connection refused" >&2; exit 255; fi
cd "$FAKE_REMOTE_HOME" && HOME="$FAKE_REMOTE_HOME" exec sh -c "$*"
`,
  );
  for (const f of ["bun", "ssh"]) chmodSync(join(bin, f), 0o755);
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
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
        PATH: `${bin}:${process.env["PATH"]}`,
        CANON_SSHLOGINFILE: loginFile,
        CANON_REMOTE_HOSTS: HOST,
        CANON_TEST_TMP_ROOT: root,
        FAKE_REMOTE_HOME: home,
        RAN_LOG: log,
        INSTALL_LOG: installs,
        SSH_LOG: join(dir, "ssh.log"),
        ...env,
      },
    });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  const ran = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  const slotDir = join(repo, ".git", "canon", "remote", "slots");
  return { dir, repo, home, loginFile, slotDir, installs, addTests, commit, run, ran };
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
    expect(existsSync(join(trees, tree!, ".git"))).toBe(false);
    expect(readdirSync(f.slotDir)).toEqual([]);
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
