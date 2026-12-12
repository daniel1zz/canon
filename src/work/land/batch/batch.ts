import { crossTests } from "../checks/cross-tests.ts";
import { lineOfWorktree } from "../../line/target.ts";
import { runLandingTests, tail } from "../checks/merged-tests.ts";
import { testFilesFor } from "../../../knowledge/check/tests.ts";
import { redMainPause, treeFacts } from "../red-main-pause.ts";
import { criticalityDetail, type Criticality } from "../../../knowledge/accept/criticality.ts";
import { readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { readWorkConfig, type Say, type Workspace } from "../../workspace.ts";
import { addDeclaredWorktree, type BranchMoveFailure, git, isClean, moveBranch, pruneWorktrees, removeWorktree } from "../../../kernel/git.ts";
import { forkPoint } from "./fork-point.ts";
import { isGone } from "../../claims/liveness.ts";
import { floorReports, runFloor, floorSkip, treeFloor } from "../checks/floor.ts";
import { verifyChange, type StepFailure, type Steps } from "../checks/steps.ts";
import { afterLand, closeSubject, finishLanding, idOfChangeFile, reopen } from "../finish/finish.ts";
import { moveMainGuarded, snapshotDetail, staleEpoch, withDesigner, workerLandingRefusal, type RedMainCheck, type WorkerLanding } from "../checks/delegation.ts";
import { landingGroups, type LandOptions, type LandOutcome, type Running } from "../outcome.ts";
import { forgetEnded } from "../../verify/stop-groups.ts";
import { batchCandidates, finishEntry, heartbeat, holdsTurn, inBatch, joinBatch, landBatched, landerOf, leaveBatch, lockBatch, refuseInBatch, unlockBatch } from "../queue/queue.ts";
import { lostTurn, priorityNow } from "../queue/wait.ts";
import { ownDiffId, rebaseInProgress } from "../worktree-state.ts";
import { closeRetired } from "../../../knowledge/review/findings/findings.ts";
import { classify, laneNames, type LaneConfig } from "../lanes.ts";
import { runLanes } from "../lane-tests.ts";
import { throughGate, type GateBatch } from "../gate.ts";
import { ensureWatcher } from "../../watch/watch.ts";
import { groupMates, leaveOnLanding } from "./groups.ts";
import { machineLoad } from "../../verify/load-gate.ts";
import type { Machine } from "../../session/load.ts";
import type { Config } from "../../../invocation/config.ts";
import { templateSpec } from "../../session/config-keys.ts";

/** The temporary worktree a batch led by queue entry `entry` is tested in. */
export const batchDir = (ws: Workspace, entry: number) => join(dirname(ws.db.db.filename), "batch", String(entry));

/** Every worktree of the batch led by `entry`: `batchDir` and, beside it, the chain and member worktrees of a parallel batch (D-188). */
export function batchDirs(ws: Workspace, entry: number): string[] {
  const dir = batchDir(ws, entry);
  const parent = dirname(dir);
  let names: string[];
  try {
    names = readdirSync(parent);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  return names.filter((n) => n === String(entry) || n.startsWith(`${entry}-`)).map((n) => join(parent, n));
}

/** Removes every worktree of the batch led by `entry` (BR-2099, BR-2172). */
export function removeBatchWorktrees(ws: Workspace, entry: number): void {
  for (const d of batchDirs(ws, entry)) removeWorktree(ws.primary, "--force", d);
}

/**
 * How many members a batch verifies at once, read from the machine when the batch starts, never a fixed number (D-188):
 * the heavy steps the load gate's limit still has room for (`heavy_max_load_per_cpu` × CPUs less the 5-minute load, as
 * the gate reads it, BR-2630, BR-2665), no more than the members; at least 1, so a full machine verifies one at a time.
 * An unmeasured load limits nothing, as it lets a heavy step go at the load gate.
 */
export function batchWidth(config: Pick<Config, "heavyMaxLoadPerCpu">, members: number, machine: Machine | undefined): number {
  // reason: members' steps are mostly checks, not full test runs, so full_test_slots does not cap them; a full run a step starts takes its slot itself (BR-2576, D-188)
  const room = machine ? Math.floor(config.heavyMaxLoadPerCpu * machine.cpus - machine.load5) : members;
  return Math.max(1, Math.min(members, room));
}


/** One change in a batch: its queue entry, and the chain commit below it (`base`) and its own top commit (`head`). */
interface Link {
  readonly entry: number;
  readonly subject: string | null;
  readonly worktree: string;
  readonly branch: string;
  /** The member's HEAD when it joined; its worktree must still be there when main moves (BR-2106). */
  readonly joined: string;
  /** The change's branch before it was rebased for this landing: what its pass records were computed on (BR-2244). */
  readonly before: string;
  readonly base: string;
  readonly head: string;
}

/**
 * Why a member left a batch without landing in it (`batch.drop`, BR-2378): a fixed set, so `canon stats` can count them.
 * `steps` and `rebase` are the member's own; `floor` is the change whose addition made the floor fail; `behind` is sent
 * back only because one ahead of it left; `changed` is a worktree that moved after joining; `lander-gone` is a member
 * whose lander ended; `leader-refused` and `leader-lost-turn` end the batch for the leader; `batch-failed` is a batch
 * that could not be tested or locked (see `batch.fail`); `main-not-moved` is a lost compare-and-swap on main. In a lane
 * batch (BR-2678): `lane-command` is the change whose addition made a lane's command fail, `lanes-differ` a member that
 * occupies other lanes on the chain than the leader, and `stale` a batch sent back from the gate to redo its segment.
 */
export type DropReason = "steps" | "rebase" | "floor" | "behind" | "changed" | "lander-gone" | "leader-refused" | "leader-lost-turn" | "batch-failed" | "main-not-moved" | "cross-tests" | "lane-command" | "lanes-differ" | "stale";

/** What a batch did for its leader (BR-2172, BR-2173). */
export type BatchOutcome =
  /** `sha` is the leader's own commit on main when the gate rebased it (BR-2678); without lanes it is the leader's tested HEAD. */
  | { readonly kind: "landed"; readonly sha?: string }
  /** A lane batch the gate sent back to the head of its lane: the leader redoes its segment (BR-2678, BR-2676). */
  | { readonly kind: "again" }
  | { readonly kind: "refused"; readonly reason: Extract<LandOutcome, { kind: "refused" }>["reason"]; readonly message: string; readonly findings?: StepFailure["findings"] }
  | { readonly kind: "lost"; readonly outcome: LandOutcome };

/**
 * The batch at this lander's turn (BR-2172, D-26, D-42). Takes the entries right behind it (up to `land_batch_max`
 * in all), and in a temporary worktree builds a chain: this landing's own rebased HEAD, then each member rebased onto
 * the one before. Each change's own steps run on its part of the chain as it is added; a member they refuse leaves
 * the chain and goes back to the queue, so it is judged again later, on a base that may by then hold what it needs.
 * The floor runs once on the top; when it fails, the shortest failing prefix of the chain is found by testing
 * prefixes (BR-2173): the change whose addition makes it fail is refused, the passing prefix lands, and the ones
 * after it go back to the queue. Returns undefined when nothing joined or the batch could not be tested at all
 * (the leader then lands alone); "refused" when the leader itself is refused.
 *
 * With `lanes` (BR-2678) it is a lane batch: only the entries right behind it in its lane that occupy exactly its lanes
 * join, each member's lanes are worked out again on the chain, the lanes' commands stand in for the floor (each once on
 * the top, bisected by prefix when one fails), and main moves through the gate with the whole chain (BR-2676).
 */
export async function landBatch(ws: Workspace, opts: LandOptions, say: Say, t: { entry: number; subject: string | null; branch: string; running: Running; base: string; head: string; before: string; crossBatch?: boolean; lanes?: { readonly config: LaneConfig; readonly held: readonly string[] } }): Promise<BatchOutcome | undefined> {
  const main = ws.config.main;
  const changesConfig = (cwd: string, head: string) => {
    const d = git(cwd, "diff", "--name-only", ...(t.crossBatch ? [] : ["--diff-filter=D"]), `${t.base}...${head}`, "--", "canon/config.yaml");
    return !d.ok || d.value !== "";
  };
  if (changesConfig(ws.root, t.head)) return undefined;
  const members: { id: number; subject: string | null; worktree: string; branch: string; joined: string }[] = [];
  const laned = t.lanes;
  // reason: in a lane batch the lanes' commands are what runs once on the chain's top and is bisected, in place of the floor (BR-2678)
  const tested = t.crossBatch ? "shared cross tests" : laned ? "a lane's command" : "the floor";
  const runsKey = t.crossBatch ? "cross_runs" : laned ? "lane_runs" : "floors";
  // reason: under `agent` the leader takes only the members of its own group, and one in no group lands alone (BR-2695, D-186)
  const agent = ws.config.landBatchMax === "agent";
  const group = agent ? groupMates(ws.db, t.subject) : undefined;
  if (group !== undefined && group.size === 0) return undefined;
  const max = ws.config.landBatchMax === "agent" ? Number.POSITIVE_INFINITY : ws.config.landBatchMax - 1;
  for (const c of batchCandidates(ws.db, t.entry, max, ws.config.landerStaleMs, priorityNow(ws), laned?.held, group)) {
    const head = git(c.worktree, "rev-parse", "HEAD");
    const branch = git(c.worktree, "rev-parse", "--abbrev-ref", "HEAD");
    const clean = isClean(c.worktree);
    // reason: a group member that does not meet BR-2172's conditions is passed over and waits for its own turn; the next member is still looked at (BR-2695)
    if (!head.ok || !branch.ok || !clean.ok || !clean.value || changesConfig(c.worktree, head.value)) { if (agent) continue; break; }
    // reason: a batch moves one branch, so a landing on another target (main or another line) is not taken (BR-2716, D-207)
    if (lineOfWorktree(c.worktree) !== ws.line?.name) { if (agent) continue; break; }
    if (!joinBatch(ws.db, t.entry, c.id, head.value)) { if (agent) continue; break; }
    members.push({ id: c.id, subject: c.subject, worktree: c.worktree, branch: branch.value, joined: head.value });
  }
  if (members.length === 0) return undefined;
  const sentBack: { entry: number; reason: DropReason }[] = [];
  let landedMembers: number[] = [];
  let run = 0;
  let ended = false;
  // One `batch.end` per batch that started, whichever way it ended (BR-2378); a leader killed mid-batch leaves a `batch.start` without it.
  const end = (leader: "landed" | "refused" | "lost-turn" | "alone" | "redo" | "error", reason?: string) => {
    if (ended) return;
    ended = true;
    ws.db.event(ws.actor, "batch.end", t.subject, { entry: t.entry, leader, ...(reason ? { reason } : {}), landed: landedMembers, sent_back: sentBack, [runsKey]: run, ...(laned ? { lanes: [...laned.held] } : {}) });
  };
  const name = (m: { subject: string | null; entry?: number; id?: number }) => m.subject ?? `entry ${m.entry ?? m.id}`;
  const names = (list: readonly { subject: string | null; id?: number; entry?: number }[]) => list.map(name).join(", ");
  // Every member that leaves the batch without landing goes through here, so none leaves silently (BR-2378).
  const noteDrop = (m: { id?: number; entry?: number }, reason: DropReason, extra: Record<string, unknown> = {}) => {
    const entry = (m.id ?? m.entry)!;
    if (sentBack.some((x) => x.entry === entry)) return false; // a member leaves once, whichever exit reaches it first
    ws.db.event(ws.actor, "batch.drop", members.find((x) => x.id === entry)?.subject ?? null, { entry, leader: t.entry, reason, ...extra });
    sentBack.push({ entry, reason });
    return true;
  };
  const sendBack = (list: readonly { id?: number; entry?: number }[], reason: DropReason, extra: Record<string, unknown> = {}) => {
    for (const m of list) {
      leaveBatch(ws.db, (m.id ?? m.entry)!);
      noteDrop(m, reason, extra);
    }
  };

  ws.db.event(ws.actor, "batch.start", t.subject, { entry: t.entry, members: members.map((m) => ({ entry: m.id, change: m.subject })) });
  const dir = batchDir(ws, t.entry);
  // reason: the landing's beater thread keeps the heartbeat through any one long step (BR-2049); these beats between the
  // synchronous steps also cover a leader whose beater has not started, as in a test that drives the batch directly
  const beat = () => void heartbeat(ws.db, t.entry);
  for (const d of batchDirs(ws, t.entry)) rmSync(d, { recursive: true, force: true });
  pruneWorktrees(ws.primary);
  const added = addDeclaredWorktree(ws.primary, ws.config.worktree, dir, ["-q", "--detach", dir, t.head], { template: templateSpec(ws), say });
  beat();
  if (!added.ok) {
    sendBack(members, "batch-failed");
    end("alone", "no-worktree");
    say(`batch: could not create a worktree to test in (${added.error.message.split("\n")[0]}); landing alone`);
    return undefined;
  }
  try {
    say(`batch: testing ${names(members)} together with ${t.subject ?? "this landing"}`);
    // The batch cannot be tested at all: every member goes back to the queue and this landing goes on alone (BR-2173).
    const giveUp = (why: string, reason: string) => {
      sendBack(members, "batch-failed");
      end("alone", reason);
      ws.db.event(ws.actor, "batch.fail", t.subject, { entry: t.entry, why: why.slice(0, 2000), members: members.map((m) => m.id) });
      say(`batch: ${why.split("\n")[0]}; ${names(members)} go back to the queue, and ${t.subject ?? "this landing"} goes on alone`);
      return undefined;
    };
    /** Runs `setup` in a batch worktree; its exit code, 0 when there is none. */
    const runSetup = async (cwd: string): Promise<number> => {
      if (!ws.config.setup) return 0;
      // reason: run without blocking, so the heartbeat timer and the signal handler keep running through a slow setup (BR-2049, BR-2099, issue #60).
      // reason: the batch worktree belongs to no single change, so its setup gets no port, not the one canon was run with (BR-2267, D-48).
      // reason: in a process group of its own, so a signal to the landing stops setup's children too (BR-2099, #262)
      const setup = Bun.spawn(["sh", "-c", ws.config.setup], { cwd, env: { ...(process.env as Record<string, string>), CANON_PORT: "" }, stdout: "ignore", stderr: "ignore", detached: true });
      const groups = landingGroups(t.running);
      groups.add(setup.pid);
      const code = await setup.exited;
      forgetEnded(groups);
      return code;
    };
    const setupCode = await runSetup(dir);
    if (setupCode !== 0) return giveUp(`setup exited ${setupCode} in the batch worktree`, "setup");

    // Who queued each entry and at which delegation epoch (BR-2501); the leader is this lander.
    // reason: each member is judged by its own lander's recorded profile and main's design_profiles as they are now (BR-2633); a list main cannot read already refused the leader
    const lander = (l: { entry: number; subject: string | null }): WorkerLanding => {
      const plain: WorkerLanding = l.entry === t.entry ? { subject: l.subject, actor: ws.actor, epoch: landerOf(ws.db, l.entry)?.epoch ?? null } : { subject: l.subject, actor: landerOf(ws.db, l.entry)?.actor ?? "", epoch: landerOf(ws.db, l.entry)?.epoch ?? null };
      const judged = withDesigner(ws, plain);
      return judged.ok ? judged.value : plain;
    };
    const notes = new Map<number, Steps>();
    const prefixSelections = new Map<number, Set<string>>();
    /** One change's own steps on its link of the chain, checked out in the batch worktree `wt`. */
    const check = async (l: Link, wt: string, out: Say): Promise<Steps> => {
      const co = git(wt, "checkout", "-q", "--detach", l.head);
      if (!co.ok) return { ok: false, reason: "environment", message: `checkout of ${l.head.slice(0, 9)} failed: ${co.error.message}` };
      beat();
      if (l.entry !== t.entry) {
        const pause = redMainPause(ws, wt, ws.config.main, l.subject, l.base, l.head, laned?.held);
        if (pause?.kind === "wait") return { ok: false, reason: "red-main", message: pause.message };
      }
      // reason: the whole batch moves main at once, so every member is compared with main, not the member before it (BR-2248)
      // reason: with the floor before main moves, the whole floor runs on every prefix holding this link, so the tests the
      // project selects for it are left to that floor; those its report does not show run after it (BR-2381, BR-2645)
      const selection = t.crossBatch || (!laned && floorReports(treeFloor(wt))) ? new Set<string>() : undefined;
      if (selection) prefixSelections.set(l.entry, selection);
      return verifyChange(ws, opts, out, { wt, base: l.base, main: t.base, head: l.head, before: l.before, subject: l.subject, branch: l.branch, running: t.running, worktree: l.worktree }, selection);
    };
    // The leader's own steps first: they are exactly what it would get landing alone (BR-2173).
    const leader: Link = { entry: t.entry, subject: t.subject, worktree: ws.root, branch: t.branch, joined: t.head, before: t.before, base: t.base, head: t.head };
    const own = await check(leader, dir, say);
    if (!own.ok) {
      sendBack(members, "leader-refused");
      end("refused", own.reason);
      say(`batch: ${name(leader)} was refused (${own.reason}); ${names(members)} go back to the queue`);
      return { kind: "refused", reason: own.reason, message: own.message, ...(own.findings ? { findings: own.findings } : {}) };
    }
    notes.set(t.entry, own);
    const links: Link[] = [leader];
    // reason: the members are verified at once on a speculative chain, each in a batch worktree of its own, as many at a
    // time as the load gate's limit has room for now (D-188, BR-2172, BR-2630)
    const width = batchWidth(ws.config, members.length, machineLoad.read());
    // reason: with one at a time nothing else uses the batch worktree while the chain is stacked, so no other is made (D-188)
    const chainDir = width > 1 ? `${dir}-chain` : dir;
    if (chainDir !== dir) {
      const made = addDeclaredWorktree(ws.primary, ws.config.worktree, chainDir, ["-q", "--detach", chainDir, t.head], { template: templateSpec(ws), say });
      beat();
      if (!made.ok) return giveUp(`could not create a worktree to stack the batch in (${made.error.message.split("\n")[0]})`, "no-worktree");
    }
    type Member = (typeof members)[number];
    /** A member as the chain stands now: its link, or why it leaves the batch without its steps being run. */
    type Planned = { readonly at: number; readonly m: Member } & ({ readonly link: Link } | { readonly drop: { readonly reason: DropReason; readonly message: string; readonly extra: Record<string, unknown> } });
    /**
     * Rebases the members from index `from` on one after another onto `prev` in the chain worktree, taking out those that
     * do not rebase, whose delegation refuses them or whose lanes differ (BR-2172, BR-2501, BR-2678), as the serial loop
     * did before their steps. Only git work: what it says is said when each member's turn on the chain comes.
     */
    const stack = (from: number, prev: string): Planned[] => {
      const out: Planned[] = [];
      for (let at = from; at < members.length; at++) {
        beat();
        const m = members[at]!;
        // reason: a member stacked on a change ahead of it on the chain replays only its own commits; from the fork with
        // main, `--onto` would replay the change underneath again (git skips applied patches against the upstream, not prev) and conflict
        const below = [...links.map((l) => l.joined), ...out.flatMap((p) => ("link" in p ? [p.link.joined] : []))];
        const base = forkPoint(ws.primary, t.base, m.joined, below);
        const co = git(chainDir, "checkout", "-q", "--detach", prev);
        const reb = !co.ok ? co : base.ok ? git(chainDir, "rebase", "-q", "--onto", prev, base.value, m.joined) : base;
        const top = reb.ok ? git(chainDir, "rev-parse", "HEAD") : reb;
        if (!top.ok) {
          // reason: a change that conflicts with the ones ahead of it in the batch is not judged here; it waits for its own turn (BR-2172).
          if (rebaseInProgress(chainDir)) git(chainDir, "rebase", "--abort");
          const why = top.error.message.split("\n").find((x) => /^(CONFLICT|error|fatal|Could not apply)/.test(x.trim())) ?? top.error.message.split("\n")[0];
          out.push({ at, m, drop: { reason: "rebase", message: `batch: ${name(m)} does not rebase onto the batch (${why?.trim()}); it goes back to the queue`, extra: {} } });
          continue;
        }
        const link: Link = { entry: m.id, subject: m.subject, worktree: m.worktree, branch: m.branch, joined: m.joined, before: m.joined, base: prev, head: top.value };
        // reason: each member is checked as its own lander's landing against its own delegation, attached to the chain
        // before it, never as the leader's (BR-2501); it goes back and is refused on its own turn.
        const delegated = workerLandingRefusal(ws, lander(link), { base: prev, head: top.value, main: t.base });
        if (delegated) {
          out.push({ at, m, drop: { reason: "steps", message: `batch: ${name(m)} was refused in the batch (delegation); it goes back to the queue, the others go on\n${delegated}`, extra: { step: "delegation" } } });
          continue;
        }
        if (laned) {
          // reason: a member's lanes are worked out again on the chain, as a landing's are on its rebased tree (BR-2674); one
          // occupying other lanes than the leader would land without its own lanes' commands, so it waits for its own turn (BR-2678)
          const occupied = classify(chainDir, laned.config, ws.config, prev, top.value);
          const now = occupied.ok ? laneNames(laned.config, occupied.value) : undefined;
          if (now === undefined || now.length !== laned.held.length || !now.every((l) => laned.held.includes(l))) {
            const message = `batch: ${name(m)} ${now === undefined ? `: its lanes on the chain could not be worked out (${occupied.ok ? "" : occupied.error.message})` : `occupies ${now.length > 0 ? now.join(", ") : "no lane"} on the chain, not ${laned.held.join(", ")}`}; it goes back to the queue`;
            out.push({ at, m, drop: { reason: "lanes-differ", message, extra: now === undefined ? {} : { lanes: now } } });
            continue;
          }
        }
        out.push({ at, m, link });
        prev = top.value;
      }
      beat();
      return out;
    };

    type Verdict = { readonly kind: "steps"; readonly steps: Steps } | { readonly kind: "give-up"; readonly why: string; readonly reason: string } | { readonly kind: "error"; readonly error: unknown };
    interface Job { readonly done: Promise<Verdict>; verdict?: Verdict }
    /** The batch worktrees members are verified in: `dir` first, more beside it while all are busy and fewer than `width` (D-188). */
    const slots: { readonly dir: string; ready: boolean; busy: boolean }[] = [{ dir, ready: true, busy: false }];
    const busy = () => slots.filter((s) => s.busy).length;
    /** The verification of each link, by member and chain commit: a link rebuilt after a refusal ahead of it is verified again. */
    const jobs = new Map<string, Job>();
    const runsOf = new Map<number, number>();
    const keyOf = (l: Link) => `${l.entry} ${l.head}`;
    const startJob = (l: Link): Job => {
      let slot = slots.find((s) => !s.busy);
      if (!slot) {
        slot = { dir: `${dir}-${slots.length}`, ready: false, busy: false };
        slots.push(slot);
      }
      const taken = slot;
      taken.busy = true;
      runsOf.set(l.entry, (runsOf.get(l.entry) ?? 0) + 1);
      // reason: members' lines would interleave when several run at once, so each says whose it is (D-188)
      const out: Say = width > 1 ? (line) => say(`${name(l)}: ${line}`) : say;
      const job: Job = {
        done: (async (): Promise<Verdict> => {
          try {
            if (!taken.ready) {
              beat();
              const made = addDeclaredWorktree(ws.primary, ws.config.worktree, taken.dir, ["-q", "--detach", taken.dir, l.head], { template: templateSpec(ws), say: out });
              beat();
              if (!made.ok) return { kind: "give-up", why: `could not create a worktree to test in (${made.error.message.split("\n")[0]})`, reason: "no-worktree" };
              // reason: setup runs in every batch worktree, and fails the batch there as in the first one (BR-2173, D-188)
              const code = await runSetup(taken.dir);
              if (code !== 0) return { kind: "give-up", why: `setup exited ${code} in the batch worktree`, reason: "setup" };
              taken.ready = true;
            }
            return { kind: "steps", steps: await check(l, taken.dir, out) };
          } catch (error) {
            return { kind: "error", error };
          } finally {
            taken.busy = false;
          }
        })(),
      };
      void job.done.then((v) => (job.verdict = v));
      return job;
    };
    /** Waits for every verification still running, including those of a chain since rebuilt, so none outlives the batch. */
    const drain = async () => {
      await Promise.all([...jobs.values()].map((j) => j.done));
      const failed = [...jobs.values()].find((j) => j.verdict?.kind === "error")?.verdict;
      if (failed?.kind === "error") throw failed.error;
    };

    // A member's verdict counts only once every member ahead of it has its own, so what lands, and every member's
    // `batch.drop` and message, are as when they were added one at a time (D-188, BR-2173).
    let plan = stack(0, t.head);
    for (;;) {
      const broken = [...jobs.values()].find((j) => j.verdict !== undefined && j.verdict.kind !== "steps");
      if (broken) {
        await drain();
        const v = broken.verdict!;
        if (v.kind === "give-up") return giveUp(v.why, v.reason);
      }
      while (plan.length > 0) {
        const p = plan[0]!;
        if ("drop" in p) {
          say(p.drop.message);
          sendBack([p.m], p.drop.reason, p.drop.extra);
          plan.shift();
          continue;
        }
        const v = jobs.get(keyOf(p.link))?.verdict;
        if (v?.kind !== "steps") break;
        if (!v.steps.ok) {
          // reason: its refusal here may depend on changes ahead of it that are not on main yet, and the review is a sample;
          // it is judged again on its own turn or in a later batch, and no other member is affected (BR-2173, D-42).
          say(`batch: ${name(p.m)} was refused in the batch (${v.steps.reason}); it goes back to the queue, the others go on`);
          sendBack([p.m], "steps", { step: v.steps.reason });
          // reason: the members after it were verified on a chain holding it, so they are stacked again without it and verified again; the ones ahead keep their verdicts (D-188)
          plan = stack(p.at + 1, links[links.length - 1]!.head);
          continue;
        }
        notes.set(p.m.id, v.steps);
        links.push(p.link);
        plan.shift();
      }
      if (plan.length === 0) break;
      for (const p of plan) {
        if (busy() >= width) break;
        if ("link" in p && !jobs.has(keyOf(p.link))) jobs.set(keyOf(p.link), startJob(p.link));
      }
      await Promise.race([...jobs.values()].filter((j) => j.verdict === undefined).map((j) => j.done));
    }
    await drain();
    if (runsOf.size > 0) {
      const again = [...runsOf.values()].filter((n) => n > 1).length;
      say(`batch: verified ${runsOf.size} member(s) on the chain, up to ${width} at once; ${again} re-verified after a member ahead of them was refused`);
    }

    /** Whether a member's worktree is no longer as it joined, it left the batch, or its delegation changed (BR-2106, BR-2501). */
    const memberMoved = (l: Link) => {
      const now = git(l.worktree, "rev-parse", "HEAD");
      const clean = isClean(l.worktree);
      return !now.ok || now.value !== l.joined || !clean.ok || !clean.value || !inBatch(ws.db, l.entry, t.entry) || staleEpoch(ws.db, lander(l)) !== undefined;
    };
    // Settle on the longest prefix of the chain whose top passed the floor; `passed` holds the prefix lengths tested green.
    const passed = new Set<number>();
    let n = links.length;
    const laneList = laned ? laned.config.lanes.filter((l) => laned.held.includes(l.name)) : [];
    /**
     * Tests the prefix of length `len`. `only` narrows a cross-test run to the files that failed on the chain's top: the
     * bisection looks for where those start failing (BR-2645). `full` is false when that left out a file the prefix
     * selects, so a pass does not count as the prefix having passed its cross tests.
     */
    const floorOn = async (len: number, only?: ReadonlySet<string>): Promise<{ ok: boolean; log: string; skipped: boolean; fallback?: boolean; full: boolean; failed: readonly string[] }> => {
      const tip = links[len - 1]!.head;
      const co = git(dir, "checkout", "-q", "--detach", tip);
      if (!co.ok) return { ok: false, log: co.error.message, skipped: false, full: true, failed: [] };
      if (t.crossBatch) {
        const config = readWorkConfig(dir);
        if (!config.ok) return { ok: false, skipped: false, log: config.error.message, fallback: true, full: true, failed: [] };
        const all = testFilesFor(dir, config.value);
        if (!all.ok) return { ok: false, skipped: false, log: all.error.message, fallback: true, full: true, failed: [] };
        const available = new Set(all.value);
        const files = new Set<string>();
        for (const link of links.slice(0, len)) {
          for (const f of prefixSelections.get(link.entry)!) files.add(f);
          if (link.head === tip) continue;
          // The selector or its dependency graph may give a different answer on the combined tree.
          const onTip = crossTests(dir, link.before, link.base, config.value.testSelectCommand, available);
          if (!onTip.ok) return { ok: false, skipped: false, log: onTip.error.message, fallback: true, full: true, failed: [] };
          for (const f of onTip.value.files) files.add(f);
        }
        for (const file of files) {
          if (!available.has(file)) return { ok: false, skipped: false, log: `required test disappeared: ${file}`, fallback: true, full: true, failed: [] };
        }
        // reason: while bisecting, only the files that failed on the top say where the failure starts; the prefix that
        // will land gets its full cross tests afterwards, since `full` is false here (BR-2645, BR-2173)
        const chosen = only ? [...files].filter((f) => only.has(f)) : [...files];
        const full = chosen.length === files.size;
        if (!chosen.length) return { ok: true, log: "", skipped: false, full, failed: [] };
        const gate = await t.running.gate?.();
        if (gate && !gate.ok) return { ok: false, skipped: false, log: gate.error.message, fallback: true, full: true, failed: [] };
        run++;
        say(`batch: ${chosen.length} shared cross test file(s) on ${names(links.slice(0, len))} (${tip.slice(0, 9)})${full ? "" : `: only the ones that failed on the batch's top, of ${files.size}`}`);
        const results = await runLandingTests(ws, dir, config.value.testCommand, chosen.sort(), landingGroups(t.running), ws.config.testJobs, say);
        const failed = results.filter((r) => r.exitCode !== 0);
        return { ok: failed.length === 0, log: failed[0] ? `${failed[0].file} failed on ${tip}:\n${tail(failed[0].output)}` : "", skipped: false, full, failed: failed.map((r) => r.file) };
      }
      if (laned) {
        // reason: each held lane's command runs once on the prefix's top; a failure is bisected like a floor's (BR-2678, D-42)
        run++;
        if (len > 1) say(`batch: lane command(s) on ${names(links.slice(0, len))} (${tip.slice(0, 9)})`);
        const failed = await runLanes(ws, say, { wt: dir, entry: t.entry, subject: t.subject, lanes: laneList, running: t.running, tag: `-batch${run > 1 ? `-${run}` : ""}` });
        return { ok: failed === undefined, log: failed?.message ?? "", skipped: false, full: true, failed: [] };
      }
      const need = [...new Set(links.slice(0, len).flatMap((l) => [...(prefixSelections.get(l.entry) ?? [])]))].sort();
      const config = readWorkConfig(dir);
      const testCommand = config.ok ? config.value.testCommand : undefined;
      // reason: while bisecting a failed floor, only the files that failed on the top say where the failure starts; the
      // prefix that will land gets a whole floor afterwards, since `full` is false here (BR-2173, D-200)
      const files = only && testCommand ? [...only].sort() : undefined;
      const skip = files ? undefined : floorSkip(dir, t.base, tip, say);
      if (skip) {
        say(`floor: skipped — all ${skip.paths.length} changed path(s) of the batch are under floor_skip_paths (${skip.under.join(", ")})`);
        ws.db.event(ws.actor, "floor.skip", t.subject, { entry: t.entry, paths: skip.paths.slice(0, 50), under: skip.under });
      }
      // reason: a skipped floor runs no test, so the tests the members left to it run on their own (BR-2381, BR-2645)
      const alone = files ?? (skip ? need : undefined);
      if (alone) {
        if (alone.length === 0) return { ok: true, log: "", skipped: true, full: true, failed: [] };
        const gated = await t.running.gate?.();
        if (gated && !gated.ok) return { ok: false, skipped: false, log: gated.error.message, full: true, failed: [] };
        run++;
        say(`batch: ${alone.length} test file(s) on ${names(links.slice(0, len))} (${tip.slice(0, 9)})${files ? ": only the ones that failed in the floor on the batch's top" : ", left to a floor that was skipped"}`);
        const results = await runLandingTests(ws, dir, testCommand, alone, landingGroups(t.running), ws.config.testJobs, say);
        const failed = results.filter((r) => r.exitCode !== 0);
        return { ok: failed.length === 0, log: failed[0] ? `${failed[0].file} failed on ${tip}:\n${tail(failed[0].output)}` : "", skipped: Boolean(skip), full: !files, failed: failed.map((r) => r.file) };
      }
      run++;
      if (len > 1) say(`batch: floor on ${names(links.slice(0, len))} (${tip.slice(0, 9)})`);
      const floor = await runFloor(ws, say, dir, `land-${t.entry}-batch${run > 1 ? `-${run}` : ""}.log`, t.running, undefined, need);
      return { ok: floor.code === 0, log: `floor exited ${floor.code} (full log: ${floor.log})${floor.failed.length > 0 ? `; failing test file(s): ${floor.failed.join(", ")}` : ""}\n${floor.tail}`, skipped: false, full: true, failed: floor.failed };
    };
    let skipped = false;
    for (;;) {
      const top = await floorOn(n);
      if (top.fallback) return giveUp(top.log, "cross-tests");
      skipped = top.skipped;
      if (!top.ok) {
        // Binary search for the shortest failing prefix: the change at its top is the one whose addition fails (BR-2173).
        let lo = 0;
        let hi = n; // prefix length n fails
        let failLog = top.log;
        // reason: the floor's failing files bisect the same way as the cross tests' (BR-2173, BR-2645, D-200)
        const only = !laned && top.failed.length > 0 ? new Set(top.failed) : undefined;
        while (hi - lo > 1) {
          const mid = Math.floor((lo + hi) / 2);
          const r = await floorOn(mid, only);
          if (r.fallback) return giveUp(r.log, "cross-tests");
          if (r.ok) {
            if (r.full) passed.add(mid);
            lo = mid;
          } else {
            hi = mid;
            failLog = r.log;
          }
        }
        const culprit = links[hi - 1]!;
        ws.db.event(ws.actor, "batch.fail", t.subject, { entry: t.entry, why: `${tested} failed once ${name(culprit)} joined`, members: links.slice(1).map((l) => l.entry), culprit: culprit.entry, [runsKey]: run });
        // reason: a lane's command failing refuses with check, as it does for a landing alone (BR-2675, BR-2678)
        const reason = laned || t.crossBatch ? "check" : "floor";
        if (hi === 1) {
          sendBack(links.slice(1).map((l) => ({ entry: l.entry })), "leader-refused");
          end("refused", reason);
          return { kind: "refused", reason, message: failLog };
        }
        sendBack(links.slice(hi).map((l) => ({ entry: l.entry })), "behind", { culprit: culprit.entry });
        noteDrop({ entry: culprit.entry }, t.crossBatch ? "cross-tests" : laned ? "lane-command" : "floor"); // refused below, so it does not go back to waiting
        refuseInBatch(ws.db, t.entry, culprit.entry, `${tested} failed once ${name(culprit)} joined the batch of ${name(leader)}:\n${failLog}`, reason);
        say(`batch: ${tested} fails once ${name(culprit)} joins; it is refused, ${links.length > hi ? `${names(links.slice(hi))} go back to the queue, ` : ""}${names(links.slice(0, hi - 1))} ${laned ? "go on to the gate" : "land"}`);
        n = hi - 1;
        if (!passed.has(n)) continue;
      } else passed.add(n);

      // Every member's worktree is as it joined and the entry is still in this batch: otherwise what was tested is
      // not what would land (BR-2106). A member that changed goes back with the ones after it; the rest is tested again.
      const mine = git(ws.root, "rev-parse", "HEAD");
      const mineClean = isClean(ws.root);
      if (!mine.ok || mine.value !== t.head || !mineClean.ok || !mineClean.value) {
        sendBack(links.slice(1, n).map((l) => ({ entry: l.entry })), "leader-refused");
        end("refused", "moved-during-land");
        return { kind: "refused", reason: "moved-during-land", message: `the worktree changed during the batch, so what was tested is not what would land; ${names(links.slice(1, n))} went back to the queue; land again` };
      }
      const changed = links.slice(1, n).findIndex(memberMoved);
      if (changed === -1) break;
      const at = changed + 1;
      say(`batch: ${name(links[at]!)} changed or left during the batch; it ${n - at > 1 ? `and ${names(links.slice(at + 1, n))} go` : "goes"} back to the queue`);
      const first = links[at]!;
      sendBack([{ entry: first.entry }], inBatch(ws.db, first.entry, t.entry) ? "changed" : "lander-gone");
      sendBack(links.slice(at + 1, n).map((l) => ({ entry: l.entry })), "behind", { because: first.entry });
      n = at;
      if (passed.has(n)) break;
    }
    const landing = links.slice(0, n);
    const rest = links.slice(n);
    const tip = landing[landing.length - 1]!.head;
    const memberIds = landing.slice(1).map((l) => l.entry);
    const turn = holdsTurn(ws.db, t.entry);
    if (!turn.held) {
      sendBack(landing.slice(1).map((l) => ({ entry: l.entry })), "leader-lost-turn");
      end("lost-turn");
      return { kind: "lost", outcome: lostTurn(ws, t.subject, ws.root, turn.state, "before-main") };
    }
    const fingerprints = new Map(landing.map((l) => [l.entry, ownDiffId(l.worktree, main)]));
    // reason: main can get a failure record while the batch tests; each landing is checked again as main moves, on its own
    // changes, its tree facts worked out in the batch worktree at its commit only when main is failing (BR-2644, #348)
    // reason: and so is the owner's approval of the changes each closes, as its own steps found them (BR-2616, BR-2634)
    const closingOf = (l: Link) => {
      const s = notes.get(l.entry);
      return s?.ok ? s.closing : [];
    };
    const redCheck = (l: Link): RedMainCheck => ({
      subject: l.subject,
      closing: closingOf(l),
      wt: l.entry === t.entry ? ws.root : dir,
      facts: () => {
        if (l.entry === t.entry) return treeFacts(ws, ws.root, t.base, t.base, t.head, laned?.held);
        const was = git(dir, "rev-parse", "HEAD");
        const co = git(dir, "checkout", "-q", "--detach", l.head);
        if (!co.ok) return { kind: "unknown", message: `checkout of ${l.head.slice(0, 9)} to see whether the floor skips it failed: ${co.error.message}` };
        try {
          return treeFacts(ws, dir, t.base, l.base, l.head, laned?.held);
        } finally {
          if (was.ok) git(dir, "checkout", "-q", "--detach", was.value);
        }
      },
    });
    let final: readonly Link[] = landing;
    let snapshots: Extract<ReturnType<typeof moveMainGuarded>, { kind: "moved" }>["snapshots"];
    if (laned) {
      // reason: with lanes main moves only in the gate, and the whole chain goes through it at once (BR-2678, BR-2676)
      const stacked = new Map<number, { base: string; head: string }>();
      const batch: GateBatch = {
        dir,
        top: tip,
        restack: (leaderHead) => {
          let prev = leaderHead;
          for (const l of landing.slice(1)) {
            const reb = git(dir, "rebase", "-q", "--onto", prev, l.base, l.head);
            const top = reb.ok ? git(dir, "rev-parse", "HEAD") : reb;
            if (!top.ok) {
              if (rebaseInProgress(dir)) git(dir, "rebase", "--abort");
              return { kind: "redo", why: `${name(l)} no longer rebases onto the chain` };
            }
            stacked.set(l.entry, { base: prev, head: top.value });
            prev = top.value;
          }
          return { kind: "ok", top: prev };
        },
        lock: () => {
          const moved = landing.slice(1).find(memberMoved);
          if (moved) return { ok: false, why: `${name(moved)} changed or left while the batch waited at the gate` };
          // reason: all members are locked in at once, after the last check, so none can give its entry up while main moves (issue #42)
          return lockBatch(ws.db, t.entry, memberIds) ? { ok: true } : { ok: false, why: "a member left the batch (its lander stopped)" };
        },
        unlock: () => unlockBatch(ws.db, t.entry, memberIds),
        landers: landing.map(lander),
        redMain: landing.slice(1).map(redCheck),
      };
      const gate = await throughGate(ws, say, { wt: ws.root, entry: t.entry, subject: t.subject, branch: t.branch, laneBase: t.base, head: t.head, held: laned.held, running: t.running, me: batch.landers[0]!, closing: closingOf(landing[0]!), batch });
      if (gate.kind === "lost") {
        sendBack(landing.slice(1).map((l) => ({ entry: l.entry })), "leader-lost-turn");
        end("lost-turn");
        return { kind: "lost", outcome: lostTurn(ws, t.subject, ws.root, gate.state, "before-main") };
      }
      // reason: a member whose delegation changed just before main moved is refused on its own turn, so the batch redoes its segment without it (BR-2501, BR-2678)
      if (gate.kind === "stale" || (gate.kind === "refused" && gate.staleSubject !== undefined && gate.staleSubject !== t.subject)) {
        sendBack(landing.slice(1).map((l) => ({ entry: l.entry })), "stale");
        end("redo");
        return { kind: "again" };
      }
      if (gate.kind === "refused") {
        for (const l of landing.slice(1)) {
          if (gate.moving) reopenForGoneLander(ws, l, say);
          leaveBatch(ws.db, l.entry);
          noteDrop({ entry: l.entry }, gate.moving ? "main-not-moved" : "leader-refused");
        }
        end("refused", gate.reason);
        return { kind: "refused", reason: gate.reason, message: gate.message, ...(gate.findings ? { findings: gate.findings } : {}) };
      }
      final = landing.map((l, i) => (i === 0 ? { ...l, base: gate.base, head: gate.head } : { ...l, ...(stacked.get(l.entry) ?? {}) }));
      snapshots = gate.snapshots;
    } else {
    // reason: all members are locked in at once, after the last check, so none can give its entry up while main moves (issue #42).
    if (!lockBatch(ws.db, t.entry, memberIds)) {
      return giveUp("a member left the batch (its lander stopped)", "lock");
    }
    const moved = moveMainGuarded(ws, t.base, tip, landing.map(lander), landing.map(redCheck));
    if (moved.kind === "stale" && moved.subject !== t.subject) {
      // reason: a member's delegation was redelegated or taken back after the last check: the batch cannot land as tested,
      // so its members go back and this landing goes on alone, as when the lock fails (BR-2501)
      unlockBatch(ws.db, t.entry, memberIds);
      return giveUp(`${moved.subject}'s delegation epoch changed just before ${main} moved`, "delegation");
    }
    if (moved.kind === "red-main" && moved.subject !== t.subject) {
      // reason: a member waits for main's failure record that came while the batch tested: its members go back, each judged
      // on its own turn, and this landing goes on alone, where it is judged again as main moves (BR-2644)
      unlockBatch(ws.db, t.entry, memberIds);
      return giveUp(`${moved.subject} waits for the failing ${main}: ${moved.message}`, "red-main");
    }
    if (moved.kind === "closing" && moved.subject !== t.subject) {
      // reason: a member lost its owner approval while the batch tested: its members go back, each judged on its
      // own turn, and this landing goes on alone, where it is judged again as main moves (BR-2634, BR-2616)
      unlockBatch(ws.db, t.entry, memberIds);
      return giveUp(`${moved.subject}: ${moved.message}`, moved.reason);
    }
    if (moved.kind !== "moved") {
      unlockBatch(ws.db, t.entry, memberIds);
      for (const l of landing.slice(1)) {
        reopenForGoneLander(ws, l, say);
        noteDrop({ entry: l.entry }, moved.kind === "stale" || moved.kind === "red-main" || moved.kind === "closing" ? "leader-refused" : "main-not-moved");
      }
      const reason = moved.kind === "stale" ? "delegation" : moved.kind === "red-main" ? "red-main" : moved.reason;
      end("refused", reason);
      return { kind: "refused", reason, message: moved.message };
    }
    snapshots = moved.snapshots;
    }
    // reason: members are recorded landed before the leader, so a member never sees its leader done while it is still batched (BR-2172).
    for (const l of final.slice(1)) landBatched(ws.db, l.entry, l.head);
    finishEntry(ws.db, t.entry, "landed", final[0]!.head);
    landedMembers = memberIds;
    end("landed");
    const landedAt = new Map<number, number>();
    const criticalities = new Map<number, Criticality | undefined>();
    // reason: each member of a lane batch records the lanes and the batch's test base, so a red main pauses its lanes (BR-2677, BR-2678)
    const onLanes = laned ? { floor_deferred: true, lanes: [...laned.held], lane_base: t.base } : t.crossBatch ? { floor_deferred: true } : {};
    for (const l of final) {
      const s = notes.get(l.entry);
      const critical = criticalityDetail(ws, { base: l.base, head: l.head, entry: l.entry, subject: l.subject }, say);
      criticalities.set(l.entry, critical.criticality);
      const landed = ws.db.event(ws.actor, "land.ok", l.subject, { sha: l.head, base: l.base, branch: l.branch, diff: fingerprints.get(l.entry) ?? null, ...(skipped ? { floor_skipped: true } : {}), ...(l.entry !== t.entry ? { batched_by: t.entry } : { batch: final.slice(1).map((x) => x.entry), [runsKey]: run }), ...snapshotDetail(l.subject !== null ? snapshots.get(l.subject) : undefined), ...onLanes, ...critical });
      // Open review findings naming a document retired or superseded on this member's tree are closed by its landing (BR-2435).
      if (s?.ok) closeRetired(ws.db, new Set(s.retired), landed);
      leaveOnLanding(ws.db, l.subject);
      landedAt.set(l.entry, landed);
      say(`landed ${l.head.slice(0, 9)} (${name(l)}) on ${main}`);
    }
    if (rest.length > 0) say(`batch: ${names(rest)} were not landed with it`);
    // The background floor starts on the main this batch made, before after_land (BR-2218, BR-2219).
    if (laned || t.crossBatch) ensureWatcher(ws, say);
    for (const l of final) {
      const s = notes.get(l.entry);
      afterLand(ws, say, { entry: l.entry, subject: l.subject, base: l.base, head: l.head, branch: l.branch, landed: landedAt.get(l.entry)!, review: s?.ok ? s.review : undefined, criticality: criticalities.get(l.entry) });
    }
    return { kind: "landed", sha: final[0]!.head };
  } finally {
    end("error"); // an exception ended the batch without an outcome; the throw itself carries the cause
    removeBatchWorktrees(ws, t.entry);
  }
}

/**
 * After a batch was locked but main did not move: a member whose lander process is gone (a signal ended it while
 * it was locked, so it left its close commit, BR-2099) gets its close commit taken back here, as its own landing
 * would have done (BR-2018). A live member reopens it itself: a signalled one waits in its handler until it is
 * unlocked and then takes it back (BR-2099, issue #43), any other one when its own landing later fails.
 */
export function reopenForGoneLander(ws: Workspace, l: { entry: number; subject: string | null; worktree: string }, say: Say): boolean {
  const row = ws.db.db.query<{ pid: number | null; pid_start: string | null }, [number]>("SELECT pid, pid_start FROM queue WHERE id = ?").get(l.entry);
  if (!l.subject || !row || row.pid === null || row.pid_start === null || isGone({ pid: row.pid, start: row.pid_start }) !== true) return false;
  const top = git(l.worktree, "log", "-1", "--format=%s");
  const files = git(l.worktree, "-c", "core.quotePath=false", "diff", "--name-only", "HEAD~1", "HEAD");
  if (!top.ok || top.value !== closeSubject(l.subject) || !files.ok || files.value.includes("\n")) return false;
  return reopen(l.worktree, { subject: l.subject, doc: idOfChangeFile(files.value) ?? l.subject, path: files.value, stamped: [] }, say);
}

/** What a landed member says when its branch could not follow its commit on main (BR-2191). */
export function followHint(moved: BranchMoveFailure, main: string): string {
  if (moved.kind === "moved") return `this worktree's branch moved after it joined the batch, so it was left as it is; \`git rebase ${main}\` brings it up to date`;
  if (moved.kind === "files") return `local edits keep this worktree's files from following the landed commit; the branch was left as it is; \`git rebase ${main}\` brings it up to date`;
  // reason: a failed undo already says where HEAD and the files are, so the hint never claims they stayed (BR-2191, BR-2258).
  if (moved.kind === "undo") return `${moved.message}; \`git rebase ${main}\` brings it up to date`;
  return `${moved.message}; the branch was left as it is; \`git rebase ${main}\` brings it up to date once that git command has ended`;
}

/**
 * A member of another lander's batch whose change that lander landed (BR-2172): its own branch moves by a
 * compare-and-swap from the HEAD it joined with to its commit on main, and its index and files follow in the same step
 * under git's index lock (BR-2258); then it finishes
 * like any landing. A commit made in the worktree meanwhile stays, and the message says how to catch up.
 */
export function landedInBatch(ws: Workspace, opts: LandOptions, say: Say, t: { entry: number; subject: string | null }, by: { leader: number; sha: string; head: string }): LandOutcome {
  const wt = ws.root;
  const main = ws.config.main;
  say(`landed ${by.sha.slice(0, 9)} on ${main} in the batch of queue entry ${by.leader}`);
  // reason: under git's index lock, so a commit tried while the branch moves is refused instead of recording the joined tree on top of main (BR-2258, issue #36).
  const moved = moveBranch(wt, by.head, by.sha, `canon: landed in batch ${by.leader}`);
  if (moved) say(followHint(moved, main));
  return finishLanding(ws, opts, say, { entry: t.entry, subject: t.subject, sha: by.sha });
}
