import { err, ok, type Result } from "../../kernel/result.ts";
import { REL_DIR, type KeyContext } from "../../invocation/key.ts";

/** One landing lane (BR-2672, D-174): a name, the paths it holds, and the test command a landing in it runs. */
export interface Lane {
  readonly name: string;
  /** Repo-relative directories or files, without a trailing `/`; a path is under one when equal to it or below it. */
  readonly paths: readonly string[];
  readonly command: string;
}

/** A lane's name: lowercase letters, digits and `-` (BR-2672). */
export const LANE_NAME = /^[a-z0-9-]+$/;
/**
 * A lane path or shared path: relative, as for floor_scopes (BR-2398), with one trailing `/` allowed.
 * reason: BR-2672's own examples write `game/` and `docs/`, so a directory may be written with its slash; it is dropped when read.
 */
export const LANE_PATH = /^(?!\/)(?!.*(?:^|\/)\.{1,2}(?:\/|$))[^\s]*[^\s/]\/?$/;

const KEYS = ["name", "paths", "command"] as const;

/** `p` without its trailing `/` when it is a valid lane path; undefined otherwise. */
export function lanePath(p: unknown): string | undefined {
  if (typeof p !== "string" || !LANE_PATH.test(p)) return undefined;
  const bare = p.endsWith("/") ? p.slice(0, -1) : p;
  return REL_DIR.test(bare) ? bare : undefined;
}

/** Whether a lane path covers canon/config.yaml or canon/templates, which decide how a landing runs (BR-2672). */
const coversConfig = (p: string) => p === "canon" || p === "canon/config.yaml" || p === "canon/templates" || p.startsWith("canon/templates/");

/** canon/config.yaml and canon/templates decide how a landing runs, so changing them occupies every lane (BR-2672). */
export const decidesLanding = (p: string) => p === "canon/config.yaml" || p.startsWith("canon/templates/");
/** canon's own documents: canon/ except canon/config.yaml and canon/templates (BR-2672, BR-2698). */
export const canonDoc = (p: string) => p.startsWith("canon/") && !decidesLanding(p);

/** Whether `p` is under one of the bare lane paths in `list`: equal to it or below it (BR-2673). */
export const under = (p: string, list: readonly string[]) => list.some((e) => p === e || p.startsWith(`${e}/`));

/**
 * Whether path `p` matches path patterns written as lane paths (BR-2672) where a leading `!` excludes (D-179, BR-2198):
 * under a pattern without `!` (any path when every pattern has one) and under none with `!`. Patterns are valid ones.
 */
export function matchesPatterns(p: string, patterns: readonly string[]): boolean {
  const bare = (q: string) => lanePath(q.startsWith("!") ? q.slice(1) : q)!;
  const include = patterns.filter((q) => !q.startsWith("!")).map(bare);
  const exclude = patterns.filter((q) => q.startsWith("!")).map(bare);
  return (include.length === 0 || under(p, include)) && !under(p, exclude);
}

/** Whether two paths overlap: one is the other or lies below it. */
export const overlaps = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

/**
 * `lanes` (BR-2672): a list of {name, paths, command}; names unique and of lowercase letters, digits and `-`; paths
 * relative and not covering canon/config.yaml or canon/templates; command not empty. A non-empty list needs
 * `floor_timing: after` and `test_select_command`; both are checked earlier (lower `checked`), so `ctx.raw` holds valid values.
 */
