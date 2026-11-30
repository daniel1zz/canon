import { releaseOwnClaim } from "../work/claims/claims.ts";
import { drop } from "../work/drop/drop.ts";
import { assetsStatus, ensureArchitecture, ensureLinksSince, installAssets, preflight, skillConflicts, WORKTREES_EXCLUDE } from "./update.ts";
import { selectedTargets, projectAssetPaths } from "./targets.ts";
import { guardStatus, foreignGuard, ensureGuard } from "./githook.ts";
import { ensureExcluded } from "../kernel/exclude.ts";
import { git } from "../kernel/git.ts";
import { ok, type Result } from "../kernel/result.ts";
import { openWorkspace, type Workspace, type Say } from "../work/workspace.ts";
import { startChore } from "../work/session/session.ts";
import { land } from "../work/land/land.ts";
import { ARCHITECTURE_FILE } from "../knowledge/check/architecture.ts";

export type UpdateOutcome =
  | { readonly kind: "current"; readonly version: string }
  | { readonly kind: "local"; readonly version: string; readonly guard: boolean; readonly exclude: boolean }
  | { readonly kind: "landed"; readonly version: string; readonly change: string; readonly sha: string }
  | { readonly kind: "refused" | "timeout"; readonly change: string; readonly message: string };

/**
 * `canon update` (BR-2086): the update is its own change, landed through the normal path (queue, floor,
 * canon check, review), so the project's main only ever gets it the way it gets any other work.
 */
export async function updateProject(ws: Workspace, source: string, force: boolean, timeoutMs: number, say: Say, requested?: string): Promise<Result<UpdateOutcome>> {
  // reason: an invalid --agent is a usage error even when the git hook belongs to the user (BR-2459, BR-2124).
  const targets = selectedTargets(ws.root, requested);
  if (!targets.ok) return targets;
  // After argument validation, someone else's git hook refuses before asset checks, a broken settings.json included.
  const g = guardStatus(ws.root, ws.config.main);
  if (!g.ok) return g;
  if (g.value.state === "foreign") return foreignGuard(g.value.path);
  const st = assetsStatus(ws.root, source, requested);
  if (!st.ok) return st;
  if (st.value.current) return ok({ kind: "current", version: st.value.version });
  if (st.value.localOnly) {
    // reason: the git hook and the exclude line live outside the tree, so there is nothing to land; they are written in place (BR-2086, BR-2123, BR-2305)
    if (st.value.guard) {
      const guard = ensureGuard(ws.root, ws.config.main);
      if (!guard.ok) return guard;
    }
    const exclude = st.value.exclude ? ensureExcluded(ws.root, WORKTREES_EXCLUDE) : ok(false);
    if (!exclude.ok) return exclude;
    return ok({ kind: "local", version: st.value.version, guard: st.value.guard, exclude: st.value.exclude });
  }
  // Every refusal an install can make is made here, before a change or worktree exists (BR-2086, BR-2083).
  const p = preflight(ws.root, source, force, undefined, requested);
  if (!p.ok) return p;
  const conflicts = skillConflicts(p.value.skills, "run `canon update --force`");
  if (!conflicts.ok) return conflicts;
  const started = startChore(ws, { title: `更新 canon 装进项目的文件到版本 ${st.value.version}` }, say);
  if (!started.ok) return started;
  const wt = started.value.worktree;
  const installed = installAssets(wt, source, force, undefined, requested);
  if (!installed.ok) return installed;
  const overview = ensureArchitecture(wt);
  // reason: main's commit when the change starts, read in its worktree, is the start of suspect references (BR-2452)
  const since = ensureLinksSince(wt);
  if (!since.ok) return since;

  const staged = git(wt, "add", "-A", "--", ...projectAssetPaths(wt), ...(overview ? [ARCHITECTURE_FILE] : []), ...(since.value ? ["canon/config.yaml"] : []));
  if (!staged.ok) return staged;
  const changes = git(wt, "diff", "--cached", "--name-only");
  if (!changes.ok) return changes;
  if (changes.value === "") {
    releaseOwnClaim(ws.db, started.value.change, wt, ws.actor);

    const released = drop(ws, started.value.change, say);
    if (!released.ok) return released;
    say("no project file changes to land");
    return ok({ kind: "current", version: st.value.version });
  }
  const committed = git(wt, "commit", "-q", "-m", `Update canon project files to ${st.value.version} (${started.value.change})\n\n${st.value.outdated.map((o) => `- ${o}`).join("\n")}`);
  if (!committed.ok) return committed;
  const lw = openWorkspace(wt);
  if (!lw.ok) return lw;
  const out = await land(lw.value, { finish: true, timeoutMs, removeWorktree: "now" }, say);
  if (out.kind === "landed") return ok({ kind: "landed", version: st.value.version, change: started.value.change, sha: out.sha });
  const findings = out.kind === "refused" && out.findings ? `\n${out.findings.map((x) => `  ${x.rule} ${x.path}: ${x.message}`).join("\n")}` : "";
  const message = out.kind === "timeout" ? `still ${out.ahead} landing(s) ahead; run \`canon chore land\` in ${wt}` : `${out.reason}: ${out.message}${findings}`;
  return ok({ kind: out.kind, change: started.value.change, message });
}
