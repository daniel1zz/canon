import { fixLandedIn, redMain, type RedMain } from "../watch/redmain.ts";
import { git } from "../../kernel/git.ts";
import { configAt } from "../delegation/delegate.ts";
import { landingPolicyOf } from "./config-keys.ts";
import { floorSkip, outsideSkipPaths } from "./checks/floor.ts";
import type { Workspace } from "../workspace.ts";
import { classify, laneConfigOf, laneNames, type LaneConfig } from "./lanes.ts";

/**
 * What BR-2644 says about this landing: wait (with why), go on because the floor skips all it changes, go on because it
 * occupies none of the paused lanes (BR-2677), or nothing.
 */
export type RedMainVerdict =
  | { readonly kind: "wait"; readonly message: string }
  | { readonly kind: "skip-only"; readonly note: string }
  | { readonly kind: "lane-free"; readonly note: string }
  | undefined;

/** The lanes paused while main is failing (BR-2677): each paused lane with why, or every lane when no lane can be named. */
export type PausedLanes = { readonly kind: "all"; readonly lanes: readonly string[] } | { readonly kind: "lanes"; readonly lanes: ReadonlyMap<string, readonly string[]> };

const under = (p: string, paths: readonly string[]) => paths.some((e) => p === e || p.startsWith(`${e}/`));

/**
 * The lanes a failing main pauses (BR-2677): the lanes the landing the automatic revert found (`revert.locate` since the
 * record began, BR-2535) recorded in its `land.ok`, and the lanes the failing test files lie under; all lanes when
 * neither names one.
 */
export function pausedLanes(ws: Workspace, red: RedMain, config: Pick<LaneConfig, "lanes">): PausedLanes {
  const why = new Map<string, string[]>();
  const add = (lane: string, reason: string) => why.set(lane, [...(why.get(lane) ?? []), reason]);
  const found = ws.db.db.query<{ subject: string | null; detail: string }, [string]>("SELECT subject, detail FROM events WHERE kind = 'revert.locate' AND ts >= ? ORDER BY id").all(red.since);
  const landed = ws.db.db.query<{ detail: string }, []>("SELECT detail FROM events WHERE kind = 'land.ok' ORDER BY id DESC").all().map((r) => JSON.parse(r.detail) as { sha?: unknown; lanes?: unknown });
  for (const f of found) {
    const sha = (JSON.parse(f.detail) as { landing?: unknown }).landing;
    if (typeof sha !== "string") continue;
    const who = `${f.subject ?? "the landing"} (${sha.slice(0, 9)}), which broke main, occupied it`;
    const lanes = landed.find((d) => d.sha === sha)?.lanes;
    // reason: a landing that recorded no lanes landed as one queue, holding every lane, as an entry queued without lanes does (BR-2674)
    const held = Array.isArray(lanes) ? lanes.filter((l): l is string => typeof l === "string") : config.lanes.map((l) => l.name);
    for (const l of held) if (config.lanes.some((c) => c.name === l)) add(l, who);
  }
  for (const file of red.files) for (const l of config.lanes) if (under(file, l.paths)) add(l.name, `failing ${file} is under it`);
  if (why.size === 0) return { kind: "all", lanes: config.lanes.map((l) => l.name) };
  // reason: listed in config order, so the line reads the same whichever source named a lane first
  return { kind: "lanes", lanes: new Map(config.lanes.filter((l) => why.has(l.name)).map((l) => [l.name, why.get(l.name)!])) };
}

/** The `paused lanes: …` line (BR-2677). */
export function pausedLine(p: PausedLanes): string {
  if (p.kind === "all") return `paused lanes: ${p.lanes.join(", ")} (all: neither the landing that broke main nor a failing test file under a lane is known)`;
  return `paused lanes: ${[...p.lanes.keys()].join(", ")} (${[...p.lanes].map(([l, why]) => `${l}: ${why.join("; ")}`).join("; ")})`;
}

/**
 * Whether this landing waits for main to pass again (BR-2644): main's background floor is failing, main's
 * policies.landing.pause_on_red_main is on, this is not the fix change, the fix change has not landed, and the floor
 * would not skip every path the landing changes from `base` to `head` (BR-2164). Before the queue `base` is undefined:
 * the merge base of main and `head`; after the rebase it is main itself, and the landing is judged again there.
 * With lanes on main it waits only when it occupies a paused lane (BR-2677): the lanes it `held` in the queue, or, before
 * the queue, the lanes `base..head` occupies.
 */
export function redMainPause(ws: Workspace, wt: string, main: string, subject: string | null, base: string | undefined, head: string, held?: readonly string[]): RedMainVerdict {
  const red = redMain(ws.db);
  if (!red) return undefined;
  const raw = configAt(ws, main);
  const policy = landingPolicyOf(raw, wt);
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
  const lanes = laneConfigOf(raw, wt);
  if (!lanes.ok) return { kind: "wait", message: `${since}; canon/config.yaml on ${main} cannot be read for lanes, so the paused lanes are not known: ${lanes.error.message}` };
  let pausedNote = "";
  if (lanes.value) {
    let mine = held;
    if (mine === undefined) {
      const occupied = classify(wt, lanes.value, ws.config, fork, head);
      if (!occupied.ok) return { kind: "wait", message: `${since}; the lanes this landing occupies could not be worked out to see whether they are paused: ${occupied.error.message}` };
      mine = laneNames(lanes.value, occupied.value);
    }
    const paused = pausedLanes(ws, red, lanes.value);
    const pausedNames = paused.kind === "all" ? paused.lanes : [...paused.lanes.keys()];
    const hit = mine.filter((l) => pausedNames.includes(l));
    const line = pausedLine(paused);
    // reason: with lanes only the affected lanes pause; a landing in other lanes, or in none, goes on (BR-2677, D-174)
    if (hit.length === 0) return { kind: "lane-free", note: `${since}; ${line}; this landing occupies ${mine.length > 0 ? `only ${mine.join(", ")}` : "no lane"}, so it is not paused (BR-2677)` };
    pausedNote = `\n${line}; this landing occupies ${hit.join(", ")} (BR-2677)`;
  }
  const files = red.files.length > 0 ? `failing test files: ${red.files.join(", ")}` : red.filesUnknown === "before-tests" ? "it failed before the tests ran" : "no failing test file was reported";
  const fix = red.change !== null ? `the fix is ${red.change}, not landed yet; land after it` : "nobody is fixing it yet: canon work start --fix-main";
  return { kind: "wait", message: `${since}; ${files}; log: ${red.log}; landing waits until it is fixed (BR-2644): ${fix}. Only ${lanes.value ? "a landing the floor skips, or one outside the paused lanes," : "a landing the floor skips"} goes on, and this one is not (${notSkipped}). A project turns this off with policies.landing.pause_on_red_main: false${pausedNote}` };
}
