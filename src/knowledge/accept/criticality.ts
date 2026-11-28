import { git } from "../../kernel/git.ts";
import { err, ok, type Result } from "../../kernel/result.ts";
import type { Workspace } from "../../work/workspace.ts";
import { behaviourHash } from "../documents/behaviour.ts";
import { parseDocFile } from "../documents/docfile.ts";
import { idsIn } from "../documents/types.ts";
import { lastReport, reportFor } from "../../work/verify/ledger.ts";
import { caseNames } from "../../work/verify/report.ts";
import { acceptSettingsOn } from "./config-keys.ts";

/**
 * The criticality of one landing (BR-2543, D-141): computed from facts once main moved, recorded in its `land.ok`; a session
 * may raise it with `canon work land --critical`, never lower it. It decides only the acceptance after the landing (BR-2544).
 */
export type Level = "critical" | "normal";

export interface Criticality {
  readonly level: Level;
  readonly reasons: readonly string[];
}

/** The event a `--critical` landing records under its queue entry, read when its `land.ok` is written, batched or not. */
export const RAISED = "land.critical";

/** How far back a reverted landing makes the files it changed critical (BR-2543): 14 days, inclusive. */
export const REVERTED_DAYS = 14;

const lines = (text: string): string[] => text.split("\n").filter((l) => l !== "");
const DOC_FILE = /^([A-Z][A-Z0-9]*-\d+)\.md$/;
const shown = (xs: readonly string[], n = 5): string => xs.slice(0, n).join(", ") + (xs.length > n ? `, … +${xs.length - n}` : "");

interface DocAt {
  readonly meta: Record<string, unknown>;
  readonly body: string;
}

/** The rule and decision files with these ids at `ref`, parsed, by id. */
function docsAt(root: string, ref: string, ids: ReadonlySet<string>): Map<string, DocAt & { readonly path: string }> {
  const out = new Map<string, DocAt & { readonly path: string }>();
  const files = git(root, "-c", "core.quotePath=false", "ls-tree", "-r", "--name-only", ref, "--", "canon/rules", "canon/decisions");
  if (!files.ok) return out;
  for (const path of lines(files.value)) {
    const id = DOC_FILE.exec(path.split("/").pop() ?? "")?.[1];
    if (!id || !ids.has(id)) continue;
    const text = git(root, "show", `${ref}:${path}`);
    const parsed = text.ok ? parseDocFile(text.value, path) : undefined;
    if (parsed?.ok) out.set(id, { path, meta: parsed.value.meta, body: parsed.value.body });
  }
  return out;
}

/** Front matter without the `links` records, and the body: a move or a reference record alone leaves it equal (BR-2543, BR-2009). */
const content = (d: DocAt): string => JSON.stringify([Object.entries(d.meta).filter(([k]) => k !== "links").sort((a, b) => (a[0] < b[0] ? -1 : 1)), d.body.trimEnd()]);

/**
 * The rules in force (active) and accepted decisions at `head` whose content differs from `base` (new ones included; a move or
 * a `links` record alone is no difference), and the active rules among them whose behaviour hash changed (BR-2543, BR-2236).
 */
export function changedInForce(ws: Workspace, base: string, head: string, files: readonly string[]): { docs: string[]; hashChanged: string[] } {
  const ids = new Set(files.filter((f) => f.startsWith("canon/rules/") || f.startsWith("canon/decisions/")).flatMap((f) => DOC_FILE.exec(f.split("/").pop() ?? "")?.[1] ?? []));
  const docs: string[] = [];
  const hashChanged: string[] = [];
  if (ids.size === 0) return { docs, hashChanged };
  const before = docsAt(ws.primary, base, ids);
  const after = docsAt(ws.primary, head, ids);
  for (const id of [...ids].sort()) {
    const now = after.get(id);
    if (!now) continue;
    const rule = now.path.startsWith("canon/rules/");
    const inForce = rule ? (now.meta["status"] ?? "active") === "active" : now.meta["status"] === "accepted";
    if (!inForce) continue;
    const was = before.get(id);
    if (!was || content(was) !== content(now)) docs.push(id);
    if (rule && (!was || behaviourHash(was.body) !== behaviourHash(now.body))) hashChanged.push(id);
  }
  return { docs, hashChanged };
}

/** The rules a running test case names, by the test ledger, in the tree at `head` (BR-2543, BR-2005's reading). */
function namedByRunningTests(ws: Workspace, head: string): Set<string> {
  const out = new Set<string>();
  const globs = (ws.config.tests ?? []).map((g) => new Bun.Glob(g));
  if (globs.length === 0) return out;
  const tree = git(ws.primary, "-c", "core.quotePath=false", "ls-tree", "-r", head);
  if (!tree.ok) return out;
  for (const line of lines(tree.value)) {
    const [info, path] = line.split("\t") as [string, string];
    if (path.split("/").includes("node_modules") || !globs.some((g) => g.match(path))) continue;
    const blob = info.split(" ")[2]!;
    const row = reportFor(ws.db, path, blob) ?? lastReport(ws.db, path);
    for (const c of row?.cases ?? []) if (c.runs) for (const id of idsIn(ws.config.types, caseNames(c))) out.add(id);
  }
  return out;
}

