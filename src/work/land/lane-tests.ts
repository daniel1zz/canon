import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readConfig } from "../../invocation/config.ts";
import { git } from "../../kernel/git.ts";
import type { Say, Workspace } from "../workspace.ts";
import { floorWithReport } from "./checks/floor.ts";
import { runLandingTests } from "./checks/merged-tests.ts";
import type { Lane } from "./lanes-config.ts";
import { landingGroups, type Running } from "./outcome.ts";
import { forgetEnded } from "../verify/stop-groups.ts";
import { heavyEnv } from "../verify/heavy-step.ts";
import { remoteEnv } from "../verify/remote-hosts.ts";

/** Why a lane's command refused the landing (BR-2675): the message names the lane, the command, the failing files and the log. */
export interface LaneFailure {
  readonly lane: string;
  readonly message: string;
}

/**
 * Runs the command of each lane in `lanes` (in config order) on the tree in `wt`, after the landing's own steps passed
 * (BR-2675). Each waits for the machine load like the landing's other tests (BR-2630) and takes no full-run slot
 * (BR-2576, D-174); a command with `{report}` that fails has its failing test files run once more alone with
 * `test_command` (BR-2303), and when all of them pass the lane passes and they are recorded as flaky (BR-2534). The first
 * lane that fails ends it: the later lanes do not run. `tag` names the logs of one run of a lane batch's chain apart, so a
 * prefix tested while bisecting keeps its own log (BR-2678).
 */
export async function runLanes(ws: Workspace, say: Say, v: { wt: string; entry: number; subject: string | null; lanes: readonly Lane[]; running: Running; tag?: string }): Promise<LaneFailure | undefined> {
  const config = readConfig(v.wt);
  if (!config.ok) return { lane: v.lanes[0]?.name ?? "", message: `the lanes' commands cannot run: canon/config.yaml of the landing tree cannot be read: ${config.error.message}` };
  for (const lane of v.lanes) {
    say(`canon: lane ${lane.name}: running ${lane.command}`);
    // reason: a lane command is a heavy step, so it waits for the load; it is no full run, so it takes no slot, or a
    // background floor holding the slot would stop every lane (BR-2630, BR-2576, D-174)
    const gated = await v.running.gate?.();
    if (gated && !gated.ok) return { lane: lane.name, message: `lane ${lane.name}: ${gated.error.message}` };
    const log = join(dirname(ws.db.db.filename), "logs", `land-${v.entry}-lane-${lane.name}${v.tag ?? ""}.log`);
    mkdirSync(dirname(log), { recursive: true });
    const fd = openSync(log, "w");
    const notes: string[] = [];
    let failing: string[] = [];
    const t0 = performance.now();
    let code: number;
    try {
      code = await floorWithReport(ws.db, config.value, v.wt, lane.command, async (command) => {
        // reason: in a process group of its own, so a signal to the landing stops the command's children too (BR-2099)
        // reason: the remote hosts are checked when the first project command is about to start, once per process (BR-2689)
        const env = heavyEnv(await remoteEnv({ root: v.wt, db: ws.db, actor: ws.actor, config: config.value }));
        const proc = Bun.spawn(["sh", "-c", command], { cwd: v.wt, stdout: fd, stderr: fd, detached: true, env });
        const groups = landingGroups(v.running);
        groups.add(proc.pid);
        const exit = await proc.exited;
        forgetEnded(groups);
        return exit;
      }, (line) => notes.push(line), (files) => { failing = files; });
    } finally {
      closeSync(fd);
    }
    if (notes.length) appendFileSync(log, notes.map((n) => `${n}\n`).join(""));
    let flaky: string[] = [];
    if (code !== 0 && failing.length > 0 && config.value.testCommand) {
      // reason: a test that fails in the lane's run is run once more alone; passing alone it is flaky, not a failure (BR-2303, BR-2534)
      say(`canon: lane ${lane.name}: rerunning alone ${failing.length} test file(s) that failed: ${failing.join(", ")}`);
      const runs = await runLandingTests(ws, v.wt, config.value.testCommand, failing, landingGroups(v.running), 1, say);
      appendFileSync(log, `\ncanon: rerunning alone: ${runs.map((r) => `${r.file} ${r.exitCode === 0 ? "pass" : `exit ${r.exitCode}`}`).join(", ")}\n`);
      const still = runs.filter((r) => r.exitCode !== 0).map((r) => r.file);
      if (runs.length === failing.length && still.length === 0) {
        flaky = failing;
        code = 0;
      } else {
        failing = still.length > 0 ? still : failing;
      }
    }
    const ms = Math.round(performance.now() - t0);
    ws.db.event(ws.actor, "lane.test", v.subject, { entry: v.entry, lane: lane.name, command: lane.command, ms, exit: code, log, ...(v.tag !== undefined ? { batch: true } : {}), ...(flaky.length > 0 ? { flaky } : {}) });
    if (flaky.length > 0) {
      const sha = git(v.wt, "rev-parse", "HEAD");
      ws.db.event(ws.actor, "floor.flaky", v.subject, { sha: sha.ok ? sha.value : null, files: flaky, log, lane: lane.name });
      say(`canon: lane ${lane.name}: passed once its failing test file(s) passed alone; they are flaky: ${flaky.join(", ")} (canon work due)`);
      continue;
    }
    if (code === 0) continue;
    const tail = readFileSync(log, "utf8").split("\n").slice(-40).join("\n");
    const files = failing.length > 0 ? `; failing test file(s): ${failing.join(", ")}` : "";
    const rerun = failing.length > 0 ? `canon work test ${failing.join(" ")}` : lane.command;
    return { lane: lane.name, message: `lane ${lane.name}: \`${lane.command}\` exited ${code} on the tree being landed (BR-2675)${files}; full log: ${log}\nrun it here with: ${rerun}\n${tail}` };
  }
  return undefined;
}
