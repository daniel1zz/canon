import { git } from "../../kernel/git.ts";
import { linesAt } from "../line/target.ts";
import { ok, type Result } from "../../kernel/result.ts";
import { backlogAt, inBacklogOrder, type BacklogEntry } from "../../knowledge/documents/backlog.ts";
import { parseDocFile } from "../../knowledge/documents/docfile.ts";
import { changeLinks } from "../../knowledge/changes/links.ts";
import { waitingFor, type Waiting } from "../../knowledge/changes/deps.ts";
import { criteriaByDoc } from "../../knowledge/releases/features.ts";
import { ownerGateOf } from "../../knowledge/documents/stated.ts";
import type { Change, ChangeStatus, Corpus } from "../../knowledge/documents/model.ts";
import { CANON_DIR } from "../../knowledge/documents/read.ts";
import type { ArchitectureBase } from "../../knowledge/check/architecture.ts";
import { liveClaims } from "../claims/claims.ts";
import type { Workspace } from "../workspace.ts";
import { handoffs, type Handoff } from "./handoffs.ts";

/**
 * The changes `canon change list` and `canon brief` offer to pick from (BR-2291, D-50): those in a corpus, plus the
 * ones that so far exist only on their own change branch (a change made with --title is on main only once it lands),
 * each with where it lives, its handoff and whether a claim still binds it.
 */
export interface ListedChange {
  readonly change: Change;
  /** The branches its file was read from because the corpus lacks it; empty when the corpus has it. */
  readonly onBranch: readonly string[];
  readonly handoff: Handoff | undefined;
  /** A claim binds it, judged as `canon work start` judges a takeover (BR-2100). */
  readonly claimed: boolean;
  /** For an open change, its dependencies not satisfied on main's latest commit (BR-2564); empty otherwise. */
  readonly waiting: readonly Waiting[];
  /** The line whose branch its file was read from, when neither main nor a change branch has it (BR-2717, D-207). */
  readonly onLine?: string;
}

/** What the listing found: the changes, and the branch files it could not read, each said on its own (BR-2292). */
export interface Listing {
  readonly listed: ListedChange[];
  /** Every local change branch by change id, whether or not main has the change too (BR-2571's "no branch"). */
  readonly branches: ReadonlyMap<string, readonly BranchRef[]>;
  /** The change ids whose files main's latest commit has. */
  readonly onMain: ReadonlySet<string>;
  /** One message per unreadable change file on a branch, naming the file and the branch. */
  readonly unreadable: string[];
}

/**
 * The changes of `corpus` and of the change branches whose id `corpus` lacks, filtered by `keep`, in the owner's
 * order with started ones (a handoff or a change branch) ahead of the rest (BR-2148, BR-2291). A change that only
 * its branch has and that says `done` there is kept whatever `keep` says: its landing never reached main (BR-2294).
 */
