import { queueAcceptance } from "../../../knowledge/accept/landed.ts";
import type { Criticality } from "../../../knowledge/accept/criticality.ts";
import { basename } from "node:path";
import type { Say, Workspace } from "../../workspace.ts";
import { isChore } from "../../session/subject.ts";
import { backgroundCommands, type HookContext, logFile, runHooksInBackground } from "../../hooks/hooks.ts";
import { changePort } from "../../hooks/ports.ts";
import { git, gitEnv, isClean, listWorktreesLocked, moveBranch } from "../../../kernel/git.ts";
import { claimOfWorktree, releaseOwnClaim } from "../../claims/claims.ts";
import { dropHandoff } from "../../session/handoffs.ts";
import type { LandOptions, LandOutcome } from "../outcome.ts";
import { readCorpus } from "../../../knowledge/documents/read.ts";
import { setMeta } from "../../../knowledge/documents/write.ts";
import { addedReferenceStamps } from "../../../knowledge/links/stamp.ts";
import { err, ok, type Result } from "../../../kernel/result.ts";
import { queueLandedReview, type ReviewNeeds } from "../../../knowledge/review/landed-queue.ts";
import { startCleanAfterLanding } from "../../session/clean-after-land.ts";
import { BASIS_HEADING, hasBasis, touchedClasses } from "../../../knowledge/check/design-basis/design-basis.ts";
import { clean } from "../../session/session.ts";

/** The `canon: close C-n` commit `--finish` made before queuing, so a landing that fails can take it back. */
export interface CloseCommit {
  readonly subject: string;
  /** The change file's id: the change itself, or a chore's light change (BR-2458); what the messages name. */
  readonly doc: string;
  readonly path: string;
  /** Referring documents the landing added records to in this commit after the rebase (BR-2440); taken back with it. */
  readonly stamped: string[];
}

export const closeSubject = (change: string) => `canon: close ${change}`;

/** The id of the light change file a close commit added (`C-n` from `canon/changes/C-n-<slug>.md`), for a commit read back (BR-2309). */
export function idOfChangeFile(path: string): string | undefined {
  return /^([A-Za-z]+-\d+)(?:-|\.md$)/.exec(basename(path))?.[1];
}

/** The C number the chore landed as on `ref`: its light change file there, found by its `chore` key (BR-2458). */
export function landedAs(ws: Workspace, subject: string, ref: string): string | undefined {
  const files = git(ws.primary, "grep", "-l", "-i", `^chore: ${subject}$`, ref, "--", "canon/");
  if (!files.ok || files.value === "") return undefined;
  const path = files.value.split("\n")[0]!.replace(/^[^:]+:/, "");
  return idOfChangeFile(path);
}

/** What a failed close commit leaves behind and what to do next (BR-2229). */
export const closeLeftNote = (path: string) =>
  `${path} is left with status: done and not committed (canon does not put it back, so no edit saved meanwhile is lost). Next: fix what made the commit fail, set status back to open in ${path} (git checkout -- ${path} when git diff shows only that line), then land --finish again`;

/**
 * Takes the close commit back out after a landing that did not reach main: only while HEAD is still `top`, the
 * close commit that was checked, and it changes nothing but the change file. The branch moves by a compare-and-swap
 * on HEAD, so a commit made in the worktree meanwhile is never dropped, and with the index and the change file in one
 * step under git's index lock (moveBranch), which refuses over local edits to the change file (BR-2018, BR-2258).
 */
export function reopen(wt: string, close: CloseCommit, say: Say, top = git(wt, "rev-parse", "HEAD")): boolean {
  const notReopened = (why: string) => {
    say(`${close.subject} was not reopened (${why}); it says done although it did not land`);
    return false;
  };
  if (!top.ok) return notReopened(top.error.message);
  const sha = top.value;
  const parent = git(wt, "rev-parse", `${sha}~1`);
  const subject = git(wt, "log", "-1", "--format=%s", sha);
  const files = git(wt, "-c", "core.quotePath=false", "diff", "--name-only", `${sha}~1`, sha);
  const expected = [close.path, ...close.stamped].sort().join("\n");
  if (!parent.ok || !subject.ok || subject.value !== closeSubject(close.subject) || !files.ok || files.value.split("\n").sort().join("\n") !== expected) {
    return notReopened("its close commit is no longer the top commit");
  }
  // reason: compare-and-swap, so a commit made after the check above stays on the branch (issue #34); under git's
  // index lock, so a commit tried while the branch moves is refused instead of recording status: done (BR-2258, issue #36).
  const moved = moveBranch(wt, sha, parent.value, `canon: reopen ${close.subject}`);
  if (moved) return notReopened(moved.kind === "moved" ? "HEAD moved after the check" : moved.message);
  say(`${close.subject} reopened: the landing did not reach main, so its close commit was taken back`);
  return true;
}

