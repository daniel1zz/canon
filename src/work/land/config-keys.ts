import { err, ok, type Result } from "../../kernel/result.ts";
import { configKey, readGroup, rawAt, type KeyContext, MINUTE, optionalString, positiveNumber, positiveValue, REL_DIR, relPath, stringValue, TUNABLE, optional, required } from "../../invocation/key.ts";
import { LANE_NAME, LANE_PATH, readLanes, readLaneSharedPaths, type Lane } from "./lanes-config.ts";
import { readKinds, type Kinds } from "./kinds.ts";

/** `policies.landing` (BR-2644, D-164): what landing does while main is failing. */
export interface LandingPolicy {
  /** While the background floor fails on main, only the fix change lands (BR-2644). */
  readonly pause_on_red_main: boolean;
  /** When this branch and what main gained since it forked overlap, the tests test_select_command picks for main's side run on the tree being landed (BR-2645). */
  readonly cross_tests: boolean;
}
/** `land_batch_max` as written: `agent`, `all` for no upper bound, or the number (BR-2695 says it back when refusing a group). */
export const batchMaxText = (v: number | "agent"): string => (v === Number.POSITIVE_INFINITY ? "all" : String(v));

/** Whether `land_batch_max` lets a leader take others with it: above 1, `all`, or `agent`'s groups (BR-2172, BR-2695). */
export const batchesTogether = (v: number | "agent"): boolean => v === "agent" || v > 1;

export const LANDING_DEFAULTS: LandingPolicy = { pause_on_red_main: true, cross_tests: true };
const flag = (v: unknown, name: string): Result<boolean> => (typeof v === "boolean" ? ok(v) : err("invalid", `\`${name}\` must be true or false`));

