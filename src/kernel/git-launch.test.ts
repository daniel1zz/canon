import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cachedGitLaunch, FS_PROBE, resolveGitLaunch, spawnGit, type GitProbe } from "./git-launch.ts";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const scratch = (): string => { const d = realpathSync(mkdtempSync(join(tmpdir(), "canon-gitlaunch-"))); dirs.push(d); return d; };

const pathGit = Bun.which("git");
const onShim = process.platform === "darwin" && pathGit !== null && realpathSync(pathGit) === "/usr/bin/git";

test.skipIf(!onShim)("C-846: with the macOS xcrun shim on PATH, git is started as the git xcrun picks, with its helpers reachable", () => {
  const xcrun = Bun.spawnSync(["xcrun", "-f", "git"], { stdout: "pipe", stderr: "pipe" });
  expect(xcrun.exitCode).toBe(0);
  const l = resolveGitLaunch(process.env);
  expect(l.bin).toBe(realpathSync(xcrun.stdout.toString().trim()));
  const shimExecPath = Bun.spawnSync(["/usr/bin/git", "--exec-path"], { stdout: "pipe" }).stdout.toString().trim();
  expect(l.execPath).toBe(realpathSync(shimExecPath));

  const d = scratch();
  const bare = join(d, "bare.git");
  const work = join(d, "work");
  for (const [cwd, args] of [[d, ["init", "-q", "--bare", bare]], [d, ["init", "-q", "-b", "main", work]], [work, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"]], [work, ["push", "-q", bare, "main"]]] as const) {
    const r = spawnGit(args, { cwd, stdout: "pipe", stderr: "pipe" });
    expect([r.exitCode, r.stderr.toString()]).toEqual([0, ""]);
  }
  // fetch runs git-upload-pack from the exec path; ls-remote over https needs git-remote-https, found only there
  const fetched = spawnGit(["fetch", "-q", `file://${bare}`, "main"], { cwd: work, stdout: "pipe", stderr: "pipe" });
  expect([fetched.exitCode, fetched.stderr.toString()]).toEqual([0, ""]);
  const https = spawnGit(["ls-remote", "https://127.0.0.1:1/none"], { cwd: work, stdout: "pipe", stderr: "pipe" });
  expect(https.stderr.toString()).not.toContain("is not a git command");
  expect(https.stderr.toString()).toContain("127.0.0.1");
});

test("C-846: a git on PATH that is not the shim is started by name as before, and no GIT_EXEC_PATH is added", () => {
  const d = scratch();
  const bin = join(d, "bin");
  mkdirSync(bin);
  const out = join(d, "seen");
  writeFileSync(join(bin, "git"), `#!/bin/sh\necho "exec_path=\${GIT_EXEC_PATH-unset} args=$*" > ${out}\n`);
  chmodSync(join(bin, "git"), 0o755);
  const env: Record<string, string | undefined> = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  delete env.GIT_EXEC_PATH;
  expect(resolveGitLaunch(env)).toEqual({ bin: "git" });
  const r = spawnGit(["status", "--short"], { cwd: d, env, stdout: "pipe", stderr: "pipe" });
  expect(r.exitCode).toBe(0);
  expect(readFileSync(out, "utf8")).toBe("exec_path=unset args=status --short\n");
});

/** A macOS whose PATH git is the shim and whose developer directory is `dev`, as plain data. */
function mac(dev: string, files: readonly string[]): GitProbe {
  const all = new Set(files);
  return {
    platform: "darwin",
    which: () => "/usr/bin/git",
    realpath: (p) => (p === "/var/db/xcode_select_link" ? dev : all.has(p) || p === "/usr/bin/git" ? p : undefined),
    isFile: (p) => all.has(p) && p.endsWith("/git"),
    isDir: (p) => all.has(p) && p.endsWith("/git-core"),
  };
}
const CLT = "/Library/Developer/CommandLineTools";
const CLT_FILES = [`${CLT}/usr/bin/git`, `${CLT}/usr/libexec/git-core`];
const XCODE = "/Applications/Xcode.app/Contents/Developer";
const XCODE_FILES = [`${XCODE}/usr/bin/git`, `${XCODE}/usr/libexec/git-core`];

test("C-846: the developer directory comes from DEVELOPER_DIR before xcode-select's link, an Xcode.app bundle included, and anything missing falls back to plain git", () => {
  const PATH = "/usr/bin:/bin";
  expect(resolveGitLaunch({ PATH }, mac(CLT, CLT_FILES))).toEqual({ bin: `${CLT}/usr/bin/git`, execPath: `${CLT}/usr/libexec/git-core` });
  expect(resolveGitLaunch({ PATH, DEVELOPER_DIR: XCODE }, mac(CLT, [...CLT_FILES, ...XCODE_FILES]))).toEqual({ bin: `${XCODE}/usr/bin/git`, execPath: `${XCODE}/usr/libexec/git-core` });
  expect(resolveGitLaunch({ PATH, DEVELOPER_DIR: "/Applications/Xcode.app" }, mac(CLT, XCODE_FILES))).toEqual({ bin: `${XCODE}/usr/bin/git`, execPath: `${XCODE}/usr/libexec/git-core` });
  expect(resolveGitLaunch({ PATH }, mac(CLT, [`${CLT}/usr/bin/git`]))).toEqual({ bin: "git" }); // no helpers directory
  expect(resolveGitLaunch({ PATH }, mac("/nowhere", CLT_FILES))).toEqual({ bin: "git" });
  expect(resolveGitLaunch({ PATH: "/usr/bin:relative" }, mac(CLT, CLT_FILES))).toEqual({ bin: "git" });
  expect(resolveGitLaunch({ PATH: "/usr/bin::/bin" }, mac(CLT, CLT_FILES))).toEqual({ bin: "git" });
  expect(resolveGitLaunch({}, mac(CLT, CLT_FILES))).toEqual({ bin: "git" });
  expect(resolveGitLaunch({ PATH }, { ...mac(CLT, CLT_FILES), platform: "linux" })).toEqual({ bin: "git" });
  expect(resolveGitLaunch({ PATH }, { ...mac(CLT, CLT_FILES), which: () => null })).toEqual({ bin: "git" });
});

test("C-846: a GIT_EXEC_PATH the environment already sets is kept as it is", () => {
  const d = scratch();
  const env = { ...process.env, GIT_EXEC_PATH: join(d, "mine") };
  const r = spawnGit(["--exec-path"], { cwd: d, env, stdout: "pipe", stderr: "pipe" });
  expect([r.exitCode, r.stdout.toString().trim()]).toEqual([0, join(d, "mine")]);
});

test("C-846: the second git of a process with the same environment resolves nothing again; a new PATH resolves once more", () => {
  let resolved = 0;
  const launch = cachedGitLaunch((env) => { resolved++; return resolveGitLaunch(env, FS_PROBE); });
  const env = { PATH: process.env.PATH };
  const first = launch(env);
  expect(launch({ ...env })).toBe(first);
  expect(resolved).toBe(1);
  launch({ PATH: `/nonexistent-canon-dir:${process.env.PATH}` });
  expect(resolved).toBe(2);
});

test("BR-2712: a git canon starts takes no optional index lock; a value the caller set is kept", () => {
  const env = (extra: Record<string, string> = {}) => {
    const base: Record<string, string | undefined> = { ...process.env, ...extra };
    delete base["GIT_OPTIONAL_LOCKS"];
    if (extra["GIT_OPTIONAL_LOCKS"] !== undefined) base["GIT_OPTIONAL_LOCKS"] = extra["GIT_OPTIONAL_LOCKS"];
    return base as Record<string, string>;
  };
  const read = (e: Record<string, string>) => spawnGit(["-c", "alias.lockenv=!printenv GIT_OPTIONAL_LOCKS", "lockenv"], { env: e, stdout: "pipe", stderr: "pipe" }).stdout.toString().trim();
  expect(read(env())).toBe("0");
  expect(read(env({ GIT_OPTIONAL_LOCKS: "1" }))).toBe("1");
});
