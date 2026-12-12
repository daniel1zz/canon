import { readFileSync } from "node:fs";
import { lineRefusal, ownedDocsRefusal } from "../../line/target.ts";
import { join } from "node:path";
import type { Workspace } from "../../workspace.ts";
import type { LandOutcome } from "../outcome.ts";
import { missingStatedFields, statedFieldsMessage } from "../checks/fields.ts";
import { approvalOf, gateRefusal } from "../owner-gate.ts";
import { isWorker } from "../../delegation/worker.ts";
import { isChore } from "../../session/subject.ts";
import { findDoc } from "../../../knowledge/query/query.ts";
import { readCorpus } from "../../../knowledge/documents/read.ts";
import { duplicateHeadings, hasLessons, LESSONS_SECTION, linesSaid } from "../../../knowledge/documents/templates.ts";
import type { Finding } from "../../../knowledge/check/check.ts";
import { checkPolicyOf } from "../../../knowledge/check/config-keys.ts";
import { configAt } from "../../delegation/delegate.ts";
import { git } from "../../../kernel/git.ts";
import { kindRefusal, readKinds } from "../kinds.ts";

export type RefusalReason = Extract<LandOutcome, { kind: "refused" }>["reason"];
export interface Refusal {
  readonly reason: RefusalReason;
  readonly message: string;
}

/**
 * Every refusal the branch's content alone decides before the landing queues (BR-2634): the fields a document this
 * branch adds must state (BR-2624), and with `finish` the change's document, its lessons (BR-2161) and its owner_gate
 * approval (BR-2616). All of them, not the first, so one landing names everything to fix.
 */
export function contentRefusals(ws: Workspace, wt: string, main: string, subject: string | null, finish: boolean): { refusals: Refusal[]; notes: string[] } | { error: string } {
  const out: Refusal[] = [];
  const notes: string[] = [];
  const stated = missingStatedFields(wt, main, ws.config);
  if ("error" in stated) return stated;
  if (stated.lines.length > 0) out.push({ reason: "fields", message: statedFieldsMessage(stated.lines) });
  if (subject === null) return { refusals: out, notes };
  const doc = findDoc(readCorpus(wt, ws.config.types, ws.config).corpus, subject);
  if (doc?.kind === "change" && doc.changeKind !== undefined) {
    // reason: the branch's own changes, from where it forked; the rebase does not change them, but main's kinds may change while it waits, so the turn judges again (BR-2698, BR-2634)
    const fork = git(wt, "merge-base", main, "HEAD");
    if (!fork.ok) return { error: `cannot find where this branch forked from ${main}: ${fork.error.message}` };
    const bounds = kindBoundary(ws, wt, main, subject, doc.changeKind, fork.value, "HEAD");
    if (typeof bounds === "object") return bounds;
    if (bounds !== undefined) out.push({ reason: "kind", message: bounds });
  }
  if (doc?.kind === "change" && doc.line !== undefined) {
    // reason: like a kind, a line's paths bound what its changes may change, judged on main's declaration (BR-2716, D-207)
    const fork = git(wt, "merge-base", main, "HEAD");
    if (!fork.ok) return { error: `cannot find where this branch forked from ${main}: ${fork.error.message}` };
    const bounds = lineRefusal(ws.primary, wt, ws.mainline ?? main, subject, doc.line, fork.value, "HEAD");
    if (typeof bounds === "object") return bounds;
    if (bounds !== undefined) out.push({ reason: "kind", message: bounds });
  }
  {
    // reason: the rules of a line's domains and its decisions change only on that line, the rest only off it (BR-2722, D-207)
    const fork = git(wt, "merge-base", main, "HEAD");
    if (!fork.ok) return { error: `cannot find where this branch forked from ${main}: ${fork.error.message}` };
    const owned = ownedDocsRefusal(ws.primary, wt, ws.mainline ?? main, subject, doc?.kind === "change" ? doc.line : undefined, fork.value, "HEAD");
    if (typeof owned === "object") return owned;
    if (owned !== undefined) out.push({ reason: "kind", message: owned });
  }
  if (!finish) return { refusals: out, notes };
  if (!isChore(subject) && doc?.kind !== "change") {
    out.push({ reason: "check", message: `${subject}: its Change document is missing; this is not a chore` });
    return { refusals: out, notes };
  }
  if (doc?.kind !== "change" || doc.status !== "open") return { refusals: out, notes };
  const twice = duplicateHeadings(readFileSync(join(wt, doc.path), "utf8")).find((h) => h.heading === LESSONS_SECTION);
  if (twice) out.push({ reason: "lessons", message: `${subject}: ${LESSONS_SECTION} appears on lines ${linesSaid(twice.lines)} of ${doc.path}; canon reads only the first, so merge them into one section; commit, then land --finish again` });
  else if (!hasLessons(doc.body)) {
    // reason: whether an unfilled ## 教训 refuses is main's policies.checks.lessons, never the change's own (BR-2641, BR-2161)
    const policy = checkPolicyOf(configAt(ws, main), wt);
    if (!policy.ok) return { error: `canon/config.yaml on ${main}: ${policy.error.message}` };
    const message = `${subject} has no filled ${LESSONS_SECTION} section: write each lesson this work found and where it went (a mechanism's id, 只靠文字：<原因>, or 待负责人确认是否固化), or 无 when there is none; commit, then land --finish again`;
    if (policy.value.lessons === "refuse") out.push({ reason: "lessons", message });
    else if (policy.value.lessons === "remind") notes.push(`note: ${message} (policies.checks.lessons is remind, so the landing goes on)`);
  }
  if (doc.ownerGate !== undefined) {
    const approval = approvalOf(ws.db, subject, doc.ownerGate);
    if (!approval.approved) out.push({ reason: "owner-gate", message: gateRefusal(subject, doc.ownerGate, approval, isWorker(ws.actor)) });
  }
  return { refusals: out, notes };
}