export function listedChanges(ws: Workspace, corpus: Corpus, backlog: readonly BacklogEntry[], keep: (c: Change) => boolean, main: Corpus = corpus): Result<Listing> {
  const branches = changeBranches(ws);
  if (!branches.ok) return branches;
  const local = corpus.docs.filter((d): d is Change => d.kind === "change");
  // reason: a branch is judged against main's tip, not this checkout: an old worktree lacks changes main has landed since,
  // whose branches were kept, and must not offer them as unlanded (BR-2294, BR-2291)
  const onMain = changeIdsAt(ws, ws.config.main);
  if (!onMain.ok) return onMain;
  const known = new Set([...local.map((c) => c.id), ...onMain.value]);
  const found = new Map<string, { change: Change; onBranch: string[] }>();
  const unreadable: string[] = [];
  for (const [id, refs] of branches.value) {
    if (known.has(id)) continue;
    let change: Change | undefined;
    for (const ref of refs) {
      const read = changeOnBranch(ws, id, ref);
      if (!read.ok) return read;
      if (!read.value) continue;
      // reason: one half-done branch must not hide every other change from every session (BR-2292)
      if ("unreadable" in read.value) unreadable.push(read.value.unreadable);
      else change ??= read.value.change;
    }
    // reason: every branch counts, with the file or without, as `canon work start` counts them (BR-2293, BR-2107)
    if (change) found.set(id, { change, onBranch: refs.map((r) => r.branch) });
  }
  // reason: a change landed on a line has its file only on the line's branch once its change branch is gone; main's view
  // reads each line's branch for the ids nothing else has (BR-2717, D-207)
  const onLine = new Map<string, string>();
  const lines = linesAt(ws.primary, ws.mainline ?? ws.config.main);
  if (!lines.ok) return lines;
  for (const line of lines.value) {
    if (line.branch === ws.config.main) continue;
    const commit = git(ws.primary, "rev-parse", "--verify", "-q", `refs/heads/${line.branch}^{commit}`);
    if (!commit.ok) continue;
    const ids = changeIdsAt(ws, commit.value);
    if (!ids.ok) return ids;
    for (const id of ids.value) {
      if (known.has(id) || found.has(id)) continue;
      const read = changeOnBranch(ws, id, { branch: line.branch, commit: commit.value });
      if (!read.ok) return read;
      if (!read.value) continue;
      if ("unreadable" in read.value) unreadable.push(read.value.unreadable);
      else {
        found.set(id, { change: read.value.change, onBranch: [] });
        onLine.set(id, line.name);
      }
    }
  }
  // reason: a change on a line depends on what its line's branch has, read lazily from the branch's tip (BR-2719, D-207)
  const tips = new Map<string, BranchRef>();
  for (const line of lines.value) {
    const commit = git(ws.primary, "rev-parse", "--verify", "-q", `refs/heads/${line.branch}^{commit}`);
    if (commit.ok) tips.set(line.name, { branch: line.branch, commit: commit.value });
  }
  const onTip = new Map<string, Map<string, Change>>();
  const docsOnLine = (name: string, ids: readonly string[]): Result<Map<string, Change>> => {
    const docs = onTip.get(name) ?? new Map<string, Change>();
    onTip.set(name, docs);
    const ref = tips.get(name)!;
    const todo = [...ids];
    for (let id = todo.pop(); id !== undefined; id = todo.pop()) {
      if (docs.has(id)) continue;
      const read = changeOnBranch(ws, id, ref);
      if (!read.ok) return read;
      if (!read.value || "unreadable" in read.value) continue;
      docs.set(id, read.value.change);
      // reason: a dropped dependency counts as the change that did its work, so that one is read too (BR-2564)
      if (read.value.change.doneBy !== undefined) todo.push(read.value.change.doneBy);
    }
    return ok(docs);
  };
  const offMain = (c: Change) => found.has(c.id) && c.status === "done";
  const all = [...local, ...[...found.values()].map((f) => f.change)].filter((c) => keep(c) || offMain(c));
  const hs = new Map(handoffs(ws.db).map((h) => [h.subject, h]));
  const started = new Set([...hs.keys(), ...branches.value.keys()]);
  const held = new Set(liveClaims(ws.db).map((c) => c.subject));
  // reason: a dependency is satisfied only once it landed on main; one this checkout or a branch has is not landed yet (BR-2564, D-149)
  const landed = new Map(main.docs.filter((d): d is Change => d.kind === "change" && onMain.value.has(d.id)).map((c) => [c.id, c]));
  const criteria = criteriaByDoc(main);
  const elsewhere = new Set([...local.map((c) => c.id), ...branches.value.keys()].filter((id) => !landed.has(id)));
  // reason: a dependency counts only once it is in the branch the dependent lands on (BR-2719, D-207): a change on a line
  // is judged on its line's branch, and one done only on main or another line waits for it to get there
  const doneSomewhere = (id: string) => landed.get(id)?.status === "done" || onLine.has(id);
  const waits = (change: Change): Result<Waiting[]> => {
    const line = change.line !== undefined ? tips.get(change.line) : undefined;
    if (line !== undefined && line.branch !== ws.config.main) {
      const docs = docsOnLine(change.line!, (change.dependsOn ?? []).filter((d) => !d.includes("/")));
      if (!docs.ok) return docs;
      return ok(waitingFor(change, docs.value, elsewhere, criteria).map((w) => (w.state !== "dropped" && doneSomewhere(w.id) ? { id: w.id, state: "not-on-target" as const, target: line.branch } : w)));
    }
    return ok(waitingFor(change, landed, elsewhere, criteria).map((w) => (w.state === "not-found" && onLine.has(w.id) ? { id: w.id, state: "not-on-target" as const, target: ws.config.main } : w)));
  };
  const waiting = new Map<string, Waiting[]>();
  for (const c of all) {
    if (c.status !== "open") continue;
    const w = waits(c);
    if (!w.ok) return w;
    waiting.set(c.id, w.value);
  }
  return ok({
    listed: inBacklogOrder(all, backlog, started).map((change) => ({
      change,
      onBranch: found.get(change.id)?.onBranch ?? [],
      handoff: hs.get(change.id),
      claimed: held.has(change.id),
      waiting: waiting.get(change.id) ?? [],
      ...(onLine.has(change.id) ? { onLine: onLine.get(change.id)! } : {}),
    })),
    unreadable,
    branches: branches.value,
    onMain: onMain.value,
  });
}