/**
 * BR-2440: after the rebase, while HEAD is still the close commit, adds to it the records of the references the change
 * added, each the named document's fingerprint on the branch before the rebase (`before`). After the rebase, so the
 * records never make the rebase conflict; in the close commit, so a landing that does not reach main takes them back
 * with it (BR-2018). Says how many it wrote; an error is an environment failure.
 */
export function stampAddedReferences(ws: Workspace, wt: string, close: CloseCommit, onto: string, before: string, say: Say): Result<void> {
  const top = git(wt, "log", "-1", "--format=%s");
  // reason: a commit made on top of the close commit (before_land is later; a session while waiting) leaves no close commit to amend; the references stay suspect until confirmed
  if (!top.ok || top.value !== closeSubject(close.subject)) return ok(undefined);
  const fork = git(wt, "merge-base", before, onto);
  if (!fork.ok) return fork;
  const corpus = readCorpus(wt, ws.config.types, ws.config).corpus;
  const stamps = addedReferenceStamps(wt, corpus, fork.value, before);
  if (!stamps.ok) return stamps;
  if (stamps.value.length === 0) return ok(undefined);
  const paths = stamps.value.map((s) => s.doc.path);
  // reason: the files were committed as they are at HEAD a moment ago, so putting them back loses no one's edit
  const undo = (why: string): Result<void> => {
    git(wt, "reset", "-q", "--", ...paths);
    git(wt, "checkout", "-q", "--", ...paths);
    return err("io", `the close commit could not take the reference records: ${why}`);
  };
  for (const s of stamps.value) {
    const w = setMeta(wt, s.doc, { links: s.links });
    if (!w.ok) return undo(w.error.message);
  }
  const add = git(wt, "add", "--", ...paths);
  if (!add.ok) return undo(add.error.message);
  const amend = git(wt, "commit", "-q", "--amend", "--no-edit");
  if (!amend.ok) return undo(amend.error.message);
  close.stamped.push(...paths);
  const count = stamps.value.reduce((n, s) => n + s.added.length, 0);
  say(`confirmed ${count} reference(s) this change added, in ${close.doc}'s close commit: ${stamps.value.map((s) => `${s.doc.id} -> ${s.added.join(", ")}`).join("; ")}`);
  return ok(undefined);
}

/**
 * D-109, BR-2355: after the rebase, while HEAD is still the close commit, the decisions the change added (new files since
 * the branch left main, on the branch before the rebase) that are still `proposed` become `accepted` in the close commit,
 * and the decisions they supersede become `superseded`, as `canon decision accept` does (BR-2027). A decision on main is in
 * force: its rules are active and its code runs, so `proposed` would only hide it from the review and `canon context`.
 * A `supersedes` naming itself or no decision is refused later by canon check (BR-2230). Returns the ids accepted.
 */