/** canon/config.yaml keys of landing (C-135). */
export const landKeys = {
  landingPolicy: configKey<LandingPolicy>({
    key: "policies.landing",
    doc: "How landing protects main: pause_on_red_main (true) lets only the fix change land while the background floor fails on main (BR-2644); cross_tests (true) runs, when this branch and what main gained since it forked overlap, the tests test_select_command picks for main's side on the tree being landed (BR-2645); an entry left out keeps its default.",
    default: LANDING_DEFAULTS,
    schema: { type: ["object", "null"], additionalProperties: false, default: LANDING_DEFAULTS, properties: { pause_on_red_main: { type: "boolean", default: true }, cross_tests: { type: "boolean", default: true } } },
    read: (v) => readGroup("policies.landing", v, LANDING_DEFAULTS, { pause_on_red_main: flag, cross_tests: flag }),
    flow: { steps: ["land.queue"], role: TUNABLE },
    listed: 403,
    checked: 403,
  }),
  main: configKey<string>({
    key: "main",
    doc: "The branch changes land on.",
    default: "main",
    schema: { ...optionalString, default: "main" },
    read: (v) => {
      const s = stringValue("main")(v);
      return s.ok ? ok(s.value ?? "main") : s;
    },
    flow: {
      steps: ["land.main"],
      role: TUNABLE,
    },
    listed: 10,
    checked: 10,
  }),
  floor: configKey<string | undefined>({
    key: "floor",
    doc: "Shell command that must exit 0 on the exact tree that becomes main (required to land). A `{report}` in it is replaced by the path the command writes a JUnit XML report to, every testcase with a `file`; canon records it for each test file (BR-2339, D-64).",
    default: undefined,
    schema: optionalString,
    read: stringValue("floor"),
    commands: (v) => (v === undefined ? [] : [v]),
    flow: {
      steps: ["land.floor", "after.floor"],
      role: required("没有它，canon work land 拒绝合入"),
    },
    listed: 20,
    checked: 20,
  }),
  landerStaleMs: configKey<number>({
    key: "lander_stale_minutes",
    doc: "A lander silent this long is skipped (BR-2044).",
    default: 10 * MINUTE,
    schema: positiveNumber(10),
    read: positiveValue("lander_stale_minutes", MINUTE),
    flow: {
      steps: ["land.queue"],
      role: TUNABLE,
    },
    listed: 100,
    checked: 140,
  }),
  landTimeoutMs: configKey<number>({
    key: "land_timeout_minutes",
    doc: "Default wait in the landing queue before giving up (BR-2048).",
    default: 60 * MINUTE,
    schema: positiveNumber(60),
    read: positiveValue("land_timeout_minutes", MINUTE),
    flow: {
      steps: ["land.queue"],
      role: TUNABLE,
    },
    listed: 110,
    checked: 150,
  }),
  floorSkipPaths: configKey<readonly string[]>({
    key: "floor_skip_paths",
    doc: "Repo-relative directories or files the project declares no test reads: a landing that changes only paths under them skips the floor, since its code tree is main's already-tested one (BR-2164). Empty: never skip.",
    default: [],
    schema: { type: ["array", "null"], items: { allOf: [relPath, { not: { enum: ["canon", "canon/config.yaml", "canon/templates"] } }, { not: { type: "string", pattern: "^canon/templates/" } }] }, default: [] },
    read: readFloorSkipPaths,
    // reason: a landing may skip the floor only because test_select_command says no test reads its paths, so the one without the other is a config error (BR-2164, D-64)
    needs: ["test_select_command"],
    flow: {
      steps: ["land.floor"],
      role: optional("[]（默认）：从不跳过 floor"),
    },
    listed: 180,
    checked: 100,
  }),
  floorScopes: configKey<readonly FloorScope[]>({
    key: "floor_scopes",
    doc: "Parts of the repository with a floor of their own: a list of {paths, command}. A landing whose changes all lie under one entry's paths (or floor_skip_paths), and whose tests test_select_command selects all lie under those paths, runs that command instead of the floor and goes ahead of the full-floor landings not yet started (BR-2398, BR-2399, D-82).",
    default: [],
    schema: { type: ["array", "null"], items: { type: "object", required: ["paths", "command"], additionalProperties: false, properties: { paths: { type: "array", minItems: 1, items: relPath }, command: { type: "string", minLength: 1 } } }, default: [] },
    read: readFloorScopes,
    commands: (v) => v.map((s) => s.command),
    // reason: a landing runs only a scope's command because test_select_command says no test outside the scope reads its changes (BR-2398, D-82)
    needs: ["test_select_command"],
    flow: {
      steps: ["land.floor"],
      role: optional("[]（默认）：所有合入用同一个 floor"),
    },
    listed: 185,
    checked: 105,
  }),
  lanes: configKey<readonly Lane[]>({
    key: "lanes",
    doc: "Landing lanes by path: a list of {name, paths, command}. A landing occupies the lanes whose paths hold a path it changes or a test file test_select_command picks for it; only shared paths (canon/ documents other than canon/config.yaml and canon/templates, plus lane_shared_paths) occupy none, and a path in no lane, or canon/config.yaml, occupies all. Only with `floor_timing: after` and `test_select_command`; a landing reads main's (BR-2672, BR-2673, D-174).",
    default: [],
    schema: { type: ["array", "null"], items: { type: "object", required: ["name", "paths", "command"], additionalProperties: false, properties: { name: { type: "string", pattern: LANE_NAME.source }, paths: { type: "array", minItems: 1, items: { type: "string", pattern: LANE_PATH.source } }, command: { type: "string", pattern: "\\S" } } }, default: [] },
    read: readLanes,
    commands: (v) => v.map((l) => l.command),
    // reason: no `needs`: an empty list is valid without floor_timing or test_select_command (BR-2672), which a schema dependency would refuse, so read checks both
    flow: {
      steps: ["land.queue"],
      role: optional("[]（默认）：一条队列，一次一个合入者"),
    },
    listed: 186,
    checked: 240,
  }),
  laneSharedPaths: configKey<readonly string[]>({
    key: "lane_shared_paths",
    doc: "Repo-relative paths that, with canon/ documents other than canon/config.yaml and canon/templates, are shared: changing them makes a landing occupy no lane; none may overlap a lane's paths (BR-2672, D-174). Empty by default.",
    default: [],
    schema: { type: ["array", "null"], items: { type: "string", pattern: LANE_PATH.source }, default: [] },
    read: readLaneSharedPaths,
    flow: {
      steps: ["land.queue"],
      role: optional("[]（默认）：只有 canon/ 下的文档是共享路径"),
    },
    listed: 187,
    checked: 241,
  }),
  kinds: configKey<Kinds>({
    key: "kinds",
    doc: "Kinds of change the project declares: a mapping of kind name → {paths: [<path patterns, ! excludes>], overlap_key: <optional string>}. `canon change new --kind` and `canon work start --kind` write `kind:` into a change; a landing of a change with `kind:` is refused when it changes a path outside its kind's paths, canon/ documents other than canon/config.yaml and canon/templates excepted; a landing reads main's (BR-2696, BR-2697, BR-2698, D-179). None by default.",
    default: {},
    schema: {
      type: ["object", "null"],
      additionalProperties: { type: "object", required: ["paths"], additionalProperties: false, properties: { paths: { type: "array", minItems: 1, items: { type: "string" } }, overlap_key: { type: "string" } } },
      default: {},
    },
    read: readKinds,
    flow: {
      steps: ["start.claim", "land.queue"],
      role: optional("{}（默认）：变更没有种类，合入不查改动的路径"),
    },
    listed: 188,
    checked: 242,
  }),
  landBatchMax: configKey<number | "agent">({
    key: "land_batch_max",
    doc: "At most this many landings are tested together under one floor run (D-26, BR-2172); 1 means never batch, `all` takes every landing waiting in the queue (D-42), `agent` tests together only the groups the main session sets with canon work batch (BR-2695, D-186).",
    default: 1,
    schema: { oneOf: [{ type: "integer", minimum: 1 }, { const: "all" }, { const: "agent" }], default: 1 },
    // reason: `all` has no upper bound, so it is kept as Infinity and every comparison with a count still holds (BR-2172, D-42); `agent` is no count at all, so it stays a word (BR-2695)
    read: (v) => (v === "all" ? ok(Number.POSITIVE_INFINITY) : v === "agent" ? ok("agent" as const) : typeof v === "number" && Number.isInteger(v) && v >= 1 ? ok(v) : err("invalid", "`land_batch_max` must be a whole number of at least 1, `agent`, or `all`")),
    flow: {
      steps: ["land.queue"],
      role: TUNABLE,
    },
    listed: 190,
    checked: 160,
  }),
  landKeepPlaceMs: configKey<number>({
    key: "land_keep_place_minutes",
    doc: "A landing refused for a conflict, timed out, stopped by a signal, or marked abandoned by another lander keeps its place in the queue this long: landing the same change again from the same worktree within it puts it back ahead of the entries queued after it (D-29, D-75, BR-2177, BR-2368, BR-2380); 0 sends it to the tail.",
    default: 15 * MINUTE,
    schema: { type: "number", minimum: 0, default: 15 },
    read: (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? ok(v * MINUTE) : err("invalid", "`land_keep_place_minutes` must be a number of minutes, 0 or more")),
    flow: {
      steps: ["land.queue"],
      role: TUNABLE,
    },
    listed: 195,
    checked: 165,
  }),
};

