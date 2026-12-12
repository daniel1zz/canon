import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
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

/** Lands a finished change on line d whose branch is then gone, so only line/d has its file. */
async function landedOnLine(root: string): Promise<string> {
  const s = startNew(root, "On d", "agent:a", { line: "d" });
  commitFile(s.worktree, "packs/d/a.txt", "b\n");
  const r = await land(ws(s.worktree), { ...FAST, finish: true }, () => {});
  if (r.kind !== "landed") throw new Error(JSON.stringify(r));
  sh(root, "worktree", "remove", "--force", s.worktree);
  sh(root, "branch", "-D", sh(root, "for-each-ref", "--format=%(refname:short)", `refs/heads/change/${s.change}*`).trim());
  return s.change;
}

describe("seeing lines from main (BR-2717, D-207)", () => {
  test("BR-2717 BR-2571: a change landed on line d, its change branch gone, is listed from main as on-line, landed on line d", async () => {
    const root = lined();
    const id = await landedOnLine(root);
    const json = JSON.parse(canon(root, "change", "list", "--json").out) as { id: string; state: string; on_line: string | null }[];
    expect(json.find((c) => c.id === id)).toMatchObject({ state: "on-line", on_line: "d" });
    expect(canon(root, "change", "list").out).toContain("landed on line d, not on main yet");
  });

  test("BR-2717: canon show prints a document only line d's branch has, marked with its line; an id nowhere is not found", async () => {
    const root = lined();
    const id = await landedOnLine(root);
    const r = canon(root, "show", id);
    expect(r.code).toBe(0);
    expect(r.out.split("\n")[0]).toMatch(new RegExp(`^canon/changes/${id}(-[a-z0-9-]+)?\\.md  \\(line d\\)$`));
    expect(canon(root, "show", "D-999").code).toBe(3);
  });

  test("BR-2717: canon human ask --change names a change only line d's branch has", async () => {
    const root = lined();
    const id = await landedOnLine(root);
    const r = canon(root, "human", "ask", "--change", id, "ok?");
    expect([r.code, r.err]).toEqual([0, expect.any(String)]);
  });

  test("BR-2717: a new id is above every id line d's branch uses, even when this checkout and the allocation counter know none of them", () => {
    const root = lined();
    sh(root, "checkout", "-q", "-b", "line/d");
    commitFile(root, "canon/decisions/D-50.md", "---\nid: D-50\ntitle: x\nstatus: accepted\n---\n");
    sh(root, "checkout", "-q", "main");
    const r = canon(root, "decision", "new", "--title", "next", "--amends", "none: t");
    expect(r.code).toBe(0);
    expect(readdirSync(join(root, "canon/decisions")).filter((f) => f.startsWith("D-"))).toEqual(["D-51-next.md"]);
  });
});
