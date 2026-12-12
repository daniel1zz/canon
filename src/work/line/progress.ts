import { isClosed, type ChangeState } from "../../knowledge/changes/state.ts";
import type { Release } from "../../knowledge/documents/model.ts";
import { git } from "../../kernel/git.ts";
import type { Workspace } from "../workspace.ts";

/** The line a change's work goes to (BR-2723): the line it landed on and is not on main from, else the line its file names; undefined for main. */
export function targetLine(s: ChangeState): string | undefined {
  return s.onLine ?? s.change?.line;
}

/** Whether a change is still unfinished work of its target: not closed, or landed on a line and not on main yet (BR-2723, BR-2717). */
export function unfinished(s: ChangeState): boolean {
  return !isClosed(s) || s.onLine !== undefined;
}

/** One target's group (BR-2723): `line` undefined for main. */
export interface TargetGroup<T> {
  readonly line: string | undefined;
  readonly items: readonly T[];
}

/**
 * `items` by target (BR-2723): main first, then each declared line in declaration order, then lines no declaration
 * names, by name; with `keepEmpty` every declared line has a group even when nothing is in it.
 */
export function byTarget<T>(items: readonly T[], lineOf: (t: T) => string | undefined, declared: readonly string[], keepEmpty = false): TargetGroup<T>[] {
  const others = [...new Set(items.map(lineOf).filter((l): l is string => l !== undefined && !declared.includes(l)))].sort();
  const groups = [undefined, ...declared, ...others].map((line) => ({ line, items: items.filter((t) => lineOf(t) === line) }));
  return groups.filter((g) => g.items.length > 0 || (keepEmpty && g.line !== undefined && declared.includes(g.line)));
}

/** A target's heading (BR-2723): `main:` (the project's main branch) or `line <name>:`, with `(not declared)` for a line main does not declare. */
export function targetHead(line: string | undefined, main: string, declared: readonly string[]): string {
  if (line === undefined) return `${main}:`;
  return `line ${line}${declared.includes(line) ? "" : " (not declared in canon/config.yaml lines)"}:`;
}

/** One line a release lists (BR-2723): whether main declares it, its unfinished changes, and how far its branch is ahead of main. */
export interface ReleaseLine {
  readonly line: string;
  readonly declared: boolean;
  readonly unfinished: readonly { readonly id: string; readonly onLine: boolean }[];
  /** Commits on the line's branch not in main; null when the branch does not exist yet or the line is not declared. */
  readonly ahead: number | null;
}

/** The lines release `release` lists, each as `canon release status R-n` reports it (BR-2723, D-207). */
export function releaseLines(ws: Workspace, release: Release, states: readonly ChangeState[]): ReleaseLine[] {
  const main = ws.mainline ?? ws.config.main;
  return release.lines.map((name) => {
    const line = ws.config.lines.find((l) => l.name === name);
    const changes = states.filter((s) => s.change !== undefined && unfinished(s) && targetLine(s) === name).map((s) => ({ id: s.id, onLine: s.onLine !== undefined }));
    if (line === undefined) return { line: name, declared: false, unfinished: changes, ahead: null };
    const count = git(ws.primary, "rev-list", "--count", `${main}..refs/heads/${line.branch}`);
    return { line: name, declared: true, unfinished: changes, ahead: count.ok ? Number(count.value.trim()) : null };
  });
}

/** `releaseLines` as text: one line each (BR-2723). */
export function releaseLineText(r: ReleaseLine, main: string, branch: string | undefined): string {
  if (!r.declared) return `line ${r.line}: not declared under lines in canon/config.yaml; declare it on ${main} or take it out of the release (BR-2723)`;
  const work = r.unfinished.length === 0 ? "nothing unfinished" : `${r.unfinished.length} unfinished: ${r.unfinished.map((c) => (c.onLine ? `${c.id} (on the line)` : c.id)).join(", ")}`;
  const merged = r.ahead === null ? `${branch} does not exist yet` : r.ahead === 0 ? `everything on ${branch} is in ${main}` : `${branch} has ${r.ahead} commit(s) not in ${main} (canon line land ${r.line})`;
  return `line ${r.line}: ${work}; ${merged}`;
}
