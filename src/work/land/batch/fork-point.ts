import { git } from "../../../kernel/git.ts";
import type { Result } from "../../../kernel/result.ts";

/**
 * Where `head`'s own commits start when it is stacked on a chain: its merge-base with the nearest of `below` (heads of
 * the changes already on the chain, in chain order, as they were before rebasing) that shares commits past `main` with
 * it, else its fork with `main`. Rebasing `--onto <chain top> <this> <head>` then replays only `head`'s own commits (BR-2172).
 */
export function forkPoint(repo: string, main: string, head: string, below: readonly string[]): Result<string> {
  for (let i = below.length - 1; i >= 0; i--) {
    const b = below[i]!;
    if (b === head) continue;
    // reason: the change below may have moved on after `head` was stacked on it (its close commit, a fix), so its head
    // is no longer an ancestor; what they still share past main is its part, never `head`'s own (BR-2172)
    const mb = git(repo, "merge-base", b, head);
    if (mb.ok && !git(repo, "merge-base", "--is-ancestor", mb.value, main).ok) return mb;
  }
  return git(repo, "merge-base", main, head);
}

/**
 * Where the commits of the change checked out at `head` start when its branch is stacked on another change not yet on
 * `main`: the newest tip of another branch that is an ancestor of `head` and not of `main` (or, when that branch's tip is
 * canon's own close commit made after `head` was stacked on it, the commit below it), else the fork with `main` (BR-2242).
 */
export function ownStart(repo: string, main: string, head: string): Result<string> {
  const own = git(repo, "rev-parse", "--abbrev-ref", "HEAD");
  const skip = (name: string | undefined, sha: string | undefined) => !sha || sha === head || name === main || (own.ok && name === own.value);
  // reason: one listing each, not a git call per branch: a project can hold hundreds of branches (D-188's 46-member batches)
  const below = git(repo, "for-each-ref", "--format=%(objectname) %(refname:short)", "--merged", head, "--no-merged", main, "refs/heads");
  const closed = git(repo, "for-each-ref", "--format=%(objectname) %(refname:short) %(subject)", "--no-merged", head, "refs/heads");
  if (!below.ok) return below;
  if (!closed.ok) return closed;
  const candidates = below.value.split("\n").filter(Boolean).map((l) => l.split(" ")).filter(([sha, name]) => !skip(name, sha)).map(([sha]) => sha!);
  for (const line of closed.value.split("\n").filter(Boolean)) {
    const [sha, name, ...words] = line.split(" ");
    if (skip(name, sha) || !words.join(" ").startsWith("canon: close ")) continue;
    const at = git(repo, "rev-parse", `${sha}^`);
    if (at.ok && at.value !== head && git(repo, "merge-base", "--is-ancestor", at.value, head).ok && !git(repo, "merge-base", "--is-ancestor", at.value, main).ok) candidates.push(at.value);
  }
  // reason: of several branches below, the nearest one holds all the others' commits too
  const nearest = candidates.find((c) => candidates.every((o) => o === c || git(repo, "merge-base", "--is-ancestor", o, c).ok));
  return nearest !== undefined ? { ok: true, value: nearest } : git(repo, "merge-base", main, head);
}
