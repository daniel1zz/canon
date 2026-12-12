import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readConfig } from "../../invocation/config.ts";
import { land } from "./land.ts";
import { FAST, lessonsRefuse, project, quiet, sh, startNew, ws } from "../testkit.ts";
import { spawnGit } from "../../kernel/git-launch.ts";

// reason: the landing cases make worktrees and land; a loaded machine takes longer than bun's 5 s default
setDefaultTimeout(60_000);

const MAIN = join(import.meta.dir, "../../invocation/main.ts");

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
    rmSync(`${root}.worktrees`, { recursive: true, force: true });
  }
});

/** A bare repository holding only canon/config.yaml with `yaml`. */
function configured(yaml: string): string {
  const root = mkdtempSync(join(tmpdir(), "canon-kinds-"));
  roots.push(root);
  spawnGit(["init", "-q", "-b", "main"], { cwd: root });
  mkdirSync(join(root, "canon"));
  writeFileSync(join(root, "canon/config.yaml"), yaml);
  return root;
}

describe("kinds in canon/config.yaml", () => {
  test("BR-2696: kinds with paths and an optional overlap_key are read; none, null or {} means no kinds", () => {
    const two = readConfig(configured('kinds:\n  art: {paths: [art/]}\n  gameplay: {paths: [src/, "!src/art/"], overlap_key: scene}\n'));
    expect(two.ok && two.value.kinds).toEqual({ art: { paths: ["art/"] }, gameplay: { paths: ["src/", "!src/art/"], overlapKey: "scene" } });
    for (const yaml of ["floor: x\n", "kinds: null\n", "kinds: {}\n"]) {
      const none = readConfig(configured(yaml));
      expect([yaml, none.ok && none.value.kinds]).toEqual([yaml, {}]);
    }
  });

  const refused: [string, string, string[]][] = [
    ["kinds: [art]\n", "not a mapping", ["`kinds`", "mapping"]],
    ["kinds: {art: art/}\n", "a kind that is not a mapping", ["`kinds.art`"]],
    ["kinds: {art: {overlap_key: scene}}\n", "a kind without paths", ["`kinds.art`", "`paths`"]],
    ["kinds: {art: {paths: []}}\n", "empty paths", ["`kinds.art`", "`paths`"]],
    ["kinds: {art: {paths: art/}}\n", "paths that is not a list", ["`kinds.art`"]],
    ["kinds: {art: {paths: [1]}}\n", "a path that is not a string", ["`kinds.art`"]],
    ["kinds: {art: {paths: [/abs]}}\n", "an absolute path", ["`kinds.art`"]],
    ["kinds: {art: {paths: [../up]}}\n", "a path out of the repository", ["`kinds.art`"]],
    ["kinds: {art: {paths: [art/], lane: x}}\n", "an unknown key", ["`kinds.art`", "`lane`"]],
    ["kinds: {art: {paths: [art/], overlap_key: 3}}\n", "overlap_key not a string", ["`kinds.art`", "`overlap_key`"]],
  ];
  for (const [yaml, what, parts] of refused) {
    test(`BR-2696: ${what} is a config error and every command exits 2`, () => {
      const r = Bun.spawnSync(["bun", MAIN, "show", ["C", 1].join("-")], { cwd: configured(yaml), stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CANON_ACTOR: "agent:test" } });
      const err = r.stderr.toString();
      expect([r.exitCode, ...parts.map((p) => err.includes(p))]).toEqual([2, ...parts.map(() => true)]);
    });
  }
});

