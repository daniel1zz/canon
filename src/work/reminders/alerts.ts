import { git } from "../../kernel/git.ts";
import type { ChangeState } from "../../knowledge/changes/state.ts";
import { liveClaims } from "../claims/claims.ts";
import { isWorker } from "../delegation/worker.ts";
import type { Workspace } from "../workspace.ts";

export interface ProjectAlert {
  readonly kind: "landing-stalled" | "workers-low";
  readonly level: "critical" | "warning";
  readonly message: string;
}

export const alertLine = (a: ProjectAlert) => `[${a.level}] ${a.kind}: ${a.message}`;

function stalled(ws: Workspace, now: number, minutes: number): ProjectAlert | undefined {
  if (minutes === 0) return;
  const cutoff = new Date(now - minutes * 60_000).toISOString();
  const refused = ws.db.db.query<{ subject: string; reason: string; findings: string | null; ts: string }, [string]>(
    "SELECT subject, ts, json_extract(detail,'$.reason') AS reason, json_extract(detail,'$.findings') AS findings FROM events WHERE kind='land.refuse' AND ts >= ? AND subject IS NOT NULL ORDER BY id"
  ).all(cutoff);
  const waiting = ws.db.db.query<{ subject: string }, []>("SELECT COALESCE(subject, worktree) AS subject FROM queue WHERE state IN ('waiting','landing')").all();
  if (!refused.length && !waiting.length) return;
  const ref = `refs/heads/${ws.config.main}`;
  const reflog = git(ws.primary, "reflog", "show", "-1", "--date=unix", "--format=%gD", ref);
  const timestamp = reflog.ok && /@\{(\d+)\}/.exec(reflog.value)?.[1];
  const commit = timestamp ? undefined : git(ws.primary, "show", "-s", "--format=%ct", ref);
  const moved = Number(timestamp || (commit?.ok ? commit.value.trim() : NaN)) * 1000;
  if (!Number.isFinite(moved) || now - moved <= minutes * 60_000) return;
  // reason: main standing still while nothing waits is no stall; the clock starts when work first waited or was refused
  // after main last moved, so an empty queue that just got an entry does not wake the owner (BR-2684)
  const movedAt = new Date(moved).toISOString();
  const firstRefused = ws.db.db.query<{ ts: string | null }, [string]>("SELECT MIN(ts) AS ts FROM events WHERE kind='land.refuse' AND subject IS NOT NULL AND ts > ?").get(movedAt)?.ts ?? null;
  const firstWaiting = ws.db.db.query<{ ts: string | null }, []>("SELECT MIN(enqueued_at) AS ts FROM queue WHERE state IN ('waiting','landing')").get()?.ts ?? null;
  const demand = [firstRefused, firstWaiting].filter((t): t is string => t !== null).map((t) => Date.parse(t)).filter(Number.isFinite);
  if (demand.length === 0) return;
  const since = Math.max(moved, Math.min(...demand));
  if (now - since <= minutes * 60_000) return;
  const groups = new Map<string, Set<string>>();
  function add(kind: string, subject: string) {
    const ids = groups.get(kind) ?? new Set<string>();
    ids.add(subject);
    groups.set(kind, ids);
  }
  for (const row of refused) {
    const findings = row.findings && row.reason === "check" ? Object.keys(JSON.parse(row.findings)) : [];
    for (const kind of findings.length ? findings.map((f) => `check/${f}`) : [row.reason ?? "refused"]) add(kind, row.subject);
  }
  for (const row of waiting) add("waiting", row.subject);
  const reasons = [...groups].map(([kind, ids]) => {
    let next = `canon events --kind land.refuse --subject ${[...ids][0]}`;
    if (kind === "check" || kind.startsWith("check/")) next = "canon check";
    if (kind === "waiting") next = "canon work status";
    if (kind === "red-main") next = "canon work start --fix-main";
    return `${kind}: ${ids.size} (${[...ids].join(", ")}) → ${next}`;
  });
  const waited = since > moved ? `, landings waiting or refused for ${Math.floor((now - since) / 60_000)} min` : "";
  return { kind: "landing-stalled", level: "critical", message: `main unchanged for ${Math.floor((now - moved) / 60_000)} min${waited}; ${reasons.join("; ")}; notify the owner now` };
}

export function projectAlerts(ws: Workspace, now: number, states: readonly ChangeState[], dispatchable: readonly string[]): ProjectAlert[] {
  const cfg = ws.config.projectWatch;
  const landing = stalled(ws, now, cfg.landing_stalled.stall_minutes);
  const alerts: ProjectAlert[] = landing ? [landing] : [];
  if (dispatchable.length && cfg.workers_low.min_workers > 0) {
    const delegated = new Map(states.filter((s) => s.delegation).map((s) => [s.id, s.delegation!.worker]));
    const workers = new Set(liveClaims(ws.db).filter((c) => isWorker(c.actor) && c.actor.split(":").slice(2).join(":") === delegated.get(c.subject)).map((c) => c.actor));
    if (workers.size < cfg.workers_low.min_workers) alerts.push({ kind: "workers-low", level: "warning", message: `${workers.size} live workers (minimum ${cfg.workers_low.min_workers}); dispatchable: ${dispatchable.slice(0, 5).join(", ")} → canon work due` });
  }
  return alerts;
}
