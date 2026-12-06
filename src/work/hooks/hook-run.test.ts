import { describe, expect, test } from "bun:test";
import { noPort } from "./ports.ts";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { start } from "../session/session.ts";
import { readConfig } from "../../invocation/config.ts";
import { logFile, runHooks, runHooksInBackground, runHooksSync, waitBackgroundHooks, type HookContext } from "./hooks.ts";
import { project, quiet, sh, startNew, ws } from "../testkit.ts";

const MAIN = join(import.meta.dir, "..", "..", "invocation", "main.ts");

function ctxFor(root: string, event: HookContext["event"] = "after_start"): HookContext {
  return { db: ws(root).db, actor: "agent:a", event, change: "C-1", cwd: root, env: {}, port: noPort };
}

/** What runHooksSync prints for these commands. */
function printed(root: string, commands: string[], event: HookContext["event"] = "after_start"): string[] {
  const lines: string[] = [];
  runHooksSync(ctxFor(root, event), commands, (l) => lines.push(l));
  return lines;
}

function withEnv<T>(vars: Record<string, string>, fn: () => T): T {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("hooks config", () => {
  const read = (yaml: string) => {
    const root = project();
    writeFileSync(join(root, "canon/config.yaml"), yaml);
    return readConfig(root);
  };

  test("BR-2198: an event takes one command or a list of them; null, {} and [] mean no commands", () => {
    const one = read('hooks:\n  after_land: "bun run build"\n');
    expect(one.ok && one.value.hooks.after_land).toEqual(["bun run build"]);
    const two = read('hooks:\n  after_land: ["bun run build", "bun run notify"]\n');
    expect(two.ok && two.value.hooks.after_land).toEqual(["bun run build", "bun run notify"]);
    for (const yaml of ["hooks: null\n", "hooks: {}\n", "hooks:\n  after_start: []\n"]) {
      const r = read(yaml);
      expect([yaml, r.ok && Object.values(r.value.hooks).flat()]).toEqual([yaml, []]);
    }
    const green = read('hooks:\n  after_green: "bun run build"\n');
    expect(green.ok && green.value.hooks.after_green).toEqual(["bun run build"]);
    const quoted = read('hooks:\n  after_start: ["true"]\n');
    expect(quoted.ok && quoted.value.hooks.after_start).toEqual(["true"]);
  });

  test("BR-2198: anything else is a config error that names the event, and every command exits 2", () => {
    const cases: [string, string][] = [
      ["hooks: [x]\n", "`hooks` must be a mapping"],
      ["hooks:\n  before_start: x\n", "unknown hook event `before_start`"],
      ['hooks:\n  after_start: ""\n', "`hooks.after_start`"],
      ['hooks:\n  after_start: "  "\n', "`hooks.after_start`"],
      ["hooks:\n  after_start: null\n", "`hooks.after_start`"],
      ["hooks:\n  after_start: [true]\n", "`hooks.after_start`"],
      ["hooks:\n  after_start: 3\n", "`hooks.after_start`"],
      ["hooks:\n  after_start: {a: b}\n", "`hooks.after_start`"],
    ];
    for (const [yaml, message] of cases) {
      const root = project();
      writeFileSync(join(root, "canon/config.yaml"), yaml);
      const r = Bun.spawnSync(["bun", MAIN, "show", ["C", 1].join("-")], { cwd: root, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
      expect([yaml, r.exitCode, r.stderr.toString().includes(message)]).toEqual([yaml, 2, true]);
    }
  });
});

describe("hooks entries with paths", () => {
  const read = (yaml: string) => {
    const root = project();
    writeFileSync(join(root, "canon/config.yaml"), yaml);
    return readConfig(root);
  };

  test("BR-2198: a before_land or after_land entry may be {run, paths}; run takes a command or a list, a lone entry is a one-entry list", () => {
    const listed = read('hooks:\n  before_land: [{run: "sh tools/frames.sh", paths: [art/]}, "sh tools/test.sh"]\n');
    expect(listed.ok && listed.value.hooks.before_land).toEqual([{ run: ["sh tools/frames.sh"], paths: ["art/"] }, "sh tools/test.sh"]);
    const lone = read('hooks:\n  after_land: {run: ["sh a.sh", "sh b.sh"], paths: [art, "!art/docs/"]}\n');
    expect(lone.ok && lone.value.hooks.after_land).toEqual([{ run: ["sh a.sh", "sh b.sh"], paths: ["art", "!art/docs/"] }]);
  });

  test("BR-2198: a wrong {run, paths} entry, or one on an event with no base and head, is a config error naming the event, exit 2", () => {
    const cases: [string, string][] = [
      ["hooks:\n  before_land: [{run: x, paths: []}]\n", "`hooks.before_land`"],
      ["hooks:\n  before_land: [{run: x, paths: art/}]\n", "`hooks.before_land`"],
      ["hooks:\n  before_land: [{run: x, paths: [1]}]\n", "`hooks.before_land`"],
      ["hooks:\n  before_land: [{paths: [art/]}]\n", "`run`"],
      ["hooks:\n  before_land: [{run: x}]\n", "`paths`"],
      ["hooks:\n  before_land: [{run: x, paths: [art/], kinds: [ui]}]\n", "`kinds`"],
      ["hooks:\n  before_land: [{run: x, paths: [/abs]}]\n", "`hooks.before_land`"],
      ["hooks:\n  before_land: [{run: x, paths: [../up]}]\n", "`hooks.before_land`"],
      ['hooks:\n  before_land: [{run: "  ", paths: [art/]}]\n', "`hooks.before_land`"],
      ["hooks:\n  after_land: [{run: [true], paths: [art/]}]\n", "`hooks.after_land`"],
      ["hooks:\n  after_start: [{run: x, paths: [art/]}]\n", "only for `before_land` and `after_land`"],
      ["hooks:\n  after_stop: {run: x, paths: [art/]}\n", "`hooks.after_stop`"],
      ["hooks:\n  after_green: [{run: x, paths: [art/]}]\n", "`hooks.after_green`"],
    ];
    for (const [yaml, message] of cases) {
      const root = project();
      writeFileSync(join(root, "canon/config.yaml"), yaml);
      const r = Bun.spawnSync(["bun", MAIN, "show", ["C", 1].join("-")], { cwd: root, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
      expect([yaml, r.exitCode, r.stderr.toString().includes(message)]).toEqual([yaml, 2, true]);
    }
  });

  /** A repo where `base..head` changes `files`; returns the before_land context for that range. */
  function range(files: string[]): HookContext {
    const root = project();
    const base = sh(root, "rev-parse", "HEAD");
    for (const f of files) {
      mkdirSync(dirname(join(root, f)), { recursive: true });
      writeFileSync(join(root, f), "x\n");
    }
    sh(root, "add", "-A");
    sh(root, "commit", "-qm", "range");
    const head = sh(root, "rev-parse", "HEAD");
    return { ...ctxFor(root, "before_land"), env: { CANON_BASE: base, CANON_HEAD: head } };
  }

  /** Which marker files the entries wrote, and the skip lines, when before_land runs on a range changing `files`. */
  async function ran(files: string[], paths: string[]): Promise<{ marks: string[]; skipped: string[] }> {
    const ctx = range(files);
    const lines: string[] = [];
    const failed = await runHooks(ctx, [{ run: ["touch with-paths"], paths }, "touch plain"], (l) => lines.push(l), true);
    expect(failed).toBeUndefined();
    return { marks: ["with-paths", "plain"].filter((m) => existsSync(join(ctx.cwd, m))), skipped: lines.filter((l) => l.includes("skipped")) };
  }

  test("BR-2198: an entry with paths runs only when a changed path matches; an entry without paths always runs", async () => {
    expect(await ran(["art/a.png"], ["art/"])).toEqual({ marks: ["with-paths", "plain"], skipped: [] });
    expect(await ran(["src/a.ts"], ["art/"])).toEqual({ marks: ["plain"], skipped: ["hook before_land: skipped hooks.before_land entry 1: no changed path matches art/"] });
  });

  test("BR-2198: a ! pattern excludes; with only ! patterns every other path matches", async () => {
    expect((await ran(["art/docs/readme.md"], ["art/", "!art/docs/"])).marks).toEqual(["plain"]);
    expect((await ran(["art/docs/readme.md", "art/a.png"], ["art/", "!art/docs/"])).marks).toEqual(["with-paths", "plain"]);
    expect((await ran(["docs/a.md"], ["!docs/"])).marks).toEqual(["plain"]);
    expect((await ran(["src/a.ts"], ["!docs/"])).marks).toEqual(["with-paths", "plain"]);
    // a path matches a pattern only as itself or below it, never as a longer name
    expect((await ran(["artwork/a.png"], ["art"])).marks).toEqual(["plain"]);
  });

  test("BR-2198: a renamed file counts as its old path and its new path", async () => {
    const ctx = range(["art/a.png"]);
    mkdirSync(join(ctx.cwd, "src"));
    sh(ctx.cwd, "mv", "art/a.png", "src/a.png");
    sh(ctx.cwd, "commit", "-qm", "move");
    const moved = { ...ctx, env: { CANON_BASE: ctx.env.CANON_HEAD!, CANON_HEAD: sh(ctx.cwd, "rev-parse", "HEAD") } };
    await runHooks(moved, [{ run: ["touch old-side"], paths: ["art"] }, { run: ["touch new-side"], paths: ["src"] }], quiet, true);
    expect([existsSync(join(ctx.cwd, "old-side")), existsSync(join(ctx.cwd, "new-side"))]).toEqual([true, true]);
  });

  test("BR-2198: before_land refuses when the changed paths cannot be computed", async () => {
    const ctx = { ...range(["art/a.png"]), env: { CANON_BASE: "0".repeat(40), CANON_HEAD: "HEAD" } };
    const failed = await runHooks(ctx, [{ run: ["touch with-paths"], paths: ["art"] }], quiet, true);
    expect(failed?.command).toContain("hooks.before_land entry 1");
    expect(existsSync(join(ctx.cwd, "with-paths"))).toBe(false);
  });
});

describe("before_land entries that read only the change", () => {
  const read = (yaml: string) => {
    const root = project();
    writeFileSync(join(root, "canon/config.yaml"), yaml);
    return readConfig(root);
  };

  test("BR-2198: a before_land entry may be {run, reads: change|tree}, with or without paths; a command alone stays a command", () => {
    const r = read('hooks:\n  before_land: [{run: "sh lint.sh", reads: change}, {run: [a, b], paths: [art/], reads: tree}, "sh test.sh"]\n');
    expect(r.ok && r.value.hooks.before_land).toEqual([{ run: ["sh lint.sh"], reads: "change" }, { run: ["a", "b"], paths: ["art/"], reads: "tree" }, "sh test.sh"]);
  });

  test("BR-2198: reads other than change or tree, a mapping without run, or reads on another event is a config error, exit 2", () => {
    const cases: [string, string][] = [
      ["hooks:\n  before_land: [{run: x, reads: all}]\n", "`reads` must be `change`"],
      ["hooks:\n  before_land: [{run: x, reads: [change]}]\n", "`reads` must be `change`"],
      ["hooks:\n  before_land: [{reads: change}]\n", "missing `run`"],
      ["hooks:\n  before_land: [{run: x, reads: change, when: y}]\n", "`when`"],
      ["hooks:\n  after_land: [{run: x, paths: [art/], reads: change}]\n", "`reads` is only for `before_land`"],
      ["hooks:\n  after_land: [{run: x, reads: change}]\n", "`hooks.after_land`"],
      ["hooks:\n  after_start: [{run: x, reads: change}]\n", "`hooks.after_start`"],
    ];
    for (const [yaml, message] of cases) {
      const root = project();
      writeFileSync(join(root, "canon/config.yaml"), yaml);
      const r = Bun.spawnSync(["bun", MAIN, "show", ["C", 1].join("-")], { cwd: root, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
      expect([yaml, r.exitCode, r.stderr.toString().includes(message)]).toEqual([yaml, 2, true]);
    }
  });

  /** A repo with one commit on top of its first; the before_land context for that commit's patch. */
  function patched(text = "x\n"): HookContext {
    const root = project();
    const base = sh(root, "rev-parse", "HEAD");
    writeFileSync(join(root, "a.txt"), text);
    sh(root, "add", "-A");
    sh(root, "commit", "-qm", "patch");
    return { ...ctxFor(root, "before_land"), env: { CANON_BASE: base, CANON_HEAD: sh(root, "rev-parse", "HEAD") } };
  }
  /** Runs `entries` on `ctx`, which must pass, and returns the lines said; markers go under .git, outside every commit. */
  async function runOn(ctx: HookContext, entries: Parameters<typeof runHooks>[1]) {
    const lines: string[] = [];
    expect(await runHooks(ctx, entries, (l) => lines.push(l), true)).toBeUndefined();
    return lines;
  }
  const count = (ctx: HookContext, file: string) => (existsSync(join(ctx.cwd, ".git", file)) ? readFileSync(join(ctx.cwd, ".git", file), "utf8").trim().split("\n").length : 0);
  const reuses = (ctx: HookContext) =>
    ws(ctx.cwd).db.db.query<{ subject: string; detail: string }, []>("SELECT subject, detail FROM events WHERE kind = 'hook.reuse' ORDER BY id").all().map((e): Record<string, unknown> => ({ subject: e.subject, ...(JSON.parse(e.detail) as Record<string, unknown>) }));
  const mark = (file: string) => `echo x >> "$CANON_WORKTREE/.git/${file}"`;

  test("BR-2652: a reads: change command that passed is not run again on the same patch, rebased elsewhere: one line names it and when it passed, and a hook.reuse event is recorded", async () => {
    const ctx = patched();
    await runOn({ ...ctx, preview: true }, [{ run: [mark("lint")], reads: "change" }, mark("tree")]);
    // the same patch on another base, as the turn or a batch sees it after the rebase
    const head = ctx.env.CANON_HEAD!;
    sh(ctx.cwd, "checkout", "-q", "-b", "elsewhere", ctx.env.CANON_BASE!);
    writeFileSync(join(ctx.cwd, "other.txt"), "main moved\n");
    sh(ctx.cwd, "add", "-A");
    sh(ctx.cwd, "commit", "-qm", "main moved");
    const below = sh(ctx.cwd, "rev-parse", "HEAD");
    sh(ctx.cwd, "cherry-pick", head);
    const rebased = { ...ctx, env: { CANON_BASE: below, CANON_HEAD: sh(ctx.cwd, "rev-parse", "HEAD") } };
    const lines = await runOn(rebased, [{ run: [mark("lint")], reads: "change" }, mark("tree")]);
    expect([count(ctx, "lint"), count(ctx, "tree")]).toEqual([1, 2]);
    const passed = ws(ctx.cwd).db.db.query<{ ts: string }, []>("SELECT ts FROM events WHERE kind = 'hook.run' ORDER BY id LIMIT 1").get()!.ts;
    const said = lines.filter((l) => l.includes("reused"));
    expect(said).toHaveLength(1);
    expect(said[0]!.startsWith(`hook before_land: reused \`${mark("lint")}\`: it passed at ${passed} on this change's same patch (patch-id `)).toBe(true);
    expect(said[0]!.endsWith("), reads: change")).toBe(true);
    expect(reuses(ctx)).toEqual([expect.objectContaining({ subject: "C-1", event: "before_land", command: mark("lint"), passed_at: passed })]);
  });

  test("BR-2652: a changed patch, a changed command or a failed run on the patch runs the command again", async () => {
    const ctx = patched();
    await runOn(ctx, [{ run: [mark("lint")], reads: "change" }]);
    // a commit added to the change: a different patch
    writeFileSync(join(ctx.cwd, "b.txt"), "more\n");
    sh(ctx.cwd, "add", "-A");
    sh(ctx.cwd, "commit", "-qm", "more");
    const grown = { ...ctx, env: { ...ctx.env, CANON_HEAD: sh(ctx.cwd, "rev-parse", "HEAD") } };
    await runOn(grown, [{ run: [mark("lint")], reads: "change" }]);
    expect(count(ctx, "lint")).toBe(2);
    // the same patch, the command edited
    await runOn(grown, [{ run: [`${mark("lint")} # v2`], reads: "change" }]);
    expect(count(ctx, "lint")).toBe(3);
    // a failed run is no pass: the command runs again, and once it passed it is reused
    const flaky = `${mark("flaky")}; test -e "$CANON_WORKTREE/.git/flaky-ok"`;
    expect(await runHooks(grown, [{ run: [flaky], reads: "change" }], quiet, true)).toBeDefined();
    writeFileSync(join(ctx.cwd, ".git", "flaky-ok"), "");
    await runOn(grown, [{ run: [flaky], reads: "change" }]);
    rmSync(join(ctx.cwd, ".git", "flaky-ok"));
    await runOn(grown, [{ run: [flaky], reads: "change" }]);
    expect(count(ctx, "flaky")).toBe(2);
    expect(reuses(ctx).map((r) => r.command)).toEqual([flaky]);
  });

  test("BR-2652: a command alone, or reads: tree, runs every time on the same patch", async () => {
    const ctx = patched();
    for (let i = 0; i < 2; i++) await runOn(ctx, [mark("plain"), { run: [mark("tree")], reads: "tree" }]);
    expect([count(ctx, "plain"), count(ctx, "tree")]).toEqual([2, 2]);
    expect(reuses(ctx)).toEqual([]);
  });
});

describe("how a hook command runs", () => {
  test("BR-2199: after_start gets CANON_ACTOR and CANON_WORKTREE of the change it started", () => {
    const root = project();
    writeFileSync(join(root, "canon/config.yaml"), `floor: "true"\ntests: []\nhooks:\n  after_start: 'echo "$CANON_ACTOR $CANON_WORKTREE" > who.txt'\n`);
    sh(root, "commit", "-qam", "hook");
    const r = start(ws(root, "agent:a"), { title: "Who" }, quiet);
    if (!r.ok) throw new Error(r.error.message);
    expect(readFileSync(join(r.value.worktree, "who.txt"), "utf8").trim()).toBe(`agent:a ${r.value.worktree}`);
  });

  test("BR-2495: a hook command gets the whole actor in CANON_ACTOR and no CANON_SUBAGENT, so a worker's hooks can run canon", () => {
    const root = project();
    const ctx = ctxFor(root); // canon itself resolved the actor before running the hooks
    withEnv({ CANON_SUBAGENT: "worker-w6" }, () => runHooksSync(ctx, ['printf "[%s]" "$CANON_SUBAGENT" > s.txt', 'printf "%s" "$CANON_ACTOR" > a.txt'], quiet));
    expect([readFileSync(join(root, "s.txt"), "utf8"), readFileSync(join(root, "a.txt"), "utf8")]).toEqual(["[]", "agent:a"]);
  });

  test("BR-2199: every event sets CANON_EVENT, CANON_CHANGE and CANON_PORT, keeps the caller's environment, and canon's values win", () => {
    const root = project();
    withEnv({ CANON_HOOK_TEST_FOO: "1", CANON_EVENT: "x", CANON_PORT: "9999" }, () =>
      printed(root, ['echo "$CANON_EVENT" > e.txt', 'echo "$CANON_HOOK_TEST_FOO" > foo.txt', 'echo "$CANON_CHANGE" > c.txt', 'printf "[%s]" "$CANON_PORT" > p.txt'], "after_stop"),
    );
    expect(["e.txt", "foo.txt", "c.txt", "p.txt"].map((f) => readFileSync(join(root, f), "utf8").trim())).toEqual(["after_stop", "1", "C-1", "[]"]);
    runHooksSync({ ...ctxFor(root), change: null }, ['printf "[%s]" "$CANON_CHANGE" > none.txt'], quiet);
    expect(readFileSync(join(root, "none.txt"), "utf8")).toBe("[]");
  });

  test("BR-2199: standard input is empty, so a command reading it ends at once", () => {
    const root = project();
    const t0 = Date.now();
    printed(root, ["cat; echo done > done.txt"]);
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(readFileSync(join(root, "done.txt"), "utf8").trim()).toBe("done");
  });
});

describe("what a foreground hook prints", () => {
  test("BR-2200: each command is announced, then its output indented by two spaces", () => {
    const root = project();
    expect(printed(root, ["echo hi"])).toEqual(["hook after_start: echo hi", "  hi"]);
    expect(printed(root, ["echo oops >&2"])).toEqual(["hook after_start: echo oops >&2", "  oops"]);
    expect(printed(root, ["true"])).toEqual(["hook after_start: true"]);
  });

  test("BR-2200: only the last 40 lines of the output are printed", () => {
    const root = project();
    const many = printed(root, ["seq 1 45"]);
    expect(many.slice(1)).toEqual(Array.from({ length: 40 }, (_, i) => `  ${i + 6}`));
    const forty = printed(root, ["seq 1 40"]);
    expect(forty.slice(1)).toEqual(Array.from({ length: 40 }, (_, i) => `  ${i + 1}`));
  });

  test("BR-2200: stdout and stderr lines are printed in the order the command wrote them, by both runners", async () => {
    const root = project();
    const command = "echo a; echo b >&2; echo c";
    const expected = [`hook after_start: ${command}`, "  a", "  b", "  c"];
    expect(printed(root, [command])).toEqual(expected);
    const lines: string[] = [];
    await runHooks(ctxFor(root, "before_land"), [command], (l) => lines.push(l), true);
    expect(lines).toEqual([`hook before_land: ${command}`, "  a", "  b", "  c"]);
  });

  test("BR-2200: a non-zero exit of after_stop is said and changes nothing", () => {
    const root = project();
    expect(printed(root, ["exit 5"], "after_stop")).toEqual(["hook after_stop: exit 5", "hook after_stop exited 5; the result is unchanged"]);
  });
});

describe("background after_land commands", () => {
  test("BR-2201: each command runs in its own subshell: a cd, a variable or an exit does not reach the next", async () => {
    const root = project();
    const w = ws(root);
    const log = runHooksInBackground(ctxFor(root, "after_land"), ['cd / && X=1 && exit 3', 'pwd; echo "x=$X"'], logFile(w.db, "after-land-1.log"), 1);
    const b = await waitBackgroundHooks(w.db, "agent:test", undefined, 10_000, 50);
    expect(b?.commands.map((c) => c.exit)).toEqual([3, 0]);
    const text = readFileSync(log, "utf8");
    expect(text).toContain(`${realpathSync(root)}\nx=\n[hook 2/2 exited 0]`);
  });

  test("BR-2201: output and exit lines go to the log in order", async () => {
    const root = project();
    const w = ws(root);
    const log = runHooksInBackground(ctxFor(root, "after_land"), ["echo one", "echo two >&2"], logFile(w.db, "after-land-2.log"), 2);
    await waitBackgroundHooks(w.db, "agent:test", undefined, 10_000, 50);
    expect(existsSync(log) && readFileSync(log, "utf8")).toBe("one\n[hook 1/2 exited 0]\ntwo\n[hook 2/2 exited 0]\n");
  });
});

describe("before_land through the CLI", () => {
  test("BR-2057: a failing before_land makes canon work land exit 1 with main unchanged", () => {
    const root = project();
    writeFileSync(join(root, "canon/config.yaml"), `floor: "true"\ntests: []\nhooks:\n  before_land: test -e CHANGELOG.md\n`);
    sh(root, "commit", "-qam", "hook");
    const before = sh(root, "rev-parse", "main");
    const s = startNew(root, "No changelog");
    writeFileSync(join(s.worktree, "x.txt"), "x\n");
    sh(s.worktree, "add", "x.txt");
    sh(s.worktree, "commit", "-qm", "x");
    const r = Bun.spawnSync(["bun", MAIN, "work", "land"], { cwd: s.worktree, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CANON_ACTOR: "agent:a" } });
    expect(r.exitCode).toBe(1);
    expect(sh(root, "rev-parse", "main")).toBe(before);
  });

  const queued = (root: string, change: string) => ws(root).db.db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM events WHERE kind = 'queue.enter' AND subject = ?").get(change)!.n;

  test("BR-2652: before_land runs once before the queue on the branch as committed; a failure there refuses with exit 1 and never enters the queue", () => {
    const root = project();
    writeFileSync(join(root, "canon/config.yaml"), `floor: "true"\ntests: []\nhooks:\n  before_land: test -e CHANGELOG.md\n`);
    sh(root, "commit", "-qam", "hook");
    const s = startNew(root, "No changelog");
    writeFileSync(join(s.worktree, "x.txt"), "x\n");
    sh(s.worktree, "add", "x.txt");
    sh(s.worktree, "commit", "-qm", "x");
    const r = Bun.spawnSync(["bun", MAIN, "work", "land"], { cwd: s.worktree, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CANON_ACTOR: "agent:a" } });
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain("before the queue, on this branch as committed (BR-2652)");
    expect(queued(root, s.change)).toBe(0);
  });

  test("BR-2652: the preview gets CANON_HOOK_PREVIEW=1 and the fork point as CANON_BASE; a hook that skips the preview still runs, and refuses, in the turn on the tree that becomes main", () => {
    const root = realpathSync(project());
    const log = join(root, "..", `hook-env-${Date.now()}.log`);
    writeFileSync(join(root, "canon/config.yaml"), `floor: "true"\ntests: []\nhooks:\n  before_land: 'printf "%s %s\\n" "\${CANON_HOOK_PREVIEW:-0}" "$CANON_BASE" >> ${log}; test "$CANON_HOOK_PREVIEW" = 1 || test -e CHANGELOG.md'\n`);
    sh(root, "commit", "-qam", "hook");
    const s = startNew(root, "No changelog");
    const fork = sh(root, "rev-parse", "main").trim();
    writeFileSync(join(s.worktree, "x.txt"), "x\n");
    sh(s.worktree, "add", "x.txt");
    sh(s.worktree, "commit", "-qm", "x");
    writeFileSync(join(root, "other.txt"), "main moved\n");
    sh(root, "add", "other.txt");
    sh(root, "commit", "-qm", "main moves");
    const moved = sh(root, "rev-parse", "main").trim();
    const r = Bun.spawnSync(["bun", MAIN, "work", "land"], { cwd: s.worktree, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CANON_ACTOR: "agent:a" } });
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).not.toContain("before the queue");
    expect(queued(root, s.change)).toBe(1);
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([`1 ${fork}`, `0 ${moved}`]);
    const runs = ws(root).db.db.query<{ detail: string }, [string]>("SELECT detail FROM events WHERE kind = 'hook.run' AND subject = ? ORDER BY id").all(s.change).map((r) => JSON.parse(r.detail) as { preview?: boolean });
    expect(runs.map((r) => r.preview ?? false)).toEqual([true, false]);
  });
});
