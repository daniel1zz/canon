import { dlopen, FFIType, ptr, read } from "bun:ffi";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { err, ok, type Result } from "./result.ts";

/** Clones the file, directory or symlink `from` to the new path `to`; a failure says why in words (C-850). */
export type Cloner = (from: string, to: string) => Result<void>;

/** clonefile(2) flag: a symlink is cloned as the link itself, never what it points to. */
const CLONE_NOFOLLOW = 0x0001;

/** The errno values clonefile(2) answers with that a reader should see in words. */
const ERRNO: Readonly<Record<number, string>> = {
  1: "EPERM: not permitted",
  2: "ENOENT: the source is gone",
  13: "EACCES: permission denied",
  17: "EEXIST: the target already exists",
  18: "EXDEV: the source and the target are on different volumes",
  28: "ENOSPC: no space left on the volume",
  45: "ENOTSUP: the file system does not support clonefile (not APFS)",
  63: "ENAMETOOLONG: the path is too long",
};

type Lib = { clonefile: (from: Uint8Array, to: Uint8Array, flags: number) => number; errno: () => number };
let lib: Lib | undefined;

/** libSystem's clonefile and errno, opened on first use; macOS only. */
function loadLib(): Lib {
  if (lib !== undefined) return lib;
  const sys = dlopen("/usr/lib/libSystem.B.dylib", {
    clonefile: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    __error: { args: [], returns: FFIType.ptr },
  });
  lib = {
    clonefile: (from, to, flags) => sys.symbols.clonefile(ptr(from), ptr(to), flags),
    errno: () => {
      const p = sys.symbols.__error();
      return p === null ? 0 : read.i32(p, 0);
    },
  };
  return lib;
}

const cstr = (s: string): Uint8Array => new TextEncoder().encode(`${s}\0`);

/**
 * clonefile(2) through bun:ffi: copy-on-write, so the clone shares the source's blocks and keeps its mtime; a directory
 * is cloned whole by the kernel. macOS only; elsewhere every call fails, saying so.
 */
export const cloneFile: Cloner = (from, to) => {
  if (process.platform !== "darwin") return err("io", `clonefile is only available on macOS (this is ${process.platform})`);
  const sys = loadLib();
  if (sys.clonefile(cstr(from), cstr(to), CLONE_NOFOLLOW) === 0) return ok(undefined);
  const n = sys.errno();
  return err("io", `clonefile ${from}: ${ERRNO[n] ?? `errno ${n}`}`);
};

/** Which entries of a tree cloneTree leaves out, and which directories it opens to clone their entries one by one. */
export interface ClonePlan {
  /** True for a repository-relative path (a directory when `dir`) that is not cloned at all. */
  readonly skip: (rel: string, dir: boolean) => boolean;
  /** True for a directory holding something skipped further down: it is made, and its entries are cloned one by one. */
  readonly open: (rel: string) => boolean;
}

/**
 * Clones every entry of `src` into the existing directory `dst` with `clone`, one call per entry, so the kernel copies a
 * whole directory in one step (C-850). An entry the plan skips is left out; a directory it opens is made and walked.
 */
export function cloneTree(src: string, dst: string, plan: ClonePlan, clone: Cloner, rel = ""): Result<void> {
  let entries;
  try {
    entries = readdirSync(join(src, rel), { withFileTypes: true });
  } catch (e) {
    return err("io", `cannot read ${join(src, rel)}: ${(e as Error).message}`);
  }
  for (const entry of entries) {
    const path = rel === "" ? entry.name : `${rel}/${entry.name}`;
    if (plan.skip(path, entry.isDirectory())) continue;
    if (entry.isDirectory() && plan.open(path)) {
      try {
        mkdirSync(join(dst, path));
      } catch (e) {
        return err("io", `cannot make ${join(dst, path)}: ${(e as Error).message}`);
      }
      const inner = cloneTree(src, dst, plan, clone, path);
      if (!inner.ok) return inner;
      continue;
    }
    const r = clone(join(src, path), join(dst, path));
    if (!r.ok) return r;
  }
  return ok(undefined);
}

/**
 * A plan from repository-relative globs (Bun.Glob, matched against the whole path): a path one of them matches is skipped,
 * a directory one of them could match something under is opened. `fixed` paths are skipped as they are.
 */
export function globPlan(globs: readonly string[], fixed: readonly string[] = []): ClonePlan {
  const whole = globs.map((g) => new Bun.Glob(g));
  const parts = globs.map((g) => g.split("/"));
  const fixedSet = new Set(fixed);
  // reason: every directory above a fixed path is opened; a set keeps that one lookup however many paths are skipped
  const above = new Set(fixed.flatMap((f) => f.split("/").slice(0, -1).map((_, i, segs) => segs.slice(0, i + 1).join("/"))));
  return {
    skip: (rel) => fixedSet.has(rel) || whole.some((g) => g.match(rel)),
    open: (rel) => {
      if (above.has(rel)) return true;
      const segs = rel.split("/");
      return parts.some((p) => {
        for (let i = 0; i < segs.length; i++) {
          if (i >= p.length) return false;
          if (p[i] === "**") return true;
          if (!new Bun.Glob(p[i]!).match(segs[i]!)) return false;
        }
        return p.length > segs.length;
      });
    },
  };
}
