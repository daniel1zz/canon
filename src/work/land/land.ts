import { batchesTogether, landingPolicyOf } from "./config-keys.ts";
import { needSync, startDailySyncs, syncLine } from "../line/sync.ts";
import { changeMetaOfWorktree } from "../line/target.ts";
import { redMainPause, treeFacts } from "./red-main-pause.ts";
import { checkPolicyOf } from "../../knowledge/check/config-keys.ts";
import { configAt } from "../delegation/delegate.ts";
import { failedOnBranch } from "./checks/tested.ts";
import { contentRefusals, refusalsMessage } from "./finish/preflight.ts";
import { allHeld, waitForHeldIds } from "./checks/held-ids.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Say, Workspace } from "../workspace.ts";
import { type Finding } from "../../knowledge/check/check.ts";
import { bindToLander, claimOfWorktree, keepClaim, renewClaim, unbindFromLander } from "../claims/claims.ts";
import { batchRefusal, enter, entryHolder, failKeepingPlace, failIfActive, failParked, finishEntry, holdsTurn, keptUntil, landerOf, lanesOf, narrowLanes, requeue, settleLocked } from "./queue/queue.ts";
import { moveMainGuarded, snapshotDetail, withDesigner, workerLandingRefusal } from "./checks/delegation.ts";
import { selfProcess, sessionProcess, type Proc } from "../claims/liveness.ts";
import { noticeOverlaps } from "../session/overlap.ts";
import { remindLand } from "../../knowledge/changes/duplicates.ts";
import type { Change } from "../../knowledge/documents/model.ts";
import { branchSubject, choreIn, isChore } from "../session/subject.ts";
import { findDoc } from "../../knowledge/query/query.ts";
import { readCorpus } from "../../knowledge/documents/read.ts";
import { setMeta } from "../../knowledge/documents/write.ts";
import { approvalOf, gateRefusal } from "./owner-gate.ts";
import { isWorker } from "../delegation/worker.ts";
import { delegation } from "../delegation/records.ts";
import { passHeavyStep } from "../verify/heavy-step.ts";
import { duplicateHeadings, hasLessons, LESSONS_SECTION, linesSaid } from "../../knowledge/documents/templates.ts";
import { git, isClean } from "../../kernel/git.ts";
import { ensureWatcher, pathCanonReads, timingOf } from "../watch/watch.ts";
import { missingMessage, passesMeta, planClose } from "../execution/landing.ts";
import { runHooks } from "../hooks/hooks.ts";
import { changePort } from "../hooks/ports.ts";
import { forgetEnded } from "../verify/stop-groups.ts";
import { landingGroups, type LandOptions, type LandOutcome, type Running } from "./outcome.ts";
import { stopGroupsSync, TERM_WAIT_MS } from "../verify/stop-groups.ts";
import { changesIn, ownDiffId, rebaseInProgress } from "./worktree-state.ts";
import { checkDocumentsBeforeQueue, checkNow, CONTENT_REASONS, contentTree, repeatedRefusal } from "./repeat.ts";
import { counted, isSubagent, refusalsInARow, STALL_LIMIT, stallAdvice, stalled } from "./stall.ts";
import { keptNote, lostTurn, priorityNow, waitPollMs } from "./queue/wait.ts";
import { startWaiting, waitStep, type Waiter } from "./queue/step.ts";
import { park, parkingOn, unparkFrom, unparkTakeOver, type Parking } from "./park.ts";
import { reviveDispatcher } from "./revive.ts";
import { removeReviewTree } from "./checks/review-tree.ts";
import { findingDetail, verifyChange } from "./checks/steps.ts";
import { runLandingTests, tail, unreportedRelated } from "./checks/merged-tests.ts";
import { floorReports, floorScope, floorSkip, outsideSkipPaths, runFloor, treeFloor } from "./checks/floor.ts";
import { classify, laneConfigOf, laneNames, occupancyLine } from "./lanes.ts";
import { runLanes } from "./lane-tests.ts";
import { throughGate } from "./gate.ts";
import { RAISED, criticalityDetail } from "../../knowledge/accept/criticality.ts";
import { afterLand, closeLeftNote, closeSubject, finishLanding, reopen, acceptAddedDecisions, stampAddedReferences, type CloseCommit } from "./finish/finish.ts";
import { landBatch, landedInBatch, removeBatchWorktrees } from "./batch/batch.ts";
import { closeLight } from "./finish/light.ts";
import { pushMain } from "../remote/remote.ts";
import { settleInterrupted } from "./queue/interrupted.ts";
import { loadDetail } from "../session/load.ts";
import { closeRetired } from "../../knowledge/review/findings/findings.ts";
import { leaveOnLanding } from "./batch/groups.ts";
import { startBeater } from "./queue/beater.ts";
import { handOver, handOverSync, InstallWatch, takeOver, type Handover, type Reexec } from "./reexec.ts";
import { declinePreemption, PREEMPT_SIGNAL, preemptRequested, preemptedBy, stepBack } from "./queue/preempt.ts";
import { handedOff, recordExit } from "./detach.ts";
import { canonBuild } from "../../kernel/build.ts";
import { EXIT } from "../../invocation/command.ts";

/** What a landing that took its kept place back says it stopped for (BR-2177, BR-2368). */
const KEPT_AFTER = { conflict: "its conflict", timeout: "its timeout", killed: "it was stopped by a signal", abandoned: "another lander marked it abandoned" } as const;

/**
 * Landing (design §6): queue → rebase onto main → canon check → sources → review → before_land → floor →
 * compare-and-swap main. The only refusals are outcome guards (P4).
 */

/**
 * Lands the current worktree's branch on main: queue → rebase onto main → canon check → review → before_land → floor →
 * compare-and-swap main. Runs on the exact tree that becomes main.
 */
export async function land(ws: Workspace, opts: LandOptions, say: Say): Promise<LandOutcome> {
  const out = await landOnce(ws, opts, say);
  // reason: the refusal that makes a subagent's change reach the limit says at once to stop, not only the next landing (BR-2454)
  if (out.kind !== "refused" || !counted(out.reason) || !isSubagent(ws.actor)) return out;
  const last = ws.db.db.query<{ subject: string | null }, [string]>("SELECT subject FROM events WHERE actor = ? AND kind = 'land.refuse' ORDER BY id DESC LIMIT 1").get(ws.actor);
  const change = last?.subject ?? null;
  if (change === null || refusalsInARow(ws.db, change).length !== STALL_LIMIT) return out;
  return { ...out, message: `${out.message}\n${stallAdvice(change)}` };
}

