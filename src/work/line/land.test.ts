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

/** A project on main declaring line `d` that owns packs/d/, with `extra` appended to canon/config.yaml. */
function lined(extra = ""): string {
  const root = project();
  appendFileSync(join(root, "canon/config.yaml"), `lines:\n  - name: d\n    paths: [packs/d/]\n${extra}`);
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

const tip = (root: string, ref: string) => sh(root, "rev-parse", ref).trim();

describe("changes on a line (BR-2716, D-207)", () => {
  test("BR-2716: a change started with line d writes line: d and its worktree starts from line/d, made from main when missing", () => {
    const root = lined();
    const s = startNew(root, "On d", "agent:a", { line: "d" });
    expect(tip(root, "line/d")).toBe(tip(root, "main"));
    expect(sh(s.worktree, "merge-base", "HEAD", "line/d").trim()).toBe(tip(root, "line/d"));
    const file = readdirSync(join(s.worktree, "canon/changes")).find((f) => f === `${s.change}.md` || f.startsWith(`${s.change}-`))!;
    const doc = readFileSync(join(s.worktree, "canon/changes", file), "utf8");
    expect(doc).toContain("line: d\n");
    expect(ws(s.worktree).config.main).toBe("line/d");
    expect(ws(root).config.main).toBe("main");
  });

  test("BR-2716: landing a change on line d moves line/d and leaves main where it was", async () => {
    const root = lined();
    const s = startNew(root, "On d", "agent:a", { line: "d" });
    commitFile(s.worktree, "packs/d/a.txt", "b\n");
    const before = tip(root, "main");
    const r = await land(ws(s.worktree), FAST, () => {});
    expect(r.kind).toBe("landed");
    expect(tip(root, "main")).toBe(before);
    expect(sh(root, "show", "line/d:packs/d/a.txt").trim()).toBe("b");
  });

  test("BR-2716: a change on line d that changes a path outside packs/d/ is refused listing the path; neither branch moves", async () => {
    const root = lined();
    const s = startNew(root, "On d", "agent:a", { line: "d" });
    commitFile(s.worktree, "packs/d/a.txt", "b\n");
    commitFile(s.worktree, "src/core.ts", "x\n");
    const [main, line] = [tip(root, "main"), tip(root, "line/d")];
    const r = await land(ws(s.worktree), FAST, () => {});
    expect(r.kind === "refused" && [r.reason, r.message.split("\n").filter((l) => l.startsWith("  "))]).toEqual(["kind", ["  src/core.ts"]]);
    expect([tip(root, "main"), tip(root, "line/d")]).toEqual([main, line]);
  });

  test("BR-2716: a change on main may change a line's paths and lands on main", async () => {
    const root = lined();
    const s = startNew(root, "On main");
    commitFile(s.worktree, "packs/d/a.txt", "m\n");
    const r = await land(ws(s.worktree), FAST, () => {});
    expect(r.kind).toBe("landed");
    expect(sh(root, "show", "main:packs/d/a.txt").trim()).toBe("m");
  });

  test("BR-2716: before_land sees CANON_TARGET, the branch the landing moves", async () => {
    const root = lined("hooks:\n  before_land: 'echo \"$CANON_TARGET\" >> \"$CANON_WORKTREE/../target-seen\"'\n");
    const s = startNew(root, "On d", "agent:a", { line: "d" });
    commitFile(s.worktree, "packs/d/a.txt", "b\n");
    const r = await land(ws(s.worktree), FAST, () => {});
    expect(r.kind).toBe("landed");
    expect(readFileSync(join(s.worktree, "../target-seen"), "utf8").trim().split("\n").every((l) => l === "line/d")).toBe(true);
  });

  test("BR-2716: --line names a line main declares and goes with --title: an unknown line exits 3, with a change id exits 2", () => {
    const root = lined();
    const unknown = canon(root, "work", "start", "--title", "x", "--line", "e", "--owner-gate", "none: t", "--advances", "none: t");
    expect([unknown.code, unknown.err.includes("declared: d")]).toEqual([3, true]);
    const withId = canon(root, "work", "start", "C-1", "--line", "d");
    expect(withId.code).toBe(2);
  });
});
