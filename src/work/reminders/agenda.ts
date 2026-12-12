import { alertLine, projectAlerts, type ProjectAlert } from "./alerts.ts";
import { err, ok, type Result } from "../../kernel/result.ts";
import { changeStates, isClosed, startable as canStart, type ChangeState } from "../../knowledge/changes/state.ts";
import { diskCheck, readings } from "../delegation/capacity.ts";
import { isWorker } from "../delegation/worker.ts";
import { mainCorpus } from "../session/session.ts";
import type { Workspace } from "../workspace.ts";
import { age, ageOf, mainItems, renderDue, workerItems, type DueItem } from "./due.ts";
import { holds, outcomes } from "./handled.ts";
import { runningFullRuns, type HeavyRuns, type Loads, type Slots } from "./heavy.ts";
import { lightNote, roomDetail, roomOf, type Room } from "./room.ts";
import { interruptItems } from "./interrupt.ts";
import { changeFacts, contextOf } from "../delegation/notices.ts";
import { DEFAULT_TIER, type Tier } from "../priority/tiers.ts";
import { withHolds } from "./holds.ts";
import { laneView, type LaneView } from "../land/queue/queue.ts";
import { configAt } from "../delegation/delegate.ts";
import { laneConfigOf } from "../land/lanes.ts";
import { inboxView, messageHead, RESOLVE_HINT, type InboxView } from "../humans/inbox.ts";
import { sessionActor } from "../../kernel/agent.ts";
import { byKind, readKinds } from "../land/kinds.ts";
import { byTarget, targetHead, targetLine, unfinished } from "../line/progress.ts";

/**
 * The agenda (BR-2527, D-151): the one place that works out what the main agent should hear about. Three groups (what can
 * be delegated, what to judge, what waits on the owner) and the full test runs running; read from the change states
 * (BR-2571), the coordination database and the machine. `canon work due`, `canon brief`, the landing, `canon work start`,
 * `canon work watch` and `canon overview` all read it. Worked out on every read, never stored.
 */

/** What reads the machine; a test passes fixed readings (BR-2526's CANON_MACHINE is read by the default). */
export type Readings = () => ReturnType<typeof readings>;

export interface Ready {
  readonly id: string;
  readonly title: string;
}

/** A change that can start now, as the agenda's first group lists it (BR-2607): both ways, and the facts to weigh. */
export interface ReadyItem extends Ready {
  readonly tier: Tier;
  readonly delegatable: boolean;
  /** Why it cannot be delegated (BR-2571); empty when it can. */
  readonly notDelegatable: readonly string[];
  /** BR-2608's and BR-2609's lines for it. */
  readonly facts: readonly string[];
  /** Its kind (`kind:`, BR-2697) when main's canon/config.yaml declares `kinds`: the first group shows it under that kind (BR-2527). */
  readonly kind?: string;
}

export interface Agenda {
  readonly alerts?: readonly ProjectAlert[];
  /** Null for a worker: it delegates nothing. */
  readonly delegate: { readonly room: Room; readonly changes: readonly Ready[]; readonly ready: readonly ReadyItem[] } | null;
  readonly judge: readonly DueItem[];
  readonly owner: readonly DueItem[];
  readonly yours: readonly DueItem[];
  /** The main session's unresolved owner messages (BR-2527, D-178); undefined for a worker or an empty inbox. */
  readonly inbox?: InboxView | undefined;
  readonly heavy: HeavyRuns;
  /** With lanes on main, the landing queue lane by lane and the landing in the gate (BR-2674); undefined without lanes. */
  readonly landing?: LandingLanes | undefined;
  /** The changes that can start now (ready-delegatable or ready-self, not of a release not started), in the owner's order: watch's "can start now" (BR-2528). */
  readonly startable: readonly string[];
  /** The change states it was worked out from (BR-2571); empty for a worker. */
  readonly states: readonly ChangeState[];
  /** With lines declared, the unfinished changes by target, main first (BR-2723); undefined without lines or for a worker. */
  readonly targets?: readonly TargetView[] | undefined;
}

/** One target's unfinished changes (BR-2723): `line` undefined for main; `onLine` for a change landed on the line, not on main yet. */
export interface TargetView {
  readonly line: string | undefined;
  readonly head: string;
  readonly changes: readonly { readonly id: string; readonly onLine: boolean }[];
}

