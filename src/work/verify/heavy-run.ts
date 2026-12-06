import { constants } from "node:os";
import { err, ok, type Result } from "../../kernel/result.ts";
import { claimOfWorktree } from "../claims/claims.ts";
import type { Workspace } from "../workspace.ts";
import { heavyEnv, passHeavyStep } from "./heavy-step.ts";
import { checkedHosts, remoteEnv } from "./remote-hosts.ts";
import { machineLoad, type LoadDeps } from "./load-gate.ts";
import { badPattern, release, runRemote, slotsInUse, takeSlot } from "./remote-run.ts";
import { groupAlive, stopGroups } from "./stop-groups.ts";

/**
 * `canon heavy run [--] <command> [args…]` (BR-2631, D-161): passes the load gate as a `heavy-run` step (BR-2630), then runs
 * the command in the foreground in a process group of its own, with `CANON_HEAVY_STEP=1` in its environment, so a heavy
 * step it starts does not wait on it again. A signal to canon is passed on to the whole group; the exit code is the
 * command's, or 128 plus the signal that ended it.
 *
 * With `--host auto` or a remote_hosts host the command may run on another machine instead (BR-2700, D-191): see
 * remote-run.ts. The load gate is for running here only.
 */

const SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
const codeOf = (sig: NodeJS.Signals): number => 128 + (constants.signals[sig] ?? 0);

export interface HeavyRunDeps {
  readonly load?: LoadDeps;
  readonly cwd?: string;
  /** Where canon's own lines about the machine go: standard error but in tests. */
  readonly note?: (line: string) => void;
  /** How often a run for a named host whose slots are all in use looks again; 2 s but in tests. */
  readonly slotPollMs?: number;
}

/** Where the command runs: `local` (the default), `auto` or a remote_hosts host (BR-2700); what comes back with --bring. */
export interface HeavyRunOptions {
  readonly host?: string;
  readonly bring?: readonly string[];
}

/** The exit code a remote run whose --bring outputs did not come back ends with, the command having succeeded (BR-2701, BR-2022). */
const NOT_BROUGHT = 1;

/**
 * Where an `auto` run goes (BR-2700, D-191): the machine with the most free right now, this one counting as one: here the
 * CPUs less the load the load gate reads, rounded down; a host the slots the check settled on less those in use. A tie
 * stays here, which sends no tree.
 */
export function pickMachine(here: number | undefined, hosts: readonly { host: string; free: number }[]): string {
  let best = "local";
  let most = here ?? 0;
  for (const h of hosts) {
    if (h.free > most) {
      best = h.host;
      most = h.free;
    }
  }
  return best;
}

