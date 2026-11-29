import { git } from "../../kernel/git.ts";
import type { Finding } from "../../knowledge/check/check.ts";
import { configAt } from "../delegation/delegate.ts";
import type { Say, Workspace } from "../workspace.ts";
import { gateRecheck } from "./checks/steps.ts";
import { moveMainGuarded, type GuardedMove, type WorkerLanding } from "./checks/delegation.ts";
import { laneConfigOf, staleFor, staleLine } from "./lanes.ts";
import type { LandOutcome, Running } from "./outcome.ts";
import { enterGate, holdsTurn, tryGate } from "./queue/queue.ts";
import { waitPollMs } from "./queue/wait.ts";
import { rebaseInProgress } from "./worktree-state.ts";

type Reason = Extract<LandOutcome, { kind: "refused" }>["reason"];

/** How a landing left the gate (BR-2676). */
export type GateResult =
  | { readonly kind: "moved"; readonly base: string; readonly head: string; readonly snapshots: Extract<GuardedMove, { kind: "moved" }>["snapshots"] }
  /** Main gained a change that touches one of its lanes since the lane test base: the segment is redone. */
  | { readonly kind: "stale" }
  | { readonly kind: "refused"; readonly reason: Reason; readonly message: string; readonly findings?: readonly Finding[] }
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
  let rechecked = false;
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
      const again = await gateRecheck(ws, say, { wt: g.wt, main: now, head, laneBase: g.laneBase, subject: g.subject, branch: g.branch, running: g.running });
      if (!again.ok) return { kind: "refused", reason: again.reason, message: again.message, ...(again.findings ? { findings: again.findings } : {}) };
      rechecked = true;
    }
    // reason: a lander silent past the stale time may have been skipped meanwhile; it must not move main (BR-2144)
    const held = holdsTurn(ws.db, g.entry);
    if (!held.held) return { kind: "lost", state: held.state };
    const moved = moveMainGuarded(ws, now, head, [g.me]);
    if (moved.kind === "stale") return { kind: "refused", reason: "delegation", message: moved.message };
    // reason: main moved without the gate (an automatic revert, BR-2536) between the read and the swap: start over from the rebase (BR-2676)
    const after = moved.kind === "failed" && moved.reason === "main-moved" ? git(g.wt, "rev-parse", main) : undefined;
    if (after?.ok && after.value !== now) {
      say(`canon: gate: ${main} moved while this landing was in the gate; starting over from the rebase`);
      continue;
    }
    if (moved.kind === "failed") return { kind: "refused", reason: moved.reason, message: moved.message };
    ws.db.event(ws.actor, "gate.ok", g.subject, { entry: g.entry, lanes: [...g.held], lane_base: g.laneBase, base: now, ms: Date.now() - t0, rechecked });
    return { kind: "moved", base: now, head, snapshots: moved.snapshots };
  }
}