/** A project whose main declares `kinds` (YAML lines under `kinds:`), with a started change of `kind` (none: no kind) changing `files`. */
function kindChange(kinds: string, kind: string | undefined, files: Record<string, string>, opts: { renameFrom?: string } = {}) {
  const root = project();
  roots.push(root);
  writeFileSync(join(root, "canon/config.yaml"), `floor: test ! -e FAIL\ntests: []\nreview: none\nkinds:\n${kinds}`);
  if (opts.renameFrom) {
    mkdirSync(dirname(join(root, opts.renameFrom)), { recursive: true });
    writeFileSync(join(root, opts.renameFrom), "moved\n");
  }
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "kinds");
  const s = startNew(root, "Kinded");
  const dir = join(s.worktree, "canon/changes");
  const file = join(dir, readdirSync(dir).find((p) => p.startsWith(`${s.change}-`) || p === `${s.change}.md`)!);
  if (kind !== undefined) writeFileSync(file, readFileSync(file, "utf8").replace("status: open\n", `status: open\nkind: ${kind}\n`));
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(s.worktree, p)), { recursive: true });
    if (opts.renameFrom) sh(s.worktree, "mv", opts.renameFrom, p);
    else writeFileSync(join(s.worktree, p), text);
  }
  sh(s.worktree, "add", "-A");
  sh(s.worktree, "commit", "-qm", "work");
  return { root, ...s, file };
}

const refusals = (root: string) => ws(root).db.db.query<{ detail: string }, []>("SELECT detail FROM events WHERE kind = 'land.refuse' ORDER BY id").all().map((r) => JSON.parse(r.detail) as { reason: string; refusals?: string[] });
const mainHead = (root: string) => sh(root, "rev-parse", "main");