/** How many change ids a target's line names before "…" (BR-2723). */
const TARGET_SHOWN = 10;

/** The unfinished changes by target when lines are declared (BR-2723, D-207): main, then every declared line even when it has none. */
export function targetViews(ws: Workspace, states: readonly ChangeState[]): TargetView[] | undefined {
  const declared = ws.config.lines.map((l) => l.name);
  if (declared.length === 0) return undefined;
  return byTarget(states.filter((s) => s.change !== undefined && unfinished(s)), targetLine, declared, true).map((g) => ({
    line: g.line,
    head: targetHead(g.line, ws.mainline ?? ws.config.main, declared),
    changes: g.items.map((s) => ({ id: s.id, onLine: s.onLine !== undefined })),
  }));
}

/** The agenda's "by target" block (BR-2723): one line per target, its unfinished changes, those landed on the line marked. */
export function targetLines(views: readonly TargetView[] | undefined): string[] {
  if (!views) return [];
  return ["by target:", ...views.map((v) => {
    const ids = v.changes.slice(0, TARGET_SHOWN).map((c) => (c.onLine ? `${c.id} (on the line, not on main yet)` : c.id));
    const more = v.changes.length > TARGET_SHOWN ? `, … ${v.changes.length - TARGET_SHOWN} more (canon change list)` : "";
    return `  ${v.head} ${v.changes.length === 0 ? "nothing unfinished" : `${v.changes.length} unfinished: ${ids.join(", ")}${more}`}`;
  })];
}

export interface AgendaOptions {
  readonly now?: number;
  readonly read?: Readings;
  /** watch's hysteresis: the machine was said busy last (BR-2528). */
  readonly wasBusy?: boolean;
  /** The machine-wide queue of full test runs; tests pass a directory of their own. */
  readonly slots?: Slots;
  /** The machine-wide queue of heavy steps waiting for the load; tests pass a directory of their own (BR-2630). */
  readonly load?: Loads;
  /** The machine-wide critical-path lane; tests pass a directory of their own (BR-2643). */
  readonly lane?: Slots;
}

/** The landing queue by lane (BR-2674) and the gate (BR-2676). */
export type LandingLanes = ReturnType<typeof laneView>;

/** The landing queue by lane when main has lanes (BR-2674); undefined without lanes or while main's config cannot be read. */
function landingLanes(ws: Workspace): LandingLanes | undefined {
  const config = laneConfigOf(configAt(ws, ws.config.main), ws.primary);
  if (!config.ok || !config.value) return undefined;
  return laneView(ws.db, config.value.lanes.map((l) => l.name));
}

/** The agenda's landing line (BR-2674): each lane's landing and how long it has been in its turn, how many wait, the gate. */
export function lanesLine(l: LandingLanes | undefined, now: number): string | undefined {
  if (!l || (l.gate === null && l.lanes.every((v) => v.running === null && v.waiting === 0))) return undefined;
  const lane = (v: LaneView) => `${v.lane}: ${v.running ? `${v.running.subject} ${age(now - Date.parse(v.running.since))}` : "none"}${v.waiting > 0 ? `, ${v.waiting} waiting` : ""}`;
  return `landing lanes: ${l.lanes.map(lane).join("; ")}${l.gate ? `; gate: ${l.gate.subject}` : ""}`;
}

/** How many delegatable changes are named (BR-2581) and how many items a summary group shows (BR-2529). */
export const DELEGATE_SHOWN = 5;
export const SUMMARY_SHOWN = 3;
/** The most keys a folded line names (BR-2527). */
export const FOLD_KEYS = 10;

// reason: within a tier, what holds more waiting changes goes first (BR-2635)
const byOrder = (a: DueItem, b: DueItem): number => a.tier - b.tier || (b.holds?.length ?? 0) - (a.holds?.length ?? 0) || (a.since === null ? 1 : 0) - (b.since === null ? 1 : 0) || (a.since !== null && b.since !== null ? Date.parse(a.since) - Date.parse(b.since) : 0);

