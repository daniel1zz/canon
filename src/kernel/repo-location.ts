import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

/**
 * Where a repository is, read from its `.git` entry without starting git (C-845). Every answer is the exact text
 * `git rev-parse` prints for the same question from the same directory; whenever the files alone do not settle that
 * answer the result is undefined and the caller asks git, so a guess never replaces git's own answer.
 */
export type RepoQuestion = "git-dir" | "git-common-dir" | "absolute-git-common-dir" | "show-toplevel";

/** The `git rev-parse` arguments each question stands for. */
export const REV_PARSE_ARGS: Readonly<Record<RepoQuestion, readonly string[]>> = {
  "git-dir": ["--git-dir"],
  "git-common-dir": ["--git-common-dir"],
  "absolute-git-common-dir": ["--path-format=absolute", "--git-common-dir"],
  "show-toplevel": ["--show-toplevel"],
};

/**
 * Environment variables that change where git looks or what it accepts. With any of them set the answer is git's:
 * reading the files would have to reimplement their effect.
 */
const LOCATING_ENV = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
  "GIT_OBJECT_DIRECTORY",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
] as const;

interface Location {
  /** The work tree root, a real path. */
  readonly top: string;
  /** True when `<top>/.git` is the git directory itself, false when it is a `gitdir:` file. */
  readonly dotGitDir: boolean;
  /** The `gitdir:` file's text, so a cached location can see the file was rewritten. */
  readonly dotGitText: string | undefined;
  /** The git directory, a real path. */
  readonly gitDir: string;
  /** The common git directory, a real path. */
  readonly commonDir: string;
}

interface Located {
  readonly loc: Location;
  /** How many directories below `top` the asking directory is (git's prefix depth). */
  readonly depth: number;
}

// reason: only found repositories are kept; a directory that is not in one yet may become one in this process (`git init`)
const cache = new Map<string, Located>();

/** The answer `git rev-parse <REV_PARSE_ARGS[q]>` prints when run in `cwd`, or undefined when only git can say. */
export function locateFromFiles(cwd: string, q: RepoQuestion): string | undefined {
  if (LOCATING_ENV.some((k) => process.env[k] !== undefined)) return undefined;
  const found = located(cwd);
  if (found === undefined) return undefined;
  const { loc, depth } = found;
  switch (q) {
    case "show-toplevel":
      return loc.top;
    case "absolute-git-common-dir":
      return loc.commonDir;
    case "git-dir":
      // reason: git prints `.git` at the root of a checkout whose `.git` is a directory, else the absolute git directory
      return loc.dotGitDir && depth === 0 ? ".git" : loc.gitDir;
    case "git-common-dir":
      // reason: a common dir found as `.git` is printed relative to the asking directory, one from a gitdir file absolute
      return loc.dotGitDir ? (depth === 0 ? ".git" : `${"../".repeat(depth)}.git`) : loc.commonDir;
  }
}

function located(cwd: string): Located | undefined {
  const key = resolve(cwd);
  const known = cache.get(key);
  if (known !== undefined && stillThere(known.loc)) return known;
  cache.delete(key);
  const fresh = discover(cwd);
  if (fresh !== undefined) cache.set(key, fresh);
  return fresh;
}

/** A cached location whose `.git` entry is unchanged: same kind, same `gitdir:` text, a git directory that still has HEAD. */
function stillThere(loc: Location): boolean {
  try {
    const st = lstatSync(join(loc.top, ".git"));
    if (loc.dotGitDir) return st.isDirectory() && statSync(join(loc.gitDir, "HEAD")).isFile();
    return st.isFile() && readFileSync(join(loc.top, ".git"), "utf8") === loc.dotGitText && statSync(join(loc.gitDir, "HEAD")).isFile();
  } catch {
    return false;
  }
}

function discover(cwd: string): Located | undefined {
  try {
    return walk(cwd);
  } catch {
    // reason: any file that cannot be read the way git would read it leaves the answer to git
    return undefined;
  }
}

