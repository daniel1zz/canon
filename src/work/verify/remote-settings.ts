import type { CoordDb } from "../db.ts";
import { nowMs } from "../../kernel/clock.ts";
import type { RemoteHost } from "./config-keys.ts";
import { runningRemote, type RunningRemote } from "./remote-run.ts";

/**
 * The main session's settings for the remote_hosts hosts (BR-2689, D-187), set with `canon machine remote`: a host's
 * slots fixed for a while, or the host not used. Kept in the coordination database, not in a file, so the next heavy
 * step of every worktree of this clone reads them at once; a setting whose time has run out counts as none.
 */

export interface RemoteSetting {
  readonly host: string;
  /** The fixed slots; undefined when the host is turned off. */
  readonly slots: number | undefined;
  readonly until: string | undefined;
  readonly actor: string;
  readonly at: string;
}

interface Row {
  host: string;
  slots: number | null;
  until: string | null;
  actor: string;
  at: string;
}

/** The settings still in force, by host. */
export function remoteSettings(db: CoordDb): Map<string, RemoteSetting> {
  const now = nowMs();
  const rows = db.db.query<Row, []>("SELECT host, slots, until, actor, at FROM remote_settings").all();
  // reason: an expired setting is ignored rather than deleted, so reading never takes a write lock (D-187: back to as declared)
  return new Map(rows.filter((r) => r.until === null || Date.parse(r.until) > now).map((r) => [r.host, { host: r.host, slots: r.slots ?? undefined, until: r.until ?? undefined, actor: r.actor, at: r.at }]));
}

/** Records the setting for `host`, replacing any earlier one: `slots` fixed, or undefined to turn it off; `forMs` undefined for no end. */
export function setRemote(db: CoordDb, actor: string, host: string, slots: number | undefined, forMs: number | undefined): RemoteSetting {
  const now = nowMs();
  const s: RemoteSetting = { host, slots, until: forMs === undefined ? undefined : new Date(now + forMs).toISOString(), actor, at: new Date(now).toISOString() };
  db.db.transaction(() => {
    db.db.query("INSERT INTO remote_settings(host, slots, until, actor, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(host) DO UPDATE SET slots = excluded.slots, until = excluded.until, actor = excluded.actor, at = excluded.at").run(host, slots ?? null, s.until ?? null, actor, s.at);
    db.event(actor, "remote.set", null, { host, slots: slots ?? null, until: s.until ?? null });
  }).immediate();
  return s;
}

/** Drops the setting for `host`, so it is used as remote_hosts declares it; whether there was one in force. */
export function clearRemote(db: CoordDb, actor: string, host: string): boolean {
  const had = remoteSettings(db).has(host);
  db.db.transaction(() => {
    db.db.query("DELETE FROM remote_settings WHERE host = ?").run(host);
    db.event(actor, "remote.set", null, { host, auto: true });
  }).immediate();
  return had;
}

/** What `remote.ok` and `remote.skip` record of a check (BR-2689): absent numbers were not measured or could not be read. */
interface Checked {
  readonly host: string;
  readonly cpus?: number;
  readonly load?: number;
  readonly slots?: number;
  readonly reason?: string;
}

/** The latest check of each host: its event's time and detail. */
function latestChecks(db: CoordDb): Map<string, { at: string; ok: boolean; detail: Checked }> {
  const rows = db.db
    .query<{ ts: string; kind: string; detail: string }, []>("SELECT ts, kind, detail FROM events WHERE id IN (SELECT MAX(id) FROM events WHERE kind IN ('remote.ok', 'remote.skip') GROUP BY json_extract(detail, '$.host'))")
    .all();
  const out = new Map<string, { at: string; ok: boolean; detail: Checked }>();
  for (const r of rows) {
    const d = JSON.parse(r.detail) as Checked;
    out.set(d.host, { at: r.ts, ok: r.kind === "remote.ok", detail: d });
  }
  return out;
}

/** How a setting reads: `slots 5 by agent:s1 until <time>` or `off by agent:s1`. */
export const settingText = (s: RemoteSetting): string => `${s.slots === undefined ? "off" : `slots ${s.slots}`} by ${s.actor}${s.until === undefined ? "" : ` until ${s.until}`}`;

/** How a command running on a host reads: `C-9 for 42 s: 'sh' '-c' 'make'` (BR-NEW1). */
const runningText = (r: RunningRemote): string => `${r.subject ?? "unclaimed"} for ${r.seconds} s: ${r.command}`;

/**
 * One line per declared host for `canon machine remote` and `canon work status` (BR-2689, D-187): what remote_hosts
 * declares, the latest check's CPUs, load and slots used (or why it was left out), the main session's setting, and the
 * commands canon heavy run has running there now and for how long (BR-NEW1).
 */
export function remoteLines(db: CoordDb, hosts: readonly RemoteHost[]): string[] {
  const settings = remoteSettings(db);
  const checks = latestChecks(db);
  const running = runningRemote(db);
  return hosts.map((h) => {
    const declared = h.slots === undefined ? "declared idle CPUs" : `declared slots ${h.slots}`;
    const c = checks.get(h.host);
    const measured = c?.detail.cpus !== undefined && c.detail.load !== undefined ? `${c.detail.cpus} CPUs, load ${c.detail.load}, ` : "";
    const last = c === undefined ? "never checked" : c.ok ? `checked ${c.at}: ${measured}used ${c.detail.slots}` : `checked ${c.at}: ${measured}left out: ${c.detail.reason}`;
    const s = settings.get(h.host);
    const here = running.filter((r) => r.host === h.host);
    return `${h.host}: ${declared}; ${last}; ${s === undefined ? "no setting" : `set ${settingText(s)}`}${here.length === 0 ? "" : `; running ${here.map(runningText).join("; ")}`}`;
  });
}

/** The same per host for `canon work status --json`. */
export function remoteData(db: CoordDb, hosts: readonly RemoteHost[]) {
  const settings = remoteSettings(db);
  const checks = latestChecks(db);
  const running = runningRemote(db);
  return hosts.map((h) => {
    const c = checks.get(h.host);
    const s = settings.get(h.host);
    return {
      host: h.host,
      declared_slots: h.slots ?? null,
      checked_at: c?.at ?? null,
      cpus: c?.detail.cpus ?? null,
      load: c?.detail.load ?? null,
      slots: c === undefined ? null : c.ok ? (c.detail.slots ?? null) : 0,
      left_out: c !== undefined && !c.ok ? (c.detail.reason ?? null) : null,
      setting: s === undefined ? null : { slots: s.slots ?? null, off: s.slots === undefined, until: s.until ?? null, actor: s.actor, at: s.at },
      running: running.filter((r) => r.host === h.host).map((r) => ({ subject: r.subject, command: r.command, started_at: r.startedAt, seconds: r.seconds })),
    };
  });
}
