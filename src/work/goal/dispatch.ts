import { alertLine } from "../reminders/alerts.ts";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { git } from "../../kernel/git.ts";
import type { Result } from "../../kernel/result.ts";
import { ok } from "../../kernel/result.ts";
import { isWorker } from "../delegation/worker.ts";
import { agenda, entryLine, folded, readyLine, type AgendaOptions } from "../reminders/agenda.ts";
import type { Workspace } from "../workspace.ts";
import { RESOLVE_HINT, unresolvedOf } from "../humans/inbox.ts";

/** The dispatch check at a main session's stop (BR-2655, BR-2660, D-170). */

/** The most lines of things to do the reason names (BR-2655). */
const SHOWN = 5;
/** A judge item whose next step belongs to another session is not this session's to do now (BR-2655). */
const ELSEWHERE = "needs another session";
const OFF_LINE = "dispatch check: off for this session (canon goal dispatch on turns it back on)";

export const dispatchOff = (ws: Workspace, actor: string): boolean => ws.db.db.query<{ off: number }, [string]>("SELECT off FROM dispatch_state WHERE actor = ?").get(actor)?.off === 1;

/** `canon goal dispatch [on|off]` (BR-2660): the line it prints. */
export function setDispatch(ws: Workspace, actor: string, to: "on" | "off" | undefined): string {
  if (to === undefined) return dispatchOff(ws, actor) ? OFF_LINE : "dispatch check: on";
  if (to === "off") {
    ws.db.db.query("INSERT INTO dispatch_state(actor, off, marker) VALUES (?, 1, NULL) ON CONFLICT(actor) DO UPDATE SET off = 1, marker = NULL").run(actor);
    ws.db.event(actor, "dispatch.off", null, {});
    return OFF_LINE;
  }
  if (dispatchOff(ws, actor)) {
    ws.db.db.query("UPDATE dispatch_state SET off = 0, marker = NULL WHERE actor = ?").run(actor);
    ws.db.event(actor, "dispatch.on", null, {});
  }
  return "dispatch check: on";
}

/**
 * What the session itself has done, as one string: equal means no progress (BR-2655). With the host's transcript, the
 * count of tool calls the session made in it; without one (a host that gives none), its own latest event. Either way
 * plus its worktree's HEAD and status.
 */
function ownMarker(ws: Workspace, actor: string, cwd: string, transcript: string | undefined): string {
  const out = (r: Result<string>) => (r.ok ? r.value.trim() : "?");
  // reason: subagents and the session's background commands (a landing, a test run) write events while the session only waits; its own tool calls are what it did (BR-2655)
  const calls = toolCalls(transcript);
  const own = calls !== undefined ? `calls:${calls}` : `event:${ws.db.db.query<{ id: number | null }, [string]>("SELECT max(id) AS id FROM events WHERE actor = ? AND kind != 'dispatch.hold'").get(actor)?.id ?? 0}`;
  // reason: main is left out on purpose: another session's landing moves it, and that is not this session's progress (BR-2655)
  return [own, out(git(cwd, "rev-parse", "HEAD")), createHash("sha256").update(out(git(cwd, "status", "--porcelain"))).digest("hex")].join(" ");
}

/** The tool calls the session made in its own transcript (JSON lines; subagents write their own files), or undefined when it cannot be read. */
export function toolCalls(transcript: string | undefined): number | undefined {
  if (!transcript || !existsSync(transcript)) return undefined;
  let n = 0;
  try {
    for (const line of readFileSync(transcript, "utf8").split("\n")) {
      if (!line.includes('"tool_use"')) continue;
      try {
        const e = JSON.parse(line) as { isSidechain?: boolean; message?: { role?: string; content?: unknown } };
        if (e.isSidechain || e.message?.role !== "assistant" || !Array.isArray(e.message.content)) continue;
        n += e.message.content.filter((c: { type?: string }) => c?.type === "tool_use").length;
      } catch { /* a line being written */ }
    }
  } catch {
    return undefined;
  }
  return n;
}