export function acceptAddedDecisions(ws: Workspace, wt: string, close: CloseCommit, onto: string, before: string, say: Say): Result<string[]> {
  const top = git(wt, "log", "-1", "--format=%s");
  // reason: no close commit on top to amend, as for the reference records (BR-2440); the landing then only says they stay proposed
  if (!top.ok || top.value !== closeSubject(close.subject)) return ok([]);
  const fork = git(wt, "merge-base", before, onto);
  if (!fork.ok) return fork;
  const added = git(wt, "-c", "core.quotePath=false", "diff", "--name-only", "--diff-filter=A", fork.value, before, "--", "canon/decisions");
  if (!added.ok) return added;
  const paths = new Set(added.value === "" ? [] : added.value.split("\n"));
  const corpus = readCorpus(wt, ws.config.types, ws.config).corpus;
  const proposed = corpus.docs.filter((d) => d.kind === "decision" && d.status === "proposed" && paths.has(d.path));
  if (proposed.length === 0) return ok([]);
  const writes: { doc: (typeof corpus.docs)[number]; status: string }[] = [];
  const accepted: string[] = [];
  for (const d of proposed) {
    if (d.kind !== "decision") continue;
    writes.push({ doc: d, status: "accepted" });
    for (const id of d.supersedes) {
      const t = corpus.docs.find((x) => x.id === id);
      if (t && t.kind === "decision" && t.id !== d.id && t.status !== "superseded") writes.push({ doc: t, status: "superseded" });
    }
    accepted.push(d.id);
  }
  const files = [...new Set(writes.map((w) => w.doc.path))];
  // reason: the files were committed as they are at HEAD a moment ago, so putting them back loses no one's edit
  const undo = (why: string): Result<string[]> => {
    git(wt, "reset", "-q", "--", ...files);
    git(wt, "checkout", "-q", "--", ...files);
    return err("io", `the close commit could not accept the decisions this change added: ${why}`);
  };
  for (const w of writes) {
    const set = setMeta(wt, w.doc, { status: w.status });
    if (!set.ok) return undo(set.error.message);
  }
  const add = git(wt, "add", "--", ...files);
  if (!add.ok) return undo(add.error.message);
  const amend = git(wt, "commit", "-q", "--amend", "--no-edit");
  if (!amend.ok) return undo(amend.error.message);
  close.stamped.push(...files.filter((f) => !close.stamped.includes(f)));
  const gone = writes.filter((w) => w.status === "superseded").map((w) => w.doc.id);
  say(`accepted ${accepted.join(", ")} on landing, in ${close.doc}'s close commit${gone.length > 0 ? `; superseded ${gone.join(", ")}` : ""} (a decision on main is in force, D-109)`);
  return ok(accepted);
}

/**
 * After main moved for one landed change, with its own base and head: queues the reviews of the landed commit (BR-2441, D-89)
 * and starts after_land in the background (BR-2030).
 */
export function afterLand(ws: Workspace, say: Say, l: { entry: number; subject: string | null; base: string; head: string; branch: string; landed: number; review: ReviewNeeds | undefined; criticality?: Criticality | undefined }): void {
  if (l.review) queueLandedReview(ws, say, l, l.review);
  recordDesignBasis(ws, l);
  // The acceptance after landing, never waited for (BR-2544, BR-2668).
  queueAcceptance(ws, say, { ...l, criticality: l.criticality });
  if (ws.config.hooks.after_land.length === 0) return;
  const env = { CANON_BASE: l.base, CANON_HEAD: l.head, CANON_BRANCH: l.branch, CANON_TARGET: ws.config.main };
  const ctx: HookContext = { db: ws.db, actor: ws.actor, event: "after_land", change: l.subject, cwd: ws.primary, env, port: changePort(ws, l.subject) };
  const commands = backgroundCommands(ctx, ws.config.hooks.after_land, say);
  if (commands.length === 0) return;
  const log = runHooksInBackground(ctx, commands, logFile(ws.db, `after-land-${l.entry}.log`), l.entry);
  say(`after_land${l.subject ? ` for ${l.subject}` : ""} running in the background (log: ${log})`);
}

