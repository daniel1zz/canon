import { git } from "../../kernel/git.ts";
import { err, ok, type Result } from "../../kernel/result.ts";
import type { Config } from "../../invocation/config.ts";
import { testFilesFor } from "../../knowledge/check/tests.ts";
import { runSelectCommand } from "../verify/select-command.ts";
import { landKeys } from "./config-keys.ts";
import type { Lane } from "./lanes-config.ts";

/** The lanes configured on main (BR-2672): `lanes` and `lane_shared_paths` read from main's canon/config.yaml. */
export interface LaneConfig {
  readonly lanes: readonly Lane[];
  readonly shared: readonly string[];
  readonly testSelectCommand: string;
}

/**
 * The lanes of a config mapping (main's, for a landing; BR-2672); undefined when it sets none, so landing is one queue.
 * An invalid value is an error naming the key (exit 2, BR-2045).
 */
export function laneConfigOf(raw: Readonly<Record<string, unknown>>, root: string): Result<LaneConfig | undefined> {
  const ctx = { root, raw };
  const lanes = landKeys.lanes.read(raw["lanes"], ctx);
  if (!lanes.ok) return lanes;
  if (lanes.value.length === 0) return ok(undefined);
  const shared = landKeys.laneSharedPaths.read(raw["lane_shared_paths"], ctx);
  if (!shared.ok) return shared;
  // reason: readLanes refuses a non-empty list without test_select_command, so it is a string here (BR-2672)
  return ok({ lanes: lanes.value, shared: shared.value, testSelectCommand: raw["test_select_command"] as string });
}

/** Which lanes a landing occupies (BR-2673). */
export type Occupancy =
  | { readonly kind: "lanes"; readonly lanes: readonly { readonly name: string; readonly path: string; readonly picked: boolean }[] }
  | { readonly kind: "all"; readonly path: string; readonly config: boolean }
  | { readonly kind: "none" };

const under = (p: string, list: readonly string[]) => list.some((e) => p === e || p.startsWith(`${e}/`));
/** canon/config.yaml and canon/templates decide how a landing runs, so changing them occupies every lane (BR-2672). */
const decidesLanding = (p: string) => p === "canon/config.yaml" || p.startsWith("canon/templates/");
/** canon's own documents: canon/ except canon/config.yaml and canon/templates (BR-2672). */
const canonDoc = (p: string) => p.startsWith("canon/") && !decidesLanding(p);

/**
 * The lanes a landing that changes `changed` occupies, given the test files test_select_command `picked` for them
 * (BR-2673): a changed path or picked test under a lane's paths occupies it; shared paths occupy none themselves;
 * canon/config.yaml, canon/templates, or a changed path neither in a lane nor shared occupies all. Each lane names the
 * first changed path that put it there, else the first picked test.
 */
export function occupancy(config: Pick<LaneConfig, "lanes" | "shared">, changed: readonly string[], picked: readonly string[]): Occupancy {
  const sorted = [...changed].sort();
  const cfg = sorted.find(decidesLanding);
  if (cfg !== undefined) return { kind: "all", path: cfg, config: true };
  // reason: a shared path never occupies a lane, even one whose paths also hold it: canon's documents are kept whole by canon check, not a lane (BR-2673, D-174)
  const shared = (p: string) => canonDoc(p) || under(p, config.shared);
  const stray = sorted.find((p) => !shared(p) && !config.lanes.some((l) => under(p, l.paths)));
  if (stray !== undefined) return { kind: "all", path: stray, config: false };
  const tests = [...picked].sort();
  const lanes = config.lanes.flatMap((l) => {
    const path = sorted.find((p) => !shared(p) && under(p, l.paths));
    if (path !== undefined) return [{ name: l.name, path, picked: false }];
    const test = tests.find((p) => under(p, l.paths));
    return test !== undefined ? [{ name: l.name, path: test, picked: true }] : [];
  });
  return lanes.length > 0 ? { kind: "lanes", lanes } : { kind: "none" };
}

/** The lane names an occupancy holds, in config order; every lane for `all` (`queue.enter`'s `lanes`, BR-2673). */
export const laneNames = (config: Pick<LaneConfig, "lanes">, o: Occupancy): string[] => (o.kind === "all" ? config.lanes.map((l) => l.name) : o.kind === "lanes" ? o.lanes.map((l) => l.name) : []);

/** The line a queued landing prints (BR-2673). */
export function occupancyLine(o: Occupancy): string {
  if (o.kind === "none") return "canon: lanes: none (only shared paths)";
  if (o.kind === "all") return `canon: lanes: all — ${o.config ? `changes ${o.path}` : `${o.path} is in no lane`}`;
  return `canon: lanes: ${o.lanes.map((l) => `${l.name} (${l.picked ? "picked " : ""}${l.path})`).join(", ")}`;
}

/**
 * Classifies the landing in `wt` by what `fork..head` changes and the test files main's test_select_command picks for
 * those changes (BR-2673). A failing test_select_command is an `io` error: the landing refuses with exit 4 (as BR-2645).
 */
export function classify(wt: string, config: LaneConfig, worktreeConfig: Config, fork: string, head: string): Result<Occupancy> {
  const d = git(wt, "-c", "core.quotePath=false", "diff", "--name-only", "--no-renames", fork, head);
  if (!d.ok) return d;
  const changed = d.value.split("\n").filter(Boolean);
  if (changed.length === 0) return ok({ kind: "none" });
  // reason: without `tests` no printed path is a known test file, so anything the command picks fails it as BR-2346 says, never skipped
  const found = testFilesFor(wt, worktreeConfig);
  const asked = runSelectCommand(wt, config.testSelectCommand, changed, new Set(found.ok ? found.value : []));
  if (!asked.ok) return err("io", `the lanes this landing occupies could not be worked out: ${asked.error.message}`);
  return ok(occupancy(config, changed, asked.value.chosen.map((c) => c.file)));
}
