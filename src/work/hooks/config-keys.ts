import { err, ok, type Result } from "../../kernel/result.ts";
import type { StepId } from "../../invocation/flow.ts";
import { configKey, type JsonSchema, optional } from "../../invocation/key.ts";
import { lanePath } from "../land/lanes-config.ts";
import { readPorts, type PortRange } from "./ports.ts";

export type HookEvent = "after_start" | "before_land" | "after_land" | "after_stop" | "after_green";
export const HOOK_EVENTS: readonly HookEvent[] = ["after_start", "before_land", "after_land", "after_stop", "after_green"];

/**
 * What a before_land entry's commands read, as the project declares it (D-189): `tree` (a plain command's) the whole tree,
 * so they run every time; `change` only the change's own patch, so a pass on the same patch is reused (BR-2198, BR-2652).
 */
export type HookReads = "change" | "tree";
export const HOOK_READS: readonly HookReads[] = ["change", "tree"];
/**
 * One entry of a hook event: a command, or a mapping whose commands run only when the run's changes (CANON_BASE..CANON_HEAD)
 * hold a path matching `paths`, lane path patterns where `!` excludes (BR-2198, D-179), and on before_land may say what they
 * read (D-189). A mapping on after_land always has `paths`.
 */
export type HookEntry = string | { readonly run: readonly string[]; readonly paths?: readonly string[]; readonly reads?: HookReads };
/** The events whose runs have CANON_BASE and CANON_HEAD, so an entry may choose by changed paths (BR-2198). */
export const PATH_EVENTS: readonly HookEvent[] = ["before_land", "after_land"];
/** The commands of a list of entries, in order. */
export const entryCommands = (entries: readonly HookEntry[]): string[] => entries.flatMap((e) => (typeof e === "string" ? [e] : e.run));

/** The hook event each hook step of canon's flow runs (BR-2540). */
const HOOK_STEPS: Partial<Record<StepId, HookEvent>> = {
  "start.after_start": "after_start",
  "land.before_land": "before_land",
  "after.after_land": "after_land",
  // reason: canon starts no code review itself; a project runs one from after_land, so that hook is what makes the step run (BR-2540)
  "after.code_review": "after_land",
  "after.after_green": "after_green",
  "stop.after_stop": "after_stop",
};

function hookOf(step: StepId): HookEvent {
  const event = HOOK_STEPS[step];
  if (!event) throw new Error(`the hooks key names step ${step}, which runs no hook event`);
  return event;
}

/** A command: a string with something other than white space (readHooks rejects a blank one). */
const NON_BLANK: JsonSchema = { type: "string", pattern: "\\S" };
/** An entry choosing by changed paths (BR-2198); readHooks says which events take it. */
const ENTRY_PROPERTIES = { run: { anyOf: [NON_BLANK, { type: "array", items: NON_BLANK }] }, paths: { type: "array", minItems: 1, items: { type: "string" } } } satisfies Record<string, JsonSchema>;
const PATHS_ENTRY: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["run", "paths"],
  properties: ENTRY_PROPERTIES,
};
const ENTRY: JsonSchema = { anyOf: [NON_BLANK, PATHS_ENTRY] };
/** before_land's mapping: `run`, with `paths`, `reads` or both (BR-2198, D-189). */
const BEFORE_LAND_ENTRY: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["run"],
  properties: { ...ENTRY_PROPERTIES, reads: { enum: [...HOOK_READS] } },
};
const BEFORE_LAND: JsonSchema = { anyOf: [NON_BLANK, BEFORE_LAND_ENTRY] };
const entrySchema = (e: HookEvent): JsonSchema => (e === "before_land" ? BEFORE_LAND : ENTRY);

/** canon/config.yaml keys of the lifecycle hooks (D-2, D-3, C-135). */
export const hookKeys = {
  hooks: configKey<Readonly<Record<HookEvent, readonly HookEntry[]>>>({
    key: "hooks",
    doc: "Commands per lifecycle event, run in order; each event takes a command or a list of commands; a before_land or after_land entry may be {run: <command or list>, paths: [<path patterns, ! excludes>]}, which runs only when the run's changes (CANON_BASE..CANON_HEAD) hold a matching path (BR-2198, D-179); a before_land entry may instead or also say reads: change|tree, such as {run: 'sh tools/lint-changed.sh', reads: change}: a reads: change command that passed on the change's same patch (git patch-id --stable of CANON_BASE..CANON_HEAD) is not run again, a command alone is reads: tree and runs every time; canon does not check what a command reads (BR-2652, D-189). after_green commands must be safe to run again: one can be cut off and is not rerun, the next pass runs them for a newer commit, possibly beside what the cut-off run left; act on CANON_GREEN and write files to a temporary name, then rename (BR-2222, D-55).",
    default: { after_start: [], before_land: [], after_land: [], after_stop: [], after_green: [] },
    schema: { type: ["object", "null"], additionalProperties: false, properties: Object.fromEntries(HOOK_EVENTS.map((e) => [e, PATH_EVENTS.includes(e) ? { anyOf: [entrySchema(e), { type: "array", items: entrySchema(e) }] } : { anyOf: [NON_BLANK, { type: "array", items: NON_BLANK }] }])), default: {} },
    read: readHooks,
    commands: (v) => Object.values(v).flatMap(entryCommands),
    replaces: { after_land: "hooks.after_land" },
    flow: {
      steps: ["start.after_start", "land.before_land", "after.after_land", "after.code_review", "after.after_green", "stop.after_stop"],
      role: optional("这个事件不配命令"),
      idle: (v, step) => (v[hookOf(step)].length === 0 ? `hooks.${hookOf(step)} 没配命令` : undefined),
      part: hookOf,
    },
    listed: 70,
    checked: 170,
  }),
  ports: configKey<PortRange | undefined>({
    key: "ports",
    doc: "The range of ports, `<from>-<to>` such as 4100-4199, each change gets one of as CANON_PORT in setup and every hook; the same change keeps its port, two changes whose worktrees exist never share one, and a port something else listens on is skipped (BR-2267, BR-2288, D-41, D-48). Unset means no port.",
    default: undefined,
    schema: { type: ["string", "null"], pattern: "^\\s*\\d+\\s*-\\s*\\d+\\s*$|^$" },
    read: readPorts,
    flow: {
      steps: ["start.worktree"],
      role: optional("不写：不分端口"),
    },
    listed: 75,
    checked: 175,
  }),
};

