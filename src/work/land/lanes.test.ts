import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readConfig } from "../../invocation/config.ts";
import { land } from "./land.ts";
import { FAST, processReaper, project, sh, startNew, ws } from "../testkit.ts";

// reason: the landings here run in after mode and some drive the real `canon work land` CLI, which waits on queue polls
setDefaultTimeout(60_000);

const CLI = join(import.meta.dir, "../../invocation/main.ts");

// reason: an after-mode landing starts `canon floor watch` (BR-2219), which waits far off thresholds; each test's
// watcher is killed after it, as watch.test.ts does, so none outlives its test
const reaper = processReaper();
const roots: string[] = [];
const leadsItsGroup = (pid: number) => pid > 1 && pid !== process.pid && Bun.spawnSync(["ps", "-o", "pgid=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" }).stdout.toString().trim() === String(pid);
afterEach(() => {
  for (const root of roots.splice(0)) {
    try {
      for (const w of ws(root).db.db.query<{ pid: number }, []>("SELECT pid FROM watcher").all()) if (leadsItsGroup(w.pid)) reaper.group(w.pid);
    } catch {
      // the repository is gone
    }
  }
  reaper.killAll();
});

// reason: an after-mode landing asks the canon on PATH for its config schema (BR-2224); a stub whose schema accepts any
// config goes first on PATH, so these tests do not depend on what canon this machine has installed
const FAKE_BIN = mkdtempSync(join(tmpdir(), "canon-fake-bin-"));
const realPath = process.env["PATH"];
beforeAll(() => {
  writeFileSync(join(FAKE_BIN, "canon"), "#!/bin/sh\necho '{}'\n");
  chmodSync(join(FAKE_BIN, "canon"), 0o755);
  process.env["PATH"] = `${FAKE_BIN}:${realPath}`;
});
afterAll(() => {
  process.env["PATH"] = realPath;
});

// reason: the background floor thresholds are far off, so no landing here starts `canon floor watch`
const AFTER = "floor_timing: after\nfloor_quiet_minutes: 600\nfloor_max_untested: 100\nfloor_max_age_minutes: 600\n";
const SELECT_LINE = 'test_select_command: "sh select.sh"\n';
const LANES = [
  "lanes:",
  "  - name: game",
  '    paths: ["game/", "tools/run_test.sh"]',
  // reason: lane commands run in the landing now (BR-2675); this one writes an empty JUnit report to its {report}
  "    command: \"printf '<testsuites/>' > {report}\"",
  "  - name: tools",
  '    paths: ["tools/"]',
  '    command: "true"',
  'lane_shared_paths: ["docs/"]',
  "",
].join("\n");
const BASE = `floor: test ! -e FAIL\nreview: none\ntests: ["game/tests/*_test.gd", "tools/tests/*_test.py"]\n${AFTER}${SELECT_LINE}`;
/**
 * test_select_command: game/tests/a_test.gd for a path naming `game/` or `reads-game`, tools/tests/x_test.py for a path
 * under tools/ other than tools/run_test.sh, and both for tools/run_test.sh when it names `picks`; exits 3 on `boom`.
 */
const SELECT = [
  "paths=$(cat)",
  'case "$paths" in *boom*) echo broken >&2; exit 3;; esac',
  'case "$paths" in *game/*|*reads-game*) printf "game/tests/a_test.gd\\tgame\\n";; esac',
  'printf "%s\\n" "$paths" | grep -q "^tools/run-picks" && printf "game/tests/a_test.gd\\truns them\\ntools/tests/x_test.py\\ttools\\n"',
  'printf "%s\\n" "$paths" | grep -q "^tools/lib" && printf "tools/tests/x_test.py\\ttools\\n"',
  "exit 0",
  "",
].join("\n");

function laned(config = `${BASE}${LANES}`): string {
  const root = project();
  roots.push(root);
  for (const d of ["game/tests", "tools/tests", "docs"]) mkdirSync(join(root, d), { recursive: true });
  writeFileSync(join(root, "game/tests/a_test.gd"), "# a\n");
  writeFileSync(join(root, "tools/tests/x_test.py"), "# x\n");
  writeFileSync(join(root, "select.sh"), SELECT);
  writeFileSync(join(root, "canon/config.yaml"), config);
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "lanes config");
  return root;
}
const commitFile = (wt: string, path: string, text: string) => {
  mkdirSync(join(wt, path, ".."), { recursive: true });
  writeFileSync(join(wt, path), text);
  sh(wt, "add", path);
  sh(wt, "commit", "-qm", path);
};
const events = (cwd: string, kind: string) =>
  ws(cwd).db.db.query<{ detail: string }, [string]>("SELECT detail FROM events WHERE kind = ? ORDER BY id").all(kind).map((r) => JSON.parse(r.detail) as Record<string, unknown>);