/**
 * One message for several refusals, numbered; `findings` is what canon check finds on the branch before the rebase,
 * said as a note because the rebase onto main may still change it (BR-2634).
 */
export function refusalsMessage(refusals: readonly Refusal[], findings: readonly Finding[] = []): string {
  const head = refusals.length === 1 ? [refusals[0]!.message] : [`${refusals.length} things to fix before this landing can go on:`, ...refusals.map((r, i) => `${i + 1}. [${r.reason}] ${r.message}`)];
  const notes = findings.length === 0 ? [] : [`note: canon check on this branch, before the rebase onto main, also finds ${findings.length} finding(s); the landing checks them again after the rebase:`, ...findings.slice(0, 20).map((f) => `  ${f.path}: [${f.rule}] ${f.message}`), ...(findings.length > 20 ? [`  … and ${findings.length - 20} more (canon check)`] : [])];
  return [...head, ...notes].join("\n");
}

/**
 * Whether a change of kind `kind` stays within main's declaration of it over its own changes `base..head`
 * (BR-2698): undefined when it does, the refusal message when not, an error when main's kinds or the diff cannot be read.
 */
export function kindBoundary(ws: Workspace, wt: string, main: string, subject: string, kind: string, base: string, head: string): string | undefined | { error: string } {
  // reason: main's kinds decide, so a change cannot widen its own kind on its branch (BR-2698)
  const kinds = readKinds(configAt(ws, main)["kinds"]);
  if (!kinds.ok) return { error: `canon/config.yaml on ${main}: ${kinds.error.message}` };
  return kindRefusal(wt, subject, kind, kinds.value, base, head, main);
}

/**
 * `kindBoundary` for the change `subject` as its file in `wt` declares it (BR-2698): undefined for a chore, a change
 * without `kind` or one within its kind's paths over `base..head`.
 */
export function ownKindRefusal(ws: Workspace, wt: string, main: string, subject: string | null, base: string, head: string): string | undefined | { error: string } {
  if (subject === null) return undefined;
  const doc = isChore(subject) ? undefined : findDoc(readCorpus(wt, ws.config.types, ws.config).corpus, subject);
  const change = doc?.kind === "change" ? doc : undefined;
  const kind = change?.changeKind === undefined ? undefined : kindBoundary(ws, wt, main, subject, change.changeKind, base, head);
  if (kind !== undefined) return kind;
  // reason: a change on a line stays within the line's paths, judged again on the rebased tree (BR-2716, D-207)
  const bounds = change?.line === undefined ? undefined : lineRefusal(ws.primary, wt, ws.mainline ?? main, subject, change.line, base, head);
  if (bounds !== undefined) return bounds;
  // reason: and every landing, chores too, keeps to the documents its target owns, judged again after the rebase (BR-2722)
  return ownedDocsRefusal(ws.primary, wt, ws.mainline ?? main, subject, change?.line, base, head);
}

/** Whether main's `kinds` differ between two commits; an error when either cannot be read (BR-2698). */
export function kindsChanged(ws: Workspace, from: string, to: string): boolean | { error: string } {
  const a = readKinds(configAt(ws, from)["kinds"]);
  const b = readKinds(configAt(ws, to)["kinds"]);
  if (!a.ok) return { error: `canon/config.yaml at ${from.slice(0, 9)}: ${a.error.message}` };
  if (!b.ok) return { error: `canon/config.yaml at ${to.slice(0, 9)}: ${b.error.message}` };
  return JSON.stringify(a.value) !== JSON.stringify(b.value);
}