/**
 * `floor_skip_paths` (BR-2165): relative paths; none may cover the files that decide how a landing runs (the
 * floor command in canon/config.yaml, the document templates), or a change to them would land untested.
 */
function readFloorSkipPaths(v: unknown, ctx: KeyContext): Result<string[]> {
  if (v === null) return ok([]);
  if (!Array.isArray(v) || v.some((t) => typeof t !== "string" || !REL_DIR.test(t))) {
    return err("invalid", "`floor_skip_paths` must be a list of directory or file paths relative to the repository root, such as canon/rules");
  }
  for (const p of v as string[]) {
    if (p === "canon" || p === "canon/config.yaml" || p === "canon/templates" || p.startsWith("canon/templates/")) {
      return err("invalid", `\`floor_skip_paths\` entry \`${p}\` covers canon/config.yaml or canon/templates, which decide how a landing runs; a change to them must run the floor`);
    }
  }
  // reason: a landing that only changes these paths skips the floor because test_select_command says no test reads them; without the command nothing says so (BR-2164, D-64)
  const select = ctx.raw["test_select_command"];
  if ((v as string[]).length > 0 && (typeof select !== "string" || select === "")) {
    return err("invalid", "`floor_skip_paths` needs `test_select_command`: the command that says which test files a change to those paths can break (e.g. test_select_command: \"bun scripts/select-tests/main.ts\")");
  }
  return ok(v as string[]);
}

/** One `floor_scopes` entry (BR-2398, D-82). */
export interface FloorScope {
  readonly paths: readonly string[];
  readonly command: string;
}

/**
 * `floor_scopes` (BR-2398): a list of {paths, command}; no path may cover the files that decide how a landing runs, as
 * for `floor_skip_paths` (BR-2165), and it needs `test_select_command`.
 */
function readFloorScopes(v: unknown, ctx: KeyContext): Result<FloorScope[]> {
  if (v === null || v === undefined) return ok([]);
  const shape = "`floor_scopes` must be a list of entries with `paths` (a list of paths relative to the repository root, such as tools) and `command` (the shell command that is that part's floor)";
  if (!Array.isArray(v)) return err("invalid", shape);
  const out: FloorScope[] = [];
  for (const e of v) {
    if (e === null || typeof e !== "object" || Array.isArray(e)) return err("invalid", shape);
    const { paths, command, ...rest } = e as Record<string, unknown>;
    if (Object.keys(rest).length > 0 || !Array.isArray(paths) || paths.length === 0 || paths.some((t) => typeof t !== "string" || !REL_DIR.test(t)) || typeof command !== "string" || command.trim() === "") return err("invalid", shape);
    for (const p of paths as string[]) {
      if (p === "canon" || p === "canon/config.yaml" || p === "canon/templates" || p.startsWith("canon/templates/")) {
        return err("invalid", `\`floor_scopes\` path \`${p}\` covers canon/config.yaml or canon/templates, which decide how a landing runs; a change to them must run the floor`);
      }
    }
    out.push({ paths: paths as string[], command });
  }
  const select = ctx.raw["test_select_command"];
  if (out.length > 0 && (typeof select !== "string" || select === "")) {
    return err("invalid", "`floor_scopes` needs `test_select_command`: the command that says which test files a change can break, so a landing runs only its scope's command when no test outside the scope is selected");
  }
  return ok(out);
}

/** policies.landing as a config mapping (main's, for a landing) sets it; the defaults when it does not (BR-2644). */
export function landingPolicyOf(raw: Readonly<Record<string, unknown>>, root: string): Result<LandingPolicy> {
  const at = rawAt(raw, landKeys.landingPolicy.key);
  return at.set ? landKeys.landingPolicy.read(at.value, { root, raw }) : ok(LANDING_DEFAULTS);
}
