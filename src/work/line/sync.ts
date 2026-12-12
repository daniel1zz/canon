import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { addWorktree, git, removeWorktree } from "../../kernel/git.ts";
import { selfProcess } from "../claims/liveness.ts";
import { logFile } from "../hooks/hooks.ts";
import { runFloor } from "../land/checks/floor.ts";
import { enter, finishEntry, heartbeat, tryTurn } from "../land/queue/queue.ts";
import { canonCommand } from "../watch/watch.ts";
import type { Say, Workspace } from "../workspace.ts";
import type { Line } from "./config.ts";
import { linesAt } from "./target.ts";

/** What syncing main into a line came to (BR-2720). */
export type SyncOutcome =
  | { readonly kind: "synced"; readonly from: string; readonly to: string }
  | { readonly kind: "up-to-date" }
  | { readonly kind: "made"; readonly to: string }
  | { readonly kind: "pending"; readonly dir: string }
  | { readonly kind: "conflict"; readonly dir: string; readonly files: readonly string[] }
  | { readonly kind: "failed"; readonly dir: string; readonly stage: "check" | "floor"; readonly log: string }
  | { readonly kind: "error"; readonly message: string };

/** How long a sync waits for its line's turn before giving up (BR-2720). */
const TURN_WAIT_MS = 2 * 60 * 60 * 1000;
export const POLL_MS = 1000;

/**
 * Waits for queue entry `entry`'s turn, beating its heartbeat (BR-2718): undefined once it has the turn, the reason when
 * the entry was lost or `queue` did not give the turn within two hours (the entry is then given up).
 */
export async function waitForTurn(ws: Workspace, entry: number, queue: string): Promise<string | undefined> {
  const deadline = Date.now() + TURN_WAIT_MS;
  for (;;) {
    const t = tryTurn(ws.db, entry, ws.config.landerStaleMs);
    if (t.lost !== undefined) return `the queue entry is no longer active (${t.lost})`;
    if (t.mine) return undefined;
    if (Date.now() > deadline) {
      finishEntry(ws.db, entry, "failed", "timeout");
      return `${queue} did not give the turn within two hours`;
    }
    heartbeat(ws.db, entry);
    await Bun.sleep(POLL_MS);
  }
}

/** The worktree a sync of `line` merges in, beside canon's other worktrees; kept while a conflict or failure waits (BR-2720). */
export const syncDir = (ws: Workspace, line: Line): string => `${ws.primary}.worktrees/sync-${line.name}`;

/** The project's main and the line declared as `name` on it (BR-2715), or the message when there is none. */
export function declaredLine(ws: Workspace, name: string): { readonly main: string; readonly line: Line } | { readonly message: string } {
  const main = ws.mainline ?? ws.config.main;
  const lines = linesAt(ws.primary, main);
  if (!lines.ok) return { message: lines.error.message };
  const line = lines.value.find((l) => l.name === name);
  return line ? { main, line } : { message: `${main}'s canon/config.yaml declares no line ${name} (declared: ${lines.value.map((l) => l.name).join(", ") || "none"}) (BR-2720)` };
}

const rev = (cwd: string, ref: string): string | undefined => {
  const r = git(cwd, "rev-parse", "--verify", "-q", `${ref}^{commit}`);
  return r.ok && r.value.trim() !== "" ? r.value.trim() : undefined;
};

/**
 * Syncs main into `line` (BR-2720, D-207): in the line's own queue (BR-2718), main is merged into the line's tip with a
 * merge commit in a worktree of its own, `canon check` and the floor run on the merged tree, and the line's branch moves
 * to the merge by compare-and-swap. Never rebased: a rebase would replay main's commits onto the line one by one. A
 * conflict or a failing check leaves the worktree for a session to finish with `continueSync`.
 */
