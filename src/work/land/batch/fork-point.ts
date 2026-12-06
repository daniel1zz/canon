import { git } from "../../../kernel/git.ts";
import type { Result } from "../../../kernel/result.ts";

/**
 * Where `head`'s own commits start when it is stacked on a chain: the nearest of `below` (heads of the changes
 * already on the chain, in chain order, as they were before rebasing) that is an ancestor of `head`, else its
 * fork with `main`. Rebasing `--onto <chain top> <this> <head>` then replays only `head`'s own commits (BR-2172).
 */
export function forkPoint(repo: string, main: string, head: string, below: readonly string[]): Result<string> {
  for (let i = below.length - 1; i >= 0; i--) {
    const b = below[i]!;
    if (b !== head && git(repo, "merge-base", "--is-ancestor", b, head).ok) return { ok: true, value: b };
  }
  return git(repo, "merge-base", main, head);
}
