import { git } from "../../kernel/git.ts";
import { selfProcess } from "../claims/liveness.ts";
import { canonDoc, matchesPatterns } from "../land/lanes-config.ts";
import { approvalOf } from "../land/owner-gate.ts";
import { enter, finishEntry, heartbeat } from "../land/queue/queue.ts";
import { pushMain } from "../remote/remote.ts";
import type { Say, Workspace } from "../workspace.ts";
import type { Line } from "./config.ts";
import { POLL_MS, syncLine, waitForTurn } from "./sync.ts";

/** The id the owner's approval of landing `line` is asked and recorded under (BR-2721): `approve line-<name>: …`. */
export const lineGateId = (line: Line): string => `line-${line.name}`;
/** The text the owner approves for landing `line` into `main` (BR-2721). */
export const lineGate = (line: Line, main: string): string => `land line ${line.name} into ${main}`;

/** What landing a whole line into main came to (BR-2721). */
export type LineLanding =
  | { readonly kind: "landed"; readonly from: string; readonly to: string }
  | { readonly kind: "nothing"; readonly to: string }
  | { readonly kind: "refused"; readonly message: string };

/**
 * The owner's approval of landing `line` that no earlier landing of it used up (BR-2721): the question id, or the message
 * saying what to ask. An approval is the latest answered `approve line-<name>: land line <name> into <main>?` (BR-2616's
 * reading), and counts once: a landing records it, and the next landing needs a newer one.
 */
function freshApproval(ws: Workspace, main: string, line: Line): { readonly question: number } | { readonly message: string } {
  const id = lineGateId(line);
  const gate = lineGate(line, main);
  const a = approvalOf(ws.db, id, gate);
  const ask = `ask the owner: canon human ask "approve ${id}: ${gate}?", then record the answer`;
  if (!a.approved || a.latest === undefined) return { message: `landing line ${line.name} into ${main} needs the owner's approval (BR-2721)${a.pending !== undefined ? `; question #${a.pending} waits for the answer` : `; ${ask}`}` };
  const used = ws.db.db.query<{ q: number | null }, [string]>("SELECT json_extract(detail, '$.question') AS q FROM events WHERE kind = 'line.land.ok' AND json_extract(detail, '$.line') = ? ORDER BY id DESC LIMIT 1").get(line.name)?.q;
  if (used === a.latest.id) return { message: `the owner's approval #${a.latest.id} was used by the last landing of line ${line.name}; a new landing needs a new approval (BR-2721); ${ask}` };
  return { question: a.latest.id };
}

/**
 * Lands the whole of `line` into `main` (BR-2721, D-207): with the owner's approval, in main's queue, syncs main into the
 * line (BR-2720: merge, check and floor), checks that everything the line has beyond main is on its paths or canon's
 * documents, and fast-forwards main to the line's tip by compare-and-swap, so main's new commit is the tree that was
 * tested. Never rebased and never reverted automatically: reverting a merge would delete the line's work at its next sync.
 */
export async function landLine(ws: Workspace, main: string, line: Line, say: Say): Promise<LineLanding> {
  const approval = freshApproval(ws, main, line);
  if ("message" in approval) return { kind: "refused", message: approval.message };
  const ref = `refs/heads/${line.branch}`;
  if (!git(ws.primary, "rev-parse", "--verify", "-q", `${ref}^{commit}`).ok) return { kind: "refused", message: `line ${line.name}'s branch ${line.branch} does not exist yet` };
  const entry = enter(ws.db, `${ws.primary}.worktrees/land-line-${line.name}`, null, ws.actor, selfProcess()).id;
  const turn = await waitForTurn(ws, entry, `${main}'s queue`);
  if (turn !== undefined) return { kind: "refused", message: turn };
  const keep = setInterval(() => heartbeat(ws.db, entry), POLL_MS * 5);
  const refuse = (message: string): LineLanding => {
    finishEntry(ws.db, entry, "failed", message.slice(0, 500));
    ws.db.event(ws.actor, "line.land.refuse", null, { line: line.name, message: message.slice(0, 2000) });
    return { kind: "refused", message };
  };
  try {
    const synced = await syncLine(ws, main, line, say, { why: `before landing line ${line.name} into ${main}` });
    if (synced.kind === "conflict") return refuse(`syncing ${main} into ${line.branch} first conflicts in ${synced.files.join(", ")}: resolve in ${synced.dir}, canon line sync ${line.name} --continue, then land again`);
    if (synced.kind === "failed") return refuse(`syncing ${main} into ${line.branch} first fails ${synced.stage} (log: ${synced.log}): fix in ${synced.dir}, canon line sync ${line.name} --continue, then land again`);
    if (synced.kind === "pending") return refuse(`a sync of line ${line.name} waits in ${synced.dir}: finish it with canon line sync ${line.name} --continue, then land again`);
    if (synced.kind === "error") return refuse(synced.message);
    const to = git(ws.primary, "rev-parse", ref);
    const from = git(ws.primary, "rev-parse", `refs/heads/${main}`);
    if (!to.ok || !from.ok) return refuse(`cannot read ${line.branch} or ${main}`);
    if (!git(ws.primary, "merge-base", "--is-ancestor", from.value, to.value).ok) return refuse(`${main} moved while line ${line.name} was synced; land again`);
    if (from.value === to.value) {
      finishEntry(ws.db, entry, "landed", to.value);
      return { kind: "nothing", to: to.value };
    }
    // reason: the line's own landings were each held to its paths (BR-2716); what the line brings into main is checked again as a whole
    const diff = git(ws.primary, "-c", "core.quotePath=false", "diff", "--name-only", "--no-renames", from.value, to.value);
    if (!diff.ok) return refuse(`cannot list what line ${line.name} changes: ${diff.error.message}`);
    const out = [...new Set(diff.value.split("\n").filter((p) => p !== "" && !canonDoc(p) && !matchesPatterns(p, line.paths)))].sort();
    if (out.length > 0) return refuse([`line ${line.name} changes ${out.length} path(s) outside its paths (${line.paths.join(", ")}) compared with ${main} (BR-2721); move that work to ${main} first:`, ...out.map((p) => `  ${p}`)].join("\n"));
    const moved = git(ws.primary, "update-ref", "-m", `canon: land line ${line.name}`, `refs/heads/${main}`, to.value, from.value);
    if (!moved.ok) return refuse(`${main} moved just before it would have moved to line ${line.name}; land again`);
    ws.db.event(ws.actor, "line.land.ok", null, { line: line.name, branch: line.branch, from: from.value, to: to.value, question: approval.question });
    finishEntry(ws.db, entry, "landed", to.value);
    pushMain(ws, say);
    return { kind: "landed", from: from.value, to: to.value };
  } finally {
    clearInterval(keep);
  }
}