/**
 * The ids already listed before this work, for `canon check`: those main's committed backlog lists, and those the backlog
 * at this checkout's base (merge-base of HEAD and main) lists, so an owner removing a line on main does not make a worktree
 * not yet rebased look as if it added it. A dangling one among them is a note, not a finding (BR-2150, #112).
 */
export function listedBefore(ws: Workspace): Result<Set<string>> {
  const out = new Set<string>();
  const tip = backlogAt(ws.primary, ws.config.main, ws.config.types);
  if (!tip.ok) return tip;
  for (const e of tip.value) out.add(e.id);
  const base = git(ws.root, "merge-base", "HEAD", ws.config.main);
  // reason: no common history with main (an orphan branch) means no base backlog to compare, only main's tip
  if (!base.ok) return ok(out);
  const atBase = backlogAt(ws.root, base.value, ws.config.types);
  if (!atBase.ok) return atBase;
  for (const e of atBase.value) out.add(e.id);
  return ok(out);
}

/**
 * What was there before this checkout's work, for the architecture checks (D-65): main's tip and the base (merge-base of HEAD
 * and main) count as already there, the base is what the overview and change files are compared with. A repository whose
 * main has no commit yet has nothing there, so everything counts as new.
 */
export function architectureBase(ws: Workspace): Result<ArchitectureBase> {
  const refs: string[] = [];
  const tip = git(ws.primary, "rev-parse", "--verify", "-q", `${ws.config.main}^{commit}`);
  if (tip.ok) refs.push(tip.value);
  const base = git(ws.root, "merge-base", "HEAD", ws.config.main);
  // reason: no common history with main (an orphan branch) leaves only main's tip to compare with, as for the backlog (BR-2150)
  if (base.ok && !refs.includes(base.value)) refs.push(base.value);
  return ok({ refs, since: base.ok ? base.value : undefined });
}

/** The change ids whose files are committed at `ref`, by file name. */
function changeIdsAt(ws: Workspace, ref: string): Result<Set<string>> {
  const type = changeType(ws);
  const dir = `${CANON_DIR}/${type.dir}/`;
  // reason: a repository whose main has no commit yet has no change on main; any other git failure is an error
  if (!git(ws.primary, "rev-parse", "--verify", "-q", `${ref}^{commit}`).ok) return ok(new Set());
  const files = git(ws.primary, "ls-tree", "--name-only", ref, "--", dir);
  if (!files.ok) return files;
  const name = new RegExp(`^(${type.prefix}-\\d+)(?:-[a-z0-9-]+)?\\.md$`);
  const out = new Set<string>();
  for (const p of files.value.split("\n")) {
    const m = p.slice(dir.length).match(name);
    if (m) out.add(m[1]!);
  }
  return ok(out);
}

/** The ids whose change file is on their own change branch, for `canon check`: the owner may order them in the backlog (BR-2150). */
export function changeIdsOnBranches(ws: Workspace): Result<Set<string>> {
  const branches = changeBranches(ws);
  if (!branches.ok) return branches;
  const out = new Set<string>();
  for (const [id, refs] of branches.value) {
    for (const ref of refs) {
      const path = changeFileOn(ws, id, ref);
      if (!path.ok) return path;
      if (path.value) out.add(id);
    }
  }
  return ok(out);
}

/** A change branch and the commit it pointed at when listed. */
export interface BranchRef {
  readonly branch: string;
  readonly commit: string;
}

/**
 * Local branches `change/C-n` and `change/C-n-<slug>`, by change id (the names `canon work start` resumes, BR-2107),
 * each with the commit it points at now: reading that commit, not the name, keeps working when another session's
 * drop, clean or undone start deletes the branch while this one is still listing (BR-2291, #110).
 */
export function changeBranches(ws: Workspace): Result<Map<string, BranchRef[]>> {
  const prefix = changeType(ws).prefix;
  const refs = git(ws.primary, "for-each-ref", "--format=%(objectname) %(refname:short)", "refs/heads/change/");
  if (!refs.ok) return refs;
  const name = new RegExp(`^change/(${prefix}-\\d+)(?:-.*)?$`);
  const out = new Map<string, BranchRef[]>();
  const lines = refs.value.split("\n").filter(Boolean).map((l) => ({ commit: l.slice(0, l.indexOf(" ")), branch: l.slice(l.indexOf(" ") + 1) }));
  for (const ref of lines.sort((a, b) => (a.branch < b.branch ? -1 : a.branch > b.branch ? 1 : 0))) {
    const m = ref.branch.match(name);
    if (m) out.set(m[1]!, [...(out.get(m[1]!) ?? []), ref]);
  }
  return ok(out);
}

