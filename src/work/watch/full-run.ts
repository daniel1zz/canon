import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { err, ok, type Result } from "../../kernel/result.ts";
import { git } from "../../kernel/git.ts";
import type { Say, Workspace } from "../workspace.ts";
import { clearRedMain, fixLandedIn, recordFailure, redMain, type RedMain } from "./redmain.ts";

/** What the project's own background full run reports on main (BR-2713). */
export interface FullRunReport {
  readonly result: string | undefined;
  readonly commit: string | undefined;
  readonly log: string | undefined;
  /** Comma-separated failing test files. */
  readonly files: string | undefined;
  readonly lastPass: string | undefined;
  readonly culprit: string | undefined;
}

/** How many of the log's last lines the record keeps, as the floor's (BR-2220). */
const TAIL_LINES = 40;

const short = (sha: string) => sha.slice(0, 9);

function commitOf(ws: Workspace, flag: string, rev: string): Result<string> {
  const r = git(ws.primary, "rev-parse", "--verify", "--quiet", `${rev}^{commit}`);
  return r.ok && r.value !== "" ? ok(r.value) : err("not_found", `${flag} ${rev} is not a commit in this repository`);
}

const contains = (ws: Workspace, newer: string, older: string) => git(ws.primary, "merge-base", "--is-ancestor", older, newer).ok;

/**
 * `canon floor full-run` (BR-2713, D-201): records the project's full run failing on main's commit into the failing-main
 * record, or its passing there, which takes the full run off the record. Nothing changes on a usage error (exit 2) or
 * when a commit or the log is not found (exit 3).
 */
export function fullRun(ws: Workspace, report: FullRunReport, say: Say): Result<void> {
  const { result, commit: rev } = report;
  if (result !== "fail" && result !== "pass") return err("invalid", "--result must be `fail` or `pass`");
  if (!rev) return err("invalid", "--commit is required: the commit of main the full run tested");
  if (result === "fail" && !report.log) return err("invalid", "--result fail needs --log: the full run's log, whose last lines go into the record");
  if (result === "pass") {
    const extra = (["log", "files", "lastPass", "culprit"] as const).filter((k) => report[k] !== undefined);
    if (extra.length > 0) return err("invalid", `--result pass takes only --commit; ${extra.map((k) => `--${k === "lastPass" ? "last-pass" : k}`).join(", ")} describe a failure`);
  }
  const commit = commitOf(ws, "--commit", rev);
  if (!commit.ok) return commit;
  const sha = commit.value;
  const main = ws.config.main;
  if (!contains(ws, `refs/heads/${main}`, sha)) return err("invalid", `--commit ${short(sha)} is not on ${main}: only a run of main's commits says whether main fails`);
  if (result === "pass") return recordPass(ws, sha, say);

  const ancestors: Record<string, string | null> = { lastPass: null, culprit: null };
  for (const [key, flag] of [["lastPass", "--last-pass"], ["culprit", "--culprit"]] as const) {
    const given = report[key];
    if (given === undefined) continue;
    const c = commitOf(ws, flag, given);
    if (!c.ok) return c;
    if (!contains(ws, sha, c.value)) return err("invalid", `${flag} ${short(c.value)} is not --commit ${short(sha)} or one of its ancestors`);
    ancestors[key] = c.value;
  }
  const log = resolve(process.cwd(), report.log!);
  let text: string;
  try {
    text = readFileSync(log, "utf8");
  } catch (e) {
    return err("not_found", `--log ${log} cannot be read: ${(e as Error).message}`);
  }
  const tail = text.split("\n").slice(-TAIL_LINES).join("\n");
  const files = (report.files ?? "").split(",").map((f) => f.trim()).filter((f) => f !== "");
  const fixLanded = fixLandedIn(ws, sha);
  let named: boolean;
  try {
    // reason: the event and the record it implies are one transaction, as the floor's (BR-2220)
    named = ws.db.db.transaction(() => {
      ws.db.event(ws.actor, "floor.full-fail", null, { sha, log, files, last_pass: ancestors["lastPass"], culprit: ancestors["culprit"] });
      return recordFailure(ws.db, { sha, log, tail, green: ancestors["lastPass"] ?? null, fixLanded, files, reported: true, source: "full-run", culprit: ancestors["culprit"] ?? null, older: (recorded) => contains(ws, recorded, sha) });
    }).immediate();
  } catch (e) {
    return err("io", `cannot record that main's full run failed on ${short(sha)}: ${(e as Error).message}`);
  }
  const r = redMain(ws.db);
  if (!named && r) {
    say(`full run: ${main} ${short(sha)} failed, but it is older than the recorded failing commit ${short(r.sha)}: the record keeps ${short(r.sha)} (BR-2713)`);
    return ok(undefined);
  }
  const fixing = r?.change ? `being fixed in ${r.change}` : "recorded for a fix change (canon work start --fix-main)";
  say(`full run: ${main} ${short(sha)} failed; ${fixing}`);
  return ok(undefined);
}

type PassOutcome = "cleared" | "floor-left" | "older" | "none";

function recordPass(ws: Workspace, sha: string, say: Say): Result<void> {
  let judgedOn: RedMain | undefined;
  let outcome: PassOutcome;
  try {
    // reason: the record is judged inside the transaction that changes it, so a failure recorded in between is not cleared unseen (#398)
    [outcome, judgedOn] = ws.db.db.transaction((): [PassOutcome, RedMain | undefined] => {
      const r = redMain(ws.db);
      // reason: a run of a commit older than the failing one finishing late says nothing about the failure (BR-2713)
      const judged: PassOutcome = !r || !r.sources.includes("full-run") ? "none" : contains(ws, sha, r.sha) ? "cleared" : "older";
      const o: PassOutcome = judged === "cleared" && !clearRedMain(ws.db, "full-run") ? "floor-left" : judged;
      ws.db.event(ws.actor, "floor.full-pass", null, { sha, outcome: o });
      return [o, r];
    }).immediate();
  } catch (e) {
    return err("io", `cannot record that main's full run passed on ${short(sha)}: ${(e as Error).message}`);
  }
  const main = ws.config.main;
  const said: Record<PassOutcome, string> = {
    none: "no full-run failure is recorded, nothing changed",
    older: `but it does not contain the failing commit ${judgedOn ? short(judgedOn.sha) : ""}: the failure stays recorded (BR-2713)`,
    "floor-left": "main's background floor still fails, so the failing-main record stays (BR-2222)",
    cleared: "main is no longer recorded as failing",
  };
  say(`full run: ${main} ${short(sha)} passed${outcome === "older" ? ", " : "; "}${said[outcome]}`);
  return ok(undefined);
}