/** The calling session's agenda (BR-2527). */
export function agenda(ws: Workspace, opts: AgendaOptions = {}): Result<Agenda> {
  const now = opts.now ?? Date.now();
  const runs = runningFullRuns(opts.slots, opts.load, { primary: ws.primary }, opts.lane);
  if (!runs.ok) return runs;
  const heavy = runs.value;
  const landing = landingLanes(ws);
  if (isWorker(ws.actor)) return ok({ delegate: null, judge: [], owner: [], yours: workerItems(ws), heavy, landing, startable: [], states: [] });
  const corpus = mainCorpus(ws);
  if (!corpus.ok) return corpus;
  const all = changeStates(ws, { corpus: corpus.value, now });
  if (!all.ok) return all;
  const states = all.value.states;
  let machine: ReturnType<Readings>;
  try {
    // reason: memory and free disk count as short by the project's policies.capacity (BR-2640, BR-2526)
    machine = (opts.read ?? (() => readings(process.env, ws.config.capacityPolicy, diskCheck(ws))))();
  } catch (e) {
    // reason: CANON_MACHINE written wrong is a usage error said loudly, never a silent unmeasured machine (BR-2526)
    if (e instanceof Error && /CANON_MACHINE/.test(e.message)) return err("invalid", e.message);
    throw e;
  }
  const closed = new Set(states.filter(isClosed).map((s) => s.id));
  // reason: a slot is held by a delegation in force on a change not closed and not stalled, as BR-2526 counts it
  const holding = states.filter((s) => s.delegation !== undefined && !isClosed(s) && s.stalled === undefined).map((s) => s.id);
  const held = holding.length;
  const lightIds = new Set(ws.db.db.query<{ subject: string }, []>("SELECT subject FROM delegations WHERE ended IS NULL AND light IS NOT NULL").all().map((r) => r.subject));
  const room = roomOf(ws, machine, held, heavy.running.length, opts.wasBusy, holding.filter((id) => lightIds.has(id)).sort((a, b) => Number(a.replace(/\D/g, "")) - Number(b.replace(/\D/g, ""))));
  const done = outcomes(ws);
  const keep = (key: string, since: string | null): boolean => {
    const o = done.get(key);
    return !o || !holds(o, since, (id) => closed.has(id) || !states.some((s) => s.id === id), now);
  };
  const ctx = contextOf(corpus.value, states, ws.db);
  const items = withHolds(ws, [...mainItems(ws, now, states, corpus.value), ...interruptItems(ws, states, room, ctx)], states).filter((it) => keep(it.key, it.since));
  // reason: the main agent chooses who does a change, so every change that can start is listed with both ways, not only the delegatable ones (BR-2607, D-156)
  // reason: a change of a planned release not yet in progress does not start yet, so it is neither listed nor counted for workers-low (C-802, BR-2505)
  const startable = states.filter((s): s is ChangeState & { change: NonNullable<ChangeState["change"]> } => canStart(s) && s.change !== undefined && keep(`ready:${s.id}`, null));
  // reason: kinds group the first group only when main declares kinds, so a project without them sees today's agenda (BR-2527, BR-2696)
  const kinds = startable.some((s) => s.change.changeKind !== undefined) ? readKinds(configAt(ws, ws.config.main)["kinds"]) : ok({});
  if (!kinds.ok) return err("invalid", `canon/config.yaml on ${ws.config.main}: ${kinds.error.message}`);
  const grouped = Object.keys(kinds.value).length > 0;
  const ready: ReadyItem[] = startable.map((s) => {
    const delegatable = s.state === "ready-delegatable";
    return { id: s.id, title: s.change.title, tier: s.priority?.tier ?? DEFAULT_TIER, delegatable, notDelegatable: s.notDelegatable, facts: changeFacts(ctx, s.id, s.change, delegatable), ...(grouped && s.change.changeKind !== undefined ? { kind: s.change.changeKind } : {}) };
  });
  const inbox = inboxView(ws.db);
  const dispatchable = room.room ? [...ready.map((r) => r.id), ...states.filter((s) => s.state === "handed-off" && s.handoff?.reason === "partial" && !s.waiting.length && s.notStarted === undefined).map((s) => s.id)] : [];
  return ok({
    alerts: projectAlerts(ws, now, states, dispatchable),
    delegate: { room, changes: ready.filter((r) => r.delegatable).map((r) => ({ id: r.id, title: r.title })), ready },
    judge: items.filter((it) => it.group === "judge").sort(byOrder),
    owner: items.filter((it) => it.group === "owner").sort(byOrder),
    yours: [],
    // reason: an empty inbox adds nothing to any output (C-819); a worker never gets here, so it never sees the inbox (D-178)
    ...(inbox.count > 0 ? { inbox } : {}),
    heavy,
    landing,
    startable: states.filter(canStart).map((s) => s.id),
    states,
    targets: targetViews(ws, states),
  });
}