async function landOnce(ws: Workspace, opts: LandOptions, say: Say): Promise<LandOutcome> {
  const wt = ws.root;
  const main = ws.config.main;
  const identity = choreIn(ws);
  if (!identity.ok) return { kind: "refused", reason: identity.error.code === "conflict" ? "claimed" : "environment", message: identity.error.message };
  // reason: a change on a line that depends on what main has done and its line has not syncs main into the line first (BR-2720, BR-2719)
  if (ws.line !== undefined && ws.mainline !== undefined) {
    const deps = changeMetaOfWorktree(wt)?.["depends_on"];
    const need = Array.isArray(deps) ? needSync(ws, ws.mainline, ws.line, deps.filter((d): d is string => typeof d === "string")) : [];
    if (need.length > 0) {
      say(`sync: ${need.join(", ")} landed on ${ws.mainline} and ${need.length === 1 ? "is" : "are"} not in ${main} yet; syncing ${ws.mainline} into ${main} first`);
      const synced = await syncLine(ws, ws.mainline, ws.line, say, { why: `${need.join(", ")} depended on` });
      if (synced.kind !== "synced" && synced.kind !== "up-to-date") {
        const why = synced.kind === "conflict" ? `it conflicts in ${synced.files.join(", ")} (resolve in ${synced.dir}, then canon line sync ${ws.line.name} --continue)` : synced.kind === "failed" ? `the merged tree fails ${synced.stage} (log: ${synced.log}; fix in ${synced.dir}, then canon line sync ${ws.line.name} --continue)` : synced.kind === "pending" ? `a sync waits in ${synced.dir} (canon line sync ${ws.line.name} --continue)` : synced.kind === "error" ? synced.message : synced.kind;
        return { kind: "refused", reason: "check", message: `this change depends on ${need.join(", ")}, which ${main} gets only by syncing ${ws.mainline} into it, and the sync did not finish: ${why} (BR-2720)` };
      }
    }
  }
  const initial = claimOfWorktree(ws.db, wt);
  if ((identity.value && initial && initial.subject !== identity.value) || (isChore(initial?.subject) && initial?.subject !== identity.value)) {
    return { kind: "refused", reason: "claimed", message: "worktree and claim identity disagree; resume the matching chore before landing" };
  }
  if (identity.value) {
    opts = { ...opts, finish: true };
    if (!initial) {
      const tip = git(wt, "rev-parse", "HEAD");
      const prior = ws.db.db.query<{ detail: string }, [string]>("SELECT detail FROM events WHERE kind = 'land.ok' AND subject = ? ORDER BY id DESC LIMIT 1").get(identity.value);
      const clean = isClean(wt);
      if (tip.ok && prior && (JSON.parse(prior.detail) as { sha?: string }).sha === tip.value && clean.ok && clean.value && git(wt, "merge-base", "--is-ancestor", tip.value, main).ok) {
        return finishLanding(ws, opts, say, { entry: 0, subject: identity.value, sha: tip.value });
      }
    }
  }
  const renewed = renewClaim(ws.db, wt, ws.actor, ws.config.claimLeaseMs, sessionProcess());
  // reason: another session's live claim is a claim conflict (recorded as claim.refuse, exit 5), not a landing check (BR-2104).
  if (!renewed.ok) return { kind: "refused", reason: "claimed", message: renewed.error.message };
  const claim = renewed.value;
  // reason: a landing started to take another one's queue entry over runs none of the steps before the queue, and records
  // nothing until it took the entry: the landing it takes over ran them, and its entry, close commit and claim binding are
  // taken as they are; takeOver checks the claim's subject is the handover's (BR-2704, BR-2307)
  const handover = opts.background?.handover;
  if (handover) return resumeHandedOver(ws, opts, say, handover, claim?.subject ?? identity.value ?? null);
  const currentBranch = git(wt, "symbolic-ref", "--quiet", "--short", "HEAD");
  const change = currentBranch.ok ? branchSubject(currentBranch.value) : undefined;
  if (change && !isChore(change) && (!claim || claim.subject !== change)) {
    const delegated = delegation(ws.db, change);
    const next = delegated && !delegated.ended
      ? `delegated to ${delegated.worker}; run canon work take ${change} --from ${delegated.worker}, then canon work start ${change}`
      : `run canon work start ${change}`;
    const reason = claim ? "claimed" : "no-claim";
    const message = `${change} has ${claim ? "a different claim in this worktree" : "no claim in this worktree"}; ${next}`;
    ws.db.event(ws.actor, "land.refuse", change, { reason, message });
    return { kind: "refused", reason, message };
  }
  const subject = claim?.subject ?? identity.value ?? null;
  // A previous landing from this worktree that was killed leaves no event; it is said and cleaned up first (BR-2309, D-58).
  const recovered = settleInterrupted(ws, say);
  // The previous landing reached main and was killed before it recorded that: it is recorded now, and nothing lands again (BR-2309).
  if (recovered) return finishLanding(ws, opts, say, { entry: 0, subject, sha: recovered.sha });
  if (identity.value && !claim) {
    const message = `${identity.value} has no claim; resume it with canon chore start ${identity.value}`;
    ws.db.event(ws.actor, "land.refuse", identity.value, { reason: "no-claim", message });
    return { kind: "refused", reason: "no-claim", message };
  }
  // A subagent's change refused three times in a row goes to the main agent before anything else runs (BR-2454, D-99).
  const stop = stalled(ws.db, ws.actor, subject);
  if (stop) {
    ws.db.event(ws.actor, "land.refuse", subject, { reason: "stalled", message: stop.message.slice(0, 2000), refusals: stop.refusals });
    return { kind: "refused", reason: "stalled", message: stop.message };
  }
  // Before anything slow, so a landing killed from here on is found by its process (BR-2307, D-58).
  const lander = selfProcess();
  ws.db.event(ws.actor, "land.start", subject, { pid: lander?.pid ?? null, pid_start: lander?.start ?? null, ...(opts.run !== undefined ? { run: opts.run } : {}) });
  // Every refusal, early or late, is recorded with its reason so a check's precision can be measured (P6, BR-2026).
  const early = (reason: Extract<LandOutcome, { kind: "refused" }>["reason"], message: string): LandOutcome => {
    ws.db.event(ws.actor, "land.refuse", subject, { reason, message: message.slice(0, 2000), diff: ownDiffId(wt, main) });
    return { kind: "refused", reason, message };
  };
  const branch = git(wt, "rev-parse", "--abbrev-ref", "HEAD");
  if (!branch.ok || branch.value === "HEAD" || branch.value === main) {
    return early("on-main", `land runs from a change worktree on its own branch, not from ${main} or a detached HEAD`);
  }
  if (!ws.config.floor) return early("no-floor", "canon/config.yaml has no `floor` command; nothing proves the tree is sound");
  // reason: while main fails its background floor only the fix lands, so nothing more is built on a broken main; main's own
  // config decides, so a change cannot turn the pause off for itself (BR-2644, D-164)
  // reason: before the queue the branch's own changes are judged, from its merge base with main; a landing let through
  // because the floor skips all it changes is judged again on its own diff after the rebase (BR-2644, BR-2164)
  const paused = redMainPause(ws, wt, main, subject, undefined, "HEAD");
  if (paused?.kind === "wait") return early("red-main", paused.message);
  if (paused?.kind === "skip-only") say(`note: ${paused.note}; it is judged again after the rebase`);
  // reason: with lanes the pause is judged again when the turn comes, on the lanes the entry holds then (BR-2677, BR-2674)
  if (paused?.kind === "lane-free") say(`note: ${paused.note}; it is judged again when its turn comes`);
  const clean = isClean(wt);
  if (!clean.ok || !clean.value) return early("dirty", "the worktree has uncommitted changes; commit them first");
  // reason: a run canon work test left failing on this branch may be stale or an environment fluke, and the landing runs
  // the tests this change makes relevant itself (BR-2542); it is said as a note, never refused (BR-2463, D-139)
  const left = failedOnBranch(ws.db, wt, main);
  if ("error" in left) {
    say(`note: cannot read this branch's commits to check what canon work test left failing: ${left.error}; the landing goes on (BR-2463)`);
  } else if (left.files.length > 0 || left.typecheck !== null) {
    const what = [...(left.files.length > 0 ? [`${left.files.length} test file(s) failed: ${left.files.join(", ")}`] : []), ...(left.typecheck !== null ? [`the typecheck exited ${left.typecheck}`] : [])].join("; ");
    const rerun = left.files.length > 0 ? `canon work test ${left.files.join(" ")}` : "canon work test";
    say(`note: canon work test on this branch left failures not run again since: ${what}; the landing goes on and runs the tests this change makes relevant itself (BR-2542, BR-2463); to clear this, run them again: ${rerun}`);
  }
  // reason: a document this landing adds states the fields its type wants at creation, whatever made the file (BR-2624, D-159);
  // refused before queueing, since the content alone decides it and canon doc set fixes it in place
  // reason: every refusal the content alone decides is said in one landing, before the related tests and the queue (BR-2634)
  const pre = contentRefusals(ws, wt, main, subject, opts.finish === true);
  if ("error" in pre) return early("environment", pre.error);
  for (const n of pre.notes) say(n);
  if (pre.refusals.length > 0) {
    const now = opts.finish ? checkNow(ws, wt, main) : undefined;
    const message = refusalsMessage(pre.refusals, now?.ok ? now.findings : []);
    ws.db.event(ws.actor, "land.refuse", subject, { reason: pre.refusals[0]!.reason, message: message.slice(0, 2000), diff: ownDiffId(wt, main), refusals: pre.refusals.map((r) => r.reason) });
    return { kind: "refused", reason: pre.refusals[0]!.reason, message };
  }

  // reason: a refusal its content and main alone decide comes again on the same content and main; said now, without
  // waiting a turn in the queue (BR-2388, #154). Before the close commit, so there is nothing to take back.
  const tip = git(wt, "rev-parse", main);
  const tree = contentTree(wt, subject);
  const repeat = tip.ok && tree !== undefined ? repeatedRefusal(ws.db, subject, { tree, main: tip.value }) : undefined;
  if (repeat) {
    // reason: canon check runs again now; what it found then may be gone (a test report written since), and then the landing queues;
    // a check that cannot run here queues too, and the landing's own check in its turn reports why (BR-2388)
    const now = checkNow(ws, wt, main);
    // reason: references only another change's branch has are waited for below, not refused again here (BR-2714)
    if (now.ok && now.findings.length > 0 && !allHeld(ws, subject, now.findings)) {
      const message = `canon check: ${now.findings.length} finding(s)`;
      ws.db.event(ws.actor, "land.refuse", subject, { reason: "check", message, diff: ownDiffId(wt, main), tree, main: tip.ok ? tip.value : null, repeat_of: repeat.event, ...findingDetail(now.findings) });
      return { kind: "refused", reason: "check", message: `nothing changed since the landing refused at ${repeat.at} (event ${repeat.event}), and canon check still finds what it found: refused before queueing; fix the findings, then land again\n${message}`, findings: now.findings };
    }
  }

  const laneConfig = laneConfigOf(configAt(ws, main), wt);
  if (!laneConfig.ok) return early("bad-config", `canon/config.yaml on ${main}: ${laneConfig.error.message}`);
  let documents = checkDocumentsBeforeQueue(ws);
  if (!documents.ok) return early("environment", documents.message);
  // reason: a reference to an id only another change's branch has so far waits for that change, outside the queue, instead of being refused (BR-2714, D-206)
  if (documents.findings.length > 0) {
    const held = await waitForHeldIds(ws, say, subject, documents.findings, opts.timeoutMs, () => checkDocumentsBeforeQueue(ws));
    if (held.kind === "refused" || held.kind === "timeout") return early("check", held.message);
    if (held.kind === "waited") {
      documents = checkDocumentsBeforeQueue(ws);
      if (!documents.ok) return early("environment", documents.message);
    }
  }
  if (documents.findings.length > 0) {
    const message = `canon check: ${documents.findings.length} document finding(s)`;
    ws.db.event(ws.actor, "land.refuse", subject, { reason: "check", message, diff: ownDiffId(wt, main), tree, main: tip.ok ? tip.value : null, ...findingDetail(documents.findings) });
    return { kind: "refused", reason: "check", message, findings: documents.findings };
  }
  return guarded(ws, say, subject, lander, {}, async (h) => {
    // reason: the landing runs the test files the change makes relevant that have no report of their content yet, so a test
    // the session did not run is run here rather than refused as unreported; before the close commit, so the pass records
    // read these reports (BR-2542, D-141). A file canon work test already ran has its report and is not run again.
    const related = unreportedRelated(ws, wt);
    if (!related.ok) return early("environment", `the related test files could not be listed: ${related.error.message}`);
    if (related.value.files.length > 0 && related.value.testCommand) {
      const runs = await runLandingTests(ws, wt, related.value.testCommand, related.value.files, landingGroups(h.running), ws.config.testJobs, say);
      for (const r of runs) say(`tested ${r.file} before landing, as it had no report of its content: ${r.exitCode === 0 ? "pass" : "fail"}`);
      const broken = runs.find((r) => r.exitCode !== 0);
      if (broken) return early("tests", `${broken.file} fails (BR-2542): the landing ran it as this change makes it relevant and canon work test had not run its content; fix it, then land again:\n${tail(broken.output)}`);
    }
    // The close commit lands with the work, so the tree that is tested is the tree that becomes main (BR-2106);
    // a landing that does not reach main takes it back out, so the change never says done without landing (BR-2018).
    if (opts.finish) {
      if (!subject) return early("no-claim", "--finish needs a claimed change; this worktree holds none");
      const corpus = readCorpus(wt, ws.config.types, ws.config).corpus;
      const doc = findDoc(corpus, subject);
      if (!isChore(subject) && doc?.kind !== "change") return early("check", `${subject}: its Change document is missing; this is not a chore`);
      if (doc?.kind === "change" && doc.status === "open") {
        // reason: lessons are known when the work ends, so closing is where they are required; old closed changes stay valid (BR-2161, D-24)
        // reason: a second ## 教训 is never read, so "not filled" would point at the wrong copy (BR-2161, BR-2596)
        const twice = duplicateHeadings(readFileSync(join(wt, doc.path), "utf8")).find((h) => h.heading === LESSONS_SECTION);
        if (twice) return early("lessons", `${subject}: ${LESSONS_SECTION} appears on lines ${linesSaid(twice.lines)} of ${doc.path}; canon reads only the first, so merge them into one section; commit, then land --finish again`);
        // reason: the check before the queue already judged an unfilled ## 教训 by main's policies.checks.lessons (BR-2641)
        const lessonsPolicy = checkPolicyOf(configAt(ws, main), wt);
        if (!lessonsPolicy.ok) return early("config", `canon/config.yaml on ${main}: ${lessonsPolicy.error.message}`);
        if (!hasLessons(doc.body) && lessonsPolicy.value.lessons === "refuse") return early("lessons", `${subject} has no filled ${LESSONS_SECTION} section: write each lesson this work found and where it went (a mechanism's id, 只靠文字：<原因>, or 待负责人确认是否固化), or 无 when there is none; commit, then land --finish again`);
        // reason: a light delegation whose branch changed what tests cover was delegated past the load; said, never refused (BR-2632)
        const delegated = delegation(ws.db, subject);
        if (delegated && delegated.ended === null && delegated.light !== null) {
          // reason: the branch's own changes, not what main gained since it branched (BR-2632)
          const fork = git(wt, "merge-base", main, "HEAD");
          const heavy = outsideSkipPaths(wt, fork.ok ? fork.value : main, "HEAD");
          if (heavy.length > 0) say(`note: ${subject} was delegated light (${delegated.light}) but changes ${heavy.length} path(s) outside floor_skip_paths, which tests cover (${heavy.slice(0, 5).join(", ")}${heavy.length > 5 ? ", …" : ""}); delegate implementation work without --light`);
        }
        // reason: the owner asked to see it before it is done; only this change's finishing waits, a landing without --finish goes on (BR-2616, D-158)
        if (doc.ownerGate !== undefined) {
          const approval = approvalOf(ws.db, subject, doc.ownerGate);
          if (!approval.approved) return early("owner-gate", gateRefusal(subject, doc.ownerGate, approval, isWorker(ws.actor)));
        }
        // reason: a rule without evidence lands with no pass record, so it shows as 待重新执行; said here and listed by
        // canon work due until it is executed, never refused (BR-2241, D-141, D-139)
        const planned = planClose(ws.db, ws.config, wt, ws.config.main, corpus, doc);
        if ("error" in planned) return early("environment", `the pass records could not be computed: ${planned.error}`);
        if (planned.missing.length > 0) {
          say(missingMessage(subject, planned.missing));
          ws.db.event(ws.actor, "execution.unverified", subject, { rules: planned.missing.map((m) => m.id) });
        }
        // reason: evidence that is only comments passes, but the session and the reviewer are told what it is (BR-2241, #250)
        for (const [id, r] of Object.entries(planned.records)) if (r.method === "test-comment") say(`evidence: ${id}: its named tests changed only in comment or blank lines; recorded as test-comment, not as new behaviour evidence`);
        // reason: a file write or git commit that fails is an environment error, not a check's verdict (BR-2193).
        // setMeta fails before it writes, so the file is left as it is: whatever is in it now is someone else's edit (issue #80).
        // reason: passes is replaced whole, so a record written by hand never survives the close (BR-2242)
        const s = setMeta(wt, doc, { status: "done", passes: passesMeta(planned.records) });
        if (!s.ok) return early("environment", `the close commit could not be made: ${s.error.message}`);
        git(wt, "add", doc.path);
        const c = git(wt, "commit", "-q", "-m", closeSubject(subject));
        if (!c.ok) {
          git(wt, "reset", "-q", "--", doc.path);
          // reason: never written back: no check-then-write is atomic across processes, so any rollback could overwrite
          // an edit saved after its check; the file keeps status: done uncommitted and the message says what to do (BR-2229, issue #82).
          return early("environment", `the close commit could not be made: ${c.error.message}\n${closeLeftNote(doc.path)}`);
        }
        h.close = { subject, doc: subject, path: doc.path, stamped: [] };
      } else if (isChore(subject)) {
        // reason: a chore is a light change; its change file and C number are written here, in its close commit with
        // the work, so main gets no open commit and a chore that never lands leaves nothing on main (BR-2458, D-148, D-150)
        const made = closeLight(ws, wt, subject, corpus, say);
        if (!made.ok) return early("environment", made.error.message);
        h.close = made.value;
      }
    }

    // reason: before_land checks that judge the change's own content refuse here, before the queue, so such a refusal never
    // holds the turn; the turn runs them again on the tree that becomes main (BR-2652, BR-2057, D-168)
    if (ws.config.hooks.before_land.length > 0) {
      const fork = git(wt, "merge-base", main, "HEAD");
      const headNow = git(wt, "rev-parse", "HEAD");
      if (!fork.ok) return early("environment", `before_land could not be run before the queue: ${fork.error.message}`);
      if (!headNow.ok) return early("environment", `before_land could not be run before the queue: ${headNow.error.message}`);
      const env = { CANON_BASE: fork.value, CANON_HEAD: headNow.value, CANON_BRANCH: branch.value, CANON_HOOK_PREVIEW: "1", CANON_TARGET: main };
      const failed = await runHooks({ db: ws.db, actor: ws.actor, event: "before_land", change: subject, cwd: wt, env, port: changePort(ws, subject), preview: true }, ws.config.hooks.before_land, say, true, landingGroups(h.running));
      forgetEnded(landingGroups(h.running));
      if (failed) return early("hook", `before_land \`${failed.command}\` exited ${failed.exit} before the queue, on this branch as committed (BR-2652); if it passes only once rebased onto ${main}, rebase and land again\n${failed.output}`);
    }
    // Same-file overlap with other changes in flight: a notice only, never a refusal (BR-2062).
    noticeOverlaps(ws, wt, subject, "land", say);
    // reason: what this change touched is compared with what unfinished changes wrote down; a reminder, never a refusal (BR-2657, D-171, D-139)
    if (subject !== null && !isChore(subject)) {
      const own = readCorpus(wt, ws.config.types, ws.config).corpus.docs.find((d): d is Change => d.kind === "change" && d.id === subject);
      remindLand(ws, wt, subject, own, say);
    }
    // A landing whose changes lie in one floor scope goes ahead of the full-floor landings not yet started (BR-2399, D-82).
    const forkPoint = git(wt, "merge-base", main, "HEAD");
    const scopedNow = forkPoint.ok && timingOf(wt) !== "after" && floorScope(wt, forkPoint.value, "HEAD") !== undefined;
    // reason: the lanes are main's, so a change cannot pick its own (BR-2672); entries in different lanes land side by side (BR-2673, BR-2674, D-174)
    let lanes: string[] | undefined;
    if (laneConfig.value) {
      if (!forkPoint.ok) return early("environment", `the lanes this landing occupies could not be worked out: ${forkPoint.error.message}`);
      const occupied = classify(wt, laneConfig.value, ws.config, forkPoint.value, "HEAD");
      if (!occupied.ok) return early("environment", occupied.error.message);
      say(occupancyLine(occupied.value));
      lanes = laneNames(laneConfig.value, occupied.value);
    }
    const entered = enter(ws.db, wt, subject, ws.actor, lander, scopedNow, lanes, ws.line ? ws.config.main : undefined);
    h.entry = entered.id;
    const entry = entered.id;
    // reason: recorded under the queue entry, so a leader batching this landing finds it too (BR-2543)
    if (opts.critical !== undefined) ws.db.event(ws.actor, RAISED, subject, { entry, reason: opts.critical });
    if (entered.kept) say(`back in the landing queue at the place it kept after ${KEPT_AFTER[entered.kept.after]} (queue entry ${entry}, ${Math.round(entered.kept.resolveMs / 1000)}s after it stopped)`);
    // The claim names this lander until the landing ends, so the session exiting meanwhile frees it to no one (BR-2142, issue #17).
    h.bound = lander ? bindToLander(ws.db, wt, ws.actor, lander) : undefined;
    const reexec = reexecOf(opts, lander, h);
    const parking = parkingOf(opts, lander, h);
    const out = await queueAndLand(ws, opts, say, { entry, subject, branch: branch.value, running: h.running, close: h.close, ...(reexec ? { reexec } : {}), ...(parking ? { park: parking } : {}) });
    // After the turn has ended, so a slow remote holds up no other landing; a failed push leaves this landing landed (BR-2259, BR-2260).
    if (out.kind === "landed") pushMain(ws, say);
    return out;
  });
}

