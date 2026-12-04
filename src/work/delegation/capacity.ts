import { diskFreeNow, levelTight, MEMORY_LIMITS, memoryNow, type Memory, type MemoryLimits } from "../../kernel/machine.ts";
import { worktreesDirOf } from "../session/config-keys.ts";
import { ok, type Result } from "../../kernel/result.ts";
import type { Corpus } from "../../knowledge/documents/model.ts";
import { machineNow, type Machine } from "../session/load.ts";
import type { Workspace } from "../workspace.ts";
import { changeStates, isClosed } from "../../knowledge/changes/state.ts";

/**
 * Machine capacity when a delegation would add a worker (BR-2526, D-136): memory pressure, the 5-minute load per CPU, the free disk,
 * and the worker slots held. Measured before the write transaction; `refusal` decides inside it, where the slots are
 * counted, so two sessions delegating at once cannot both take the last slot.
 */
export interface Capacity extends Readings {
  /** Delegations in force that hold no slot: their change is closed on main, or they are stalled (BR-2522). */
  readonly free: ReadonlySet<string>;
  /** The changes whose delegation is stalled (BR-2522): delegating one of them again is no conflict (BR-2526). */
  readonly stalled: ReadonlySet<string>;
}

/**
 * The free disk space where workers' worktrees go, in GB (BR-2526, #316): a number when read, `unmeasured` when it could
 * not be read; absent when it is not checked (`min_free_disk_gb` 0, or a CANON_MACHINE without a disk field).
 */
export type DiskReading = number | "unmeasured";

export interface Readings {
  readonly memory: Memory | undefined;
  readonly machine: Machine | undefined;
  readonly disk?: DiskReading | undefined;
}

/** Where to read the free disk space and the GB under which it is too little; absent or 0, the disk is not checked. */
export interface DiskCheck {
  readonly path: string;
  readonly min: number;
}

/**
 * The machine readings. `CANON_MACHINE=<memory>,<load5>,<cpus>[,<free disk GB>]` replaces them (memory
 * normal|warn|critical|none, load `none` for an unmeasured load, disk `none` for an unmeasured disk), so tests do not
 * depend on how busy the machine running them is, as CANON_NOW does for the clock. A value in any other form fails loudly.
 */
export function readings(env: Readonly<Record<string, string | undefined>> = process.env, limits: MemoryLimits = MEMORY_LIMITS, disk?: DiskCheck): Readings {
  const v = env["CANON_MACHINE"];
  const checked = disk !== undefined && disk.min > 0;
  if (v === undefined || v === "") return { memory: memoryNow(undefined, limits), machine: machineNow(), ...(checked ? { disk: diskFreeNow(disk.path) ?? "unmeasured" } : {}) };
  const m = /^(normal|warn|critical|none),(none|\d+(?:\.\d+)?),(\d+)(?:,(none|\d+(?:\.\d+)?))?$/.exec(v);
  if (!m) throw new Error(`CANON_MACHINE=${JSON.stringify(v)} is not <normal|warn|critical|none>,<load|none>,<cpus>[,<free disk GB|none>] (e.g. normal,1.5,8 or normal,1.5,8,40)`);
  const [, mem, load, cpus, free] = m;
  return {
    memory: mem === "none" ? undefined : { tight: levelTight(mem!, limits), text: `memory pressure ${mem}` },
    machine: load === "none" ? undefined : { load5: Number(load), cpus: Number(cpus) },
    // reason: a fake that names no disk leaves the disk out, so the many tests faking only memory and load stay independent of this disk (BR-2526)
    ...(!checked || free === undefined ? {} : { disk: free === "none" ? "unmeasured" : Number(free) }),
  };
}

/** The disk check of `ws`: the disk holding its change worktrees, against policies.capacity.min_free_disk_gb (BR-2526). */
export const diskCheck = (ws: Workspace): DiskCheck => ({ path: worktreesDirOf(ws.config, ws.primary), min: ws.config.capacityPolicy.min_free_disk_gb });

/** Reads the machine and works out which delegations in force hold no slot. */
export function measure(ws: Workspace, main: Corpus, read: () => Readings = () => readings(process.env, ws.config.capacityPolicy, diskCheck(ws))): Result<Capacity> {
  // reason: closed and stalled are the change state's to say, a branch-only change dropped since included (BR-2526, BR-2571)
  const all = changeStates(ws, { corpus: main, backlog: [], delegatable: false });
  if (!all.ok) return all;
  return ok({ ...read(), free: new Set(all.value.states.filter((s) => isClosed(s) || s.stalled !== undefined).map((s) => s.id)), stalled: new Set(all.value.states.filter((s) => s.stalled !== undefined).map((s) => s.id)) });
}

/** The signals that could not be read, in the order the rule names them (BR-2526). */
export const unmeasured = (c: Readings): ("memory" | "load" | "disk")[] => [...(c.memory ? [] : ["memory" as const]), ...(c.machine ? [] : ["load" as const]), ...(c.disk === "unmeasured" ? ["disk" as const] : [])];