/** The flat list of items to handle (BR-2527): judge and owner for a main session, a worker's own. */
export const dueList = (a: Agenda): DueItem[] => [...a.judge, ...a.owner, ...a.yours];

/** Whether nothing would be printed (BR-2527, BR-2529). */
export const isEmpty = (a: Agenda): boolean => !a.alerts?.length && (a.delegate === null || a.delegate.ready.length === 0) && dueList(a).length === 0 && a.heavy.running.length === 0 && a.heavy.waiting === 0 && a.heavy.loadWaiting.length === 0 && (a.heavy.lane?.running.length ?? 0) === 0 && (a.heavy.lane?.waiting ?? 0) === 0 && lanesLine(a.landing, Date.now()) === undefined && !a.inbox;

/** One group's items with the same kind folded together where there are two or more, in the order of each kind's first item (BR-2527). */
export function folded(items: readonly DueItem[]): DueItem[][] {
  const out: DueItem[][] = [];
  const at = new Map<string, DueItem[]>();
  for (const it of items) {
    // reason: an item that holds waiting changes is its own line, so what it holds is never folded away (BR-2635)
    const fold = it.holds && it.holds.length > 0 ? it.key : it.kind;
    const g = at.get(fold);
    if (g) g.push(it);
    else { const fresh = [it]; at.set(fold, fresh); out.push(fresh); }
  }
  return out;
}

/** A folded line: `<kind> ×<n> oldest <age>: <keys> → <next>` (BR-2527). */
function foldLine(g: readonly DueItem[], now: number): string {
  const oldest = g.find((it) => it.since !== null)?.since ?? null;
  const keys = g.slice(0, FOLD_KEYS).map((it) => it.key).join(", ");
  const more = g.length > FOLD_KEYS ? `, … +${g.length - FOLD_KEYS}` : "";
  return `${g[0]!.kind} ×${g.length} oldest ${ageOf(oldest, now)}: ${keys}${more} → ${g[0]!.foldNext}`;
}

/** One folded group as `canon work due` prints it (BR-2527); the dispatch check names items the same way (BR-2655). */
export const entryLine = (g: readonly DueItem[], now: number): string => (g.length === 1 ? renderDue(g[0]!, now) : foldLine(g, now));

/** `heavy: C-637 full test run 12m; 2 waiting; 1 waiting for the load (C-9 test 4m)` (BR-2582), or undefined when nothing runs or waits. */
export function heavyLine(h: HeavyRuns, now: number): string | undefined {
  const laneBusy = h.lane !== undefined && (h.lane.running.length > 0 || h.lane.waiting > 0);
  if (h.running.length === 0 && h.waiting === 0 && h.loadWaiting.length === 0 && !laneBusy) return undefined;
  // reason: the critical-path lane runs past the load, so it is said apart from what waits for it (BR-2643)
  const lane = laneBusy && h.lane ? `; critical lane: ${h.lane.running.map((r) => `${r.subject} ${age(now - Date.parse(r.since))}`).join(", ") || "none running"}${h.lane.waiting > 0 ? `, ${h.lane.waiting} waiting` : ""}` : "";
  // reason: a run whose project writes full_test_slots: auto did not wait for a numbered slot, so the line says so (BR-2579)
  const running = h.running.map((r) => `${r.subject ?? "main"} full test run${r.auto ? " (auto)" : ""} ${age(now - Date.parse(r.since))}`).join(", ");
  const shown = h.loadWaiting.slice(0, DELEGATE_SHOWN).map((w) => `${w.subject} ${w.kind} ${age(now - Date.parse(w.since))}`).join(", ");
  const more = h.loadWaiting.length > DELEGATE_SHOWN ? `, … +${h.loadWaiting.length - DELEGATE_SHOWN}` : "";
  const load = h.loadWaiting.length > 0 ? `; ${h.loadWaiting.length} waiting for the load (${shown}${more})` : "";
  return `heavy: ${running || "none running"}${h.waiting > 0 ? `; ${h.waiting} waiting` : ""}${load}${lane}`;
}

