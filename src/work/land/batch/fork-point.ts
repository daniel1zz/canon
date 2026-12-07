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