/** After main holds this change: with --finish, releases the own claim and handoff (BR-2018, BR-2108). */
export function finishLanding(ws: Workspace, opts: LandOptions, say: Say, l: { entry: number; subject: string | null; sha: string }): LandOutcome {
  let finished = false;
  if (opts.finish && l.subject) {
    // Another session that took the change over meanwhile keeps its claim and its handoff (BR-2108).
    if (releaseOwnClaim(ws.db, l.subject, ws.root, ws.actor)) dropHandoff(ws.db, l.subject);
    else if (claimOfWorktree(ws.db, ws.root)) say(`${l.subject} is claimed by another session now; its claim and handoff were left as they are`);
    finished = true;
    // reason: a chore lands as a light change whose file its close commit wrote; the output names its number (BR-2458, D-150)
    const as = isChore(l.subject) ? landedAs(ws, l.subject, l.sha) : undefined;
    say(`${l.subject} ${isChore(l.subject) ? `completed${as ? ` as ${as}` : ""}` : "closed"}`);
    // reason: landed worktrees piled up because only a manual clean removed them (BR-2486, #228)
    if (opts.removeWorktree === "now") {
      // reason: run from the primary checkout, nothing of this landing is inside the worktree; a background removal would only make the next command wait for it (BR-2283)
      const c = clean({ ...ws, root: ws.primary }, say, [l.subject]);
      if (!c.ok) say(`${l.subject}'s worktree was not removed: ${c.error.message}`);
      else for (const k of c.value.kept) say(`kept ${k}`);
    } else startCleanAfterLanding(ws, say, l.subject);
  }
  return { kind: "landed", sha: l.sha, change: l.subject, subject: l.subject, ...(l.subject ? { workKind: isChore(l.subject) ? "chore" as const : "change" as const } : {}), finished };
}

/**
 * Compare-and-swap of main from `expected` to `next`. When a worktree has main checked out, it is
 * fast-forwarded in place so its files stay in step; it must be clean, or the swap is refused.
 */
/**
 * The environment variable naming the commit `canon work land` moves main to. The git guard canon installs
 * lets main move only to that commit (BR-2123); land sets it only on its own git command that moves main (BR-2125).
 */
export const LAND_MARKER = "CANON_LAND_MAIN";

export function moveMain(ws: Workspace, expected: string, next: string): "moved" | { reason: "main-moved" | "main-dirty" | "environment"; message: string } {
  const main = ws.config.main;
  const wts = listWorktreesLocked(ws.primary);
  if (!wts.ok) return { reason: "environment", message: wts.error.message };
  const holder = wts.value.find((w) => w.branch === main);
  if (holder) {
    if (holder.head !== expected) return { reason: "main-moved", message: `${main} moved to ${holder.head.slice(0, 9)} during the landing; land again` };
    const clean = isClean(holder.path);
    if (!clean.ok || !clean.value) return { reason: "main-dirty", message: `${holder.path} has ${main} checked out with uncommitted changes; ${main} was not moved` };
    const ff = gitEnv(holder.path, { [LAND_MARKER]: next }, "merge", "-q", "--ff-only", next);
    return ff.ok ? "moved" : { reason: "main-moved", message: ff.error.message };
  }
  const r = gitEnv(ws.primary, { [LAND_MARKER]: next }, "update-ref", `refs/heads/${main}`, next, expected);
  return r.ok ? "moved" : { reason: "main-moved", message: `${main} moved during the landing; land again (${r.error.message})` };
}

/**
 * BR-2494: a landing that touched a one-way-door class records it (`design.basis`: the classes with a few paths each, and
 * whether its change file had a design basis), so canon stats can count how often the basis was written (D-124).
 */
function recordDesignBasis(ws: Workspace, l: { subject: string | null; base: string; head: string; landed: number }): void {
  const diff = git(ws.primary, "-c", "core.quotePath=false", "diff", "--name-only", "--no-renames", l.base, l.head);
  if (!diff.ok) return;
  const touched = touchedClasses(diff.value.split("\n").filter((p) => p !== ""), ws.config.designSignals);
  if (touched.size === 0) return;
  let basis = false;
  if (l.subject && !l.subject.startsWith("chore-")) {
    const files = git(ws.primary, "grep", "-l", `^id: ${l.subject}$`, l.head, "--", "canon/changes");
    const path = files.ok ? files.value.split("\n")[0]?.replace(/^[^:]+:/, "") : undefined;
    const text = path ? git(ws.primary, "show", `${l.head}:${path}`) : undefined;
    basis = text?.ok === true && text.value.includes(BASIS_HEADING) && hasBasis(text.value);
  }
  ws.db.event(ws.actor, "design.basis", l.subject, { landed: l.landed, basis, classes: Object.fromEntries([...touched].map(([c, p]) => [c, p.slice(0, 5)])) });
}