export async function syncLine(ws: Workspace, main: string, line: Line, say: Say, opts: { readonly continue?: boolean; readonly why?: string } = {}): Promise<SyncOutcome> {
  const dir = syncDir(ws, line);
  const ref = `refs/heads/${line.branch}`;
  const mainTip = rev(ws.primary, `refs/heads/${main}`);
  if (mainTip === undefined) return { kind: "error", message: `${main} has no commit` };
  if (!opts.continue) {
    if (existsSync(dir)) return { kind: "pending", dir };
    const lineTip = rev(ws.primary, ref);
    if (lineTip === undefined) {
      const made = git(ws.primary, "branch", "--no-track", line.branch, main);
      if (!made.ok) return { kind: "error", message: made.error.message };
      ws.db.event(ws.actor, "line.sync.ok", null, { line: line.name, branch: line.branch, from: null, to: mainTip, main: mainTip, made: true });
      return { kind: "made", to: mainTip };
    }
    if (git(ws.primary, "merge-base", "--is-ancestor", mainTip, lineTip).ok) return { kind: "up-to-date" };
  } else if (!existsSync(dir)) return { kind: "error", message: `no sync of line ${line.name} waits to be continued (${dir} does not exist)` };

  const entry = enter(ws.db, dir, null, ws.actor, selfProcess(), false, undefined, line.branch).id;
  const turn = await waitForTurn(ws, entry, `line ${line.name}'s queue`);
  if (turn !== undefined) return { kind: "error", message: turn };
  const keep = setInterval(() => heartbeat(ws.db, entry), POLL_MS * 5);
  try {
    const from = rev(ws.primary, ref)!;
    const conflict = (files: readonly string[]): SyncOutcome => {
      ws.db.event(ws.actor, "line.sync.conflict", null, { line: line.name, branch: line.branch, main: mainTip, files, dir });
      finishEntry(ws.db, entry, "failed", `conflict: ${files.join(", ").slice(0, 400)}`);
      return { kind: "conflict", dir, files };
    };
    const conflicted = (): string[] => {
      const u = git(dir, "diff", "--name-only", "--diff-filter=U");
      return u.ok ? u.value.split("\n").filter(Boolean) : [];
    };
    if (!opts.continue) {
      mkdirSync(dirname(dir), { recursive: true });
      const add = addWorktree(ws.primary, "--detach", dir, from);
      if (!add.ok) return { kind: "error", message: `cannot make the sync worktree ${dir}: ${add.error.message}` };
      say(`sync: merging ${main} ${mainTip.slice(0, 9)} into ${line.branch} ${from.slice(0, 9)}${opts.why ? ` (${opts.why})` : ""}`);
      const merged = git(dir, "merge", "--no-ff", "--no-edit", "-m", `canon: sync ${main} into ${line.branch}`, mainTip);
      if (!merged.ok) return conflict(conflicted());
    } else {
      const left = conflicted();
      if (left.length > 0) {
        finishEntry(ws.db, entry, "failed", "unresolved");
        return { kind: "conflict", dir, files: left };
      }
      if (existsSync(join(dir, ".git")) && rev(dir, "MERGE_HEAD") !== undefined) {
        const done = git(dir, "commit", "--no-edit", "-q");
        if (!done.ok) return { kind: "error", message: `cannot commit the resolved merge in ${dir}: ${done.error.message}` };
      }
      // reason: the line may have moved while the conflict waited; its new commits are merged in too (BR-2720)
      if (!git(dir, "merge-base", "--is-ancestor", from, "HEAD").ok) {
        const again = git(dir, "merge", "--no-ff", "--no-edit", "-m", `canon: sync ${main} into ${line.branch}`, from);
        if (!again.ok) return conflict(conflicted());
      }
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const check = Bun.spawnSync([...canonCommand(), "check"], { cwd: dir, stdout: "pipe", stderr: "pipe", env: { ...(process.env as Record<string, string>) } });
    if (check.exitCode !== 0) {
      const log = logFile(ws.db, `line-sync-${line.name}-${stamp}-check.log`);
      mkdirSync(dirname(log), { recursive: true });
      await Bun.write(log, check.stdout.toString() + check.stderr.toString());
      ws.db.event(ws.actor, "line.sync.fail", null, { line: line.name, branch: line.branch, stage: "check", log, dir });
      finishEntry(ws.db, entry, "failed", "check");
      return { kind: "failed", dir, stage: "check", log };
    }
    const floor = await runFloor(ws, say, dir, `line-sync-${line.name}-${stamp}.log`, {});
    if (floor.code !== 0) {
      ws.db.event(ws.actor, "line.sync.fail", null, { line: line.name, branch: line.branch, stage: "floor", log: floor.log, dir });
      finishEntry(ws.db, entry, "failed", "floor");
      return { kind: "failed", dir, stage: "floor", log: floor.log };
    }
    const to = rev(dir, "HEAD")!;
    const moved = git(ws.primary, "update-ref", "-m", `canon: sync ${main} into ${line.branch}`, ref, to, from);
    if (!moved.ok) {
      finishEntry(ws.db, entry, "failed", "moved");
      return { kind: "error", message: `${line.branch} moved while the sync held its turn; run canon line sync ${line.name} --continue` };
    }
    ws.db.event(ws.actor, "line.sync.ok", null, { line: line.name, branch: line.branch, from, to, main: mainTip });
    finishEntry(ws.db, entry, "landed", to);
    removeWorktree(ws.primary, "--force", dir);
    return { kind: "synced", from, to };
  } finally {
    clearInterval(keep);
  }
}

/** The time of the last successful sync of `line` (BR-2720), undefined when there was none. */
export function lastSync(ws: Workspace, line: Line): string | undefined {
  return ws.db.db.query<{ ts: string }, [string]>("SELECT ts FROM events WHERE kind = 'line.sync.ok' AND json_extract(detail, '$.line') = ? ORDER BY id DESC LIMIT 1").get(line.name)?.ts;
}

/** A day between daily syncs (BR-2720). */
export const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The lines a daily sync is due for (BR-2720): `sync: daily`, the branch exists, main has commits the line lacks, no sync
 * worktree waits for a session, and the last successful sync is a day old or there was none.
 */
export function dailyDue(ws: Workspace, main: string, lines: readonly Line[], now = Date.now()): Line[] {
  const mainTip = rev(ws.primary, `refs/heads/${main}`);
  if (mainTip === undefined) return [];
  return lines.filter((l) => {
    if (l.sync !== "daily" || existsSync(syncDir(ws, l))) return false;
    const tip = rev(ws.primary, `refs/heads/${l.branch}`);
    if (tip === undefined || git(ws.primary, "merge-base", "--is-ancestor", mainTip, tip).ok) return false;
    const last = lastSync(ws, l);
    return last === undefined || now - Date.parse(last) >= DAY_MS;
  });
}

/** Starts `canon line sync <name> --auto` detached for each line a daily sync is due for, its output in a log (BR-2720). */
export function startDailySyncs(ws: Workspace, say: Say): void {
  if (ws.line !== undefined) return;
  const main = ws.config.main;
  const lines = linesAt(ws.primary, main);
  if (!lines.ok) return;
  for (const l of dailyDue(ws, main, lines.value)) {
    const log = logFile(ws.db, `line-sync-${l.name}.log`);
    try {
      mkdirSync(dirname(log), { recursive: true });
      const fd = openSync(log, "a");
      try {
        const p = Bun.spawn([...canonCommand(), "line", "sync", l.name, "--why", "daily"], { cwd: ws.primary, stdout: fd, stderr: fd, stdin: "ignore", detached: true, env: { ...(process.env as Record<string, string>) } });
        p.unref();
      } finally {
        closeSync(fd);
      }
      say(`line sync: syncing ${main} into ${l.branch} in the background, as its daily sync is due (log: ${log})`);
    } catch (e) {
      say(`line sync: cannot start the daily sync of ${l.name}: ${(e as Error).message}`);
    }
  }
}

/** Whether change file `id` on `ref` says `status: done` (BR-2719): read straight from git, no corpus. */
function doneOn(root: string, ref: string, id: string): boolean {
  const files = git(root, "ls-tree", "--name-only", ref, "--", "canon/changes/");
  if (!files.ok) return false;
  const name = new RegExp(`^canon/changes/${id}(?:-[a-z0-9-]+)?\\.md$`);
  const path = files.value.split("\n").find((p) => name.test(p));
  if (path === undefined) return false;
  const text = git(root, "show", `${ref}:${path}`);
  return text.ok && /^status: done$/m.test(text.value.slice(0, text.value.indexOf("\n---", 3) + 1));
}

/**
 * The dependencies of a change on `line` that main has done and the line's branch has not (BR-2719, BR-2720): a sync
 * before its landing brings them in. Criterion dependencies (`R-n/Sk`) are not changes and are left out.
 */
export function needSync(ws: Workspace, main: string, line: Line, deps: readonly string[]): string[] {
  const ref = `refs/heads/${line.branch}`;
  return deps.filter((d) => !d.includes("/") && doneOn(ws.primary, `refs/heads/${main}`, d) && !doneOn(ws.primary, ref, d));
}

/** The syncs that conflicted or failed and still wait in their worktree, by line (BR-2720): what the agenda shows. */
export function waitingSyncs(ws: Workspace): { readonly line: string; readonly dir: string; readonly since: string; readonly summary: string }[] {
  const main = ws.mainline ?? ws.config.main;
  const lines = linesAt(ws.primary, main);
  if (!lines.ok) return [];
  const out: { line: string; dir: string; since: string; summary: string }[] = [];
  for (const l of lines.value) {
    const dir = syncDir(ws, l);
    if (!existsSync(dir)) continue;
    const last = ws.db.db.query<{ ts: string; kind: string; detail: string }, [string]>("SELECT ts, kind, detail FROM events WHERE kind IN ('line.sync.conflict','line.sync.fail','line.sync.ok') AND json_extract(detail, '$.line') = ? ORDER BY id DESC LIMIT 1").get(l.name);
    if (!last || last.kind === "line.sync.ok") continue;
    const d = JSON.parse(last.detail) as { files?: string[]; stage?: string; log?: string };
    const summary = last.kind === "line.sync.conflict" ? `syncing ${main} into ${l.branch} conflicts in ${(d.files ?? []).join(", ")}; the line has not moved` : `the tree of syncing ${main} into ${l.branch} fails ${d.stage === "check" ? "canon check" : "the floor"} (log: ${d.log}); the line has not moved`;
    out.push({ line: l.name, dir, since: last.ts, summary });
  }
  return out;
}
