import { err, ok, type Result } from "../../kernel/result.ts";
import type { KeyContext } from "../../invocation/key.ts";
import { LANE_NAME, lanePath } from "../land/lanes-config.ts";

/** How often main is synced into a line (D-207): every day when main moved, or only when asked. */
export type LineSync = "daily" | "manual";

/** One line (D-207, BR-2715): a long-lived branch other than main that owns a set of paths. */
export interface Line {
  readonly name: string;
  /** The git branch, `line/<name>` unless the declaration names another. */
  readonly branch: string;
  /** Path patterns as `kinds` writes them (BR-2696): a leading `!` excludes. */
  readonly paths: readonly string[];
  readonly sync: LineSync;
}

const KEYS = ["name", "branch", "paths", "sync"];
const SYNCS: readonly LineSync[] = ["daily", "manual"];
/**
 * A branch name a line may use: what `git check-ref-format --branch` accepts, kept to a portable subset (letters,
 * digits, `.`, `_`, `/`, `-`), not starting with `-` or `/`, no empty, `.`-led or `.lock` component, no `..`.
 */
const BRANCH = /^(?![-/])(?!.*\/\/)(?!.*\.\.)(?!.*(?:^|\/)\.)(?!.*\.lock(?:\/|$))(?!.*\/$)[A-Za-z0-9._/-]+$/;

/** `lines` (BR-2715): a list of {name, branch?, paths, sync?}; absent, null or [] is no lines. `main` is the project's main branch. */
export function readLines(v: unknown, ctx: KeyContext): Result<Line[]> {
  if (v === null || v === undefined) return ok([]);
  if (!Array.isArray(v)) return err("invalid", "`lines` must be a list of entries with `name`, `paths` and optional `branch` and `sync`, e.g. lines: [{name: doomsday, paths: [game/data/packs/doomsday/]}]");
  // reason: a line's landings are tested before its branch moves; the background floor, its failure record, revert and fix
  // change are main's alone, so a line under floor_timing: after would have none of them (BR-2715, D-207)
  if (v.length > 0 && ctx.raw["floor_timing"] === "after") return err("invalid", "`lines` needs `floor_timing: before`: with `after` nothing would test a line's landings (BR-2715)");
  const main = typeof ctx.raw["main"] === "string" && ctx.raw["main"] !== "" ? (ctx.raw["main"] as string) : "main";
  const out: Line[] = [];
  for (const [i, e] of v.entries()) {
    const at = `\`lines\` entry ${i + 1}`;
    if (e === null || typeof e !== "object" || Array.isArray(e)) return err("invalid", `${at} must be a mapping with \`name\`, \`paths\` and optional \`branch\` and \`sync\``);
    const entry = e as Record<string, unknown>;
    const extra = Object.keys(entry).filter((k) => !KEYS.includes(k));
    if (extra.length > 0) return err("invalid", `${at} has unknown key ${extra.map((k) => `\`${k}\``).join(", ")}; a line takes \`name\`, \`paths\`, \`branch\` and \`sync\``);
    const name = entry["name"];
    if (typeof name !== "string" || !LANE_NAME.test(name)) return err("invalid", `${at}: \`name\` must be lowercase letters, digits and -, such as doomsday`);
    const where = `\`lines\` entry ${name}`;
    if (out.some((l) => l.name === name)) return err("invalid", `${where}: another line is already named ${name}`);
    const paths = entry["paths"];
    if (!Array.isArray(paths) || paths.length === 0) return err("invalid", `${where}: \`paths\` must be a non-empty list of paths relative to the repository root, such as game/data/packs/${name}/ (a leading ! excludes)`);
    for (const p of paths) {
      const bare = typeof p === "string" && p.startsWith("!") ? p.slice(1) : p;
      if (typeof p !== "string" || lanePath(bare) === undefined) return err("invalid", `${where}: \`paths\` entry ${JSON.stringify(p)} is not a path relative to the repository root, such as game/data/packs/${name}/ (a leading ! excludes)`);
      // reason: canon/ holds the documents every line shares and the config that declares the lines, which a line never owns (D-207)
      if (!p.startsWith("!") && (bare === "canon" || (bare as string).startsWith("canon/"))) return err("invalid", `${where}: \`paths\` entry ${JSON.stringify(p)} is under canon/, which no line owns (BR-2715)`);
    }
    const branch = entry["branch"] ?? `line/${name}`;
    if (typeof branch !== "string" || !BRANCH.test(branch)) return err("invalid", `${where}: \`branch\` ${JSON.stringify(branch)} is not a branch name (letters, digits, ., _, /, -), such as world/${name}`);
    if (branch === main) return err("invalid", `${where}: \`branch\` is ${branch}, the main branch; a line is a branch other than main`);
    if (branch.startsWith("change/") || branch.startsWith("chore/")) return err("invalid", `${where}: \`branch\` ${branch} is under change/ or chore/, where canon keeps its work branches`);
    const taken = out.find((l) => l.branch === branch);
    if (taken) return err("invalid", `${where}: \`branch\` ${branch} is already line ${taken.name}'s`);
    const sync = entry["sync"] ?? "daily";
    if (typeof sync !== "string" || !SYNCS.includes(sync as LineSync)) return err("invalid", `${where}: \`sync\` must be daily or manual`);
    out.push({ name, branch, paths: paths as string[], sync: sync as LineSync });
  }
  return ok(out);
}