/** The files the landings reverted in the last 14 days changed (BR-2543, BR-2535). */
function revertedFiles(ws: Workspace, now: number): Set<string> {
  const since = new Date(now - REVERTED_DAYS * 86_400_000).toISOString();
  const reverts = ws.db.db.query<{ detail: string }, [string]>("SELECT detail FROM events WHERE kind = 'land.revert' AND ts >= ?").all(since);
  const out = new Set<string>();
  if (reverts.length === 0) return out;
  const landed = ws.db.db.query<{ detail: string }, []>("SELECT detail FROM events WHERE kind = 'land.ok'").all().map((e) => JSON.parse(e.detail) as { sha?: unknown; base?: unknown });
  for (const r of reverts) {
    const landing = (JSON.parse(r.detail) as { landing?: unknown }).landing;
    if (typeof landing !== "string") continue;
    const found = landed.find((d) => d.sha === landing);
    const from = typeof found?.base === "string" ? found.base : `${landing}^`;
    const diff = git(ws.primary, "-c", "core.quotePath=false", "diff", "--name-only", "--no-renames", from, landing);
    if (diff.ok) for (const f of lines(diff.value)) out.add(f);
  }
  return out;
}

/**
 * BR-2543: the criticality of the landing of `head` onto `base`, with each reason that holds. `entry` is its queue entry, under
 * which a `--critical` reason was recorded. An error means a fact could not be read; the caller records no criticality then.
 */
export function criticalityOf(ws: Workspace, l: { base: string; head: string; entry: number; subject: string | null }, now: number = Date.now()): Result<Criticality> {
  const settings = acceptSettingsOn(ws.primary, l.base);
  if (!settings.ok) return settings;
  const diff = git(ws.primary, "-c", "core.quotePath=false", "diff", "--name-only", "--no-renames", l.base, l.head);
  if (!diff.ok) return err("io", `the files the landing changed could not be read: ${diff.error.message}`);
  const files = lines(diff.value);
  const reasons: string[] = [];

  const globs = settings.value.criticalPaths.map((g) => new Bun.Glob(g));
  const onPaths = files.filter((f) => globs.some((g) => g.match(f)));
  if (onPaths.length > 0) reasons.push(`critical_paths: ${shown(onPaths)}`);

  const { docs, hashChanged } = changedInForce(ws, l.base, l.head, files);
  if (docs.length > 0) reasons.push(`rules or decisions: ${shown(docs, 10)}`);

  const root = ws.config.codeRoot;
  if (root !== undefined) {
    const shared = ws.config.shared;
    const domains = new Set<string>();
    for (const f of files) {
      if (!f.startsWith(`${root}/`) || shared.some((s) => f === s || f.startsWith(`${s}/`))) continue;
      const parts = f.slice(root.length + 1).split("/");
      // reason: a file directly under code_root is in no domain's directory (BR-2543)
      if (parts.length > 1) domains.add(parts[0]!);
    }
    if (domains.size >= 2) reasons.push(`domains: ${[...domains].sort().join(", ")}`);
  }

  if (hashChanged.length > 0) {
    const named = namedByRunningTests(ws, l.head);
    const untested = hashChanged.filter((id) => !named.has(id));
    if (untested.length > 0) reasons.push(`untested: ${shown(untested, 10)}`);
  }

  const reverted = revertedFiles(ws, now);
  const again = files.filter((f) => reverted.has(f));
  if (again.length > 0) reasons.push(`reverted: ${shown(again)}`);

  const raised = ws.db.db.query<{ detail: string }, [number]>(`SELECT detail FROM events WHERE kind = '${RAISED}' AND json_extract(detail, '$.entry') = ? ORDER BY id DESC LIMIT 1`).get(l.entry);
  if (raised) reasons.push(`session: ${(JSON.parse(raised.detail) as { reason: string }).reason}`);

  return ok({ level: reasons.length > 0 ? "critical" : "normal", reasons });
}

/**
 * What `land.ok` records (BR-2543): `{ criticality: { level, reasons } }`, or, when a fact could not be read, nothing beyond
 * a line said: the landing stands, and no acceptance is queued for it.
 */
export function criticalityDetail(ws: Workspace, l: { base: string; head: string; entry: number; subject: string | null }, say: (line: string) => void): { criticality?: Criticality } {
  const c = criticalityOf(ws, l);
  if (!c.ok) {
    say(`criticality: not computed for this landing: ${c.error.message}; it gets no acceptance after landing (BR-2543)`);
    return {};
  }
  if (c.value.level === "critical") say(`criticality: critical (${c.value.reasons.join("; ")})`);
  return { criticality: c.value };
}