/**
 * The landing a newly installed canon started to take a waiting landing over (BR-2704): takes its queue entry, close commit
 * and claim binding over, then waits on at the same place, until the same deadline. When it cannot take them over it says
 * why and exits 4 with no exit code in the run, which stays the old landing's: the old landing keeps waiting (BR-2022).
 */
async function resumeHandedOver(ws: Workspace, opts: LandOptions, say: Say, handover: Handover, subject: string | null): Promise<LandOutcome> {
  const branch = git(ws.root, "rev-parse", "--abbrev-ref", "HEAD");
  const lander = selfProcess();
  // reason: a parked landing is taken back from the landing dispatcher that started this process (BR-2709); a handover
  // file without park is a landing that handed itself over to a newly installed canon (BR-2704)
  const parked = handover.park !== undefined;
  const from = parked ? unparkFrom() : undefined;
  const at = opts.run !== undefined && branch.ok ? { subject, branch: branch.value, lander, run: opts.run } : undefined;
  const taken = at ? (parked ? unparkTakeOver(ws, handover, from, at) : takeOver(ws, handover, at)) : undefined;
  if (!taken?.ok) {
    const why = taken ? taken.error.message : opts.run === undefined ? "it is not a background landing" : `its branch cannot be read: ${branch.ok ? "" : branch.error.message}`;
    console.error(parked ? `canon: this canon (${canonBuild()}) did not take queue entry ${handover.entry} from the landing dispatcher${from ? ` (process ${from.pid})` : ""}: ${why}` : `canon: this canon (${canonBuild()}) did not take over the landing waiting as process ${handover.from.pid}: ${why}`);
    process.exit(EXIT.env);
  }
  // reason: the run's exit code is this process's from here on; until it took the entry over the run was the old landing's (BR-2390, BR-2704)
  recordExit(opts.run!);
  const t = taken.value;
  const turn = "turn" in t && t.turn === true;
  if (parked) say(`canon: took queue entry ${t.entry} back from the landing dispatcher (process ${from!.pid}) to go on with it (canon ${canonBuild()})`);
  else say(`canon: took over queue entry ${t.entry} from process ${handover.from.pid} (canon ${handover.build}) with the newly installed canon (${canonBuild()}); it keeps waiting at the same place`);
  return guarded(ws, say, subject, lander, { entry: t.entry, close: t.close, bound: t.binding }, async (h) => {
    const reexec = reexecOf(opts, lander, h);
    const parking = parkingOf(opts, lander, h);
    const out = await queueAndLand(ws, opts, say, { entry: t.entry, subject, branch: handover.branch, running: h.running, close: h.close, resume: { deadline: t.deadline, queued: t.queued, turn }, ...(reexec ? { reexec } : {}), ...(parking ? { park: parking } : {}) });
    if (out.kind === "landed") pushMain(ws, say);
    return out;
  });
}