/** The exit code `canon heavy run` ends with, or an error that is the command's own (nothing to run, process table unreadable). */
export async function heavyRun(ws: Workspace, argv: readonly string[], say: (line: string) => void, deps: HeavyRunDeps = {}, opts: HeavyRunOptions = {}): Promise<Result<number>> {
  const [program, ...rest] = argv;
  if (program === undefined || program === "") return err("invalid", "canon heavy run needs a command: canon heavy run -- <command> [args…]; a compound command goes in sh -c '…' (BR-2631)");
  const subject = claimOfWorktree(ws.db, ws.root)?.subject ?? ws.actor;
  const host = opts.host ?? "local";
  const bring = opts.bring ?? [];
  const note = deps.note ?? ((line: string) => console.error(line));
  if (host === "") return err("invalid", "--host takes auto, local or a host remote_hosts declares (BR-2700)");
  for (const p of bring) {
    const why = badPattern(p);
    if (why !== undefined) return err("invalid", `--bring ${JSON.stringify(p)} ${why} (BR-2701)`);
  }
  if (host === "local" && bring.length > 0) return err("invalid", "--bring is for a run on another machine: give --host auto or a host; a run here leaves its outputs in place (BR-2701)");
  const declared = ws.config.remoteHosts ?? [];
  if (host !== "local" && host !== "auto" && !declared.some((h) => h.host === host)) {
    return err("invalid", `--host ${host}: ${host} is not in remote_hosts (${declared.length === 0 ? "none declared" : declared.map((h) => h.host).join(", ")}); --host takes auto, local or a declared host (BR-2700)`);
  }
  if (host !== "local" && declared.length > 0) {
    const remote = await placeRemote(ws, host, say, note, deps);
    if (!remote.ok) return remote;
    if (remote.value !== undefined && "signal" in remote.value) return ok(codeOf(remote.value.signal));
    if (remote.value !== undefined) {
      const { name, slot } = remote.value;
      let outcome: Awaited<ReturnType<typeof runRemote>>;
      try {
        outcome = await runRemote({ root: ws.root, host: name, cwd: deps.cwd ?? process.cwd(), command: argv, bring, prepare: ws.config.remotePrepare, main: ws.config.main, db: ws.db, actor: ws.actor, subject: claimOfWorktree(ws.db, ws.root)?.subject ?? null, note });
      } finally {
        release(slot);
      }
      if (outcome.kind === "signalled") return ok(codeOf(outcome.signal));
      if (outcome.kind === "lost") return err("io", `canon heavy run: ${outcome.reason}; the command is not run again (BR-2700)`);
      if (outcome.kind === "ran") {
        if (outcome.fetchFailed !== undefined) {
          note(`canon heavy run: the outputs (${bring.join(", ")}) did not come back from ${name}: ${outcome.fetchFailed}`);
          return outcome.code === 0 ? err("io", `canon heavy run: the outputs did not come back from ${name}: ${outcome.fetchFailed} (BR-2701)`) : ok(outcome.code);
        }
        if (outcome.missing.length > 0) {
          note(`canon heavy run: on ${name} nothing matched ${outcome.missing.map((m) => JSON.stringify(m)).join(", ")}, so it did not come back (BR-2701)`);
          return ok(outcome.code === 0 ? NOT_BROUGHT : outcome.code);
        }
        return ok(outcome.code);
      }
      // reason: nothing ran there yet, so auto runs it here and a named host fails; canon never moves a named run (BR-2700)
      if (host !== "auto") return err("io", `canon heavy run --host ${name}: ${outcome.reason}; nothing ran (BR-2700)`);
      note(`canon heavy run: running here instead: ${name}: ${outcome.reason}`);
      ws.db.event(ws.actor, "heavy.remote.fallback", claimOfWorktree(ws.db, ws.root)?.subject ?? null, { host: name, reason: outcome.reason });
    }
  }
  let stopped: NodeJS.Signals | undefined;
  const onWait = (sig: NodeJS.Signals) => {
    stopped = sig;
  };
  for (const s of SIGNALS) process.on(s, onWait);
  let passed: Awaited<ReturnType<typeof passHeavyStep>>;
  try {
    passed = await passHeavyStep(ws, { kind: "heavy-run", subject, worktree: ws.root, say, aborted: () => stopped !== undefined, ...(deps.load ? { deps: deps.load } : {}) });
  } finally {
    for (const s of SIGNALS) process.off(s, onWait);
  }
  if (!passed.ok) return passed;
  if (passed.value === "aborted") {
    say(`stopped by ${stopped!} while waiting for the machine load: the command did not run`);
    return ok(codeOf(stopped!));
  }
  // reason: the remote hosts are checked once the gate passed, as the command is about to start (BR-2689)
  const env = heavyEnv(await remoteEnv(ws));
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    // reason: a process group of its own, so a signal reaches everything the command started (BR-2631)
    proc = Bun.spawn([program, ...rest], { cwd: deps.cwd ?? process.cwd(), stdin: "inherit", stdout: "inherit", stderr: "inherit", detached: true, env });
  } catch (e) {
    return err("io", `canon heavy run: cannot start ${program}: ${(e as Error).message}`);
  }
  const forward = (sig: NodeJS.Signals) => {
    try {
      process.kill(-proc.pid, sig);
    } catch {
      // reason: the group ended on its own meanwhile; nothing left to signal
    }
  };
  for (const s of SIGNALS) process.on(s, forward);
  const exit = await proc.exited;
  for (const s of SIGNALS) process.off(s, forward);
  // reason: nothing the command started is left running when canon heavy run ends (BR-2631)
  if (groupAlive(proc.pid)) await stopGroups([proc.pid], () => false);
  const sig = proc.signalCode;
  return ok(sig !== null ? codeOf(sig as NodeJS.Signals) : exit);
}

/**
 * The host a run goes to and the slot it holds there, or undefined to run here (BR-2700). A named host must have passed
 * the check (BR-2689) and waits for a free slot; `auto` picks by pickMachine and stays here when the host it picked has
 * no slot left by the time it takes one.
 */
async function placeRemote(ws: Workspace, host: string, say: (line: string) => void, note: (line: string) => void, deps: HeavyRunDeps): Promise<Result<{ name: string; slot: string } | { signal: NodeJS.Signals } | undefined>> {
  const checked = await checkedHosts(ws);
  if (host !== "auto") {
    const usable = checked.usable.find((h) => h.host === host);
    if (usable === undefined) return err("io", `canon heavy run --host ${host}: ${host} is not usable: ${checked.left.get(host) ?? "not checked"}; nothing ran (BR-2700)`);
    let stopped: NodeJS.Signals | undefined;
    const onWait = (sig: NodeJS.Signals) => {
      stopped = sig;
    };
    for (const s of SIGNALS) process.on(s, onWait);
    try {
      for (let said = false; ; said = true) {
        const slot = takeSlot(ws.root, host, usable.slots);
        if (slot !== undefined) return ok({ name: host, slot });
        if (!said) say(`canon: waiting for a slot on ${host}: all ${usable.slots} in use`);
        await Bun.sleep(deps.slotPollMs ?? 2000);
        if (stopped !== undefined) {
          say(`stopped by ${stopped} while waiting for a slot on ${host}: the command did not run`);
          return ok({ signal: stopped });
        }
      }
    } finally {
      for (const s of SIGNALS) process.off(s, onWait);
    }
  }
  const machine = (deps.load ?? machineLoad).read();
  const here = machine === undefined ? undefined : Math.max(0, Math.floor(machine.cpus - machine.load5));
  const free = checked.usable.map((h) => ({ host: h.host, free: Math.max(0, h.slots - slotsInUse(ws.root, h.host)), slots: h.slots }));
  const rest = [...free];
  for (;;) {
    const name = pickMachine(here, rest);
    if (name === "local") return ok(undefined);
    const h = rest.find((x) => x.host === name)!;
    const slot = takeSlot(ws.root, name, h.slots);
    if (slot !== undefined) {
      note(`canon heavy run: on ${name} (${h.free} of ${h.slots} slots free there; ${here === undefined ? "load not read" : `${here} idle CPU(s)`} here)`);
      return ok({ name, slot });
    }
    rest.splice(rest.indexOf(h), 1);
  }
}
