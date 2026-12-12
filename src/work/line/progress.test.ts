import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { land } from "../land/land.ts";
import { FAST, project, sh, startNew, ws } from "../testkit.ts";

const MAIN = join(import.meta.dir, "../../invocation/main.ts");

function canon(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["bun", MAIN, ...args], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CANON_ACTOR: "agent:test" } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

function commitFile(wt: string, path: string, text: string): void {
  mkdirSync(dirname(join(wt, path)), { recursive: true });
  writeFileSync(join(wt, path), text);
  sh(wt, "add", "-A");
  sh(wt, "commit", "-qm", `edit ${path}`);
}

/** A project with line d (packs/d/): one change on main, two open on line d, one landed on line d and not on main yet. */
async function work(): Promise<{ root: string; main: string; open: string[]; onLine: string }> {
  const root = project();
  appendFileSync(join(root, "canon/config.yaml"), "lines:\n  - name: d\n    paths: [packs/d/]\n");
  commitFile(root, "packs/d/a.txt", "a\n");
  const landed = startNew(root, "Landed on d", "agent:a", { line: "d" });
  commitFile(landed.worktree, "packs/d/a.txt", "b\n");
  const r = await land(ws(landed.worktree), { ...FAST, finish: true }, () => {});
  if (r.kind !== "landed") throw new Error(JSON.stringify(r));
  // reason: land --finish removes the worktree and branch in the background; done here so only line/d has the change file
  sh(root, "worktree", "remove", "--force", landed.worktree);
  sh(root, "branch", "-D", sh(root, "for-each-ref", "--format=%(refname:short)", `refs/heads/change/${landed.change}*`).trim());
  const a = startNew(root, "Open on d one", "agent:b", { line: "d" });
  const b = startNew(root, "Open on d two", "agent:c", { line: "d" });
  const m = startNew(root, "On main", "agent:e");
  return { root, main: m.change, open: [a.change, b.change], onLine: landed.change };
}

/** The ids `text` lists under the heading `head`, up to the next heading at the same indent. */
function under(text: string, head: string): string[] {
  const rows = text.split("\n");
  const at = rows.indexOf(head);
  if (at < 0) return [];
  const out: string[] = [];
  for (const row of rows.slice(at + 1)) {
    if (!row.startsWith("  ")) break;
    const id = row.trim().match(/^C-\d+/)?.[0];
    if (id) out.push(id);
  }
  return out;
}

describe("progress by line (BR-2723, D-207)", () => {
  test("BR-2723: canon change list groups by target, main first; line d's group lists its open changes and the one landed on it, marked", async () => {
    const { root, main, open, onLine } = await work();
    const out = canon(root, "change", "list").out;
    expect(out.split("\n")[0]).toBe("main:");
    expect(under(out, "main:")).toEqual([main]);
    expect(under(out, "line d:").sort()).toEqual([...open, onLine].sort());
    expect(out.split("\n").find((l) => l.includes(onLine))).toContain("landed on line d, not on main yet");
    const json = JSON.parse(canon(root, "change", "list", "--json").out) as { id: string; line: string | null }[];
    expect(json.filter((c) => c.line === "d").map((c) => c.id).sort()).toEqual([...open, onLine].sort());
  });

  test("BR-2723: canon work due lists the unfinished changes by target, every declared line included", async () => {
    const { root, main, open, onLine } = await work();
    const out = canon(root, "work", "due").out;
    const rows = out.split("\n");
    const at = rows.indexOf("by target:");
    expect(at).toBeGreaterThanOrEqual(0);
    expect(rows[at + 1]).toBe(`  main: 1 unfinished: ${main}`);
    expect(rows[at + 2]).toStartWith("  line d: 3 unfinished: ");
    expect(rows[at + 2]).toContain(`${onLine} (on the line, not on main yet)`);
    for (const id of open) expect(rows[at + 2]).toContain(id);
    const json = JSON.parse(canon(root, "work", "due", "--json").out) as { targets: { line: string | null; changes: { id: string; on_line: boolean }[] }[] };
    expect(json.targets.map((t) => [t.line, t.changes.length])).toEqual([[null, 1], ["d", 3]]);
  });

  test("BR-2723: canon release status R-n reports each line the release lists: its unfinished work, how far it is ahead of main, an undeclared one said", async () => {
    const { root, open, onLine } = await work();
    commitFile(root, "canon/releases/R-1.md", "---\nid: R-1\ntitle: Worlds\nstatus: planned\nfeatures: []\nlines: [d, x]\n---\n## 目标\n\nx\n");
    const r = canon(root, "release", "status", "R-1");
    expect(r.code).toBe(0);
    const d = r.out.split("\n").find((l) => l.startsWith("line d: "))!;
    expect(d).toContain("3 unfinished");
    for (const id of [...open, onLine]) expect(d).toContain(id);
    expect(d).toMatch(/line\/d has [1-9]\d* commit\(s\) not in main \(canon line land d\)/);
    expect(r.out).toContain("line x: not declared under lines in canon/config.yaml");
    commitFile(root, "canon/releases/R-1.md", "---\nid: R-1\ntitle: Worlds\nstatus: planned\nfeatures: []\nlines: d\n---\n## 目标\n\nx\n");
    expect(canon(root, "check").out + canon(root, "check").err).toContain("`lines` is a list of the names of lines");
  });

  test("BR-2723: without lines, canon change list and canon work due print no target groups", () => {
    const root = project();
    const s = startNew(root, "Plain");
    const list = canon(root, "change", "list").out;
    expect(list.split("\n")[0]).toStartWith(s.change);
    expect(canon(root, "work", "due").out).not.toContain("by target:");
  });
});