/**
 * What a background landing needs to hand itself over to a newly installed canon while it waits (BR-2704); undefined for
 * a landing in the caller's process, or when the installed file or this process's start could not be read.
 */
function reexecOf(opts: LandOptions, lander: Proc | undefined, h: Held): Reexec | undefined {
  const bg = opts.background;
  if (opts.run === undefined || !bg?.installed || !lander) return undefined;
  return { watch: new InstallWatch(bg.installed), run: opts.run, argv: bg.argv, lander, binding: () => h.bound };
}

/**
 * What a background landing needs to park with the landing dispatcher while it waits (D-197, BR-2707); undefined for a
 * landing in the caller's process, when this process's start could not be read, or with parking turned off.
 */
function parkingOf(opts: LandOptions, lander: Proc | undefined, h: Held): Parking | undefined {
  const bg = opts.background;
  if (opts.run === undefined || !bg || !lander || !parkingOn()) return undefined;
  return { run: opts.run, argv: bg.argv, lander, binding: () => h.bound, notBefore: 0, onPark: (run) => { h.parkRun = run; } };
}

/** What a landing holds once it has made them, which its signal handler and its end give back (BR-2099, BR-2018, BR-2142). */
interface Held {
  close: CloseCommit | undefined;
  entry: number | undefined;
  bound: ReturnType<typeof bindToLander> | undefined;
  readonly running: Running;
  /** The run directory while this landing asks the dispatcher to take its entry (BR-2707). */
  parkRun?: string | undefined;
}

/**
 * Runs `body` with the landing's signal handler registered and, at its end, its close commit taken back unless it landed
 * and its claim unbound from the lander (BR-2099, BR-2018, BR-2142). A landing that took another one's queue entry
 * over (BR-2704) runs under the same guard.
 */