/** The free disk reason, when the disk was read and holds less than min_free_disk_gb (BR-2526). */
export function diskShort(ws: Workspace, disk: DiskReading | undefined): string | undefined {
  const min = ws.config.capacityPolicy.min_free_disk_gb;
  if (typeof disk !== "number" || min <= 0 || disk >= min) return undefined;
  return `free disk ${disk.toFixed(1)} GB (limit ${min} GB, policies.capacity.min_free_disk_gb)`;
}

/**
 * Inside the delegation's write transaction: the reasons a new worker is refused, with what was measured, or undefined
 * when it may start. Unmeasured signals take no part (BR-2526); the slots are always counted.
 */
/**
 * The machine conditions of BR-2526 (1, memory under pressure; 2, load too high; 4, too little free disk) that hold now,
 * one reason each; the worker slots are not among them. `canon work due` lists a `capacity` item while any holds (BR-2527).
 */
export function pressure(ws: Workspace, c: Readings): string[] {
  const perCpu = ws.config.delegateMaxLoadPerCpu;
  const reasons: string[] = [];
  if (c.memory?.tight) reasons.push(c.memory.text);
  // reason: compared unrounded, as BR-2400 does, so 15.96 on 8 CPUs is under a limit of 16 (BR-2526)
  if (c.machine && c.machine.load5 >= perCpu * c.machine.cpus) reasons.push(`5-minute load ${c.machine.load5.toFixed(1)} on ${c.machine.cpus} CPUs (limit ${perCpu * c.machine.cpus})`);
  const disk = diskShort(ws, c.disk);
  if (disk) reasons.push(disk);
  return reasons;
}

/**
 * What is checked: `all` for a heavy delegation that adds a worker; `light` (BR-2632) for a light one, which does not look at
 * the load; `load` for a re-delegation that turns a light delegation heavy, which adds the load check and nothing else.
 */
export type Checked = "all" | "light" | "load";

export function refusal(ws: Workspace, c: Capacity, checked: Checked = "all"): { reasons: string[]; detail: Record<string, unknown> } | undefined {
  const rows = ws.db.db.query<{ subject: string }, []>("SELECT subject FROM delegations WHERE ended IS NULL").all();
  const held = rows.filter((r) => !c.free.has(r.subject)).length;
  const max = ws.config.delegateMaxWorkers;
  const perCpu = ws.config.delegateMaxLoadPerCpu;
  // reason: a light worker runs no tests or builds, so the load is not its to wait for; its memory, its disk and its slot still count, and the heavy steps it runs wait on their own (BR-2632, BR-2630)
  const reasons = checked === "light" ? pressure(ws, { memory: c.memory, machine: undefined, disk: c.disk }) : checked === "load" ? pressure(ws, { memory: undefined, machine: c.machine }) : pressure(ws, c);
  if (checked !== "load" && held >= max) reasons.push(`${held} of delegate_max_workers (${max}) in use`);
  if (reasons.length === 0) return undefined;
  return {
    reasons,
    detail: { reason: "capacity", reasons, held, max, ...(c.memory ? { memory: c.memory.text } : {}), ...(c.machine ? { load: Math.round(c.machine.load5 * 10) / 10, cpus: c.machine.cpus, perCpu } : {}), ...(typeof c.disk === "number" ? { diskFreeGb: Math.round(c.disk * 10) / 10, minFreeDiskGb: ws.config.capacityPolicy.min_free_disk_gb } : {}), unmeasured: unmeasured(c) },
  };
}

/** The load condition alone (BR-2526 condition 2), when it holds: what a light delegation went past (BR-2632). */
export const loadOver = (ws: Workspace, c: Pick<Capacity, "machine">): string | undefined => pressure(ws, { memory: undefined, machine: c.machine })[0];

/** The refusal message (BR-2526). */
export const refusalMessage = (subject: string, reasons: readonly string[]): string =>
  `${subject} not delegated: the machine has no room for another worker (BR-2526): ${reasons.join("; ")}. Wait for a worker to land or for the load to fall${reasons.some((r) => r.startsWith("free disk ")) ? ", or free disk space" : ""}, then delegate again`;

/** How many more light delegations fit: the free worker slots, as BR-2526 counts them (BR-2642). */
export function lightRoom(ws: Workspace, c: Capacity): number {
  const rows = ws.db.db.query<{ subject: string }, []>("SELECT subject FROM delegations WHERE ended IS NULL").all();
  return Math.max(0, ws.config.delegateMaxWorkers - rows.filter((r) => !c.free.has(r.subject)).length);
}

/** What a heavy delegation refused for the load alone may do instead (BR-2642). */
export const lightHint = (subject: string, fits: number): string =>
  `\nA light delegation still fits (${fits} more): when the worker only reads, designs or researches, running no tests or builds, canon work delegate ${subject} --to <name> --light "<why>" (BR-2632). Light opens only the delegation: canon work test and the other heavy steps still wait for the load (BR-2630)`;

/** One line per signal that was not measured (BR-2526). */
export const unmeasuredLines = (c: Readings): string[] => unmeasured(c).map((s) => `capacity: ${s} not measured on this platform; delegated without that check`);

