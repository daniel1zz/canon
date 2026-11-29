import { fixLandedIn, redMain } from "../watch/redmain.ts";
import { git } from "../../kernel/git.ts";
import { configAt } from "../delegation/delegate.ts";
import { landingPolicyOf } from "./config-keys.ts";
import { floorSkip, outsideSkipPaths } from "./checks/floor.ts";
import type { Workspace } from "../workspace.ts";

/** What BR-2644 says about this landing: wait (with why), go on because the floor skips all it changes, or nothing. */
export type RedMainVerdict = { readonly kind: "wait"; readonly message: string } | { readonly kind: "skip-only"; readonly note: string } | undefined;

/**
 * Whether this landing waits for main to pass again (BR-2644): main's background floor is failing, main's
 * policies.landing.pause_on_red_main is on, this is not the fix change, the fix change has not landed, and the floor
 * would not skip every path the landing changes from `base` to `head` (BR-2164). Before the queue `base` is undefined:
 * the merge base of main and `head`; after the rebase it is main itself, and the landing is judged again there.
 */
export function redMainPause(ws: Workspace, wt: string, main: string, subject: string | null, base: string | undefined, head: string): RedMainVerdict {
  const red = redMain(ws.db);
  if (!red) return undefined;
  const policy = landingPolicyOf(configAt(ws, main), wt);
  // reason: a config main cannot read is said, never taken as the pause being off (BR-2644)
  if (!policy.ok) return { kind: "wait", message: `canon/config.yaml on ${main} cannot be read for policies.landing: ${policy.error.message}` };
  if (!policy.value.pause_on_red_main) return undefined;
  if (red.change !== null && subject === red.change) return undefined;
  // reason: once the fix is on main the next background floor decides; landings need not wait for it (BR-2644)
  const tip = git(ws.primary, "rev-parse", main);
  if (red.change !== null && tip.ok && fixLandedIn(ws, tip.value)) return undefined;
  const since = `main is failing its background floor since ${red.first_sha.slice(0, 9)} (now ${red.sha.slice(0, 9)})`;
  // reason: a landing the floor skips leaves main's tested code tree as it is, so it cannot make main redder; its own
  // checks still run (BR-2644, BR-2164, #322)
  const from = base ?? git(wt, "merge-base", main, head);
  if (typeof from !== "string" && !from.ok) return { kind: "wait", message: `${since}; the changes this landing makes cannot be listed to see whether the floor skips them: ${from.error.message}` };
  const fork = typeof from === "string" ? from : from.value;
  const why: string[] = [];
  const skip = floorSkip(wt, fork, head, (line) => why.push(line));
  if (skip) return { kind: "skip-only", note: `${since}, but all ${skip.paths.length} changed path(s) are under floor_skip_paths (${skip.under.join(", ")}), so this landing is not paused (BR-2644)` };
  const outside = outsideSkipPaths(wt, fork, head);
  const notSkipped = outside.length > 0
    ? `it changes ${outside.length} path(s) outside floor_skip_paths: ${outside.slice(0, 5).join(", ")}${outside.length > 5 ? ", …" : ""}`
    : why.length > 0 ? why.join("; ") : "it changes a test file or floor_skip_paths is not set";
  const files = red.files.length > 0 ? `failing test files: ${red.files.join(", ")}` : red.filesUnknown === "before-tests" ? "it failed before the tests ran" : "no failing test file was reported";
  const fix = red.change !== null ? `the fix is ${red.change}, not landed yet; land after it` : "nobody is fixing it yet: canon work start --fix-main";
  return { kind: "wait", message: `${since}; ${files}; log: ${red.log}; landing waits until it is fixed (BR-2644): ${fix}. Only a landing the floor skips goes on, and this one is not (${notSkipped}). A project turns this off with policies.landing.pause_on_red_main: false` };
}