/** With only the load in the way a light delegation may still be made, up to the slots that fit (BR-2581, BR-2632). */
const lightFits = (d: NonNullable<Agenda["delegate"]>): boolean => d.room.loadOnly && d.room.fitsIgnoringLoad > 0;

/** The busy head's reasons, and when only the load is in the way, the slots and the light delegation that still fits (BR-2581). */
function busyHead(d: NonNullable<Agenda["delegate"]>): string {
  const light = lightFits(d) ? `; ${d.room.held}/${d.room.max} slots${lightNote(d.room.light)}; light delegations still fit ${d.room.fitsIgnoringLoad}: canon work delegate <C-n> --to <name> --light "<why>"` : "";
  return `delegate: busy (${d.room.reasons.join("; ")})${light}`;
}

/** The delegate group's head (BR-2581). */
export function delegateHead(d: NonNullable<Agenda["delegate"]>): string {
  if (d.room.room) return `delegate: room for ${d.room.fits} more (${roomDetail(d.room)})`;
  return `${busyHead(d)}; delegatable once it falls: ${d.changes.slice(0, DELEGATE_SHOWN).map((c) => c.id).join(", ") || "none"}`;
}

/** The first group's head in `canon work due` (BR-2607): the machine's room, and that the choice is the main agent's. */
export function startHead(d: NonNullable<Agenda["delegate"]>): string {
  return `${d.room.room ? `delegate: room for ${d.room.fits} more (${roomDetail(d.room)})` : busyHead(d)}; start or delegate: your call (D-156)`;
}

/** One change that can start (BR-2607): `ready:C-5 P2 - <title> → canon work start C-5 | canon work delegate C-5 --to <name>`. */
export function readyLine(r: ReadyItem): string {
  const ways = r.delegatable ? `canon work start ${r.id} | canon work delegate ${r.id} --to <name>` : `canon work start ${r.id} (not delegatable: ${r.notDelegatable.join("; ")})`;
  return `ready:${r.id} ${r.tier} - ${r.title} → ${ways}`;
}

/** The whole agenda as `canon work due` prints it (BR-2527, BR-2607, BR-2582). */
export function agendaLines(a: Agenda, now: number = Date.now()): string[] {
  const out = (a.alerts ?? []).map(alertLine);
  const d = a.delegate;
  if (d && d.ready.length > 0) {
    out.push(startHead(d));
    // reason: the same changes BR-2604's order shows, grouped by kind; those without kind last and unnamed, so with no kind it is today's list (BR-2527)
    for (const g of byKind(d.ready.slice(0, DELEGATE_SHOWN), (r) => r.kind)) {
      const pad = g.kind === undefined ? "" : "  ";
      if (g.kind !== undefined) out.push(`  kind ${g.kind}:`);
      for (const r of g.items) out.push(`  ${pad}${readyLine(r)}`, ...r.facts.map((f) => `    ${pad}${f}`));
    }
    if (d.ready.length > DELEGATE_SHOWN) out.push(`  … ${d.ready.length - DELEGATE_SHOWN} more ready (canon change list)`);
  }
  for (const [name, items] of [["judge", a.judge], ["owner", a.owner], ["yours", a.yours]] as const) {
    if (items.length === 0) continue;
    out.push(`${name}: ${items.length}`, ...folded(items).map((g) => `  ${entryLine(g, now)}`));
  }
  // reason: with lines, what is left is read per target, so a line's unfinished work is not missed (BR-2723, D-207)
  out.push(...targetLines(a.targets));
  if (a.inbox) out.push(...inboxLines(a.inbox, now));
  const heavy = heavyLine(a.heavy, now);
  if (heavy) out.push(heavy);
  const lanes = lanesLine(a.landing, now);
  if (lanes) out.push(lanes);
  return out;
}

/**
 * The owner inbox as `canon work due` and the main session's `canon brief` print it (BR-2527, BR-2024): a head with the
 * count and the next step, then the oldest messages, `#<n> <open for> agent:<session> <text>`; nothing when it is empty.
 */
