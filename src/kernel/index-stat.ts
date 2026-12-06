import { lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { err, ok, type Result } from "./result.ts";

/**
 * Re-stamping a copied git index (C-850). A worktree cloned from the template has the template's files with the same
 * mtime and size but a new inode and ctime, so git's default stat check would hash every file once. When the template was
 * clean against its index, a clone's file whose mtime (to the nanosecond) and size still match its entry has that entry's
 * content; its entry gets the clone's ctime, device, inode, uid and gid, and git's default check holds from then on. Only
 * these fixed-size fields change, in place, so offsets and extensions stay valid. An index this code does not know how to
 * read is refused, never guessed at: the caller falls back to a full checkout.
 */

/** What restampIndex did: entries given the clone's stat, and entries left for git to check (mtime or size differ, file gone). */
export interface Restamped {
  readonly restamped: number;
  readonly left: number;
}

const SHA1_LEN = 20;
const ENTRY_FIXED = 62; // 10 stat words, a SHA-1, 16-bit flags
const EXTENDED = 0x4000;
const SKIP_WORKTREE = 0x4000; // in the extended flags (index v3+)
const INTENT_TO_ADD = 0x2000; // in the extended flags (index v3+)
const NS = 1_000_000_000n;
const LOW32 = 0xffffffffn;

/** Optional extensions kept as they are: the cache tree, resolve-undo, the untracked cache (git revalidates it), offset tables. */
const KEPT_EXTENSIONS = new Set(["TREE", "REUC", "UNTR", "EOIE", "IEOT"]);

/**
 * Re-stamps the index file `index` of the worktree whose root is `root` (see the module note). Supported: index versions 2,
 * 3 and 4 of a SHA-1 repository, with or without a trailing checksum (`index.skipHash`). Refused: any other version, a
 * split index or sparse index (required extensions), fsmonitor data or another extension not listed above, a gitlink
 * (submodule), a skip-worktree or intent-to-add entry, a checksum that does not match, or a file that ends early.
 */
export function restampIndex(root: string, index: string): Result<Restamped> {
  let buf: Buffer;
  try {
    buf = readFileSync(index);
  } catch (e) {
    return err("io", `cannot read the index ${index}: ${(e as Error).message}`);
  }
  const refuse = (why: string): Result<Restamped> => err("invalid", `the index ${index} ${why}`);
  if (buf.length < 12 + SHA1_LEN || buf.toString("latin1", 0, 4) !== "DIRC") return refuse("is not a git index");
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const version = dv.getUint32(4);
  if (version < 2 || version > 4) return refuse(`has version ${version}; only 2, 3 and 4 are supported`);
  const count = dv.getUint32(8);
  const end = buf.length - SHA1_LEN;
  const trailer = buf.subarray(end);
  const skipHash = trailer.every((b) => b === 0);
  if (!skipHash) {
    const sum = new Bun.CryptoHasher("sha1").update(buf.subarray(0, end)).digest();
    if (!sum.equals(trailer)) return refuse("has a checksum that does not match its content (a SHA-256 repository, or a damaged or half-written file)");
  }
  let off = 12;
  let prev = "";
  let restamped = 0;
  let left = 0;
  for (let i = 0; i < count; i++) {
    const start = off;
    if (start + ENTRY_FIXED > end) return refuse(`ends inside entry ${i + 1} of ${count}`);
    const flags = dv.getUint16(start + 60);
    let p = start + ENTRY_FIXED;
    if (flags & EXTENDED) {
      if (version < 3) return refuse(`has an extended entry in version ${version}`);
      const ext = dv.getUint16(p);
      if (ext & SKIP_WORKTREE) return refuse("has skip-worktree entries (a sparse checkout)");
      if (ext & INTENT_TO_ADD) return refuse("has intent-to-add entries");
      p += 2;
    }
    let name: string;
    if (version === 4) {
      // reason: index v4 prefix-compresses paths: an offset varint of how much of the previous path to drop, then the rest
      let b = buf[p++]!;
      let drop = b & 0x7f;
      while (b & 0x80) {
        if (p >= end) return refuse(`ends inside entry ${i + 1} of ${count}`);
        b = buf[p++]!;
        drop = ((drop + 1) << 7) | (b & 0x7f);
      }
      const nul = buf.indexOf(0, p);
      if (nul < 0 || nul >= end || drop > prev.length) return refuse(`has a damaged path in entry ${i + 1}`);
      name = prev.slice(0, prev.length - drop) + buf.toString("utf8", p, nul);
      off = nul + 1;
    } else {
      const nul = buf.indexOf(0, p);
      if (nul < 0 || nul >= end) return refuse(`ends inside entry ${i + 1} of ${count}`);
      name = buf.toString("utf8", p, nul);
      // reason: v2/v3 pad each entry with 1 to 8 NULs to a multiple of 8 bytes
      off = start + ((nul - start + 8) & ~7);
    }
    prev = name;
    const mode = dv.getUint32(start + 24);
    const type = mode & 0o170000;
    if (type === 0o160000) return refuse(`has a submodule (${name})`);
    let st;
    try {
      st = lstatSync(join(root, name), { bigint: true });
    } catch {
      left++;
      continue;
    }
    const sameType = (type === 0o120000 && st.isSymbolicLink()) || (type === 0o100000 && st.isFile());
    const mtimeSame = BigInt(dv.getUint32(start + 8)) === ((st.mtimeNs / NS) & LOW32) && BigInt(dv.getUint32(start + 12)) === st.mtimeNs % NS;
    if (!sameType || !mtimeSame || BigInt(dv.getUint32(start + 36)) !== (st.size & LOW32)) {
      left++;
      continue;
    }
    // reason: git keeps the low 32 bits of each stat field; what it compares later is exactly these (C-850)
    dv.setUint32(start + 0, Number((st.ctimeNs / NS) & LOW32));
    dv.setUint32(start + 4, Number(st.ctimeNs % NS));
    dv.setUint32(start + 16, Number(st.dev & LOW32));
    dv.setUint32(start + 20, Number(st.ino & LOW32));
    dv.setUint32(start + 28, Number(st.uid & LOW32));
    dv.setUint32(start + 32, Number(st.gid & LOW32));
    restamped++;
  }
  for (let p = off; p < end; ) {
    if (p + 8 > end) return refuse("ends inside an extension header");
    const sig = buf.toString("latin1", p, p + 4);
    const size = dv.getUint32(p + 4);
    if (!KEPT_EXTENSIONS.has(sig)) {
      const what = sig === "link" ? "is a split index" : sig === "sdir" ? "is a sparse index" : sig === "FSMN" ? "has fsmonitor data" : `has the extension ${JSON.stringify(sig)}`;
      return refuse(`${what}, which canon does not re-stamp`);
    }
    p += 8 + size;
    if (p > end) return refuse(`ends inside the extension ${sig}`);
  }
  if (!skipHash) new Bun.CryptoHasher("sha1").update(buf.subarray(0, end)).digest().copy(buf, end);
  const scratch = `${index}.canon-restamp`;
  try {
    writeFileSync(scratch, buf);
    renameSync(scratch, index);
  } catch (e) {
    return err("io", `cannot write the index ${index}: ${(e as Error).message}`);
  }
  return ok({ restamped, left });
}
