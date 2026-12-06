import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { start } from "./session.ts";
import { project, quiet, sh, ws } from "../testkit.ts";
import { spawnGit } from "../../kernel/git-launch.ts";

const MAIN = join(import.meta.dir, "..", "..", "invocation", "main.ts");

/** A project with a `frames/` and a `src/` directory next to canon/, and `worktree` set to `declaration` (YAML lines). */
function sparseProject(declaration: string): string {
  const root = project();
  mkdirSync(join(root, "frames"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "frames/f1.png"), "frame\n");
  writeFileSync(join(root, "src/main.ts"), "code\n");
  writeFileSync(join(root, "canon/config.yaml"), `floor: "true"\ntests: []\nreview: none\n${declaration}`);
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "layout");
  return root;
}

/** A git filter whose smudge writes $PROBE to `marker`, so a checkout shows which environment it ran under. */
function probeFilter(root: string): string {
  const marker = join(root, "..", `${root.split("/").pop()}-probe`);
  sh(root, "config", "filter.probe.smudge", `sh -c 'printf "%s\\n" "\${PROBE:-unset}" >> ${marker}; cat'`);
  sh(root, "config", "filter.probe.clean", "cat");
  writeFileSync(join(root, ".gitattributes"), "*.dat filter=probe\n");
  writeFileSync(join(root, "src/x.dat"), "data\n");
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "probe filter");
  return marker;
}

const started = (root: string, title: string) => {
  const said: string[] = [];
  const r = start(ws(root), { title, fields: { owner_gate: "none: test fixture", advances: "none: test fixture" } }, (l) => said.push(l));
  if (!r.ok) throw new Error(r.error.message);
  return { wt: r.value.worktree, said };
};

describe("worktree checkout declaration", () => {
  test("BR-2702: without `worktree` a new worktree is a full checkout, with no sparse setting, no recorded environment and no sparse line", () => {
    const root = sparseProject("");
    const { wt, said } = started(root, "Full");
    expect(existsSync(join(wt, "frames/f1.png"))).toBe(true);
    expect(existsSync(join(wt, "src/main.ts"))).toBe(true);
    expect(sh(wt, "status", "--porcelain")).toBe("");
    expect(spawnGit(["config", "core.sparseCheckout"], { cwd: wt }).exitCode).toBe(1);
    const gitdir = sh(wt, "rev-parse", "--absolute-git-dir");
    expect(readdirSync(gitdir).filter((f) => f.startsWith("canon-"))).toEqual([]);
    expect(said.some((l) => l.startsWith("sparse checkout"))).toBe(false);
  });

  test("BR-2702: `exclude: [frames]` leaves frames/ out of the new worktree, everything else is there, status is clean and start says so", () => {
    const root = sparseProject("worktree:\n  sparse:\n    exclude: [frames]\n");
    const { wt, said } = started(root, "Without frames");
    expect(existsSync(join(wt, "frames"))).toBe(false);
    expect(existsSync(join(wt, "src/main.ts"))).toBe(true);
    expect(existsSync(join(wt, "app.txt"))).toBe(true);
    expect(existsSync(join(wt, "canon/config.yaml"))).toBe(true);
    expect(sh(wt, "status", "--porcelain")).toBe("");
    expect(said).toContain("sparse checkout: frames not checked out; everything else is");
    // the change file was committed in the sparse worktree, and the primary checkout stays full
    expect(sh(wt, "log", "-1", "--format=%s")).toStartWith("canon: open");
    expect(spawnGit(["config", "core.sparseCheckout"], { cwd: root }).stdout.toString().trim()).not.toBe("true");
    expect(existsSync(join(root, "frames/f1.png"))).toBe(true);
  });

  test("BR-2702: `include: [canon, src]` checks out only those directories and the files at the top, status is clean and start says so", () => {
    const root = sparseProject("worktree:\n  sparse:\n    include: [canon, src]\n");
    const { wt, said } = started(root, "Only src");
    expect(existsSync(join(wt, "frames"))).toBe(false);
    expect(existsSync(join(wt, "src/main.ts"))).toBe(true);
    expect(existsSync(join(wt, "app.txt"))).toBe(true);
    expect(sh(wt, "status", "--porcelain")).toBe("");
    expect(said).toContain("sparse checkout: only canon, src and the files at the top are checked out; other directories are not in this worktree");
  });

  test("BR-2702: `env` applies to the checkout and to later git commands canon runs in that worktree, never to the primary checkout", () => {
    // reason: the smudge filter only runs when git writes the file; a clone of the worktree template (BR-2705) copies it
    // instead, so the full checkout this rule describes is tested with the template off
    const root = sparseProject("worktree:\n  sparse:\n    exclude: [frames]\n  env:\n    PROBE: declared\n  template: false\n");
    const marker = probeFilter(root);
    rmSync(marker, { force: true });
    const { wt } = started(root, "With env");
    expect(readFileSync(marker, "utf8").trim().split("\n")).toEqual(["declared"]);
    rmSync(join(wt, "src/x.dat"));
    sh(wt, "checkout", "--", "src/x.dat");
    expect(readFileSync(marker, "utf8").trim().split("\n")).toEqual(["declared", "declared"]);
    rmSync(join(root, "src/x.dat"));
    sh(root, "checkout", "--", "src/x.dat");
    expect(readFileSync(marker, "utf8").trim().split("\n")).toEqual(["declared", "declared", "unset"]);
  });

  test("BR-2702: `env` without `sparse` applies to a full checkout", () => {
    // reason: as above, the smudge filter runs only in a full checkout (BR-2705)
    const root = sparseProject("worktree:\n  env:\n    PROBE: full\n  template: false\n");
    const marker = probeFilter(root);
    rmSync(marker, { force: true });
    const { wt } = started(root, "Env only");
    expect(readFileSync(marker, "utf8").trim()).toBe("full");
    expect(existsSync(join(wt, "frames/f1.png"))).toBe(true);
    expect(sh(wt, "status", "--porcelain")).toBe("");
  });

  const wrong: [string, string, string][] = [
    ["not a mapping", "worktree: frames\n", "`worktree` must be a mapping"],
    ["both include and exclude", "worktree:\n  sparse:\n    include: [canon]\n    exclude: [frames]\n", "exactly one of `include` and `exclude`"],
    ["an absolute path", "worktree:\n  sparse:\n    exclude: [/frames]\n", "repository-relative"],
    ["a parent path", "worktree:\n  sparse:\n    exclude: [../frames]\n", "repository-relative"],
    ["an include without canon", "worktree:\n  sparse:\n    include: [src]\n", "must list `canon`"],
    ["an exclude of canon", "worktree:\n  sparse:\n    exclude: [canon/notes]\n", "cannot leave out canon/notes"],
    ["an env value that is not a string", "worktree:\n  env:\n    GIT_LFS_SKIP_SMUDGE: 1\n", "`worktree.env.GIT_LFS_SKIP_SMUDGE` must be a string"],
    ["an unknown entry", "worktree:\n  checkout: lazy\n", "unknown entry `worktree.checkout`"],
  ];
  for (const [what, yaml, message] of wrong) {
    test(`BR-2702 BR-2045: \`worktree\` with ${what} is a configuration error, exit 2`, () => {
      const root = sparseProject(yaml);
      const r = Bun.spawnSync(["bun", MAIN, "work", "status"], { cwd: root, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CANON_ACTOR: "agent:test" } });
      expect(r.exitCode).toBe(2);
      expect(r.stderr.toString()).toContain(message);
    });
  }
});