/**
 * The dispatch check (BR-2655): a block with what this session can do now, or undefined to let it stop.
 * `hookActor` is the hook process's own identity (a worker launcher sets it), `actor` the session the host named,
 * `session` the host's session id, which the owner inbox records its messages under (BR-2692).
 */
export function checkDispatch(ws: Workspace, hookActor: string, actor: string, cwd: string, opts: AgendaOptions & { transcript?: string; session?: string } = {}): Result<{ decision: "block"; reason: string } | undefined> {
  if (isWorker(hookActor) || isWorker(actor) || dispatchOff(ws, actor)) return ok(undefined);
  const now = opts.now ?? Date.now();
  const a = agenda({ ...ws, actor }, { ...opts, now });
  if (!a.ok) return a;
  const d = a.value.delegate;
  const ready = d && d.room.room ? d.ready : [];
  const judge = folded(a.value.judge.filter((it) => !it.next.startsWith(ELSEWHERE)));
  const alerts = (a.value.alerts ?? []).map((a) => ({ keys: [a.kind], text: alertLine(a) }));
  // reason: only this session's own unresolved owner messages are its to point at tracked work now; another session's are not (BR-2655, D-178)
  const own = opts.session ? unresolvedOf(ws.db, opts.session) : [];
  const inbox = own.length > 0 ? [{ keys: own.map((m) => `owner-message:${m.id}`), text: `owner messages from this session not resolved: ${own.map((m) => `#${m.id}`).join(", ")} → ${RESOLVE_HINT}` }] : [];
  const lines = [...alerts, ...inbox, ...ready.map((r) => ({ keys: [`ready:${r.id}`], text: readyLine(r) })), ...judge.map((g) => ({ keys: g.map((it) => it.key), text: entryLine(g, now) }))];
  const row = ws.db.db.query<{ marker: string | null; left: string | null }, [string]>("SELECT marker, left FROM dispatch_state WHERE actor = ?").get(actor);
  const keys = lines.flatMap((l) => l.keys);
  // reason: a key the session already let go and that is still listed is not news; one that left the agenda and came back is (BR-2655)
  const left = new Set((row?.left ? (JSON.parse(row.left) as string[]) : []).filter((k) => keys.includes(k)));
  if (lines.length === 0 || keys.every((k) => left.has(k))) {
    if (row) ws.db.db.query("UPDATE dispatch_state SET marker = NULL, left = ? WHERE actor = ?").run(JSON.stringify([...left]), actor);
    return ok(undefined);
  }
  const marker = ownMarker(ws, actor, cwd, opts.transcript);
  if (row?.marker === marker) {
    // reason: stopping again with nothing done is the session's answer for every key listed now (waiting on the owner or running work): they are not held again until something new appears (BR-2655)
    ws.db.db.query("UPDATE dispatch_state SET marker = NULL, left = ? WHERE actor = ?").run(JSON.stringify(keys), actor);
    return ok(undefined);
  }
  const shown = lines.slice(0, SHOWN);
  ws.db.event(actor, "dispatch.hold", null, { items: shown.flatMap((l) => l.keys) });
  ws.db.db.query("INSERT INTO dispatch_state(actor, off, marker) VALUES (?, 0, ?) ON CONFLICT(actor) DO UPDATE SET marker = excluded.marker").run(actor, marker);
  const reason = [
    "Dispatch (canon work due): before stopping, act on what you can do now, or stop again to leave it:",
    ...shown.map((l) => `- ${l.text}`),
    ...(lines.length > SHOWN ? [`… ${lines.length - SHOWN} more: canon work due`] : []),
    "Waiting for the owner's answer or for running work: stop again. The owner asked to pause: canon goal dispatch off.",
  ].join("\n");
  return ok({ decision: "block", reason });
}
