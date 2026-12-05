import { git } from "../../kernel/git.ts";
import type { Finding } from "../../knowledge/check/check.ts";
import { configAt } from "../delegation/delegate.ts";
import type { Say, Workspace } from "../workspace.ts";
import { gateRecheck, type ClosingChange } from "./checks/steps.ts";
import { kindsChanged, ownKindRefusal } from "./finish/preflight.ts";
import { moveMainGuarded, type GuardedMove, type RedMainCheck, type WorkerLanding } from "./checks/delegation.ts";
import { treeFacts } from "./red-main-pause.ts";
import { laneConfigOf, staleFor, staleLine } from "./lanes.ts";
import type { LandOutcome, Running } from "./outcome.ts";
import { enterGate, holdsTurn, tryGate } from "./queue/queue.ts";
import { waitPollMs } from "./queue/wait.ts";
import { rebaseInProgress } from "./worktree-state.ts";

type Reason = Extract<LandOutcome, { kind: "refused" }>["reason"];

/** How a landing left the gate (BR-2676). */
export type GateResult =
  /** `head` is the landing's own commit on main; `top` is what main moved to, the chain's top for a batch, else `head`. */
  | { readonly kind: "moved"; readonly base: string; readonly head: string; readonly top: string; readonly snapshots: Extract<GuardedMove, { kind: "moved" }>["snapshots"] }
  /** Main gained a change that touches one of its lanes since the lane test base, or a batch's chain no longer stands as tested: the segment is redone. */
  | { readonly kind: "stale" }
  /** `staleSubject` is the landing whose delegation epoch changed (BR-2501), or that waits for main's failure record (BR-2644), just before main moved; `moving` is a failed compare-and-swap itself. */
  | { readonly kind: "refused"; readonly reason: Reason; readonly message: string; readonly findings?: readonly Finding[]; readonly staleSubject?: string | null; readonly moving?: true }
  /** Another lander marked this entry abandoned while it was silent (BR-2144). */
  | { readonly kind: "lost"; readonly state: string };

export interface GateInput {
  readonly wt: string;
  readonly entry: number;
  readonly subject: string | null;
  readonly branch: string;
  /** The main commit the segment rebased onto and tested on (BR-2675). */
  readonly laneBase: string;
  /** The commit the segment tested. */
  readonly head: string;
  readonly held: readonly string[];
  readonly running: Running;
  readonly me: WorkerLanding;
  /** The changes this landing closes, whose owner approval is checked again as main moves (BR-2616, BR-2634). */
  readonly closing?: readonly ClosingChange[];
  /** The members this landing tested with it in its lane, when it leads a lane batch (BR-2678). */
  readonly batch?: GateBatch;
}

/** A lane batch at the gate (BR-2678): the whole chain is judged and moves main at once. */
export interface GateBatch {
  /** The temporary worktree holding the chain; canon check and before_land run again in it, on the chain's top. */
  readonly dir: string;
  /** The chain's top as its lanes tested it. */
  readonly top: string;
  /** Puts the members back on top of the leader's rebased commit `leader`, in order: the new top, or why the chain no longer stands. */
  readonly restack: (leader: string) => { readonly kind: "ok"; readonly top: string } | { readonly kind: "redo"; readonly why: string };
  /** Locks the members in just before main moves (BR-2172); false with why when one changed or left while the batch waited. */
  readonly lock: () => { readonly ok: true } | { readonly ok: false; readonly why: string };
  readonly unlock: () => void;
  /** Every landing of the chain, the leader first, for the delegation check as main moves (BR-2501). */
  readonly landers: readonly WorkerLanding[];
  /** The members (not the leader), for the red-main and closing checks as main moves (BR-2644, BR-2634). */
  readonly redMain: readonly RedMainCheck[];
}

/**
 * The gate (BR-2676): with lanes, main moves only here, one landing at a time, in the order they arrive. The landing
 * rebases onto main as it is now; when main is still its lane test base it moves main at once; when main moved, a change
 * since the base that touches one of its lanes (a path under the lane, or a test file test_select_command picks for it
 * there) makes its lane result stale and the segment is redone, and otherwise canon check and before_land run again on
 * the rebased tree before main moves. Main moves by compare-and-swap; when main moved meanwhile without the gate (an
 * automatic revert, BR-2536) it starts over from the rebase.
 */
