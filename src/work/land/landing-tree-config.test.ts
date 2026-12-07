import { expect, setDefaultTimeout, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { land } from "./land.ts";
import { FAST, project, sh, startNew, ws } from "../testkit.ts";

// reason: each case lands for real: rebase, steps, hooks and the floor run as processes
setDefaultTimeout(60_000);

/** A project whose before_land runs old-hook.sh and whose floor is `true`; `config` writes canon/config.yaml. */
function fixture() {
  const root = project();
  const config = (hook: string, floor: string) =>
    writeFileSync(join(root, "canon/config.yaml"), [`floor: "${floor}"`, "review: none", "tests: []", "hooks:", `  before_land: "${hook}"`, ""].join("\n"));
  writeFileSync(join(root, "old-hook.sh"), "exit 0\n");
  config("sh old-hook.sh", "true");
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "old hook");
  return { root, config };
}

test("BR-2014 BR-2057 BR-2218: a landing runs the before_land hooks and the floor of the tree rebased onto main, not the ones its branch had", async () => {
  const { root, config } = fixture();
  const s = startNew(root, "Some work");
  writeFileSync(join(s.worktree, "work.txt"), "w\n");
  sh(s.worktree, "add", "work.txt");
  sh(s.worktree, "commit", "-qm", "work");
  // after the branch forked, main drops the hook and its script and changes the floor
  rmSync(join(root, "old-hook.sh"));
  config("true", "echo new floor ran");
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "main drops old-hook.sh and changes the floor");
  const said: string[] = [];
  const out = await land(ws(s.worktree), FAST, (l) => said.push(l));
  expect(out.kind).toBe("landed");
  // before the queue the hook runs on the branch as committed (BR-2652); after the rebase, main's hooks run
  const after = said.slice(said.findIndex((l) => l.startsWith("rebase onto main")));
  expect(after.filter((l) => l.startsWith("hook before_land:"))).toEqual(["hook before_land: true"]);
  expect(said).toContain("floor: echo new floor ran");
});