export function readLanes(v: unknown, ctx: KeyContext): Result<Lane[]> {
  if (v === null || v === undefined) return ok([]);
  if (!Array.isArray(v)) return err("invalid", "`lanes` must be a list of entries with `name`, `paths` and `command`, e.g. lanes: [{name: game, paths: [game/], command: \"tools/run_lane.sh game {report}\"}]");
  const out: Lane[] = [];
  for (const [i, e] of v.entries()) {
    const at = `\`lanes\` entry ${i + 1}`;
    if (e === null || typeof e !== "object" || Array.isArray(e)) return err("invalid", `${at} must be a mapping with exactly \`name\`, \`paths\` and \`command\``);
    const entry = e as Record<string, unknown>;
    const extra = Object.keys(entry).filter((k) => !(KEYS as readonly string[]).includes(k));
    if (extra.length > 0) return err("invalid", `${at} has unknown key ${extra.map((k) => `\`${k}\``).join(", ")}; an entry has exactly \`name\`, \`paths\` and \`command\``);
    const missing = KEYS.filter((k) => !(k in entry));
    if (missing.length > 0) return err("invalid", `${at} is missing ${missing.map((k) => `\`${k}\``).join(", ")}; an entry has exactly \`name\`, \`paths\` and \`command\``);
    const { name, paths, command } = entry;
    if (typeof name !== "string" || !LANE_NAME.test(name)) return err("invalid", `${at}: \`name\` ${JSON.stringify(name)} must be lowercase letters, digits and -`);
    const named = `\`lanes\` entry ${i + 1} (\`${name}\`)`;
    if (out.some((l) => l.name === name)) return err("invalid", `${named}: \`name\` \`${name}\` is used by another lane`);
    if (!Array.isArray(paths) || paths.length === 0) return err("invalid", `${named}: \`paths\` must be a non-empty list of paths relative to the repository root, such as game/`);
    const bare: string[] = [];
    for (const p of paths) {
      const b = lanePath(p);
      if (b === undefined) return err("invalid", `${named}: \`paths\` entry ${JSON.stringify(p)} is not a path relative to the repository root, such as game/`);
      if (coversConfig(b)) return err("invalid", `${named}: \`paths\` entry \`${p}\` covers canon/config.yaml or canon/templates, which decide how a landing runs; a change to them occupies every lane`);
      bare.push(b);
    }
    if (typeof command !== "string" || command.trim() === "") return err("invalid", `${named}: \`command\` must be a non-empty shell command, the lane's test (it may hold {report})`);
    out.push({ name, paths: bare, command });
  }
  if (out.length === 0) return ok(out);
  // reason: lanes land in parallel and are tested on main afterwards, which only merge-then-test does; test-then-land scopes its floor with floor_scopes (BR-2672, D-82)
  if (ctx.raw["floor_timing"] !== "after") return err("invalid", "`lanes` needs `floor_timing: after`: lanes are for merge-then-test; with floor_timing before, use floor_scopes (D-82)");
  // reason: which lanes a landing occupies, and whether a result went stale, both ask test_select_command (BR-2673, D-174)
  const select = ctx.raw["test_select_command"];
  if (typeof select !== "string" || select === "") return err("invalid", "`lanes` needs `test_select_command`: the command that says which test files a change can break, so a landing occupies the lanes of the tests it picks too");
  return ok(out);
}

/**
 * `lane_shared_paths` (BR-2672): relative paths, none overlapping a lane's paths. `lanes` is checked earlier, so
 * `ctx.raw.lanes` is valid when read here.
 */
export function readLaneSharedPaths(v: unknown, ctx: KeyContext): Result<string[]> {
  if (v === null || v === undefined) return ok([]);
  if (!Array.isArray(v)) return err("invalid", "`lane_shared_paths` must be a list of paths relative to the repository root, such as docs/");
  const out: string[] = [];
  for (const p of v) {
    const b = lanePath(p);
    if (b === undefined) return err("invalid", `\`lane_shared_paths\` entry ${JSON.stringify(p)} is not a path relative to the repository root, such as docs/`);
    out.push(b);
  }
  const lanes = readLanes(ctx.raw["lanes"], ctx);
  if (!lanes.ok) return lanes;
  for (const s of out) {
    for (const l of lanes.value) {
      const hit = l.paths.find((p) => overlaps(p, s));
      if (hit !== undefined) return err("invalid", `\`lane_shared_paths\` entry \`${s}\` overlaps \`${hit}\` in the paths of lane \`${l.name}\` (\`lanes\`); a path is either shared or in lanes`);
    }
  }
  return ok(out);
}