describe("a change's kind at landing", () => {
  test("BR-2698: a change of kind art that changes only art/ and its own change file lands", async () => {
    const c = kindChange("  art: {paths: [art/]}\n", "art", { "art/a.png": "x\n" });
    expect((await land(ws(c.worktree), FAST, quiet)).kind).toBe("landed");
    expect(sh(c.root, "show", "main:art/a.png")).toBe("x");
  });

  test("BR-2698 BR-2022: the same change also changing src/ makes canon work land exit 1 with reason kind, listing every src/ path and not art/; main stays", async () => {
    const c = kindChange("  art: {paths: [art/]}\n", "art", { "art/a.png": "x\n", "src/b.ts": "b\n", "src/a.ts": "a\n" });
    const before = mainHead(c.root);
    const p = Bun.spawn(["bun", MAIN, "work", "land"], { cwd: c.worktree, stdout: "pipe", stderr: "pipe", env: { ...process.env, CANON_ACTOR: "agent:a" } });
    const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
    expect(code).toBe(1);
    expect(err).toContain(`land refused (kind): ${c.change} is of kind art`);
    expect(err.split("\n").filter((l) => l.startsWith("  "))).toEqual(["  src/a.ts", "  src/b.ts"]);
    expect(err).not.toContain("art/a.png");
    expect(refusals(c.root).map((e) => e.reason)).toEqual(["kind"]);
    expect(mainHead(c.root)).toBe(before);
  });

  test("BR-2698: canon documents are never out of bounds; canon/config.yaml and canon/templates are", async () => {
    const docs = kindChange("  art: {paths: [art/]}\n", "art", { "art/a.png": "x\n", "canon/notes/N-1.md": "---\nid: N-1\ntitle: n\n---\n\nnote\n" });
    expect((await land(ws(docs.worktree), FAST, quiet)).kind).toBe("landed");
    const cfg = kindChange("  art: {paths: [art/]}\n", "art", { "art/a.png": "x\n", "canon/templates/note.md": "x\n" });
    const r = await land(ws(cfg.worktree), FAST, quiet);
    expect(r.kind === "refused" && [r.reason, r.message.split("\n").filter((l) => l.startsWith("  "))]).toEqual(["kind", ["  canon/templates/note.md"]]);
  });

  test("BR-2698: a path under a ! pattern of the kind is out of bounds", async () => {
    const c = kindChange('  art: {paths: [art/, "!art/docs/"]}\n', "art", { "art/docs/readme.md": "x\n" });
    const r = await land(ws(c.worktree), FAST, quiet);
    expect(r.kind === "refused" && [r.reason, r.message.split("\n").filter((l) => l.startsWith("  "))]).toEqual(["kind", ["  art/docs/readme.md"]]);
  });

  test("BR-2698: renaming src/a.ts to art/a.ts lists src/a.ts as out of bounds", async () => {
    const c = kindChange("  art: {paths: [art/]}\n", "art", { "art/a.ts": "moved\n" }, { renameFrom: "src/a.ts" });
    const r = await land(ws(c.worktree), FAST, quiet);
    expect(r.kind === "refused" && [r.reason, r.message.split("\n").filter((l) => l.startsWith("  "))]).toEqual(["kind", ["  src/a.ts"]]);
  });

  test("BR-2698: a change without kind lands whatever it changes", async () => {
    const c = kindChange("  art: {paths: [art/]}\n", undefined, { "src/a.ts": "a\n", "canon/templates/note.md": "x\n" });
    expect((await land(ws(c.worktree), FAST, quiet)).kind).toBe("landed");
  });

  test("BR-2698: a kind main does not declare is refused with reason kind naming it, even when the branch declares it", async () => {
    const c = kindChange("  art: {paths: [art/]}\n", "sound", { "art/a.png": "x\n" });
    writeFileSync(join(c.worktree, "canon/config.yaml"), "floor: test ! -e FAIL\ntests: []\nreview: none\nkinds:\n  art: {paths: [art/]}\n  sound: {paths: [art/]}\n");
    sh(c.worktree, "commit", "-qam", "declare sound on the branch");
    const r = await land(ws(c.worktree), FAST, quiet);
    expect(r.kind === "refused" && [r.reason, r.message.includes("sound"), r.message.includes("art")]).toEqual(["kind", true, true]);
  });

  test("BR-2698: with --finish an unfilled ## 教训 and an out-of-bounds path are refused once, naming both (BR-2634)", async () => {
    const c = kindChange("  art: {paths: [art/]}\n", "art", { "src/a.ts": "a\n" });
    lessonsRefuse(c.root);
    writeFileSync(c.file, readFileSync(c.file, "utf8").replace(/\n## 教训[\s\S]*$/, "\n"));
    sh(c.worktree, "commit", "-qam", "no lessons");
    const r = await land(ws(c.worktree), { ...FAST, finish: true }, quiet);
    expect(r.kind).toBe("refused");
    if (r.kind !== "refused") return;
    expect(r.message).toStartWith("2 things to fix before this landing can go on:");
    expect([r.message.includes("[lessons]"), r.message.includes("[kind]")]).toEqual([true, true]);
    expect(refusals(c.root).at(-1)?.refusals).toEqual(["kind", "lessons"]);
  });

  test("BR-2698: main narrowing the kind while the landing waits is judged again after the rebase, and refuses; main keeps only its own commit", async () => {
    const c = kindChange("  art: {paths: [art/, src/]}\n", "art", { "src/a.ts": "a\n" });
    // reason: before_land runs once on the branch before the queue (BR-2652); its first run moves main the way another landing would
    const narrow = `if [ ! -e "$CANON_WORKTREE/../narrowed" ]; then touch "$CANON_WORKTREE/../narrowed"; cd "${c.root}" && printf 'floor: test ! -e FAIL\\ntests: []\\nreview: none\\nkinds:\\n  art: {paths: [art/]}\\nhooks:\\n  before_land: sh hook.sh\\n' > canon/config.yaml && git commit -qam narrow; fi`;
    writeFileSync(join(c.root, "hook.sh"), narrow);
    writeFileSync(join(c.root, "canon/config.yaml"), "floor: test ! -e FAIL\ntests: []\nreview: none\nkinds:\n  art: {paths: [art/, src/]}\nhooks:\n  before_land: sh hook.sh\n");
    sh(c.root, "add", "-A");
    sh(c.root, "commit", "-qm", "hook");
    sh(c.worktree, "rebase", "-q", "main");
    const r = await land(ws(c.worktree), FAST, quiet);
    expect(existsSync(join(c.worktree, "..", "narrowed"))).toBe(true);
    expect(r.kind === "refused" && [r.reason, r.message.split("\n").filter((l) => l.startsWith("  "))]).toEqual(["kind", ["  src/a.ts"]]);
    expect(sh(c.root, "log", "-1", "--format=%s", "main")).toBe("narrow");
  });
});