async function guarded(ws: Workspace, say: Say, subject: string | null, lander: Proc | undefined, held: Partial<Held>, body: (h: Held) => Promise<LandOutcome>): Promise<LandOutcome> {
  const wt = ws.root;
  const h: Held = { close: held.close, entry: held.entry, bound: held.bound, running: { groups: new Set() } };
  // reason: the turn waits for the machine load once, before its first heavy step: the test files it runs itself or the floor, and not at all when it runs neither (BR-2630)
  let gated: ReturnType<NonNullable<Running["gate"]>> | undefined;
  h.running.gate = () => (gated ??= passHeavyStep(ws, { kind: "land", subject: subject ?? ws.actor, worktree: wt, say }));
  // A lander killed by a signal (a tool timeout, Ctrl-C) gives its turn up at once and leaves no rebase half done (BR-2099).
  // reason: registered before the close commit, so a signal while it is made or before the landing queues still takes it back (BR-2018).
  const onSignal = (signal: NodeJS.Signals) => {
    // reason: first, before any git step: a before_land command's child left running kept editing the worktree after
    // the landing ended (#262). SIGTERM before SIGKILL lets a tool put back what it changed (BR-2099, BR-2304).
    const stopped = stopGroupsSync([...(h.running.groups ?? [])]);
    if (stopped.killed) say(`sent SIGKILL to what the landing started, still running ${TERM_WAIT_MS / 1000} s after SIGTERM`);
    if (stopped.left.length > 0) say(`process group(s) the landing started still run after SIGKILL: ${stopped.left.join(", ")}; stop them with kill -KILL -<group>`);
    const left = stopped.left.length > 0 ? { left_running: stopped.left } : {};
    h.running.review?.kill(); // a reviewer left running would keep spending after the landing ended (BR-2296)
    // reason: process.exit skips the batch's finally, so its temporary worktree is removed here (BR-2099, BR-2172).
    if (h.running.reviewTree !== undefined) removeReviewTree(ws, h.running.reviewTree); // after the review's process group is stopped (BR-2216)
    if (h.entry !== undefined) removeBatchWorktrees(ws, h.entry); // reason: a parallel batch has a worktree per member beside it (D-188)
    const aborted = rebaseInProgress(wt) && git(wt, "rebase", "--abort").ok;
    // A signal after main moved leaves the landed entry as it is: the landing happened.
    // reason: an interruption, not a check's verdict, so it is its own event kind and no check in `canon stats` (BR-2067).
    // reason: only while this lander still owns the entry; a later landing may have taken it back as its kept place (BR-2177, issue #45).
    if (h.entry === undefined) {
      // reason: BR-2307 ends a landing with land.killed; the lander never reaches this before queueing today, but an await added before enqueue would (D-58).
      ws.db.event(ws.actor, "land.killed", subject, { signal, rebaseAborted: aborted, ...left });
      if (h.close) reopen(wt, h.close, say);
    } else if (waitWhileLocked(ws, h.entry, say) && (failIfActive(ws.db, h.entry, "killed", lander ?? null, ws.config.landKeepPlaceMs) || stopParking(ws, h))) {
      // reason: the entry keeps its place for this change's next landing from this worktree, like a timeout (BR-2368, D-75).
      const until = keptUntil(ws.db, h.entry);
      if (until) say(`landing stopped by ${signal}; this landing keeps its place in the queue until ${until}: landing again from this worktree before then puts it back ahead of the landings queued after it`);
      ws.db.event(ws.actor, "land.killed", subject, { signal, rebaseAborted: aborted, ...(until ? { keeps_place_until: until } : {}), ...left });
      if (h.close) reopen(wt, h.close, say);
    } else {
      // reason: a leader may have refused this entry in its batch before this lander read it; the change did not land,
      // so its close commit is taken back here as the refusal would have done (BR-2173, BR-2018, #98).
      const refused = batchRefusal(ws.db, h.entry);
      if (refused !== undefined) {
        ws.db.event(ws.actor, "land.refuse", subject, { reason: refused.reason, message: refused.message.slice(0, 2000), signal });
        if (h.close) reopen(wt, h.close, say);
      }
    }
    if (h.bound) unbindFromLander(ws.db, h.bound);
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  // A P0 entry asks this landing to step back (BR-2724): it declines once it has started moving main or cannot hand its
  // entry over; otherwise it cleans up as for a signal (BR-2099) but keeps its close commit, puts its entry back to waiting
  // at the same id and hands it to a new process on the same run. Synchronous, so the landing's steps cannot go on meanwhile.
  const onPreempt = () => {
    const entry = h.entry;
    if (entry === undefined || !lander) return;
    const decline = (why: string) => {
      declinePreemption(ws.db, ws.actor, entry, subject, why);
      say(`canon: a P0 landing asked this one to step back; it goes on: ${why}`);
    };
    if (!preemptRequested(ws.db, entry, lander)) return decline("it is in the gate that moves main or in a batch");
    if (h.running.finishing) return decline("it has started moving main");
    const restart = h.running.restart;
    if (!restart) return decline("it is not a background landing that can hand its queue entry to a new process");
    const by = preemptedBy(ws.db, entry);
    const stopped = stopGroupsSync([...(h.running.groups ?? [])]);
    if (stopped.left.length > 0) say(`process group(s) the landing started still run after SIGKILL: ${stopped.left.join(", ")}; stop them with kill -KILL -<group>`);
    h.running.review?.kill();
    if (h.running.reviewTree !== undefined) removeReviewTree(ws, h.running.reviewTree);
    removeBatchWorktrees(ws, entry);
    if (rebaseInProgress(wt)) git(wt, "rebase", "--abort");
    // reason: the next turn rebases from the branch as it was before this one and stamps the close commit again (BR-2244)
    if (h.running.turnBefore !== undefined) git(wt, "reset", "-q", "--keep", h.running.turnBefore);
    const back = stepBack(ws.db, ws.actor, entry, lander, subject, "turn");
    if (back && handOverSync(ws, restart.reexec, { ...restart.standing, deadline: Date.now() + restart.timeoutMs }, say)) {
      say(`canon: interrupted by ${by ?? "a P0 landing"} (P0); back in the queue at its place (entry ${entry}), it lands again after that change`);
      // reason: the claim binding moved to the new process with the entry (BR-2704), so it is not unbound here
      handedOff();
    }
    // reason: the entry keeps its place for this change's next landing from this worktree, as a stopped landing's does (BR-2368, BR-2724)
    failIfActive(ws.db, entry, "killed", lander, ws.config.landKeepPlaceMs);
    const until = keptUntil(ws.db, entry);
    ws.db.event(ws.actor, "land.killed", subject, { signal: PREEMPT_SIGNAL, preempted: true, ...(until ? { keeps_place_until: until } : {}), ...(stopped.left.length > 0 ? { left_running: stopped.left } : {}) });
    if (h.close) reopen(wt, h.close, say);
    if (h.bound) unbindFromLander(ws.db, h.bound);
    say(`canon: interrupted by ${by ?? "a P0 landing"} (P0), but no process took this landing's place in the queue${until ? `; landing again from this worktree before ${until} puts it back at its place` : ""}`);
    process.exit(EXIT.env);
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  process.on(PREEMPT_SIGNAL, onPreempt);
  let out: LandOutcome | undefined;
  try {
    out = await body(h);
    return out;
  } finally {
    if (h.close && out?.kind !== "landed") reopen(wt, h.close, say);
    if (h.bound) unbindFromLander(ws.db, h.bound);
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
    process.off(PREEMPT_SIGNAL, onPreempt);
  }
}

/**
 * A signal while the landing asks the dispatcher to take its entry, after the dispatcher took it (BR-2707, BR-2099):
 * the parked entry is given up as the landing would give up its own, and the claim bound to the dispatcher goes back to
 * the session process. False when the landing was not parking or the entry is not parked under its run.
 */
function stopParking(ws: Workspace, h: Held): boolean {
  if (h.parkRun === undefined || h.entry === undefined) return false;
  const holder = entryHolder(ws.db, h.entry);
  if (!failParked(ws.db, h.entry, h.parkRun, ws.config.landKeepPlaceMs)) return false;
  if (h.bound && holder?.pid != null && holder.pidStart !== null) unbindFromLander(ws.db, { ...h.bound, lander: { pid: holder.pid, start: holder.pidStart } });
  return true;
}

/**
 * A lander signalled while its leader has it locked in a batch (BR-2172) waits here until the batch is settled: main
 * moved with it (landed, its close commit stays) or did not (it is waiting again, so the handler gives the entry up
 * and takes the close commit back itself). Neither it nor the leader decides alone at one instant, so a member still
 * alive when the leader looks is never skipped by both (BR-2099, BR-2018, issue #43). Blocking on purpose: nothing else
 * of this landing runs meanwhile. Always true, so it reads as a step of the handler's condition.
 */
function waitWhileLocked(ws: Workspace, entry: number, say: Say): true {
  let said = false;
  // reason: bounded by the leader: settleLocked frees this entry once the leader stops landing, dies or stops beating (BR-2173).
  while (settleLocked(ws.db, entry, ws.config.landerStaleMs) === "locked") {
    if (!said) say("signal received while this landing is locked in a batch whose leader is moving main; waiting for the batch to settle");
    said = true;
    Bun.sleepSync(50);
  }
  return true;
}

async function queueAndLand(ws: Workspace, opts: LandOptions, say: Say, t: Turn): Promise<LandOutcome> {
  const wt = ws.root;
  // reason: document preflight may outlast a short lease; refresh before the first queued await (BR-2108).
  keepClaim(ws.db, wt, ws.actor, ws.config.claimLeaseMs);
  // The claim stays renewed for as long as this landing waits and runs, so it cannot expire under it (BR-2108).
  const keep = setInterval(() => keepClaim(ws.db, wt, ws.actor, ws.config.claimLeaseMs), Math.min(60_000, Math.max(50, ws.config.claimLeaseMs / 3)));
  try {
    return await waitAndLand(ws, opts, say, t);
  } finally {
    clearInterval(keep);
  }
}

async function waitAndLand(ws: Workspace, opts: LandOptions, say: Say, t: Turn): Promise<LandOutcome> {
  const wt = ws.root;
  const main = ws.config.main;
  const { entry, subject } = t;
  const s = startWaiting(t.resume?.deadline ?? Date.now() + opts.timeoutMs, t.resume?.queued ?? Date.now());
  const poll = waitPollMs(ws.config.landerStaleMs);
  const w: Waiter = { db: ws.db, entry, wt, main, staleMs: ws.config.landerStaleMs, keepMs: ws.config.landKeepPlaceMs, actor: ws.actor };
  // reason: a landing the dispatcher took the turn for starts with its turn; the dispatcher recorded land.turn (BR-2709, BR-2122)
  let turnTaken = t.resume?.turn === true;
  // reason: with lanes a landing goes back to waiting at its place when its lanes grew on the rebased tree (BR-2674) or its
  // lane result went stale in the gate (BR-2676); the time it spent in its turn does not count toward the timeout
  for (;;) {
  while (!turnTaken) {
    const step = waitStep(w, s, priorityNow(ws), say, { hint: "; the landing goes on in the background: a timeout or Ctrl-C only stops following it, canon work land again follows it, --stop stops it" });
    // reason: a parked entry ahead lost its dispatcher; it is started again rather than the entry skipped (BR-2098, BR-2710)
    if (step.turn.revive) reviveDispatcher(ws.db, ws.primary);
    if (step.kind === "lost") return lostTurn(ws, subject, wt, step.state, "queue");
    if (step.kind === "landed") return landedInBatch(ws, opts, say, { entry, subject }, step.by);
    if (step.kind === "refused") {
      ws.db.event(ws.actor, "land.refuse", subject, { reason: step.by.reason, message: step.by.message.slice(0, 2000), batched_by: step.by.leader, diff: ownDiffId(wt, main) });
      return { kind: "refused", reason: step.by.reason, message: step.by.message };
    }
    if (step.kind === "mine") {
      // How long this lander waited in the queue, separate from how long its floor takes (BR-2122).
      // reason: the machine load at the turn lets canon work start say how long turns take when it is this busy (BR-2400)
      ws.db.event(ws.actor, "land.turn", subject, { entry, waited_ms: Date.now() - s.queued, ...loadDetail() });
      turnTaken = true;
      break;
    }
    if (step.kind === "conflict") {
      const found = `while waiting to land: a merge with ${main} ${step.tip.slice(0, 9)} conflicts in: ${step.files.join(", ")}\nResolve with \`git rebase ${main}\` in ${wt}, then land again.`;
      const until = failKeepingPlace(ws.db, entry, `conflict: ${found.slice(0, 500)}`, ws.config.landKeepPlaceMs);
      const message = found + keptNote(until);
      ws.db.event(ws.actor, "land.refuse", subject, { reason: "conflict", message: message.slice(0, 2000), early: true, diff: ownDiffId(wt, main), ...(until ? { keeps_place_until: until } : {}) });
      return { kind: "refused", reason: "conflict", message };
    }
    if (step.kind === "timeout") {
      // reason: a landing that gave up waiting keeps its place for its own next landing, like a conflict (BR-2368, D-75).
      const until = failKeepingPlace(ws.db, entry, "timeout", ws.config.landKeepPlaceMs);
      ws.db.event(ws.actor, "land.refuse", subject, { reason: "timeout", ahead: step.ahead, diff: ownDiffId(wt, main), ...(until ? { keeps_place_until: until } : {}) });
      return { kind: "timeout", ahead: step.ahead, ...(until ? { keepsPlaceUntil: until } : {}) };
    }
    if (!step.batched) {
      // reason: only here, waiting with the turn not come and in no batch, is nothing of the landing under way, so only here
      // does it park with the landing dispatcher (D-197, BR-2707) or, when it does not, hand over to a newly installed
      // canon; parking comes first (BR-2704)
      const standing = { entry, subject, branch: t.branch, close: t.close !== undefined, deadline: s.deadline, queued: s.queued };
      if (t.park && Date.now() >= t.park.notBefore) {
        t.park.onPark(t.park.run);
        const parked = await park(ws, t.park, standing, say);
        if (parked) handedOff();
        t.park.onPark(undefined);
      }
      // reason: a stat per poll, no process (BR-2704)
      const installed = t.reexec?.watch.due();
      if (installed && t.reexec && (await handOver(ws, t.reexec, installed, standing, t.running, say))) handedOff();
    }
    await Bun.sleep(poll);
  }

  // reason: from here a P0 entry may interrupt this landing, which then hands its entry to a new process (BR-2724); also a
  // turn the dispatcher took for it (BR-2709)
  if (t.reexec) t.running.restart = { reexec: t.reexec, standing: { entry, subject, branch: t.branch, close: t.close !== undefined, queued: s.queued }, timeoutMs: opts.timeoutMs };
  // The heartbeat runs from the moment this lander has its turn until the landing ends, through the floor,
  // the review and before_land, so a slow step never makes a later lander think this one died (BR-2049).
  // reason: from a worker thread, so one long synchronous step (a git rebase, a worktree's checkout hooks) cannot hold
  // it back the way it holds back a timer on this thread (BR-2049, #380)
  const beat = startBeater(ws.db.db, entry, Math.min(30_000, Math.max(50, ws.config.landerStaleMs / 3)));
  const began = Date.now();
  let result: LandOutcome | "again";
  try {
    result = await landTurn(ws, opts, say, t);
  } finally {
    beat.stop();
  }
  if (result !== "again") return result;
  s.deadline += Date.now() - began;
  s.lastAhead = -2;
  s.lastWaiting = "";
  turnTaken = false;
  }
}

/**
 * Puts the branch back to `before`, the commit it had when this turn began, so the next turn rebases from it and the
 * close commit's records are written again on top of it (BR-2244, BR-2440); the close commit forgets what this turn
 * stamped into it. The worktree is clean here: the turn checked it, and the rebase and the stamps leave nothing uncommitted.
 */
function putBack(wt: string, before: string, close: CloseCommit | undefined, stamped: number): ReturnType<typeof git> {
  const back = git(wt, "reset", "-q", "--keep", before);
  if (back.ok && close) close.stamped.length = stamped;
  return back;
}

/**
 * A landing whose turn has come: its queue entry, branch and what was decided before the queue. Its lanes are read from
 * its queue entry at each turn, since they change on the rebased tree (BR-2674).
 */
type Turn = {
  entry: number;
  subject: string | null;
  branch: string;
  running: Running;
  close: CloseCommit | undefined;
  /**
   * For a landing that took another one's entry over: the deadline and queue time it took over (BR-2704); `turn` when the
   * landing dispatcher took its turn for it (BR-2709).
   */
  resume?: { readonly deadline: number; readonly queued: number; readonly turn?: boolean };
  /** For a background landing: how it hands itself over to a newly installed canon while it waits (BR-2704). */
  reexec?: Reexec;
  /** For a background landing: how it parks with the landing dispatcher while it waits (BR-2707). */
  park?: Parking;
};

async function landTurn(ws: Workspace, opts: LandOptions, say: Say, t: Turn): Promise<LandOutcome | "again"> {
  const wt = ws.root;
  const main = ws.config.main;
  const { entry, subject } = t;
  // reason: with lanes on main when it queued, the entry holds lanes and moves main only through the gate (BR-2674, BR-2676)
  let held = lanesOf(ws.db, entry);
  const stampedBefore = t.close?.stamped.length ?? 0;
  let floorSkipped = false;
  let floorDeferred = false;
  let rebasedOnto: string | undefined;
  const refuse = (reason: Extract<LandOutcome, { kind: "refused" }>["reason"], found: string, findings?: readonly Finding[]): LandOutcome => {
    // A conflict keeps this entry's place for its own next landing; every other refusal sends that one to the tail (BR-2177).
    const until = reason === "conflict" ? failKeepingPlace(ws.db, entry, `${reason}: ${found.slice(0, 500)}`, ws.config.landKeepPlaceMs) : null;
    if (reason !== "conflict") finishEntry(ws.db, entry, "failed", `${reason}: ${found.slice(0, 500)}`);
    const message = found + keptNote(until);
    // reason: the content tree and main are what a later landing compares to repeat a content refusal at once (BR-2388)
    const at = CONTENT_REASONS.includes(reason) ? { tree: contentTree(wt, subject), main: rebasedOnto } : {};
    ws.db.event(ws.actor, "land.refuse", subject, { reason, message: message.slice(0, 2000), diff: ownDiffId(wt, main), ...at, ...(findings ? findingDetail(findings) : {}), ...(floorSkipped ? { floor_skipped: true } : {}), ...(floorDeferred ? { floor_deferred: true } : {}), ...(until ? { keeps_place_until: until } : {}) });
    return { kind: "refused", reason, message, ...(findings ? { findings } : {}) };
  };

  // Edits made while waiting in the queue would make the rebase fail; name them as uncommitted, not as a conflict (BR-2105).
  const waited = changesIn(wt);
  if (waited.length > 0) return refuse("dirty", `the worktree got uncommitted changes while waiting to land; commit them and land again:\n${waited.map((l) => `  ${l}`).join("\n")}`);

  // reason: with lanes an entry whose lanes main's failure pauses does not start its segment; it is refused when its turn
  // comes, as before the queue (BR-2677, BR-2674). The rebased tree is checked below for every landing (BR-2644).
  if (held !== undefined) {
    const paused = redMainPause(ws, wt, main, subject, undefined, "HEAD", held);
    if (paused?.kind === "wait") return refuse("red-main", `when its turn came: ${paused.message}`);
    if (paused?.kind === "lane-free") say(`red main: ${paused.note}`);
  }
  const base = git(wt, "rev-parse", main);
  // reason: git failing is an environment error, not a check's verdict, so it pollutes no check in `canon stats` (BR-2193).
  if (!base.ok) return refuse("environment", base.error.message);
  // The branch as it was before the rebase: what the close commit's pass records were computed on (BR-2244).
  const before = git(wt, "rev-parse", "HEAD");
  if (!before.ok) return refuse("environment", before.error.message);
  // reason: a landing a P0 entry interrupts puts its branch back here, so its next turn rebases from it (BR-2724, BR-2244)
  t.running.turnBefore = before.value;
  say(`rebase onto ${main} ${base.value.slice(0, 9)}`);
  rebasedOnto = base.value;
  const reb = git(wt, "rebase", "-q", base.value);
  if (!reb.ok) {
    // reason: a signal that killed the rebase is handled on the next tick (BR-2099); let it run before calling this a conflict.
    await Bun.sleep(0);
    const files = git(wt, "diff", "--name-only", "--diff-filter=U");
    if (rebaseInProgress(wt)) git(wt, "rebase", "--abort");
    // reason: a rebase that fails with no conflicted file did not conflict (a lock, a hook); it keeps no place (BR-2193, BR-2177).
    if (!files.ok || files.value === "") return refuse("environment", `rebase onto ${main} failed without a conflict: ${reb.error.message}`);
    return refuse("conflict", `rebase onto ${main} conflicts in: ${files.ok ? files.value.split("\n").join(", ") : "?"}\nResolve with \`git rebase ${main}\` in ${wt}, then land again.`);
  }
  // reason: the lanes are worked out again on the rebased tree, its changes counted from main as it is now (BR-2674)
  let laneConfig: ReturnType<typeof laneConfigOf> | undefined;
  if (held !== undefined) {
    laneConfig = laneConfigOf(configAt(ws, base.value), wt);
    if (!laneConfig.ok) return refuse("bad-config", `canon/config.yaml on ${main}: ${laneConfig.error.message}`);
    if (laneConfig.value) {
      const occupied = classify(wt, laneConfig.value, ws.config, base.value, "HEAD");
      if (!occupied.ok) return refuse("environment", occupied.error.message);
      const now = laneNames(laneConfig.value, occupied.value);
      const added = now.filter((l) => !held!.includes(l));
      if (added.length > 0) {
        say(`canon: lanes grew on the rebased tree: ${occupancyLine(occupied.value).replace(/^canon: lanes: /, "")}; giving up the lanes held and waiting for ${added.join(", ")} too, keeping this landing's place`);
        // reason: the branch goes back to what it was, so the next turn rebases and records from the same commit as this one (BR-2244)
        const back = putBack(wt, before.value, t.close, stampedBefore);
        if (!back.ok) return refuse("environment", `the lanes grew on the rebased tree and the worktree could not be put back to ${before.value.slice(0, 9)}: ${back.error.message}`);
        if (!requeue(ws.db, entry, now)) return lostTurn(ws, subject, wt, holdsTurn(ws.db, entry).state, "queue");
        return "again";
      }
      if (now.length < held.length) {
        say(`canon: lanes narrowed on the rebased tree: ${occupancyLine(occupied.value).replace(/^canon: lanes: /, "")}; giving up ${held.filter((l) => !now.includes(l)).join(", ")}`);
        narrowLanes(ws.db, entry, now);
      }
      held = now;
    }
  }
  // The records of the references this change added go into its close commit now, after the rebase (BR-2440).
  if (t.close) {
    const stamped = stampAddedReferences(ws, wt, t.close, base.value, before.value, say);
    if (!stamped.ok) return refuse("environment", `the records of the references this change added could not be written: ${stamped.error.message}`);
    // The decisions this change added become accepted in the same close commit (BR-2355, D-109).
    const accepted = acceptAddedDecisions(ws, wt, t.close, base.value, before.value, say);
    if (!accepted.ok) return refuse("environment", accepted.error.message);
  }
  // The commit the floor, canon check, the review and before_land prove; only this commit may become main (BR-2106).
  const tested = git(wt, "rev-parse", "HEAD");
  if (!tested.ok) return refuse("environment", tested.error.message);
  // Main can turn red while the landing waits, even when it was green before the queue.
  const again = redMainPause(ws, wt, main, subject, base.value, tested.value, held);
  if (again?.kind === "wait") return refuse("red-main", `after the rebase onto ${main} ${base.value.slice(0, 9)}: ${again.message}`);
  if (again?.kind === "skip-only") say(`red main: ${again.note}`);
  // A worker's landing changed no design, the design is as delegated, no design request is pending and its epoch is
  // current (BR-2501, D-128); before the batch, so a leader refused here takes no members with it.
  const mine = withDesigner(ws, { subject, actor: ws.actor, epoch: landerOf(ws.db, entry)?.epoch ?? null });
  if (!mine.ok) return refuse("config", mine.error.message);
  const me = mine.value;
  const delegated = workerLandingRefusal(ws, me, { base: base.value, head: tested.value, main: base.value });
  if (delegated) return refuse("delegation", delegated);

  // With floor_timing after, the floor runs on main in the background once main has moved, so this landing runs
  // only its own steps and joins no batch; the landing tree decides, as it decides the floor command (BR-2218, D-31).
  floorDeferred = timingOf(wt) === "after";
  if (floorDeferred) {
    const readable = pathCanonReads(wt);
    if (!readable.ok) return refuse("config", readable.error.message);
  }

  // Landings waiting right behind this one are tested with it under one floor run (BR-2172, D-26); only a member that
  // is refused or changes leaves the batch, and a failing floor is traced to the change that makes it fail (BR-2173, D-42).
  // The floor scope is decided again on the rebased tree, whose config decides (BR-2398, D-82); a scoped landing joins no batch.
  const scope = floorDeferred ? undefined : floorScope(wt, base.value, tested.value, say);
  // reason: a laned landing joins no batch here; batching within a lane is BR-2678's, not this (BR-2674)
  const policy = landingPolicyOf(configAt(ws, base.value), wt);
  if (!policy.ok) return refuse("bad-config", policy.error.message);
  const crossBatch = floorDeferred && policy.value.cross_tests && Boolean(ws.config.testCommand && ws.config.testSelectCommand);
  if (batchesTogether(ws.config.landBatchMax) && (!floorDeferred || crossBatch) && !scope && held === undefined) {
    const batched = await landBatch(ws, opts, say, { ...t, base: base.value, head: tested.value, before: before.value, crossBatch });
    if (batched?.kind === "landed") return finishLanding(ws, opts, say, { entry, subject, sha: tested.value });
    if (batched?.kind === "lost") return batched.outcome;
    // reason: only a lane batch goes back from the gate (BR-2678); without lanes this cannot happen, and saying so beats a silent retry
    if (batched?.kind === "again") return refuse("environment", "a batch without lanes went back to redo a lane segment, which only a lane batch does");
    if (batched) return refuse(batched.reason, batched.message, batched.findings);
  }
  // reason: with lanes the entries right behind it in its lane that occupy exactly its lanes are tested with it, each lane's
  // command once on the chain's top (BR-2678); an entry holding no lane runs no lane command, so there is nothing to share
  // reason: landing groups are not set per lane (C-825 leaves lanes out), so under `agent` a laned landing takes no lane batch and lands alone (BR-2695)
  if (ws.config.landBatchMax !== "agent" && ws.config.landBatchMax > 1 && held !== undefined && held.length > 0 && laneConfig?.ok && laneConfig.value) {
    const batched = await landBatch(ws, opts, say, { ...t, base: base.value, head: tested.value, before: before.value, lanes: { config: laneConfig.value, held } });
    if (batched?.kind === "landed") return finishLanding(ws, opts, say, { entry, subject, sha: batched.sha ?? tested.value });
    if (batched?.kind === "lost") return batched.outcome;
    if (batched?.kind === "again") {
      // reason: the gate sent the batch back to the head of its lane: redone from the branch as it was, like a stale result (BR-2676, BR-2244)
      const back = putBack(wt, before.value, t.close, stampedBefore);
      if (!back.ok) return refuse("environment", `the lane batch went back to redo its segment and the worktree could not be put back to ${before.value.slice(0, 9)}: ${back.error.message}`);
      if (!requeue(ws.db, entry, held)) return lostTurn(ws, subject, wt, holdsTurn(ws.db, entry).state, "before-main");
      return "again";
    }
    if (batched) return refuse(batched.reason, batched.message, batched.findings);
  }

  // A landing that changes only paths the project declares no test reads has main's already-tested code tree,
  // so the floor would prove nothing new (BR-2164). Decided first so a refusal below records floor_skipped.
  const skip = floorDeferred ? undefined : floorSkip(wt, base.value, tested.value, say);
  if (skip) floorSkipped = true;

  // reason: this landing's own steps run before the floor, as each member's do in a batch, so a refusal from canon check
  // or a review never wastes a floor run (BR-2014, BR-2248, D-26, D-42, #134); the test report canon check reads is
  // written by `canon work test`, not by this floor (D-64).
  const head = tested;
  // reason: the whole floor runs on this tree below, so the tests the project selects for it are left to the floor and
  // only those its report does not show run after it, instead of running twice (BR-2381, BR-2645)
  const leftToFloor = !floorDeferred && !skip && !scope && floorReports(treeFloor(wt)) ? new Set<string>() : undefined;
  const steps = await verifyChange(ws, opts, say, { wt, base: base.value, main: base.value, head: head.value, before: before.value, subject, branch: t.branch, running: t.running, worktree: wt }, leftToFloor);
  if (!steps.ok) return refuse(steps.reason, steps.message, steps.findings);

  if (floorDeferred) {
    say("floor: deferred — floor_timing is after; main is tested in the background once it moves (canon floor watch)");
  } else if (skip) {
    say(`floor: skipped — all ${skip.paths.length} changed path(s) are under floor_skip_paths (${skip.under.join(", ")})`);
    ws.db.event(ws.actor, "floor.skip", subject, { entry, paths: skip.paths.slice(0, 50), under: skip.under });
  } else if (scope) {
    say(`floor: scoped — every changed path is under floor_scopes entry ${scope.index + 1} (${scope.paths.join(", ")}) or floor_skip_paths`);
    ws.db.event(ws.actor, "floor.scope", subject, { entry, scope: scope.paths });
    const floor = await runFloor(ws, say, wt, `land-${entry}.log`, t.running, scope.command);
    if (floor.code !== 0) return refuse("floor", `floor scope command exited ${floor.code} (full log: ${floor.log})\n${floor.tail}`);
  } else {
    const floor = await runFloor(ws, say, wt, `land-${entry}.log`, t.running, undefined, [...(leftToFloor ?? [])].sort());
    if (floor.afterFloor) return refuse("check", floor.tail);
    if (floor.code !== 0) return refuse("floor", `floor exited ${floor.code} (full log: ${floor.log})${floor.failed.length > 0 ? `; failing test file(s): ${floor.failed.join(", ")}` : ""}\n${floor.tail}`);
  }
  // reason: after the landing's own steps, the command of each lane it occupies runs on this tree; a lane that fails
  // refuses it and the lanes go to the next entry (BR-2675, D-174)
  if (held !== undefined && laneConfig?.ok && laneConfig.value) {
    const lanes = laneConfig.value.lanes.filter((l) => held!.includes(l.name));
    const failed = await runLanes(ws, say, { wt, entry, subject, lanes, running: t.running });
    if (failed) return refuse("check", failed.message);
  }
  const now = git(wt, "rev-parse", "HEAD");
  const edits = changesIn(wt);
  if (!now.ok || now.value !== head.value || edits.length > 0) {
    const lines: string[] = [];
    if (!now.ok || now.value !== head.value) {
      const log = now.ok ? git(wt, "log", "--format=%h %s", `${head.value}..${now.value}`) : now;
      lines.push(`HEAD moved from ${head.value.slice(0, 9)} to ${now.ok ? now.value.slice(0, 9) : "?"}${log.ok && log.value !== "" ? `:\n${log.value.split("\n").map((l) => `    ${l}`).join("\n")}` : ""}`);
    }
    for (const e of edits) lines.push(`uncommitted: ${e}`);
    return refuse("moved-during-land", `the worktree changed after the rebase, so what was tested is not what would land; land again:\n${lines.map((l) => `  ${l}`).join("\n")}`);
  }
  // A lander that was silent past the stale time during its turn may have been skipped meanwhile; it no longer
  // holds the turn and must not move main next to the one that took it over (BR-2144).
  const turn = holdsTurn(ws.db, entry);
  if (!turn.held) return lostTurn(ws, subject, wt, turn.state, "before-main");
  const fingerprint = ownDiffId(wt, main); // before main moves: afterwards the merge base is HEAD itself
  let onto = base.value;
  let landedSha = head.value;
  let snapshots: Extract<ReturnType<typeof moveMainGuarded>, { kind: "moved" }>["snapshots"];
  if (held !== undefined) {
    // reason: with lanes main moves only in the gate, one landing at a time; a stale lane result redoes the segment (BR-2676)
    const gate = await throughGate(ws, say, { wt, entry, subject, branch: t.branch, laneBase: base.value, head: head.value, held, running: t.running, me, closing: steps.closing });
    if (gate.kind === "lost") return lostTurn(ws, subject, wt, gate.state, "before-main");
    if (gate.kind === "refused") return refuse(gate.reason, gate.message, gate.findings);
    if (gate.kind === "stale") {
      // reason: back to the head of its lanes at its place, from the branch as it was, to redo the segment on the new main (BR-2676, BR-2244)
      const back = putBack(wt, before.value, t.close, stampedBefore);
      if (!back.ok) return refuse("environment", `the lane result went stale and the worktree could not be put back to ${before.value.slice(0, 9)}: ${back.error.message}`);
      if (!requeue(ws.db, entry, held)) return lostTurn(ws, subject, wt, holdsTurn(ws.db, entry).state, "before-main");
      return "again";
    }
    onto = gate.base;
    landedSha = gate.head;
    snapshots = gate.snapshots;
  } else {
    // reason: main can get a failure record while this landing tests; checked again as main moves (BR-2644, #348); so are
    // the owner's approval of the changes it closes, which can be withdrawn during the floor (BR-2616, BR-2634)
    // reason: from here a P0 entry's request to step back is declined (BR-2724)
    t.running.finishing = true;
    const moved = moveMainGuarded(ws, base.value, head.value, [me], [{ subject, wt, facts: () => treeFacts(ws, wt, base.value, base.value, head.value), closing: steps.closing }]);
    if (moved.kind === "stale") return refuse("delegation", moved.message);
    if (moved.kind === "closing") return refuse(moved.reason, moved.message);
    if (moved.kind === "red-main") return refuse("red-main", moved.message);
    if (moved.kind === "failed") return refuse(moved.reason, moved.message);
    snapshots = moved.snapshots;
  }

  finishEntry(ws.db, entry, "landed", landedSha);
  const critical = criticalityDetail(ws, { base: onto, head: landedSha, entry, subject }, say);
  const onLanes = held !== undefined ? { lanes: held, lane_base: base.value } : {};
  const landed = ws.db.event(ws.actor, "land.ok", subject, { sha: landedSha, base: onto, branch: t.branch, diff: fingerprint, ...(floorSkipped ? { floor_skipped: true } : {}), ...(floorDeferred ? { floor_deferred: true } : {}), ...snapshotDetail(subject !== null ? snapshots.get(subject) : undefined), ...onLanes, ...critical });
  // Open review findings naming a document now retired or superseded on main are closed by this landing (BR-2435).
  closeRetired(ws.db, new Set(steps.retired), landed);
  leaveOnLanding(ws.db, subject);
  say(`landed ${landedSha.slice(0, 9)} on ${main}`);
  // reason: the follow-up a session needs right after its landing, said then instead of in every session's guide (BR-2654, D-169)
  if (subject !== null) say(`post-land commands and the rule review run in the background: canon work after-land --wait ${subject} reports them; do not poll the log`);
  // The background floor starts on the main this landing made, before after_land (BR-2218, BR-2219).
  if (floorDeferred) ensureWatcher(ws, say);
  // reason: a landing on main is when main moves, so it is when a line's daily sync can come due (BR-2720)
  startDailySyncs(ws, say);
  afterLand(ws, say, { entry, subject, base: onto, head: landedSha, branch: t.branch, landed, review: steps.review, criticality: critical.criticality });
  return finishLanding(ws, opts, say, { entry, subject, sha: landedSha });
}
