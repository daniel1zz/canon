import { describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { land } from "../land/land.ts";
import { mainItems } from "../reminders/due.ts";
import { FAST, project, sh, startNew, ws } from "../testkit.ts";
import { dailyDue, DAY_MS } from "./sync.ts";

const MAIN = join(import.meta.dir, "../../invocation/main.ts");

function canon(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["bun", MAIN, ...args], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CANON_ACTOR: "agent:test" } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

function lined(sync = "daily"): string {
  const root = project();
  appendFileSync(join(root, "canon/config.yaml"), `lines:\n  - name: d\n    paths: [packs/d/]\n    sync: ${sync}\n`);
  mkdirSync(join(root, "packs/d"), { recursive: true });
  writeFileSync(join(root, "packs/d/a.txt"), "a\n");
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "line d");
  sh(root, "branch", "line/d");
  return root;
}

/** Commits `path` with `text` on `branch` without leaving main checked out elsewhere. */
function commitOn(root: string, branch: string, path: string, text: string): void {
  sh(root, "checkout", "-q", branch);
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", `${branch}: ${path}`);
  sh(root, "checkout", "-q", "main");
}

const tip = (root: string, ref: string) => sh(root, "rev-parse", ref).trim();
const syncDir = (root: string) => `${root}.worktrees/sync-d`;

describe("syncing main into a line (BR-2720, D-207)", () => {
  test("BR-2720: canon line sync merges main into the line with a merge commit whose parents are the line's old tip and main, after check and floor; again it is up to date", () => {
    const root = lined();
    commitOn(root, "line/d", "packs/d/b.txt", "b\n");
    commitOn(root, "main", "app.txt", "main\n");
    const [line, main] = [tip(root, "line/d"), tip(root, "main")];
    const r = canon(root, "line", "sync", "d");
    expect([r.code, r.out]).toEqual([0, expect.stringContaining("line/d moved")]);
    expect(sh(root, "rev-list", "--parents", "-n", "1", "line/d").trim().split(" ").slice(1)).toEqual([line, main]);
    expect(sh(root, "show", "line/d:app.txt").trim()).toBe("main");
    expect(existsSync(syncDir(root))).toBe(false);
    const again = canon(root, "line", "sync", "d");
    expect([again.code, again.out]).toEqual([0, expect.stringContaining("already has everything")]);
  });

  test("BR-2720: a conflict leaves the line where it was and a worktree to resolve, on the agenda; --continue after resolving moves the line", () => {
    const root = lined();
    commitOn(root, "line/d", "packs/d/a.txt", "line\n");
    commitOn(root, "main", "packs/d/a.txt", "main\n");
    const line = tip(root, "line/d");
    const r = canon(root, "line", "sync", "d");
    expect([r.code, r.err]).toEqual([1, expect.stringContaining("conflicts in: packs/d/a.txt")]);
    expect(tip(root, "line/d")).toBe(line);
    const w = ws(root);
    expect(mainItems(w, Date.now(), [], { docs: [] } as never).some((i) => i.key === "line-sync:d")).toBe(true);
    expect(canon(root, "line", "sync", "d").code).toBe(1); // a sync already waits
    writeFileSync(join(syncDir(root), "packs/d/a.txt"), "both\n");
    sh(syncDir(root), "add", "packs/d/a.txt");
    const done = canon(root, "line", "sync", "d", "--continue");
    expect([done.code, done.out]).toEqual([0, expect.stringContaining("line/d moved")]);
    expect(sh(root, "show", "line/d:packs/d/a.txt").trim()).toBe("both");
    expect(mainItems(ws(root), Date.now(), [], { docs: [] } as never).some((i) => i.key === "line-sync:d")).toBe(false);
  });

  test("BR-2720: a merged tree that fails the floor does not move the line", () => {
    const root = lined();
    commitOn(root, "main", "FAIL", "x\n");
    const line = tip(root, "line/d");
    const r = canon(root, "line", "sync", "d");
    expect([r.code, r.err]).toEqual([1, expect.stringContaining("fails the floor")]);
    expect(tip(root, "line/d")).toBe(line);
  });

  test("BR-2720: a daily sync is due when main has what the line lacks and the last sync is a day old; never for sync: manual", () => {
    const root = lined();
    const w = ws(root);
    const lines = w.config.lines;
    expect(dailyDue(w, "main", lines)).toEqual([]); // nothing new on main
    commitOn(root, "main", "app.txt", "main\n");
    expect(dailyDue(w, "main", lines).map((l) => l.name)).toEqual(["d"]);
    w.db.event("agent:test", "line.sync.ok", null, { line: "d" });
    expect(dailyDue(w, "main", lines)).toEqual([]);
    expect(dailyDue(w, "main", lines, Date.now() + DAY_MS + 1000).map((l) => l.name)).toEqual(["d"]);
    expect(dailyDue(w, "main", lines.map((l) => ({ ...l, sync: "manual" as const })), Date.now() + DAY_MS + 1000)).toEqual([]);
  });

  test("BR-2720 BR-2719: landing a change on line d that depends on a change main has and the line lacks syncs main into the line first", async () => {
    const root = lined();
    const onLine = startNew(root, "On d", "agent:a", { line: "d" });
    const onMain = startNew(root, "On main");
    sh(onMain.worktree, "commit", "-q", "--allow-empty", "-m", "nothing");
    expect((await land(ws(onMain.worktree), { ...FAST, finish: true }, () => {})).kind).toBe("landed");
    const dir = join(onLine.worktree, "canon/changes");
    const file = join(dir, readdirSync(dir).find((f) => f.startsWith(`${onLine.change}-`) || f === `${onLine.change}.md`)!);
    writeFileSync(file, readFileSync(file, "utf8").replace("status: open\n", `status: open\ndepends_on:\n  - ${onMain.change}\n`));
    writeFileSync(join(onLine.worktree, "packs/d/a.txt"), "b\n");
    sh(onLine.worktree, "add", "-A");
    sh(onLine.worktree, "commit", "-qm", "work");
    const said: string[] = [];
    const r = await land(ws(onLine.worktree), FAST, (l) => said.push(l));
    expect(r.kind).toBe("landed");
    expect(said.some((l) => l.startsWith(`sync: ${onMain.change} landed on main`))).toBe(true);
    expect(sh(root, "merge-base", "--is-ancestor", "main", "line/d") === "" ).toBe(true);
  });
});