const ENTRY_KEYS = ["run", "paths"];
/** The keys a before_land mapping takes; `run` and one of the others (BR-2198, D-189). */
const BEFORE_LAND_KEYS = ["run", "paths", "reads"];

/**
 * One entry of `hooks.<event>` (BR-2198): a non-blank command, on after_land a {run, paths} mapping, and on before_land a
 * mapping of `run` with `paths`, `reads` or both (D-189).
 */
function readEntry(event: HookEvent, n: number, e: unknown): Result<HookEntry> {
  const at = `\`hooks.${event}\``;
  if (typeof e === "string") return e.trim() === "" ? err("invalid", `${at} must be a command or a list of commands; entry ${n} is blank`) : ok(e);
  if (e === null || typeof e !== "object" || Array.isArray(e)) return err("invalid", `${at} must be a command or a list of commands`);
  if (!PATH_EVENTS.includes(event)) return err("invalid", `${at} entry ${n} is a mapping: {run, paths} is only for \`before_land\` and \`after_land\`, whose runs have CANON_BASE and CANON_HEAD to compare paths with`);
  const entry = e as Record<string, unknown>;
  const before = event === "before_land";
  const takes = before ? "it takes `run` with `paths`, `reads` or both" : "it takes exactly `run` and `paths` (`reads` is only for `before_land`)";
  const extra = Object.keys(entry).filter((k) => !(before ? BEFORE_LAND_KEYS : ENTRY_KEYS).includes(k));
  if (extra.length > 0) return err("invalid", `${at} entry ${n} has unknown key ${extra.map((k) => `\`${k}\``).join(", ")}; ${takes}`);
  const missing = [...("run" in entry ? [] : ["`run`"]), ...(before ? ("paths" in entry || "reads" in entry ? [] : ["`paths` or `reads`"]) : "paths" in entry ? [] : ["`paths`"])];
  if (missing.length > 0) return err("invalid", `${at} entry ${n} is missing ${missing.join(", ")}; ${takes}`);
  const run = typeof entry.run === "string" ? [entry.run] : entry.run;
  if (!Array.isArray(run) || run.length === 0 || run.some((x) => typeof x !== "string" || x.trim() === "")) return err("invalid", `${at} entry ${n}: \`run\` must be a command or a list of commands`);
  const reads = entry.reads;
  if ("reads" in entry && !HOOK_READS.includes(reads as HookReads)) return err("invalid", `${at} entry ${n}: \`reads\` must be \`change\` (the commands read only the change's own patch) or \`tree\` (the whole tree), not ${JSON.stringify(reads)}`);
  if (!("paths" in entry)) return ok({ run: run as string[], reads: reads as HookReads });
  const paths = entry.paths;
  if (!Array.isArray(paths) || paths.length === 0) return err("invalid", `${at} entry ${n}: \`paths\` must be a non-empty list of paths relative to the repository root, such as art/ (a leading ! excludes)`);
  for (const p of paths) {
    const bare = typeof p === "string" && p.startsWith("!") ? p.slice(1) : p;
    if (typeof p !== "string" || lanePath(bare) === undefined) return err("invalid", `${at} entry ${n}: \`paths\` entry ${JSON.stringify(p)} is not a path relative to the repository root, such as art/ (a leading ! excludes)`);
  }
  return ok({ run: run as string[], paths: paths as string[], ...("reads" in entry ? { reads: reads as HookReads } : {}) });
}

function readHooks(v: unknown): Result<Record<HookEvent, readonly HookEntry[]>> {
  const out: Record<HookEvent, HookEntry[]> = { after_start: [], before_land: [], after_land: [], after_stop: [], after_green: [] };
  if (v === null) return ok(out);
  if (typeof v !== "object" || Array.isArray(v)) return err("invalid", "`hooks` must be a mapping of event → command or list of commands");
  for (const [event, cmds] of Object.entries(v as Record<string, unknown>)) {
    if (!HOOK_EVENTS.includes(event as HookEvent)) return err("invalid", `unknown hook event \`${event}\` (known: ${HOOK_EVENTS.join(", ")})`);
    const list = Array.isArray(cmds) ? cmds : cmds !== null && typeof cmds === "object" ? [cmds] : typeof cmds === "string" ? [cmds] : undefined;
    if (list === undefined) return err("invalid", `\`hooks.${event}\` must be a command or a list of commands`);
    for (const [i, e] of list.entries()) {
      const entry = readEntry(event as HookEvent, i + 1, e);
      if (!entry.ok) return entry;
      out[event as HookEvent].push(entry.value);
    }
  }
  return ok(out);
}
