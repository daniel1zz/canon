import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { land } from "../land/land.ts";
import { FAST, project, sh, startNew, ws } from "../testkit.ts";

const MAIN = join(import.meta.dir, "../../invocation/main.ts");

function canon(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["bun", MAIN, ...args], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CANON_ACTOR: "agent:test" } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

function lined(): string {
  const root = project();
  appendFileSync(join(root, "canon/config.yaml"), "lines:\n  - name: d\n    paths: [packs/d/]\n");
  mkdirSync(join(root, "packs/d"), { recursive: true });
  writeFileSync(join(root, "packs/d/a.txt"), "a\n");
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "line d");
  return root;
}

function commitFile(wt: string, path: string, text: string): void {
  mkdirSync(dirname(join(wt, path)), { recursive: true });
  writeFileSync(join(wt, path), text);
  sh(wt, "add", "-A");
  sh(wt, "commit", "-qm", `edit ${path}`);
}

/** Writes `depends_on: [dep]` into the change file of worktree `wt` and commits it. */
function dependOn(wt: string, change: string, dep: string): void {
  const dir = join(wt, "canon/changes");
  const file = join(dir, readdirSync(dir).find((f) => f === `${change}.md` || f.startsWith(`${change}-`))!);
  writeFileSync(file, readFileSync(file, "utf8").replace("status: open\n", `status: open\ndepends_on:\n  - ${dep}\n`));
  sh(wt, "add", "-A");
  sh(wt, "commit", "-qm", "depends");
}

type Listed = { id: string; state: string; flags: { deps_unmet: boolean }; waiting_for: { id: string; state: string; target?: string }[] };
const listed = (root: string, id: string) => (JSON.parse(canon(root, "change", "list", "--json").out) as Listed[]).find((c) => c.id === id)!;

describe("dependencies across lines (BR-2719, D-207)", () => {
  test("BR-2719: a change on line d that depends on a change landed on main waits until that change is in line/d", async () => {
    const root = lined();
    const onLine = startNew(root, "On d", "agent:a", { line: "d" });
    const onMain = startNew(root, "On main");
    commitFile(onMain.worktree, "app.txt", "main\n");
    expect((await land(ws(onMain.worktree), { ...FAST, finish: true }, () => {})).kind).toBe("landed");
    dependOn(onLine.worktree, onLine.change, onMain.change);
    expect(listed(root, onLine.change)).toMatchObject({ flags: { deps_unmet: true }, waiting_for: [{ id: onMain.change, state: "not-on-target", target: "line/d" }] });
    expect(canon(root, "change", "list").out).toContain(`${onMain.change} (not in line/d yet)`);
    // main reaches the line (what syncing will do, BR-2720)
    sh(root, "update-ref", "refs/heads/line/d", sh(root, "rev-parse", "main").trim());
    expect(listed(root, onLine.change).waiting_for).toEqual([]);
  });

  test("BR-2719: a change on main that depends on a change landed only on line d waits for main", async () => {
    const root = lined();
    const onLine = startNew(root, "On d", "agent:a", { line: "d" });
    commitFile(onLine.worktree, "packs/d/a.txt", "b\n");
    expect((await land(ws(onLine.worktree), { ...FAST, finish: true }, () => {})).kind).toBe("landed");
    sh(root, "worktree", "remove", "--force", onLine.worktree);
    sh(root, "branch", "-D", sh(root, "for-each-ref", "--format=%(refname:short)", `refs/heads/change/${onLine.change}*`).trim());
    const onMain = startNew(root, "On main");
    dependOn(onMain.worktree, onMain.change, onLine.change);
    expect(listed(root, onMain.change)).toMatchObject({ flags: { deps_unmet: true }, waiting_for: [{ id: onLine.change, state: "not-on-target", target: "main" }] });
  });
});