export async function throughGate(ws: Workspace, say: Say, g: GateInput): Promise<GateResult> {
  const main = ws.config.main;
  const t0 = Date.now();
  enterGate(ws.db, g.entry);
  ws.db.event(ws.actor, "gate.enter", g.subject, { entry: g.entry, lanes: [...g.held], lane_base: g.laneBase });
  const poll = waitPollMs(ws.config.landerStaleMs);
  let said = -1;
  for (;;) {
    const turn = tryGate(ws.db, g.entry, ws.config.landerStaleMs, { ms: ws.config.landKeepPlaceMs, actor: ws.actor });
    if (turn.lost !== undefined) return { kind: "lost", state: turn.lost };
    if (turn.mine) break;
    if (turn.ahead !== said) say(`canon: gate: waiting for ${turn.ahead} landing(s) ahead at the gate`);
    said = turn.ahead;
    await Bun.sleep(poll);
  }
  let onto = g.laneBase;
  let head = g.head;
  let top = g.batch?.top ?? g.head;
  let rechecked = false;
  // reason: a lane batch whose chain no longer stands as tested goes back to the head of its lane as a whole, like a stale result (BR-2678)
  const redo = (why: string, now: string): GateResult => {
    say(`canon: gate: ${why}; the batch goes back to the head of its lane to redo its segment (BR-2678)`);
    ws.db.event(ws.actor, "gate.stale", g.subject, { entry: g.entry, why, lane_base: g.laneBase, main: now, ms: Date.now() - t0 });
    return { kind: "stale" };
  };
  for (;;) {
    const tip = git(g.wt, "rev-parse", main);
    if (!tip.ok) return { kind: "refused", reason: "environment", message: tip.error.message };
    const now = tip.value;
    if (now !== onto) {
      say(`canon: gate: rebase onto ${main} ${now.slice(0, 9)}`);
      const reb = git(g.wt, "rebase", "-q", now);
      if (!reb.ok) {
        // reason: a signal that killed the rebase is handled on the next tick (BR-2099); let it run before calling this a conflict
        await Bun.sleep(0);
        const files = git(g.wt, "diff", "--name-only", "--diff-filter=U");
        if (rebaseInProgress(g.wt)) git(g.wt, "rebase", "--abort");
        if (!files.ok || files.value === "") return { kind: "refused", reason: "environment", message: `rebase onto ${main} in the gate failed without a conflict: ${reb.error.message}` };
        // reason: a conflict in the gate is refused like one at the segment's start and keeps its place (BR-2015, BR-2177)
        return { kind: "refused", reason: "conflict", message: `rebase onto ${main} in the gate conflicts in: ${files.value.split("\n").join(", ")}\nResolve with \`git rebase ${main}\` in ${g.wt}, then land again.` };
      }
      const rebased = git(g.wt, "rev-parse", "HEAD");
      if (!rebased.ok) return { kind: "refused", reason: "environment", message: rebased.error.message };
      head = rebased.value;
      onto = now;
      top = head;
      if (g.batch) {
        const stacked = g.batch.restack(head);
        if (stacked.kind === "redo") return redo(stacked.why, now);
        top = stacked.top;
      }
    }
    if (now !== g.laneBase) {
      // reason: the lanes are main's as it is now, as when the landing queued (BR-2672)
      const config = laneConfigOf(configAt(ws, now), g.wt);
      if (!config.ok) return { kind: "refused", reason: "bad-config", message: `canon/config.yaml on ${main}: ${config.error.message}` };
      const stale = staleFor(g.wt, config.value, ws.config, g.held, g.laneBase, now);
      if (!stale.ok) return { kind: "refused", reason: "environment", message: stale.error.message };
      if (stale.value) {
        say(staleLine(stale.value, g.laneBase));
        ws.db.event(ws.actor, "gate.stale", g.subject, { entry: g.entry, lane: stale.value.lane, path: stale.value.path, ...(stale.value.picked !== undefined ? { picked: stale.value.picked } : {}), lane_base: g.laneBase, main: now, ms: Date.now() - t0 });
        return { kind: "stale" };
      }
      say(`canon: gate: ${main} moved since the lane test base ${g.laneBase.slice(0, 9)} without touching ${g.held.length > 0 ? `lane(s) ${g.held.join(", ")}` : "any lane this landing occupies"}; running canon check and before_land again on the rebased tree`);
      // reason: main's kinds may have changed while the lanes tested; a pre-queue refusal is judged again as the gate rebases (BR-2698, BR-2634).
      // A lone landing is judged on its own rebased commits; a batch's chain mixes its members' commits, so it redoes its segment, where each member's own steps judge its own commits
      if (g.batch) {
        const changed = kindsChanged(ws, g.laneBase, now);
        if (typeof changed === "object") return { kind: "refused", reason: "environment", message: changed.error };
        if (changed) return redo(`${main}'s kinds changed since the lane test base ${g.laneBase.slice(0, 9)}`, now);
      } else {
        const bounds = ownKindRefusal(ws, g.wt, now, g.subject, now, head);
        if (typeof bounds === "object") return { kind: "refused", reason: "environment", message: bounds.error };
        if (bounds !== undefined) return { kind: "refused", reason: "kind", message: bounds };
      }
      // reason: a lane batch is checked again once, on the chain's top: that tree becomes main (BR-2678, BR-2676)
      const again = await gateRecheck(ws, say, { wt: g.batch?.dir ?? g.wt, main: now, head: top, laneBase: g.laneBase, subject: g.subject, branch: g.branch, running: g.running });
      // reason: on a batch's top the failure may be any member's, and D-42 refuses only the one at fault: the batch redoes its
      // segment on this main, where each member's own steps on its link find which one it is (BR-2678, BR-2173)
      if (!again.ok && g.batch) return redo(`canon check or before_land failed on the chain's top rebased onto ${main} ${now.slice(0, 9)} (${again.reason})`, now);
      if (!again.ok) return { kind: "refused", reason: again.reason, message: again.message, ...(again.findings ? { findings: again.findings } : {}) };
      rechecked = true;
    }
    // reason: a lander silent past the stale time may have been skipped meanwhile; it must not move main (BR-2144)
    const held = holdsTurn(ws.db, g.entry);
    if (!held.held) return { kind: "lost", state: held.state };
    // reason: a member that changed or left while the batch waited at the gate is no longer what was tested (BR-2106, BR-2678)
    const locked = g.batch?.lock();
    if (locked && !locked.ok) return redo(locked.why, now);
    // reason: main can get a failure record while the lanes test; checked again as main moves, the leader on its rebased tree
    // and each member on its own changes (BR-2644, BR-2677, #348)
    const leader: RedMainCheck = { subject: g.subject, wt: g.wt, facts: () => treeFacts(ws, g.wt, now, now, head, g.held), ...(g.closing ? { closing: g.closing } : {}) };
    const moved = moveMainGuarded(ws, now, top, g.batch?.landers ?? [g.me], [leader, ...(g.batch?.redMain ?? [])]);
    if (moved.kind !== "moved") g.batch?.unlock();
    if (moved.kind === "stale") return { kind: "refused", reason: "delegation", message: moved.message, staleSubject: moved.subject };
    // reason: a member that waits for the failing main is refused on its own turn, so the batch redoes its segment without it, as a stale delegation does (BR-2644, BR-2678)
    if (moved.kind === "red-main") return { kind: "refused", reason: "red-main", message: moved.message, staleSubject: moved.subject };
    // reason: a member whose owner approval was withdrawn just before main moved is refused on its own turn, as a stale delegation is (BR-2634, BR-2678)
    if (moved.kind === "closing") return { kind: "refused", reason: moved.reason, message: moved.message, staleSubject: moved.subject };
    // reason: main moved without the gate (an automatic revert, BR-2536) between the read and the swap: start over from the rebase (BR-2676)
    const after = moved.kind === "failed" && moved.reason === "main-moved" ? git(g.wt, "rev-parse", main) : undefined;
    if (after?.ok && after.value !== now) {
      say(`canon: gate: ${main} moved while this landing was in the gate; starting over from the rebase`);
      continue;
    }
    if (moved.kind === "failed") return { kind: "refused", reason: moved.reason, message: moved.message, moving: true };
    ws.db.event(ws.actor, "gate.ok", g.subject, { entry: g.entry, lanes: [...g.held], lane_base: g.laneBase, base: now, ms: Date.now() - t0, rechecked });
    return { kind: "moved", base: now, head, top, snapshots: moved.snapshots };
  }
}
