import { realpathSync } from "node:fs";
import { basename } from "node:path";
import { git } from "../../../kernel/git.ts";
import type { CoordDb } from "../../db.ts";
import type { Corpus } from "../../../knowledge/documents/model.ts";
import { parseDocFile } from "../../../knowledge/documents/docfile.ts";
import { closeSubject } from "../finish/finish.ts";

// reason: the close commit's subject is `canon: close <subject>`; any subject's counts here, the file is the change's own either way
const CLOSE_PREFIX = closeSubject("");

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/**
 * BR-2362: a rule or decision id the landing adds must not be one the coordination record allocated to another change's
 * worktree. Allocated in this change's worktree, in the primary checkout, or not recorded at all, it passes.
 */
export function landingAllocations(i: { readonly db: CoordDb; readonly primary: string; readonly wt: string; readonly worktree: string; readonly base: string; readonly head: string; readonly corpus: Corpus }): { ok: true } | { ok: false; reason: "check" | "environment"; message: string } {
  const diff = git(i.wt, "-c", "core.quotePath=false", "diff", "--name-status", "--no-renames", i.base, i.head, "--", "canon/rules", "canon/decisions");
  if (!diff.ok) return { ok: false, reason: "environment", message: diff.error.message };
  const entries = (diff.value === "" ? [] : diff.value.split("\n")).map((l) => {
    const [status, path] = l.split("\t") as [string, string];
    return { status: status[0]!, path };
  });
  // reason: a file moved with the same id is a delete plus an add; its id is not new to main (BR-2362)
  const gone = new Set<string>();
  for (const e of entries.filter((x) => x.status === "D")) {
    const text = git(i.wt, "show", `${i.base}:${e.path}`);
    const parsed = text.ok ? parseDocFile(text.value, e.path) : undefined;
    if (parsed?.ok) gone.add(String(parsed.value.meta["id"]));
  }
  const added = new Set(entries.filter((x) => x.status === "A").map((x) => x.path));
  const mine = real(i.worktree);
  const home = real(i.primary);
  const problems: string[] = [];
  for (const d of i.corpus.docs) {
    if ((d.kind !== "rule" && d.kind !== "decision") || !added.has(d.path) || gone.has(d.id)) continue;
    const held = i.db.db.query<{ worktree: string | null }, [string]>("SELECT worktree FROM events WHERE kind = 'id.allocate' AND subject = ?").all(d.id).flatMap((r) => (r.worktree ? [real(r.worktree)] : []));
    if (held.length === 0 || held.some((w) => w === mine || w === home)) continue;
    const holder = held[0]!;
    // reason: a byte-identical copy of the holder's committed file adds no second document under that id: both branches carry the same one (#399, BR-2362)
    const theirs = holderBlobs(i.primary, holder, d.path);
    if (ownBlobs(i.wt, i.head, d.path).some((b) => theirs.includes(b))) continue;
    const change = /^C-\d+$/.test(basename(holder)) ? ` (${basename(holder)})` : "";
    problems.push(`${d.id} (${d.path}) was allocated in ${holder}${change}, not in this change's worktree: renumber it with \`canon ${d.kind} new\`${d.kind === "rule" ? " --domain <domain>" : ""} (BR-2362)`);
  }
  return problems.length === 0 ? { ok: true } : { ok: false, reason: "check", message: `ids allocated to another change:\n${problems.map((p) => `  - ${p}`).join("\n")}` };
}

/**
 * The blob ids `path` has as this change committed it (BR-2362, #405): at `head`, and, when `head` is canon's close commit,
 * also just before it, since the close commit itself rewrites the file (activating a planned rule, accepting a proposed
 * decision, recording confirmed references) and would otherwise never match the holder's copy.
 */
function ownBlobs(wt: string, head: string, path: string): string[] {
  const at = (rev: string): string[] => {
    const r = git(wt, "rev-parse", "--verify", "--quiet", `${rev}:${path}`);
    return r.ok && r.value !== "" ? [r.value] : [];
  };
  const top = git(wt, "log", "-1", "--format=%s", head);
  return [...at(head), ...(top.ok && top.value.startsWith(CLOSE_PREFIX) ? at(`${head}~1`) : [])];
}

/**
 * The blob ids `path` has where its id was allocated (BR-2362): in the holder worktree's HEAD and, for a change worktree,
 * on its branch `change/C-n` (the worktree may be gone). Empty when neither has the file.
 */
function holderBlobs(primary: string, holder: string, path: string): string[] {
  const blobs: string[] = [];
  const inTree = git(holder, "rev-parse", "--verify", "--quiet", `HEAD:${path}`);
  if (inTree.ok && inTree.value !== "") blobs.push(inTree.value);
  const name = basename(holder);
  if (/^C-\d+$/.test(name)) {
    const onBranch = git(primary, "rev-parse", "--verify", "--quiet", `refs/heads/change/${name}:${path}`);
    if (onBranch.ok && onBranch.value !== "") blobs.push(onBranch.value);
  }
  return blobs;
}
