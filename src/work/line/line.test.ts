import { describe, expect, test } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { project, sh } from "../testkit.ts";

const MAIN = join(import.meta.dir, "../../invocation/main.ts");

function canon(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["bun", MAIN, ...args], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CANON_ACTOR: "agent:test" } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

/** A project whose canon/config.yaml gets `yaml` appended. */
function withLines(yaml: string): string {
  const root = project();
  appendFileSync(join(root, "canon/config.yaml"), yaml);
  return root;
}

describe("lines in canon/config.yaml (D-207)", () => {
  test("BR-2715: canon line list shows each line's name, branch, tip or (no branch yet), sync and paths, and --json the same with tip null", () => {
    const root = withLines("lines:\n  - name: doomsday\n    paths: [game/data/packs/doomsday/]\n  - name: wuxia\n    branch: world/wuxia\n    paths: [game/data/packs/wuxia/, '!game/data/packs/wuxia/docs/']\n    sync: manual\n");
    sh(root, "branch", "world/wuxia");
    const tip = sh(root, "rev-parse", "world/wuxia").trim();
    const r = canon(root, "line", "list");
    expect(r.code).toBe(0);
    expect(r.out.split("\n")).toEqual([
      "doomsday  line/doomsday  (no branch yet)  sync: daily",
      "  paths: game/data/packs/doomsday/",
      `wuxia  world/wuxia  ${tip.slice(0, 8)}  sync: manual`,
      "  paths: game/data/packs/wuxia/, !game/data/packs/wuxia/docs/",
      "",
    ]);
    const j = canon(root, "line", "list", "--json");
    expect(JSON.parse(j.out)).toEqual([
      { name: "doomsday", branch: "line/doomsday", paths: ["game/data/packs/doomsday/"], sync: "daily", domains: [], tip: null },
      { name: "wuxia", branch: "world/wuxia", paths: ["game/data/packs/wuxia/", "!game/data/packs/wuxia/docs/"], sync: "manual", domains: [], tip },
    ]);
  });

  test("BR-2715: with no lines, null or [], canon line list says there are none and exits 0", () => {
    for (const yaml of ["", "lines: null\n", "lines: []\n"]) {
      const r = canon(withLines(yaml), "line", "list");
      expect([yaml, r.code, r.out.startsWith("no lines:")]).toEqual([yaml, 0, true]);
    }
  });

  test("BR-2715: a wrong lines declaration fails every command with exit 2 naming the entry", () => {
    const cases: [string, string][] = [
      ["lines: {doomsday: {paths: [a/]}}\n", "must be a list"],
      ["lines:\n  - name: d\n    paths: [a/]\n  - name: d\n    paths: [b/]\n", "already named d"],
      ["lines:\n  - name: d\n    paths: [a/]\n    branch: x\n  - name: e\n    paths: [b/]\n    branch: x\n", "already line d's"],
      ["lines:\n  - name: Doomsday\n    paths: [a/]\n", "`name`"],
      ["lines:\n  - name: d\n", "`paths`"],
      ["lines:\n  - name: d\n    paths: []\n", "`paths`"],
      ["lines:\n  - name: d\n    paths: [/abs]\n", "/abs"],
      ["lines:\n  - name: d\n    paths: [a/]\n    lane: x\n", "unknown key `lane`"],
      ["lines:\n  - name: d\n    paths: [canon/rules/]\n", "under canon/"],
      ["lines:\n  - name: d\n    paths: [a/]\n    branch: main\n", "the main branch"],
      ["lines:\n  - name: d\n    paths: [a/]\n    branch: change/x\n", "change/ or chore/"],
      ["lines:\n  - name: d\n    paths: [a/]\n    branch: -x\n", "not a branch name"],
      ["lines:\n  - name: d\n    paths: [a/]\n    branch: a..b\n", "not a branch name"],
      ["lines:\n  - name: d\n    paths: [a/]\n    sync: weekly\n", "daily or manual"],
    ];
    for (const [yaml, says] of cases) {
      const r = canon(withLines(yaml), "line", "list");
      expect([yaml, r.code, r.err.includes(says)]).toEqual([yaml, 2, true]);
    }
    // an excluded path under canon/ is allowed: it only narrows the line
    expect(canon(withLines("lines:\n  - name: d\n    paths: [game/, '!canon/x']\n"), "line", "list").code).toBe(0);
  });
});