/** The path of change file `id` in `ref.commit`, undefined when that commit has none. */
function changeFileOn(ws: Workspace, id: string, ref: BranchRef): Result<string | undefined> {
  const dir = `${CANON_DIR}/${changeType(ws).dir}/`;
  // reason: read by commit id, not by branch name: the name may be deleted meanwhile (#110), and may hold shell syntax (BR-2107)
  const files = git(ws.primary, "ls-tree", "--name-only", ref.commit, "--", dir);
  if (!files.ok) return files;
  const file = new RegExp(`^${id}(-[a-z0-9-]+)?\\.md$`);
  return ok(files.value.split("\n").find((p) => file.test(p.slice(dir.length))));
}

/**
 * The change file `id` as committed on `ref.commit`, read from git so the branch's worktree, or the branch itself, need
 * not exist any more; undefined when that commit has no such file. A file that is there but does not parse comes back
 * as `unreadable` with the file and branch named, never skipped silently (BR-2292); a git failure is an error.
 */
export function changeOnBranch(ws: Workspace, id: string, ref: BranchRef): Result<{ change: Change } | { unreadable: string } | undefined> {
  const type = changeType(ws);
  const path = changeFileOn(ws, id, ref);
  if (!path.ok || !path.value) return path.ok ? ok(undefined) : path;
  const text = git(ws.primary, "show", `${ref.commit}:${path.value}`);
  if (!text.ok) return text;
  const where = `${path.value} on branch ${ref.branch}`;
  const parsed = parseDocFile(text.value, where);
  if (!parsed.ok) return ok({ unreadable: parsed.error.message });
  const { meta, body } = parsed.value;
  const status = meta["status"] ?? type.defaultStatus;
  if (meta["id"] !== id || typeof meta["title"] !== "string" || !type.statuses?.includes(status as string)) {
    return ok({ unreadable: `${where}: front matter needs id ${id}, a title and a status of ${type.statuses?.join(", ")}` });
  }
  const rules = Array.isArray(meta["rules"]) ? meta["rules"].filter((r): r is string => typeof r === "string") : [];
  // reason: a bad link is said as an unreadable file, never read as "no link": the change would show as the current batch or ready (BR-2292, BR-2561); `plan` and `steps` are not read (BR-2594)
  const prefixOf = (name: string, fallback: string) => ws.config.types.find((t) => t.name === name)?.prefix ?? fallback;
  const links = changeLinks(meta, { change: type.prefix, release: prefixOf("release", "R"), feature: prefixOf("feature", "F") });
  if (typeof links === "string") return ok({ unreadable: `${where}: ${links}` });
  // reason: a change the owner must approve says so on its branch too, before it reaches main (BR-2617, BR-2618)
  const gate = ownerGateOf(meta["owner_gate"]);
  if ("problem" in gate) return ok({ unreadable: `${where}: ${gate.problem}` });
  // reason: a change's kind is read on its branch too, so its overlap and its group show before it reaches main (BR-2608, BR-2572, BR-2697)
  const kind = meta["kind"];
  if (kind !== undefined && (typeof kind !== "string" || kind.trim() === "")) return ok({ unreadable: `${where}: \`kind\` must be the name of a kind declared under \`kinds\` in canon/config.yaml (BR-2697)` });
  const line = meta["line"];
  if (line !== undefined && (typeof line !== "string" || line.trim() === "")) return ok({ unreadable: `${where}: \`line\` must be the name of a line declared under \`lines\` in canon/config.yaml (BR-2716)` });
  return ok({ change: { kind: "change", id, title: meta["title"], path: path.value, body, status: status as ChangeStatus, rules, passes: {}, ...links, ...(gate.gate !== undefined ? { ownerGate: gate.gate } : {}), ...(gate.none !== undefined ? { ownerGateNone: gate.none } : {}), ...(kind !== undefined ? { changeKind: kind } : {}), ...(line !== undefined ? { line } : {}) } });
}

function changeType(ws: Workspace) {
  return ws.config.types.find((t) => t.name === "change")!; // reason: change is a built-in type, never removed
}
