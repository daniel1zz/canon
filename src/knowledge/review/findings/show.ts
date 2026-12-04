import { err, ok, type Result } from "../../../kernel/result.ts";
import type { CoordDb } from "../../../work/db.ts";
import { earlierClosing } from "./close.ts";
import { pathOn } from "./docs.ts";
import { findingNumber, mainAt } from "./tier.ts";

/**
 * `canon finding show <n>` (#346): one review finding by its number, open or closed, with everything needed to settle it:
 * its full text, the documents it is attached to and their files on main, and where it came from. The agenda names a
 * finding only as `finding:<n>` with a clipped summary, and `canon context` lists it only under a document already known.
 */
export interface ShownFinding {
  readonly id: number;
  readonly criterion: string;
  /** A, B or C; null until triaged (BR-2477). */
  readonly tier: string | null;
  readonly tierReason: string | null;
  readonly state: "open" | "closed";
  /** How it was closed; null while open. */
  readonly closed: { readonly how: string; readonly at: string; readonly event: number | null; readonly target: string | null; readonly reason: string | null } | null;
  readonly text: string;
  /** The document ids its text names. */
  readonly ids: readonly string[];
  /** The documents it is attached to (BR-2434), each with its file on main; null when main holds none. */
  readonly docs: readonly { readonly id: string; readonly path: string | null }[];
  /** The change whose review gave it, when there was one. */
  readonly change: string | null;
  /** The event that recorded the review it came from, and that event's kind. */
  readonly event: number;
  readonly eventKind: string | null;
  /** The commit that review saw. */
  readonly sha: string | null;
  readonly openedAt: string;
  /** The owner question it waits on, if any (BR-2461, BR-2480). */
  readonly question: number | null;
}

interface Row {
  id: number;
  criterion: string;
  tier: string | null;
  tier_reason: string | null;
  ids: string;
  docs: string;
  text: string;
  change: string | null;
  event: number;
  sha: string | null;
  opened_at: string;
  closed_at: string | null;
  closed_how: string | null;
  closed_event: number | null;
  question: number | null;
}

/** The finding numbered `raw` (`#` allowed): exit 2 for a number that is not one, 3 for one that does not exist (BR-2022). */
export function showFinding(db: CoordDb, input: { readonly cwd: string; readonly main: string; readonly id: string }): Result<ShownFinding> {
  const n = findingNumber(input.id);
  if (!n.ok) return n;
  const row = db.db
    .query<Row, [number]>("SELECT id, criterion, tier, tier_reason, ids, docs, text, change, event, sha, opened_at, closed_at, closed_how, closed_event, question FROM review_findings WHERE id = ?")
    .get(n.value);
  if (!row) return err("not_found", `review finding #${n.value} does not exist`);
  const at = mainAt(input.cwd, input.main);
  if (!at.ok) return at;
  const docs = (JSON.parse(row.docs) as string[]).map((d) => ({ id: d, path: pathOn(input.cwd, at.value, d) ?? null }));
  const kind = db.db.query<{ kind: string }, [number]>("SELECT kind FROM events WHERE id = ?").get(row.event)?.kind ?? null;
  let closed: ShownFinding["closed"] = null;
  if (row.closed_at !== null) {
    const c = earlierClosing(db, row);
    closed = { how: c.how, at: row.closed_at, event: c.event, target: c.target === "" ? null : c.target, reason: c.reason };
  }
  return ok({
    id: row.id,
    criterion: row.criterion,
    tier: row.tier,
    tierReason: row.tier_reason,
    state: closed ? "closed" : "open",
    closed,
    text: row.text,
    ids: JSON.parse(row.ids) as string[],
    docs,
    change: row.change,
    event: row.event,
    eventKind: kind,
    sha: row.sha,
    openedAt: row.opened_at,
    question: row.question,
  });
}

/** The lines `canon finding show` prints: the fields one per line, then the full text. */
export function renderShown(f: ShownFinding): string {
  const c = f.closed;
  const state = c
    ? `closed ${c.how}${c.target ? ` (${c.how === "fixed" ? c.target.slice(0, 9) : JSON.stringify(c.target)})` : ""} ${c.at}${c.event !== null ? `, event ${c.event}` : ""}${c.reason ? `: ${c.reason}` : ""}`
    : "open";
  const lines = [
    `review finding #${f.id}`,
    `criterion: ${f.criterion}`,
    `tier: ${f.tier ? `${f.tier}${f.tierReason ? ` (${f.tierReason})` : ""}` : "untriaged"}`,
    `state: ${state}`,
    ...(f.question !== null ? [`owner question: #${f.question}`] : []),
    `names: ${f.ids.length > 0 ? f.ids.join(", ") : "-"}`,
    "attached to:",
    ...f.docs.map((d) => `  ${d.id}${d.path === null ? " (not on main)" : d.path !== d.id ? ` ${d.path}` : ""}`),
    `from: ${f.change ?? "no change"}, event ${f.event}${f.eventKind ? ` (${f.eventKind})` : ""}${f.sha ? `, commit ${f.sha.slice(0, 9)}` : ""}, opened ${f.openedAt}`,
    "text:",
    f.text,
  ];
  return lines.join("\n");
}
