import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { project, sh } from "../testkit.ts";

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
  sh(root, "branch", "line/d");
  return root;
}

function commitOn(root: string, branch: string, path: string, text: string): void {
  sh(root, "checkout", "-q", branch);
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", `${branch}: ${path}`);
  sh(root, "checkout", "-q", "main");
}

/** The owner approves landing line d, relayed by the session (BR-2616, BR-2721). */
function approve(root: string): void {
  const asked = canon(root, "human", "ask", "approve line-d: land line d into main?");
  const n = asked.out.match(/question #(\d+)/)![1]!;
  expect(canon(root, "human", "answer", n, "批准", "--relayed", "批准").code).toBe(0);
}

const tip = (root: string, ref: string) => sh(root, "rev-parse", ref).trim();

describe("landing a whole line into main (BR-2721, D-207)", () => {
  test("BR-2721: without the owner's approval canon line land refuses and says what to ask; main does not move", () => {
    const root = lined();
    commitOn(root, "line/d", "packs/d/b.txt", "b\n");
    const main = tip(root, "main");
    const r = canon(root, "line", "land", "d");
    expect([r.code, r.err]).toEqual([1, expect.stringContaining('canon human ask "approve line-d: land line d into main?"')]);
    expect(tip(root, "main")).toBe(main);
  });

  test("BR-2721: approved, it syncs main in and fast-forwards main to the line's tip; the approval counts once", () => {
    const root = lined();
    commitOn(root, "line/d", "packs/d/b.txt", "b\n");
    commitOn(root, "main", "app.txt", "main\n");
    const main = tip(root, "main");
    approve(root);
    const r = canon(root, "line", "land", "d");
    expect([r.code, r.out]).toEqual([0, expect.stringContaining("line d landed")]);
    expect(tip(root, "main")).toBe(tip(root, "line/d"));
    expect(sh(root, "merge-base", "--is-ancestor", main, "main")).toBe("");
    expect(sh(root, "show", "main:packs/d/b.txt").trim()).toBe("b");
    commitOn(root, "line/d", "packs/d/c.txt", "c\n");
    const again = canon(root, "line", "land", "d");
    expect([again.code, again.err]).toEqual([1, expect.stringContaining("was used by the last landing")]);
  });

  test("BR-2721: a line whose commits change a path outside its paths is refused listing it; main does not move", () => {
    const root = lined();
    commitOn(root, "line/d", "src/core.ts", "x\n");
    const main = tip(root, "main");
    approve(root);
    const r = canon(root, "line", "land", "d");
    expect([r.code, r.err.split("\n").filter((l) => l.startsWith("  "))]).toEqual([1, ["  src/core.ts"]]);
    expect(tip(root, "main")).toBe(main);
  });

  test("BR-2721: a line with nothing main lacks leaves main where it is", () => {
    const root = lined();
    approve(root);
    const r = canon(root, "line", "land", "d");
    expect([r.code, r.out]).toEqual([0, expect.stringContaining("has nothing main lacks")]);
  });
});