/** Lands a change that commits `files` and returns what it said and how it ended. */
async function landing(root: string, files: Record<string, string>) {
  const s = startNew(root, "Laned");
  for (const [p, t] of Object.entries(files)) commitFile(s.worktree, p, t);
  const said: string[] = [];
  const out = await land(ws(s.worktree), FAST, (l) => said.push(l));
  return { out, said, lines: said.filter((l) => l.startsWith("canon: lanes:")), worktree: s.worktree };
}

async function canonIn(cwd: string, ...args: string[]) {
  const p = Bun.spawn(["bun", CLI, ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, CANON_ACTOR: "agent:a" } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

/** A bare repository holding only canon/config.yaml, for reading the config alone. */
function repoWith(config: string): string {
  const root = mkdtempSync(join(tmpdir(), "canon-lanes-config-"));
  mkdirSync(join(root, "canon"), { recursive: true });
  writeFileSync(join(root, "canon/config.yaml"), config);
  return root;
}
const read = (config: string) => readConfig(repoWith(config));
const refusal = (config: string) => {
  const r = read(config);
  return r.ok ? "accepted" : r.error.message;
};
const lanesOf = (entries: string) => `${AFTER}${SELECT_LINE}lanes:\n${entries}`;

describe("lanes configuration (BR-2672)", () => {
  test("BR-2672: two lanes with floor_timing after and test_select_command are valid; a trailing / is dropped", () => {
    const r = read(`${BASE}${LANES}`);
    expect(r.ok && r.value.lanes).toEqual([
      { name: "game", paths: ["game", "tools/run_test.sh"], command: "printf '<testsuites/>' > {report}" },
      { name: "tools", paths: ["tools"], command: "true" },
    ]);
    expect(r.ok && r.value.laneSharedPaths).toEqual(["docs"]);
  });

  test("BR-2672: lanes with floor_timing before is a config error naming lanes and floor_timing; every command exits 2", async () => {
    const config = `floor: "true"\ntests: []\nfloor_timing: before\n${SELECT_LINE}${LANES}`;
    const message = refusal(config);
    expect(message).toContain("`lanes`");
    expect(message).toContain("floor_timing");
    expect(refusal(config.replace("floor_timing: before\n", ""))).toContain("floor_timing");
    const root = project();
    writeFileSync(join(root, "canon/config.yaml"), config);
    const r = await canonIn(root, "config");
    expect(r.code).toBe(2);
    expect(r.err).toContain("floor_timing");
  });

  test("BR-2672: a repeated name, a missing or empty command, an unknown key or a bad name is a config error naming the entry and key", () => {
    expect(refusal(lanesOf('  - {name: game, paths: [game], command: "true"}\n  - {name: game, paths: [tools], command: "true"}\n'))).toContain("`lanes` entry 2 (`game`): `name` `game` is used by another lane");
    expect(refusal(lanesOf("  - {name: game, paths: [game]}\n"))).toContain("`lanes` entry 1 is missing `command`");
    expect(refusal(lanesOf('  - {name: game, paths: [game], command: "  "}\n'))).toContain("`lanes` entry 1 (`game`): `command`");
    expect(refusal(lanesOf('  - {name: game, paths: [game], command: "true", floor: x}\n'))).toContain("`lanes` entry 1 has unknown key `floor`");
    expect(refusal(lanesOf('  - {name: Game, paths: [game], command: "true"}\n'))).toContain("`lanes` entry 1: `name` \"Game\"");
    expect(refusal(lanesOf('  - {name: "game lane", paths: [game], command: "true"}\n'))).toContain("`name`");
    expect(refusal(lanesOf('  - {name: game, paths: [/abs/game], command: "true"}\n'))).toContain("`paths` entry \"/abs/game\"");
    expect(refusal(lanesOf('  - {name: game, paths: [], command: "true"}\n'))).toContain("`paths` must be a non-empty list");
    expect(refusal(`${AFTER}${SELECT_LINE}lanes: game\n`)).toContain("`lanes` must be a list");
  });

  test("BR-2672: a lane path or shared path that is not relative to the repository is a config error naming the entry and key; canon config exits 2", async () => {
    for (const bad of ["/abs/game", "../game", "./game", "game/../tools"]) {
      expect(refusal(lanesOf(`  - {name: game, paths: ["${bad}"], command: "true"}\n`))).toContain(`\`lanes\` entry 1 (\`game\`): \`paths\` entry ${JSON.stringify(bad)} is not a path relative to the repository root`);
      expect(refusal(`${lanesOf('  - {name: game, paths: [game], command: "true"}\n')}lane_shared_paths: ["${bad}"]\n`)).toContain(`\`lane_shared_paths\` entry ${JSON.stringify(bad)} is not a path relative to the repository root`);
    }
    expect(refusal(lanesOf('  - {name: game, paths: ["game/sub/"], command: "true"}\n'))).toBe("accepted");
    const root = project();
    writeFileSync(join(root, "canon/config.yaml"), `floor: "true"\ntests: []\n${lanesOf('  - {name: game, paths: ["/abs/game"], command: "true"}\n')}`);
    const r = await canonIn(root, "config");
    expect(r.code).toBe(2);
    expect(r.err).toContain('`paths` entry "/abs/game" is not a path relative to the repository root');
  });

  test("BR-2672: a lane whose paths cover canon/config.yaml or canon/templates is a config error", () => {
    expect(refusal(lanesOf('  - {name: docs, paths: ["canon/"], command: "true"}\n'))).toContain("covers canon/config.yaml or canon/templates");
    expect(refusal(lanesOf('  - {name: docs, paths: [canon/templates/rule.md], command: "true"}\n'))).toContain("covers canon/config.yaml or canon/templates");
    expect(refusal(lanesOf('  - {name: docs, paths: [canon/config.yaml], command: "true"}\n'))).toContain("covers canon/config.yaml or canon/templates");
  });

  test("BR-2672: lane_shared_paths overlapping a lane's paths is a config error", () => {
    const message = refusal(`${lanesOf('  - {name: api, paths: ["docs/api/"], command: "true"}\n')}lane_shared_paths: ["docs/"]\n`);
    expect(message).toContain("`lane_shared_paths` entry `docs` overlaps `docs/api` in the paths of lane `api`");
    expect(refusal(`${lanesOf('  - {name: api, paths: ["docs/api/"], command: "true"}\n')}lane_shared_paths: ["docs/guide"]\n`)).toBe("accepted");
  });

  test("BR-2672: lanes without test_select_command is a config error; no lanes or an empty list needs neither key", () => {
    expect(refusal(`${AFTER}lanes:\n  - {name: game, paths: [game], command: "true"}\n`)).toContain("`lanes` needs `test_select_command`");
    expect(refusal("lanes: []\n")).toBe("accepted");
    expect(refusal("lanes: null\nlane_shared_paths: [docs]\n")).toBe("accepted");
    const none = read("floor: \"true\"\n");
    expect(none.ok && none.value.lanes).toEqual([]);
  });
});

describe("the lanes a landing occupies (BR-2673)", () => {
  test("BR-2673: a change to game/a.gd and its change file, with game/tests/a_test.gd picked, occupies game; queue.enter has lanes", async () => {
    const root = laned();
    const r = await landing(root, { "game/a.gd": "x\n" });
    expect(r.out.kind).toBe("landed");
    expect(r.lines).toEqual(["canon: lanes: game (game/a.gd)"]);
    expect(events(root, "queue.enter").at(-1)).toMatchObject({ lanes: ["game"] });
  });

  test("BR-2673: a tools change whose picked tests include a game test occupies game too, the line marking the picked test", async () => {
    const r = await landing(laned(), { "tools/run-picks.sh": "x\n" });
    expect(r.lines).toEqual(["canon: lanes: game (picked game/tests/a_test.gd), tools (tools/run-picks.sh)"]);
  });

  test("BR-2673: a path written in two lanes' paths occupies both even when nothing is picked", async () => {
    const root = laned();
    const r = await landing(root, { "tools/run_test.sh": "x\n" });
    expect(r.lines).toEqual(["canon: lanes: game (tools/run_test.sh), tools (tools/run_test.sh)"]);
    expect(events(root, "queue.enter").at(-1)).toMatchObject({ lanes: ["game", "tools"] });
  });

  test("BR-2673: only canon documents and lane_shared_paths occupy no lane", async () => {
    const root = laned();
    const r = await landing(root, { "docs/guide.md": "guide\n" });
    expect(r.out.kind).toBe("landed");
    expect(r.lines).toEqual(["canon: lanes: none (only shared paths)"]);
    expect(events(root, "queue.enter").at(-1)).toMatchObject({ lanes: [] });
  });

  test("BR-2673: a shared path whose picked test lies in a lane occupies that lane by the picked test", async () => {
    const r = await landing(laned(), { "docs/reads-game.md": "x\n" });
    expect(r.lines).toEqual(["canon: lanes: game (picked game/tests/a_test.gd)"]);
  });

  test("BR-2673: changing canon/config.yaml occupies every lane", async () => {
    const root = laned();
    const s = startNew(root, "Config");
    writeFileSync(join(s.worktree, "canon/config.yaml"), `${readFileSync(join(s.worktree, "canon/config.yaml"), "utf8")}# lanes reviewed\n`);
    sh(s.worktree, "commit", "-qam", "config comment");
    const said: string[] = [];
    await land(ws(s.worktree), FAST, (l) => said.push(l));
    expect(said.filter((l) => l.startsWith("canon: lanes:"))).toEqual(["canon: lanes: all — changes canon/config.yaml"]);
    expect(events(root, "queue.enter").at(-1)).toMatchObject({ lanes: ["game", "tools"] });
  });

  test("BR-2673: a path in no lane and not shared occupies every lane, the line naming it", async () => {
    const r = await landing(laned(), { "README.md": "readme\n", "game/a.gd": "x\n" });
    expect(r.lines).toEqual(["canon: lanes: all — README.md is in no lane"]);
  });

  test("BR-2672 BR-2673: the lanes are main's: a branch that deletes lanes is still classified by them", async () => {
    const root = laned();
    const s = startNew(root, "Drop lanes");
    writeFileSync(join(s.worktree, "canon/config.yaml"), BASE);
    sh(s.worktree, "commit", "-qam", "drop lanes");
    commitFile(s.worktree, "game/b.gd", "x\n");
    const said: string[] = [];
    await land(ws(s.worktree), FAST, (l) => said.push(l));
    expect(said.filter((l) => l.startsWith("canon: lanes:"))).toEqual(["canon: lanes: all — changes canon/config.yaml"]);
  });

  test("BR-2672: without lanes on main a landing says no lanes line and queue.enter has none, as before", async () => {
    const root = laned(BASE);
    const r = await landing(root, { "game/a.gd": "x\n" });
    expect(r.out.kind).toBe("landed");
    expect(r.lines).toEqual([]);
    expect(events(root, "queue.enter").at(-1)).not.toHaveProperty("lanes");
  });

  test("BR-2673: test_select_command failing refuses the landing with exit 4, before it queues", async () => {
    const root = laned();
    const s = startNew(root, "Boom");
    commitFile(s.worktree, "game/boom.gd", "x\n");
    const r = await canonIn(s.worktree, "work", "land");
    expect(r.code).toBe(4);
    expect(r.err).toContain("test_select_command exited 3");
    expect(events(root, "queue.enter")).toEqual([]);
  });

  test("BR-2672: lanes on main that are not valid refuse the landing with exit 2, naming main's config", async () => {
    const root = laned();
    const s = startNew(root, "Bad main");
    commitFile(s.worktree, "game/a.gd", "x\n");
    // reason: written to main without a landing, the only way main can hold lanes canon refuses
    writeFileSync(join(root, "canon/config.yaml"), `${BASE.replace("floor_timing: after", "floor_timing: before")}${LANES}`);
    sh(root, "commit", "-qam", "bad lanes");
    const r = await canonIn(s.worktree, "work", "land");
    expect(r.code).toBe(2);
    expect(r.err).toContain("canon/config.yaml on main");
    expect(r.err).toContain("floor_timing");
    expect(events(s.worktree, "queue.enter")).toEqual([]);
  });
});