function walk(cwd: string): Located | undefined {
  let start: string;
  try {
    // reason: git works from getcwd(), the physical directory, so a symlinked entry directory is resolved first
    start = realpathSync(cwd);
  } catch {
    return undefined;
  }
  let startDev: number;
  try {
    startDev = statSync(start).dev;
  } catch {
    return undefined;
  }
  const uid = process.getuid?.();
  let dir = start;
  let depth = 0;
  for (;;) {
    const dotGit = join(dir, ".git");
    let st;
    try {
      st = lstatSync(dotGit);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
      st = undefined;
    }
    if (st !== undefined) {
      // reason: git stops discovery at a filesystem boundary unless told otherwise; that case is left to git
      if (statSync(dir).dev !== startDev) return undefined;
      // reason: git refuses a repository another user owns unless safe.directory allows it; that check is git's
      if (uid !== undefined && statSync(dir).uid !== uid) return undefined;
      const loc = st.isDirectory() ? fromDirectory(dir, dotGit) : st.isFile() ? fromFile(dir, dotGit) : undefined;
      if (loc === undefined) return undefined;
      if (uid !== undefined && statSync(loc.gitDir).uid !== uid) return undefined;
      return { loc, depth };
    }
    // reason: a directory with a HEAD may be a git directory itself (a bare repository, or inside `.git`): git's case
    try {
      lstatSync(join(dir, "HEAD"));
      return undefined;
    } catch {
      // reason: no HEAD here, so this level is plain work tree; keep walking up
    }
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
    depth++;
  }
}

function fromDirectory(top: string, dotGit: string): Location | undefined {
  // reason: a `.git` directory with a commondir file is not a layout git makes for a checkout; git decides
  if (exists(join(dotGit, "commondir"))) return undefined;
  if (!isRepository(dotGit, dotGit)) return undefined;
  return { top, dotGitDir: true, dotGitText: undefined, gitDir: dotGit, commonDir: dotGit };
}

function fromFile(top: string, dotGit: string): Location | undefined {
  let text: string;
  try {
    text = readFileSync(dotGit, "utf8");
  } catch {
    return undefined;
  }
  const m = /^gitdir: (.+?)[\r\n]*$/.exec(text);
  if (!m) return undefined;
  const named = m[1]!;
  const gitDir = real(isAbsolute(named) ? named : join(top, named));
  if (gitDir === undefined) return undefined;
  let commonDir = gitDir;
  const commonFile = join(gitDir, "commondir");
  if (exists(commonFile)) {
    let common: string;
    try {
      common = readFileSync(commonFile, "utf8").replace(/[\r\n]+$/, "");
    } catch {
      return undefined;
    }
    if (common === "") return undefined;
    const resolved = real(isAbsolute(common) ? common : join(gitDir, common));
    if (resolved === undefined) return undefined;
    commonDir = resolved;
  }
  if (!isRepository(gitDir, commonDir)) return undefined;
  return { top, dotGitDir: false, dotGitText: text, gitDir, commonDir };
}

/**
 * What git checks before it accepts a git directory (HEAD, objects, refs), plus config that moves the work tree or
 * makes the repository bare: with `core.worktree`, `core.bare = true` or an include, the answer is left to git.
 */
function isRepository(gitDir: string, commonDir: string): boolean {
  if (!isFile(join(gitDir, "HEAD")) || !isDir(join(commonDir, "objects")) || !isDir(join(commonDir, "refs"))) return false;
  for (const config of [join(commonDir, "config"), join(gitDir, "config.worktree"), join(commonDir, "config.worktree")]) {
    let text: string;
    try {
      text = readFileSync(config, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      return false;
    }
    if (/^\s*worktree\s*=/im.test(text) || /^\s*bare\s*=\s*(true|yes|on|1)\s*$/im.test(text) || /^\s*\[\s*include/im.test(text)) return false;
  }
  return true;
}

function real(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
