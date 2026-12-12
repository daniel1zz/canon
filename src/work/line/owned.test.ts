import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { land } from "../land/land.ts";
import { FAST, project, sh, startNew, ws } from "../testkit.ts";
import { readLines } from "./config.ts";
import { ownedDocsRefusal } from "./target.ts";

const MAIN = join(import.meta.dir, "../../invocation/main.ts");

function canon(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["bun", MAIN, ...args], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CANON_ACTOR: "agent:test" } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

const README = (code: string) => `---\ncode: [${code}]\n---\n# x\n\n## 术语\n\n- **甲**：乙\n\n## 业务\n\n- **x**：y\n`;
const rule = (id: string) => `---\nid: ${id}\ntitle: A rule ${id}\nuntested: demo\nbusiness: x\n---\n## 规则\n\nIt holds.\n\n## 例子\n\n- a → b\n`;
const decision = (id: string, line?: string) => `---\nid: ${id}\ntitle: A decision ${id}\nstatus: accepted\n${line ? `line: ${line}\n` : ""}---\n## 背景\n\nx\n\n## 方案\n\n- [采用] 甲：好\n- [否决] 乙：不好\n\n## 决定\n\n甲。\n\n## 后果\n\n无。\n`;

/** A project on main declaring line `d` (packs/d/) owning rule domain `dd`; main's domain `billing`; decision D-50 of line d. */
function owned(): string {
  const root = project();
  appendFileSync(join(root, "canon/config.yaml"), "lines:\n  - name: d\n    paths: [packs/d/]\n    domains: [dd]\n");
  for (const [p, t] of [
    ["packs/d/a.txt", "a\n"],
    ["src/billing/.keep", ""],
    ["canon/rules/dd/README.md", README("packs/d")],
    ["canon/rules/billing/README.md", README("src/billing")],
    ["canon/decisions/D-50.md", decision("D-50", "d")],
  ] as const) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), t);
  }
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "line d owning dd");
  return root;
}

function commitFile(wt: string, path: string, text: string): void {
  mkdirSync(dirname(join(wt, path)), { recursive: true });
  writeFileSync(join(wt, path), text);
  sh(wt, "add", "-A");
  sh(wt, "commit", "-qm", `edit ${path}`);
}

const tip = (root: string, ref: string) => sh(root, "rev-parse", ref).trim();
const listed = (message: string) => message.split("\n").filter((l) => l.startsWith("  ")).map((l) => l.trim().split(" ")[0]).filter((p) => p!.startsWith("canon/"));

describe("documents a line owns (BR-2722, D-207)", () => {
  test("BR-2722: a change on line d adds a rule in its domain dd and lands on line/d", async () => {
    const root = owned();
    const s = startNew(root, "Rule on d", "agent:a", { line: "d" });
    commitFile(s.worktree, "canon/rules/dd/BR-901.md", rule("BR-901"));
    const r = await land(ws(s.worktree), FAST, () => {});
    expect(r.kind === "landed" || r).toBe(true);
    expect(sh(root, "show", "line/d:canon/rules/dd/BR-901.md")).toContain("id: BR-901");
  });

  test("BR-2722: a change on line d that changes a rule of main's domain billing is refused listing it; line/d does not move", async () => {
    const root = owned();
    const s = startNew(root, "Rule off d", "agent:a", { line: "d" });
    commitFile(s.worktree, "canon/rules/billing/BR-902.md", rule("BR-902"));
    const line = tip(root, "main");
    const r = await land(ws(s.worktree), FAST, () => {});
    expect(r.kind === "refused" && [r.reason, listed(r.message), r.message.includes("BR-2722")]).toEqual(["kind", ["canon/rules/billing/BR-902.md"], true]);
    expect(tip(root, "line/d")).toBe(line);
  });

  test("BR-2722: a change on line d that adds a decision without line: is refused; canon decision new on the line writes line: d", async () => {
    const root = owned();
    const s = startNew(root, "Decision on d", "agent:a", { line: "d" });
    commitFile(s.worktree, "canon/decisions/D-60.md", decision("D-60"));
    const r = await land(ws(s.worktree), FAST, () => {});
    expect(r.kind === "refused" && listed(r.message)).toEqual(["canon/decisions/D-60.md"]);
    const made = canon(s.worktree, "decision", "new", "--title", "Line choice", "--amends", "none: new");
    expect(made.code).toBe(0);
    const path = made.out.trim().split("\n").at(-1)!;
    expect(readFileSync(join(s.worktree, path), "utf8")).toContain("line: d\n");
    sh(s.worktree, "rm", "-q", "canon/decisions/D-60.md");
    sh(s.worktree, "add", "-A");
    sh(s.worktree, "commit", "-qm", "decision on d");
    const fork = sh(s.worktree, "merge-base", "line/d", "HEAD").trim();
    expect(ownedDocsRefusal(root, s.worktree, "main", s.change, "d", fork, "HEAD")).toBeUndefined();
  });

  test("BR-2722: a change on main that changes a rule domain or a decision line d owns is refused, telling it to change them on the line", async () => {
    const root = owned();
    const s = startNew(root, "Main touches d");
    commitFile(s.worktree, "canon/rules/dd/README.md", README("packs/d").replace("甲", "丙"));
    commitFile(s.worktree, "canon/decisions/D-50.md", decision("D-50", "d").replace("x\n", "y\n"));
    const before = tip(root, "main");
    const r = await land(ws(s.worktree), FAST, () => {});
    expect(r.kind === "refused" && [listed(r.message), r.message.includes("--line")]).toEqual([["canon/decisions/D-50.md", "canon/rules/dd/README.md"], true]);
    expect(tip(root, "main")).toBe(before);
    const other = startNew(root, "Main elsewhere");
    commitFile(other.worktree, "canon/rules/billing/BR-903.md", rule("BR-903"));
    const fork = sh(other.worktree, "merge-base", "main", "HEAD").trim();
    expect(ownedDocsRefusal(root, other.worktree, "main", other.change, undefined, fork, "HEAD")).toBeUndefined();
  });

  test("BR-2722: two lines owning the same or nested domains is a configuration error; canon line list shows each line's domains", () => {
    const ctx = { root: "/", raw: {} };
    const bad = readLines([{ name: "a", paths: ["a/"], domains: ["worlds"] }, { name: "b", paths: ["b/"], domains: ["worlds/doomsday"] }], ctx);
    expect(!bad.ok && bad.error.message).toContain("overlaps worlds (line a)");
    expect(readLines([{ name: "a", paths: ["a/"], domains: ["Worlds!"] }], ctx).ok).toBe(false);
    expect(readLines([{ name: "a", paths: ["a/"], domains: ["worlds/a"] }, { name: "b", paths: ["b/"], domains: ["worlds/b"] }], ctx).ok).toBe(true);
    const root = owned();
    expect(canon(root, "line", "list").out).toContain("  domains: dd\n");
  });
});
