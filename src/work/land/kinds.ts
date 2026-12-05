import { git } from "../../kernel/git.ts";
import { err, ok, type Result } from "../../kernel/result.ts";
import { canonDoc, lanePath, matchesPatterns } from "./lanes-config.ts";

/** One kind of change a project declares (BR-2696, D-179): its path patterns (`!` excludes) and an optional overlap key. */
export interface Kind {
  readonly paths: readonly string[];
  readonly overlapKey?: string;
}
export type Kinds = Readonly<Record<string, Kind>>;

const KEYS = ["paths", "overlap_key"];

/** `kinds` (BR-2696): a mapping of kind name → {paths, overlap_key?}; absent, null or {} is no kinds. */
export function readKinds(v: unknown): Result<Kinds> {
  if (v === null || v === undefined) return ok({});
  if (typeof v !== "object" || Array.isArray(v)) return err("invalid", "`kinds` must be a mapping of kind name → {paths: [<path patterns>], overlap_key: <optional string>}, e.g. kinds: {art: {paths: [art/]}}");
  const out: Record<string, Kind> = {};
  for (const [name, e] of Object.entries(v as Record<string, unknown>)) {
    const at = `\`kinds.${name}\``;
    if (e === null || typeof e !== "object" || Array.isArray(e)) return err("invalid", `${at} must be a mapping with \`paths\` and an optional \`overlap_key\``);
    const entry = e as Record<string, unknown>;
    const extra = Object.keys(entry).filter((k) => !KEYS.includes(k));
    if (extra.length > 0) return err("invalid", `${at} has unknown key ${extra.map((k) => `\`${k}\``).join(", ")}; a kind takes \`paths\` and an optional \`overlap_key\``);
    if (!("paths" in entry)) return err("invalid", `${at} is missing \`paths\`: the path patterns its changes may change, such as [art/]`);
    const paths = entry["paths"];
    if (!Array.isArray(paths) || paths.length === 0) return err("invalid", `${at}: \`paths\` must be a non-empty list of paths relative to the repository root, such as art/ (a leading ! excludes)`);
    for (const p of paths) {
      const bare = typeof p === "string" && p.startsWith("!") ? p.slice(1) : p;
      if (typeof p !== "string" || lanePath(bare) === undefined) return err("invalid", `${at}: \`paths\` entry ${JSON.stringify(p)} is not a path relative to the repository root, such as art/ (a leading ! excludes)`);
    }
    const key = entry["overlap_key"];
    if (key !== undefined && typeof key !== "string") return err("invalid", `${at}: \`overlap_key\` must be a string`);
    out[name] = { paths: paths as string[], ...(key !== undefined ? { overlapKey: key } : {}) };
  }
  return ok(out);
}

/** The declared kinds, for a refusal: `art, gameplay`, or a sentence saying there are none. */
export const declaredKinds = (kinds: Kinds): string => (Object.keys(kinds).length === 0 ? "none: canon/config.yaml declares no `kinds`" : Object.keys(kinds).join(", "));

/**
 * The refusal for a change of kind `kind` whose own changes `base..head` leave its paths (BR-2698, D-179), or
 * undefined when none does. canon's documents (canon/ except canon/config.yaml and canon/templates), the change's own
 * file among them, are never out of bounds. `kinds` is main's. An `error` when git cannot list the changes.
 */
export function kindRefusal(wt: string, subject: string, kind: string, kinds: Kinds, base: string, head: string, mainName: string): string | undefined | { error: string } {
  const declared = kinds[kind];
  if (declared === undefined) return `${subject} is of kind ${kind}, which ${mainName}'s canon/config.yaml does not declare under \`kinds\` (declared: ${declaredKinds(kinds)}) (BR-2698); declare it on ${mainName} first, or change \`kind\` in ${subject}'s change file`;
  const diff = git(wt, "-c", "core.quotePath=false", "diff", "--name-only", "--no-renames", base, head);
  if (!diff.ok) return { error: `cannot list the paths ${subject} changes to check its kind ${kind}: ${diff.error.message}` };
  const out = [...new Set(diff.value.split("\n").filter((p) => p !== "" && !canonDoc(p) && !matchesPatterns(p, declared.paths)))].sort();
  if (out.length === 0) return undefined;
  return [`${subject} is of kind ${kind} (paths: ${declared.paths.join(", ")}), but it changes ${out.length} path(s) outside them (BR-2698); move that work to a change of another kind or without kind, or widen the kind's paths on ${mainName}:`, ...out.map((p) => `  ${p}`)].join("\n");
}

/**
 * Items grouped by kind for `canon work due` and `canon change list` (BR-2527, BR-2572): each kind's group in the order
 * its first item comes, items keeping their order inside it, and the items without kind last, in a group with no name.
 */
export function byKind<T>(items: readonly T[], kindOf: (item: T) => string | undefined): { readonly kind: string | undefined; readonly items: readonly T[] }[] {
  const groups = new Map<string, T[]>();
  const none: T[] = [];
  for (const item of items) {
    const kind = kindOf(item);
    if (kind === undefined) none.push(item);
    else groups.set(kind, [...(groups.get(kind) ?? []), item]);
  }
  return [...[...groups].map(([kind, of]) => ({ kind, items: of })), ...(none.length > 0 ? [{ kind: undefined, items: none }] : [])];
}