export function inboxLines(v: InboxView, now: number = Date.now()): string[] {
  if (v.count === 0) return [];
  const more = v.count > v.oldest.length ? [`  … ${v.count - v.oldest.length} more: canon owner list`] : [];
  return [
    `inbox: ${v.count} unresolved owner message(s) → ${RESOLVE_HINT}`,
    ...v.oldest.map((m) => `  #${m.id} ${ageOf(m.at, now)} ${sessionActor("claude", m.session)} ${messageHead(m.text)}`),
    ...more,
  ];
}

/** The summary's line of one group: `judge: 7: stalled ×2, finding A ×5, … +1` (BR-2529). */
function summaryGroup(name: string, items: readonly DueItem[]): string {
  const entries = folded(items).map((g) => (g.length === 1 ? g[0]!.key : `${g[0]!.kind} ×${g.length}`));
  const more = entries.length > SUMMARY_SHOWN ? `, … +${entries.length - SUMMARY_SHOWN}` : "";
  return `${name}: ${items.length}: ${entries.slice(0, SUMMARY_SHOWN).join(", ")}${more}`;
}

/** The agenda summary's group lines, without the head line or indent (BR-2529; the overview's `## 议程`, BR-2505). */
export function summaryLines(a: Agenda, now: number = Date.now()): string[] {
  const out = (a.alerts ?? []).map(alertLine);
  const d = a.delegate;
  if (d && d.changes.length > 0) out.push(d.room.room ? `${delegateHead(d)}: ${d.changes.slice(0, DELEGATE_SHOWN).map((c) => c.id).join(", ")}` : delegateHead(d));
  if (a.judge.length > 0) out.push(summaryGroup("judge", a.judge));
  if (a.owner.length > 0) out.push(summaryGroup("owner", a.owner));
  if (a.yours.length > 0) out.push(summaryGroup("yours", a.yours));
  const heavy = heavyLine(a.heavy, now);
  if (heavy) out.push(heavy);
  const lanes = lanesLine(a.landing, now);
  if (lanes) out.push(lanes);
  return out;
}

/** The agenda summary as brief, the landing and watch print it; empty for an empty agenda (BR-2529). */
export function summary(a: Agenda, now: number = Date.now()): string[] {
  const lines = summaryLines(a, now);
  return lines.length === 0 ? [] : ["Agenda (canon work due):", ...lines.map((l) => `  ${l}`)];
}

const itemJson = (it: DueItem) => ({ key: it.key, kind: it.kind, since: it.since, summary: it.summary, next: it.next, holds: it.holds ?? [] });

/** The `--json` form (BR-2527). */
export function agendaJson(a: Agenda): Record<string, unknown> {
  const d = a.delegate;
  return {
    alerts: a.alerts ?? [],
    delegate: d ? { room: d.room.room, fits: d.room.fits, reasons: d.room.reasons, load: d.room.load ?? null, limit: d.room.limit ?? null, cpus: d.room.cpus ?? null, held: d.room.held, max: d.room.max, full_runs: d.room.fullRuns, changes: d.changes.map((c) => c.id), light: d.room.light, light_fits: lightFits(d), ready: d.ready.map((r) => ({ id: r.id, tier: r.tier, delegatable: r.delegatable, not_delegatable: r.notDelegatable, facts: r.facts })) } : null,
    judge: a.judge.map(itemJson),
    owner: a.owner.map(itemJson),
    yours: a.yours.map(itemJson),
    ...(a.inbox ? { inbox: { count: a.inbox.count, oldest: a.inbox.oldest.map((m) => ({ id: m.id, at: m.at, session: m.session, text: m.text })) } } : {}),
    heavy: { running: a.heavy.running, waiting: a.heavy.waiting, load_waiting: a.heavy.loadWaiting },
    ...(a.landing ? { landing: { lanes: a.landing.lanes, gate: a.landing.gate } } : {}),
    ...(a.targets ? { targets: a.targets.map((t) => ({ line: t.line ?? null, changes: t.changes.map((c) => ({ id: c.id, on_line: c.onLine })) })) } : {}),
  };
}

/** The calling session's items to handle, flat (BR-2527): the agenda's judge and owner groups, or a worker's own. */
export function dueItems(ws: Workspace, now: number = Date.now(), read?: Readings, slots?: Slots): Result<DueItem[]> {
  const a = agenda(ws, { now, ...(read ? { read } : {}), ...(slots ? { slots } : {}) });
  return a.ok ? ok(dueList(a.value)) : a;
}
