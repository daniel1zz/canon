import { git } from "../../../kernel/git.ts";
import type { Finding } from "../../../knowledge/check/check.ts";
import { changeBranches } from "../../session/inflight.ts";
import type { Say, Workspace } from "../../workspace.ts";
import { renewClaim } from "../../claims/claims.ts";
import { sessionProcess } from "../../claims/liveness.ts";
import { waitPollMs } from "../queue/queue.ts";

/** A reference the pre-queue document check found dangling, and the other change whose branch has the document. */
interface Held {
  readonly id: string;
  readonly change: string;
}

export type HeldWait =
  /** Nothing to wait for: no finding, or one no other change's branch explains; the landing goes on and its check says what it found. */
  | { readonly kind: "none" }
  /** Waited until main had every held id: the caller checks the documents again. */
  | { readonly kind: "waited"; readonly changes: readonly string[] }
  | { readonly kind: "refused"; readonly message: string }
  | { readonly kind: "timeout"; readonly message: string };

const DANGLING = /^names (\S+), which does not exist$/;

/** The id a `ref-dangling` finding says is missing; undefined for any other finding. */
const danglingId = (f: Finding): string | undefined => (f.rule === "ref-dangling" ? DANGLING.exec(f.message)?.[1] : undefined);

/** The document file names an id has: `<id>.md` or `<id>-<slug>.md`, under canon/. */
const fileOf = (id: string) => new RegExp(`(^|/)${id.replace(/[-]/g, "\\-")}(-[^/]*)?\\.md$`);

/**
 * Which other change's branch has a document with `id` (BR-2714): the first change branch, other than `self`'s, whose tree has
 * a file of that id under canon/; undefined when none has.
 */
function holderOf(ws: Workspace, id: string, self: string | null, branches: ReadonlyMap<string, readonly { branch: string; commit: string }[]>): string | undefined {
  const file = fileOf(id);
  for (const [change, refs] of branches) {
    if (change === self) continue;
    for (const ref of refs) {
      const files = git(ws.primary, "ls-tree", "-r", "--name-only", ref.commit, "--", "canon");
      if (files.ok && files.value.split("\n").some((p) => file.test(p))) return change;
    }
  }
  return undefined;
}

/** Whether every finding is a reference to an id only another change's branch has (BR-2714): such a landing waits instead of being refused. */
export function allHeld(ws: Workspace, subject: string | null, findings: readonly Finding[]): boolean {
  if (subject === null || findings.length === 0) return false;
  const ids = findings.map(danglingId);
  if (ids.some((id) => id === undefined)) return false;
  const branches = changeBranches(ws);
  return branches.ok && ids.every((id) => holderOf(ws, id!, subject, branches.value) !== undefined);
}

/** Whether `other` is itself waiting for `self` to land, by its latest `land.wait-held` that no later landing event of it ends. */
function waitsFor(ws: Workspace, other: string, self: string): boolean {
  const row = ws.db.db
    .query<{ kind: string; detail: string }, [string]>("SELECT kind, detail FROM events WHERE subject = ? AND kind IN ('land.wait-held', 'land.ok', 'land.refuse', 'land.held-done') ORDER BY id DESC LIMIT 1")
    .get(other);
  if (row?.kind !== "land.wait-held") return false;
  return ((JSON.parse(row.detail) as { changes?: string[] }).changes ?? []).includes(self);
}

/**
 * BR-2714 (#399, D-206): when every finding of the pre-queue document check is a reference to an id that is on no main but
 * on another change's branch, the landing waits outside the queue, without a place in it, until main has those ids, then the
 * caller checks again. Two changes waiting for each other are refused at once; a held id whose branch is gone and that main
 * still lacks, or a wait past `timeoutMs`, ends the wait.
 */
export async function waitForHeldIds(
  ws: Workspace,
  say: Say,
  subject: string | null,
  findings: readonly Finding[],
  timeoutMs: number,
  recheck: () => { ok: true; findings: readonly Finding[] } | { ok: false; message: string },
): Promise<HeldWait> {
  if (subject === null || findings.length === 0) return { kind: "none" };
  const ids = findings.map(danglingId);
  if (ids.some((id) => id === undefined)) return { kind: "none" };
  const branches = changeBranches(ws);
  if (!branches.ok) return { kind: "none" };
  const held: Held[] = [];
  for (const id of new Set(ids as string[])) {
    const change = holderOf(ws, id, subject, branches.value);
    if (change === undefined) return { kind: "none" };
    held.push({ id, change });
  }
  const changes = [...new Set(held.map((h) => h.change))].sort();
  const named = held.map((h) => `${h.id} (${h.change})`).join(", ");
  ws.db.event(ws.actor, "land.wait-held", subject, { ids: held.map((h) => h.id), changes });
  const mutual = changes.filter((c) => waitsFor(ws, c, subject));
  if (mutual.length > 0) {
    ws.db.event(ws.actor, "land.held-done", subject, { outcome: "mutual", changes: mutual });
    return { kind: "refused", message: `${subject} cites ${named}, and ${mutual.join(", ")} is waiting for ${subject} to land in turn: neither can land first. Move the documents both cite into one of the two changes, or land them together (canon work batch) (BR-2714)` };
  }
  say(`waiting for ${changes.join(", ")} to land: this change cites ${named}, which only ${changes.length === 1 ? "that change has" : "those changes have"} so far; no queue place is taken meanwhile, and the landing goes on once main has them (BR-2714)`);
  const deadline = Date.now() + timeoutMs;
  const poll = waitPollMs(ws.config.landerStaleMs);
  for (;;) {
    await Bun.sleep(poll);
    // reason: a wait for another landing can outlast the claim's lease; the session is still landing this change (BR-2108)
    renewClaim(ws.db, ws.root, ws.actor, ws.config.claimLeaseMs, sessionProcess());
    const now = recheck();
    if (!now.ok) return { kind: "none" };
    const left = now.findings.map(danglingId);
    const still = held.filter((h) => left.includes(h.id));
    if (still.length === 0) {
      ws.db.event(ws.actor, "land.held-done", subject, { outcome: "landed", changes });
      say(`${changes.join(", ")} landed: main has ${held.map((h) => h.id).join(", ")}; the landing goes on (BR-2714)`);
      return { kind: "waited", changes };
    }
    const fresh = changeBranches(ws);
    const gone = fresh.ok ? still.filter((h) => holderOf(ws, h.id, subject, fresh.value) === undefined) : [];
    if (gone.length > 0) {
      ws.db.event(ws.actor, "land.held-done", subject, { outcome: "gone", ids: gone.map((h) => h.id) });
      return { kind: "none" };
    }
    if (Date.now() >= deadline) {
      ws.db.event(ws.actor, "land.held-done", subject, { outcome: "timeout", changes });
      return { kind: "timeout", message: `${changes.join(", ")} did not land within the landing's wait: ${subject} still cites ${still.map((h) => `${h.id} (${h.change})`).join(", ")}, which main does not have; land again once it has (BR-2714)` };
    }
  }
}
