import { configKey, MINUTE, oneOfEntry, positiveNumber, positiveValue, readGroup, REL_DIR, relPath, TUNABLE, optional } from "../../invocation/key.ts";
import { MEMORY_LIMITS, type MemoryLimits } from "../../kernel/machine.ts";
import { err as fail } from "../../kernel/result.ts";
import { err, ok } from "../../kernel/result.ts";

/** `policies.capacity` (BR-2640, D-164): when the machine counts as busy. */
export interface CapacityPolicy extends MemoryLimits {
  /** The share of delegate_max_load_per_cpu's limit in force while a full test run is running (BR-2581). */
  readonly full_run_load_share: number;
  /** Named-file test runs of a change others wait on skip the load and run one at a time (BR-2643). */
  readonly critical_lane: boolean;
  /** The free disk space, in GB, under which canon work delegate adds no worker; 0 checks nothing (BR-2526, #316). */
  readonly min_free_disk_gb: number;
}
export const CAPACITY_DEFAULTS: CapacityPolicy = { ...MEMORY_LIMITS, full_run_load_share: 0.9, critical_lane: true, min_free_disk_gb: 5 };
const bool = (v: unknown, name: string) => (typeof v === "boolean" ? ok(v) : fail("invalid", `\`${name}\` must be true or false`));
const percent = (v: unknown, name: string) => (typeof v === "number" && v > 0 && v <= 100 ? ok(v) : fail("invalid", `\`${name}\` must be a percent above 0 and at most 100`));
const gigabytes = (v: unknown, name: string) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? ok(v) : fail("invalid", `\`${name}\` must be a number of GB, at least 0 (0 checks nothing)`));
const share = (v: unknown, name: string) => (typeof v === "number" && v > 0 && v <= 1 ? ok(v) : fail("invalid", `\`${name}\` must be a share above 0 and at most 1`));

export const delegationKeys = {
  capacityPolicy: configKey<CapacityPolicy>({
    key: "policies.capacity",
    local: true,
    doc: "When the machine counts as busy for delegating and the agenda: memory_tight_level (macOS warn|critical), memory_psi_percent and memory_available_percent (Linux), full_run_load_share, critical_lane (BR-2643), min_free_disk_gb (free disk under which no worker is added; 0 checks nothing); an entry left out keeps its default (BR-2640).",
    default: CAPACITY_DEFAULTS,
    schema: {
      type: ["object", "null"],
      additionalProperties: false,
      default: CAPACITY_DEFAULTS,
      properties: {
        memory_tight_level: { enum: ["warn", "critical"], default: "warn" },
        memory_psi_percent: { type: "number", exclusiveMinimum: 0, maximum: 100, default: 10 },
        memory_available_percent: { type: "number", exclusiveMinimum: 0, maximum: 100, default: 10 },
        full_run_load_share: { type: "number", exclusiveMinimum: 0, maximum: 1, default: 0.9 },
        critical_lane: { type: "boolean", default: true },
        min_free_disk_gb: { type: "number", minimum: 0, default: 5 },
      },
    },
    read: (v) => readGroup("policies.capacity", v, CAPACITY_DEFAULTS, { memory_tight_level: oneOfEntry(["warn", "critical"] as const), memory_psi_percent: percent, memory_available_percent: percent, full_run_load_share: share, critical_lane: bool, min_free_disk_gb: gigabytes }),
    flow: { steps: ["start.delegate"], role: TUNABLE },
    listed: 401,
    checked: 401,
  }),
  designPaths: configKey<readonly string[]>({
    key: "design_paths",
    doc: "Repository-relative design contract files pinned from main when delegating a change (BR-2497).",
    default: [],
    schema: { type: "array", items: relPath, default: [] },
    read: (v) => Array.isArray(v) && v.every((p) => typeof p === "string" && REL_DIR.test(p)) ? ok(v as string[]) : err("invalid", "`design_paths` must be a list of repository-relative file paths"),
    flow: {
      steps: ["start.delegate"],
      role: optional("[]（默认）：派活时不固定设计文件"),
    },
    listed: 145,
    checked: 81,
  }),
  delegationStallMs: configKey<number>({
    key: "delegation_stall_minutes",
    doc: "How long a delegated change may have no live worker and no new commit before it shows as stalled (BR-2522).",
    default: 60 * MINUTE,
    schema: positiveNumber(60),
    read: positiveValue("delegation_stall_minutes", MINUTE),
    flow: {
      steps: ["start.delegate"],
      role: TUNABLE,
    },
    listed: 146,
    checked: 82,
  }),
  delegateMaxWorkers: configKey<number>({
    key: "delegate_max_workers",
    doc: "How many delegations may hold a worker slot at once; canon work delegate refuses a new worker beyond it (BR-2526).",
    default: 10,
    schema: { type: "integer", minimum: 1, default: 10 },
    read: (v) => (typeof v === "number" && Number.isInteger(v) && v >= 1 ? ok(v) : err("invalid", "`delegate_max_workers` must be a whole number of at least 1")),
    flow: {
      steps: ["start.delegate"],
      role: TUNABLE,
    },
    listed: 221,
    checked: 221,
  }),
  delegateMaxLoadPerCpu: configKey<number>({
    key: "delegate_max_load_per_cpu",
    local: true,
    doc: "The 5-minute load average per CPU at which canon work delegate refuses a new worker (BR-2526); heavy steps wait by heavy_max_load_per_cpu instead (BR-2665).",
    default: 2,
    schema: positiveNumber(2),
    read: positiveValue("delegate_max_load_per_cpu", 1),
    flow: {
      steps: ["start.delegate"],
      role: TUNABLE,
    },
    listed: 222,
    checked: 222,
  }),
  designProfiles: configKey<readonly string[]>({
    key: "design_profiles",
    doc: "The worker profiles (CANON_WORKER_PROFILE, recorded when the worker's session starts) whose workers may open changes and chores and land design documents, read from main (BR-2633, D-162). Default none: every worker only implements.",
    default: [],
    schema: { type: ["array", "null"], items: { type: "string", minLength: 1 }, default: [] },
    read: (v) => {
      if (v === null) return ok([]);
      if (!Array.isArray(v) || v.some((p) => typeof p !== "string" || p.trim() === "")) return err("invalid", "`design_profiles` must be a list of worker profile names, each a non-empty string");
      return ok((v as string[]).map((p) => p.trim()));
    },
    flow: {
      steps: ["start.delegate"],
      role: optional("[]（默认）：worker 都只实现，不能开变更、不能合入设计"),
    },
    listed: 233,
    checked: 233,
  }),
};
