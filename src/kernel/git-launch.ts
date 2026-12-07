import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { SpawnOptions, SyncSubprocess } from "bun";

/**
 * How canon starts git (C-846): the executable to run and, when canon skips a wrapper, the exec path git's helpers live
 * in. On macOS the git on PATH is usually /usr/bin/git, an xcrun shim that looks up the developer directory and execs
 * the real git, so every call costs two processes; canon runs the real git directly instead. Everywhere else `bin` is
 * plain "git", found on PATH by the spawn exactly as before, and no variable is added.
 */
export type GitLaunch = { readonly bin: string; readonly execPath?: string };

type Env = Readonly<Record<string, string | undefined>>;

const PLAIN: GitLaunch = { bin: "git" };
const XCRUN_SHIM = "/usr/bin/git";
const XCODE_SELECT_LINK = "/var/db/xcode_select_link";

/** The file-system reads resolution makes; tests swap them to play another machine. */
export type GitProbe = {
  readonly platform: NodeJS.Platform;
  /** The executable `git` resolves to on `path`, or null. */
  which(path: string): string | null;
  /** The target of a path with every link followed, or undefined when it cannot be read. */
  realpath(p: string): string | undefined;
  isFile(p: string): boolean;
  isDir(p: string): boolean;
};

const kind = (p: string): "file" | "dir" | undefined => {
  try {
    const s = statSync(p);
    return s.isFile() ? "file" : s.isDirectory() ? "dir" : undefined;
  } catch {
    return undefined;
  }
};

export const FS_PROBE: GitProbe = {
  platform: process.platform,
  which: (path) => Bun.which("git", { PATH: path }),
  realpath: (p) => {
    try {
      return realpathSync(p);
    } catch {
      return undefined;
    }
  },
  isFile: (p) => kind(p) === "file",
  isDir: (p) => kind(p) === "dir",
};

/**
 * Resolves how to start git for a spawn whose environment is `env`, starting no process: the shim's choice is read the
 * way xcrun reads it, DEVELOPER_DIR when set, else the link `xcode-select -s` maintains. Anything unexpected (not macOS,
 * a git on PATH that is not the shim, a PATH with a relative entry, no developer directory, no git in it) gives plain
 * "git", so the spawn behaves exactly as before.
 */
export function resolveGitLaunch(env: Env, probe: GitProbe = FS_PROBE): GitLaunch {
  if (probe.platform !== "darwin") return PLAIN;
  const path = env.PATH;
  // reason: a relative or empty PATH entry resolves against the spawn's cwd, which one answer per PATH cannot follow
  if (path === undefined || path === "" || path.split(":").some((d) => !isAbsolute(d))) return PLAIN;
  const found = probe.which(path);
  if (found === null || probe.realpath(found) !== XCRUN_SHIM) return PLAIN;
  const developer = env.DEVELOPER_DIR !== undefined && env.DEVELOPER_DIR !== "" ? env.DEVELOPER_DIR : probe.realpath(XCODE_SELECT_LINK);
  if (developer === undefined || !isAbsolute(developer)) return PLAIN;
  // xcrun also takes an Xcode.app bundle as DEVELOPER_DIR and looks inside Contents/Developer
  for (const dir of [developer, join(developer, "Contents", "Developer")]) {
    const bin = join(dir, "usr", "bin", "git");
    const execPath = join(dir, "usr", "libexec", "git-core");
    if (!probe.isFile(bin) || !probe.isDir(execPath)) continue;
    const real = probe.realpath(bin);
    // reason: the real git computes its exec path from where it is started, so a link to it would look in the wrong place
    if (real !== undefined && real !== XCRUN_SHIM) return { bin: real, execPath: probe.realpath(execPath) ?? execPath };
  }
  return PLAIN;
}

/** A launcher that resolves once per distinct PATH, DEVELOPER_DIR and GIT_EXEC_PATH and answers from memory after that. */
export function cachedGitLaunch(resolve: (env: Env) => GitLaunch): (env: Env) => GitLaunch {
  const seen = new Map<string, GitLaunch>();
  return (env) => {
    const key = `${env.PATH ?? ""}\0${env.DEVELOPER_DIR ?? ""}\0${env.GIT_EXEC_PATH ?? ""}`;
    let l = seen.get(key);
    if (l === undefined) {
      l = resolve(env);
      seen.set(key, l);
    }
    return l;
  };
}

/** How this process starts git for an environment: resolved the first time, then remembered (C-846). */
export const gitLaunch = cachedGitLaunch((env) => resolveGitLaunch(env));

/**
 * `Bun.spawnSync(["git", ...args], options)` through the launcher: the real git when PATH holds the macOS shim, with
 * GIT_EXEC_PATH set to its helpers unless the environment already sets it; otherwise the very same spawn as before.
 */
export function spawnGit<
  const In extends SpawnOptions.Writable = "ignore",
  const Out extends SpawnOptions.Readable = "pipe",
  const Err extends SpawnOptions.Readable = "pipe",
>(args: readonly string[], options?: SpawnOptions.SpawnSyncOptions<In, Out, Err>): SyncSubprocess<Out, Err> {
  const given: Env = options?.env ?? process.env;
  // reason: a read like git status must not take a worktree's index.lock to refresh its stat data, or a landing rebasing
  // there at that moment fails with "index.lock: File exists" (BR-2712); a value the caller set is kept
  const base: Env = given.GIT_OPTIONAL_LOCKS !== undefined ? given : { ...given, GIT_OPTIONAL_LOCKS: "0" };
  const l = gitLaunch(base);
  const opts = { ...options, env: l.execPath === undefined || base.GIT_EXEC_PATH !== undefined ? base : { ...base, GIT_EXEC_PATH: l.execPath } };
  return Bun.spawnSync([l.bin, ...args], opts);
}
