import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { boundedLoop, project, runsUntilKilled, sh, startNew, waitFor, ws } from "../testkit.ts";
import { isGone, processOf } from "../claims/liveness.ts";
import { backgroundRun, landArgs, leftRunning } from "./detach.ts";

// reason: these tests start the real CLI, whose landing runs in a background process they wait for and signal (D-80).
const TIMED = 60_000;
const CLI = join(import.meta.dir, "../../invocation/main.ts");

/**
 * A project whose floor writes CANON_LAND_RUN as it sees it into `envfile`; while CANON_TEST_SLOW is set it also writes
 * its pid, waits until `release` exists and fails when `failfile` exists.
 */
function heldProject() {
  const root = project();
  const base = `${root}.held`;
  const f = { envfile: `${base}.env`, pidfile: `${base}.pid`, release: `${base}.release`, failfile: `${base}.fail` };
  const held = `{ echo $$ > ${f.pidfile}; ${boundedLoop(`[ ! -e ${f.release} ]`)}; test ! -e ${f.failfile}; }`;
  writeFileSync(join(root, "canon/config.yaml"), `floor: 'printf %s "$CANON_LAND_RUN" > ${f.envfile}; test -z "$CANON_TEST_SLOW" || ${held}'\ntests: []\nreview: none\n`);
  sh(root, "commit", "-qam", "held floor");
  const s = startNew(root, "Background landing");
  return { root, s, ...f };
}

function follower(cwd: string, args: string[] = [], slow = true) {
  const env: Record<string, string | undefined> = { ...process.env, CANON_ACTOR: "agent:a", ...(slow ? { CANON_TEST_SLOW: "1" } : {}) };
  delete env["CLAUDECODE"]; // the --as hook reminder is the follower's own line (BR-2342), not the landing's
  return Bun.spawn(["bun", CLI, "work", "land", ...args], { cwd, stdout: "pipe", stderr: "pipe", env });
}

async function result(p: { stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array>; exited: Promise<number> }) {
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}

const starts = (root: string) =>
  ws(root).db.db.query<{ detail: string }, []>("SELECT detail FROM events WHERE kind = 'land.start' ORDER BY id").all().map((r) => JSON.parse(r.detail) as { pid: number; pid_start: string; run?: string });
const kinds = (root: string) => ws(root).db.db.query<{ kind: string }, []>("SELECT kind FROM events WHERE kind LIKE 'land.%' ORDER BY id").all().map((r) => r.kind);

describe("the landing runs in a background process (D-80)", () => {
  test("BR-2390 BR-2307: canon work land prints the background landing's output and exits with its code; the landing is another process with its run directory", async () => {
    const h = heldProject();
    const p = follower(h.s.worktree, [], false);
    const r = await result(p);
    expect(r.code).toBe(0);
    expect(r.out).toContain("landed");
    const [start] = starts(h.root);
    expect(start!.pid).not.toBe(p.pid);
    expect(readFileSync(join(start!.run!, "out"), "utf8")).toBe(r.out);
    expect(readFileSync(join(start!.run!, "exit"), "utf8")).toBe("0");
    expect(existsSync(join(start!.run!, "seen"))).toBe(true);
    expect(readFileSync(h.envfile, "utf8")).toStartWith(`${p.pid}:`);
  }, TIMED);

  test("BR-2390: the background landing has its own process group, no standard input, --timeout passed on, and land.spawn names the follower's pid and start", async () => {
    const root = project();
    const base = `${root}.seen`;
    // the floor records its parent's (the landing's) process group, standard input and command line
    writeFileSync(join(root, "canon/config.yaml"), `floor: 'ps -o pgid= -p $PPID > ${base}.pgid; lsof -a -p $PPID -d 0 -Fn > ${base}.stdin; ps -o args= -p $PPID > ${base}.args'\ntests: []\nreview: none\n`);
    sh(root, "commit", "-qam", "floor that looks at its process");
    const s = startNew(root, "Background process");
    const env: Record<string, string | undefined> = { ...process.env, CANON_ACTOR: "agent:a" };
    delete env["CLAUDECODE"];
    const p = Bun.spawn(["bun", CLI, "work", "land", "--timeout", "7"], { cwd: s.worktree, stdin: "pipe", stdout: "pipe", stderr: "pipe", env });
    const me = processOf(p.pid)!;
    p.stdin.write("from the caller\n");
    p.stdin.end();
    const r = await result(p);
    expect([r.code, r.err]).toEqual([0, ""]);
    const [start] = starts(root);
    expect(Number(readFileSync(`${base}.pgid`, "utf8").trim())).toBe(start!.pid); // the landing leads a group of its own
    expect(readFileSync(`${base}.stdin`, "utf8")).toContain("n/dev/null"); // not the caller's pipe
    expect(readFileSync(`${base}.args`, "utf8")).toContain("work land --timeout 7");
    const spawn = ws(root).db.db.query<{ detail: string }, []>("SELECT detail FROM events WHERE kind = 'land.spawn'").get()!;
    expect(JSON.parse(spawn.detail)).toEqual({ run: start!.run, pid: p.pid, pid_start: me.start });
  }, TIMED);

  test("BR-2390: --finish, --timeout and --as are passed on to the background landing as given", () => {
    expect(landArgs({ finish: true, timeout: "15", as: "w1" })).toEqual(["--finish", "--timeout", "15", "--as", "w1"]);
    expect(landArgs({ timeout: "3" })).toEqual(["--timeout", "3"]);
    expect(landArgs({})).toEqual([]);
  });

  test("BR-2390: only the process whose parent is the follower named in CANON_LAND_RUN is the background landing; a floor or hook that inherits the variable has another parent and starts its own", () => {
    expect(backgroundRun({ CANON_LAND_RUN: "41:/x/run" }, 41)).toBe("/x/run");
    expect(backgroundRun({ CANON_LAND_RUN: "41:/x/run" }, 42)).toBeUndefined();
    expect(backgroundRun({ CANON_LAND_RUN: "/x/run" }, 41)).toBeUndefined();
    expect(backgroundRun({}, 41)).toBeUndefined();
  });

  test("BR-2390 BR-2392: once the follower is gone, the process the run directory's pid file names is still the background landing; another is not", () => {
    const dir = join(project(), "run");
    mkdirSync(dir);
    writeFileSync(join(dir, "pid"), "500\nMon Jan  1 00:00:00 2024\n");
    expect(backgroundRun({ CANON_LAND_RUN: `41:${dir}` }, 1, "CANON_LAND_RUN", 500)).toBe(dir);
    expect(backgroundRun({ CANON_LAND_RUN: `41:${dir}` }, 1, "CANON_LAND_RUN", 501)).toBeUndefined();
    expect(backgroundRun({ CANON_LAND_RUN: `41:${dir}.none` }, 1, "CANON_LAND_RUN", 500)).toBeUndefined();
  });

  test("BR-2390: a refusal in the background landing is printed on standard error with its exit code, written to the run's err apart from out, with exit and seen", async () => {
    const h = heldProject();
    writeFileSync(join(h.s.worktree, "loose.txt"), "x");
    const r = await result(follower(h.s.worktree, [], false));
    expect(r.code).toBe(2);
    expect(r.err).toContain("uncommitted");
    // standard output and standard error are written apart in the run directory, with the exit code and seen
    const run = starts(h.root)[0]?.run ?? ws(h.root).db.db.query<{ run: string }, []>("SELECT json_extract(detail, '$.run') AS run FROM events WHERE kind = 'land.spawn'").get()!.run;
    expect(readFileSync(join(run, "err"), "utf8")).toContain("uncommitted");
    expect(r.err).toContain(readFileSync(join(run, "err"), "utf8"));
    expect(readFileSync(join(run, "out"), "utf8")).not.toContain("uncommitted");
    expect(readFileSync(join(run, "exit"), "utf8").trim()).toBe("2");
    expect(existsSync(join(run, "seen"))).toBe(true);
  }, TIMED);

  test("BR-2390 BR-2022 BR-2309: a background landing killed by SIGKILL makes the follower say it ended without a result and exit 75; landing again cleans it up", async () => {
    const h = heldProject();
    const p = follower(h.s.worktree);
    await waitFor("the floor to start", () => existsSync(h.pidfile));
    const lander = starts(h.root)[0]!;
    process.kill(lander.pid, "SIGKILL");
    process.kill(Number(readFileSync(h.pidfile, "utf8").trim()), "SIGKILL"); // the orphaned floor
    const r = await result(p);
    expect(r.code).toBe(75);
    expect(r.err).toContain("ended without recording a result");
    const again = await result(follower(h.s.worktree, [], false));
    expect(again.code).toBe(0);
    expect(kinds(h.root)).toContain("land.interrupt");
    expect(starts(h.root).length).toBe(2);
  }, TIMED);

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    test(`BR-2391 BR-2022: ${signal} to the follower only detaches it: exit 75, and the background landing still lands`, async () => {
      const h = heldProject();
      const p = follower(h.s.worktree);
      await waitFor("the floor to start", () => existsSync(h.pidfile));
      p.kill(signal);
      const r = await result(p);
      expect(r.code).toBe(75);
      expect(r.err).toContain("detached");
      expect(r.err).toContain("canon work land --stop");
      writeFileSync(h.release, "");
      await waitFor("the landing to land", () => kinds(h.root).includes("land.ok"));
      expect(kinds(h.root)).not.toContain("land.killed");
    }, TIMED);
  }

  test("BR-2391: a follower that gets no signal says nothing about detaching", async () => {
    const h = heldProject();
    const r = await result(follower(h.s.worktree, [], false));
    expect(r.code).toBe(0);
    expect(r.err).not.toContain("detached");
  }, TIMED);
});

describe("following a landing again (D-80)", () => {
  test("BR-2392: landing again while the background landing runs follows it instead of starting another", async () => {
    const h = heldProject();
    const first = follower(h.s.worktree);
    await waitFor("the floor to start", () => existsSync(h.pidfile));
    first.kill("SIGTERM");
    expect((await result(first)).code).toBe(75);
    const again = follower(h.s.worktree);
    // reason: release the floor only once the second follower has attached, or a slow start under load sees the landing already ended (#377)
    let err = "";
    const reader = again.stderr.getReader();
    const decoder = new TextDecoder();
    while (!err.includes("still running")) {
      const { value, done } = await reader.read();
      if (done) break;
      err += decoder.decode(value, { stream: true });
    }
    writeFileSync(h.release, "");
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      err += decoder.decode(value, { stream: true });
    }
    const r = { out: await new Response(again.stdout).text(), err, code: await again.exited };
    expect(r.code).toBe(0);
    expect(r.err).toContain("still running");
    expect(r.out).toContain("landed");
    expect(starts(h.root).length).toBe(1);
  }, TIMED);

  test("BR-2392: a landing that ended while nothing followed it is reported once with its code; the next run lands anew", async () => {
    const h = heldProject();
    const first = follower(h.s.worktree);
    await waitFor("the floor to start", () => existsSync(h.pidfile));
    first.kill("SIGTERM");
    expect((await result(first)).code).toBe(75);
    writeFileSync(h.failfile, "");
    writeFileSync(h.release, "");
    await waitFor("the landing to be refused", () => kinds(h.root).includes("land.refuse"));
    const run = starts(h.root)[0]!.run!;
    await waitFor("its exit code", () => existsSync(join(run, "exit")));
    const report = await result(follower(h.s.worktree, [], false));
    expect(report.code).toBe(1);
    expect(report.err).toContain("ended while nothing followed it");
    expect(report.err).toContain("land refused (floor)");
    expect(starts(h.root).length).toBe(1);
    const anew = await result(follower(h.s.worktree, [], false));
    expect(anew.code).toBe(0);
    expect(starts(h.root).length).toBe(2);
  }, TIMED);

  test("BR-2392: after a follower printed the end, landing again starts a new landing", async () => {
    const h = heldProject();
    writeFileSync(join(h.s.worktree, "loose.txt"), "x");
    expect((await result(follower(h.s.worktree, [], false))).code).toBe(2);
    sh(h.s.worktree, "add", "loose.txt");
    sh(h.s.worktree, "commit", "-qm", "loose");
    const again = await result(follower(h.s.worktree, [], false));
    expect(again.code).toBe(0);
    expect(starts(h.root).length).toBe(2);
  }, TIMED);
});

describe("two canon work land at once (#172)", () => {
  test("BR-2390 BR-2392: two canon work land started together from one worktree start one landing; both follow it and exit with its code; land.spawn names its run and the run directory its process", async () => {
    const h = heldProject();
    const a = follower(h.s.worktree);
    const b = follower(h.s.worktree);
    await waitFor("the floor to start", () => existsSync(h.pidfile));
    writeFileSync(h.release, "");
    const [ra, rb] = await Promise.all([result(a), result(b)]);
    expect([ra.code, rb.code]).toEqual([0, 0]);
    expect(starts(h.root).length).toBe(1);
    const spawns = ws(h.root).db.db.query<{ detail: string }, []>("SELECT detail FROM events WHERE kind = 'land.spawn'").all().map((r) => JSON.parse(r.detail) as { run: string; pid: number; pid_start: string });
    expect(spawns).toHaveLength(1);
    expect(spawns[0]!.run).toBe(starts(h.root)[0]!.run!);
    expect([a.pid, b.pid]).toContain(spawns[0]!.pid);
    expect(readFileSync(join(spawns[0]!.run, "pid"), "utf8").split("\n")[0]).toBe(String(starts(h.root)[0]!.pid));
    expect(`${ra.err}${rb.err}`).toContain("following it instead of starting another");
  }, TIMED);

  test("BR-2392: landing again right after detaching, before the first landing recorded land.start, follows it", async () => {
    const h = heldProject();
    const first = follower(h.s.worktree);
    const spawned = () => ws(h.root).db.db.query<{ run: string }, []>("SELECT json_extract(detail, '$.run') AS run FROM events WHERE kind = 'land.spawn'").get()?.run;
    // the landing process is up (its pid file is written) and has not recorded land.start yet
    await waitFor("the landing process to start", () => spawned() !== undefined && existsSync(join(spawned()!, "pid")));
    first.kill("SIGTERM");
    expect((await result(first)).code).toBe(75);
    const again = follower(h.s.worktree);
    await waitFor("the floor to start", () => existsSync(h.pidfile));
    writeFileSync(h.release, "");
    const r = await result(again);
    expect(r.code).toBe(0);
    expect(starts(h.root).length).toBe(1);
  }, TIMED);
  test("BR-2392: a landing whose starting canon work land died before it started the landing is not waited for; a new landing starts", async () => {
    const h = heldProject();
    const gone = Bun.spawn(["true"]);
    await gone.exited;
    const dir = `${h.root}.dead-run`;
    mkdirSync(dir);
    ws(h.s.worktree).db.event("agent:a", "land.spawn", null, { run: dir, pid: gone.pid, pid_start: "Mon Jan  1 00:00:00 2024" });
    const r = await result(follower(h.s.worktree, [], false));
    expect(r.code).toBe(0);
    expect(r.err).not.toContain("still starting");
    expect(starts(h.root).length).toBe(1);
  }, TIMED);

  test("BR-2392: a landing that ended before land.start while nothing followed it is reported, not started again", async () => {
    const h = heldProject();
    const dir = `${h.root}.ended-run`;
    mkdirSync(dir);
    writeFileSync(join(dir, "out"), "");
    writeFileSync(join(dir, "err"), "canon: refused before it started\n");
    writeFileSync(join(dir, "exit"), "5\n");
    ws(h.s.worktree).db.event("agent:a", "land.spawn", null, { run: dir, pid: null, pid_start: null });
    const r = await result(follower(h.s.worktree, [], false));
    expect(r.code).toBe(5);
    expect(r.err).toContain("refused before it started");
    expect(starts(h.root).length).toBe(0);
    const again = await result(follower(h.s.worktree, [], false));
    expect(again.code).toBe(0);
    expect(starts(h.root).length).toBe(1);
  }, TIMED);
});

describe("a signal while the landing is being started (#402)", () => {
  test("BR-2391: a SIGTERM that comes after canon work land started but before it follows the landing detaches it with exit 75, not a kill", async () => {
    const root = project();
    const dir = join(root, ".git", "run-402");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "out"), "");
    writeFileSync(join(dir, "err"), "");
    const script = join(root, ".git", "signal-402.ts");
    // reason: the signal arrives before follow installs its handlers, as it did under load when the landing's process was looked up first (#402)
    writeFileSync(
      script,
      `import { follow, holdDetachSignals } from ${JSON.stringify(join(import.meta.dir, "detach.ts"))};\nholdDetachSignals();\nprocess.kill(process.pid, "SIGTERM");\nawait Bun.sleep(200);\nprocess.exit(await follow({ root: ${JSON.stringify(root)} } as never, ${JSON.stringify(dir)}, { over: true }, null));\n`,
    );
    const p = Bun.spawn(["bun", script], { cwd: root, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const [code, err] = await Promise.all([p.exited, new Response(p.stderr).text()]);
    expect(code).toBe(75);
    expect(err).toContain("detached (SIGTERM)");
  }, 30_000);
});

describe("canon work land --stop (D-80)", () => {
  test("BR-2393: --stop ends the running landing, which gives its turn up as killed; exit 0", async () => {
    const h = heldProject();
    const first = follower(h.s.worktree);
    await waitFor("the floor to start", () => existsSync(h.pidfile));
    const lander = starts(h.root)[0]!;
    const stop = await result(follower(h.s.worktree, ["--stop"], false));
    expect(stop.code).toBe(0);
    expect(stop.out).toContain("stopped the landing");
    expect(kinds(h.root)).toContain("land.killed");
    expect(isGone({ pid: lander.pid, start: lander.pid_start })).toBe(true);
    const q = ws(h.root).db.db.query<{ state: string; result: string }, []>("SELECT state, result FROM queue ORDER BY id DESC LIMIT 1").get()!;
    expect(q).toEqual({ state: "failed", result: "killed" });
    expect((await result(first)).code).toBe(143);
  }, TIMED);

  test("BR-2393: --stop with no landing running exits 3; with --finish it exits 2 and signals nothing", async () => {
    const h = heldProject();
    expect((await result(follower(h.s.worktree, ["--stop"], false))).code).toBe(3);
    const p = follower(h.s.worktree);
    await waitFor("the floor to start", () => existsSync(h.pidfile));
    expect((await result(follower(h.s.worktree, ["--stop", "--finish"], false))).code).toBe(2);
    const lander = starts(h.root)[0]!;
    expect(processOf(lander.pid)?.start).toBe(lander.pid_start);
    writeFileSync(h.release, "");
    expect((await result(p)).code).toBe(0);
  }, TIMED);

  test("BR-2393 BR-2022: --stop exits 4 when the running landing's process cannot be signalled", async () => {
    const h = heldProject();
    const init = processOf(1)!; // another user's process: signalling it is refused
    ws(h.s.worktree).db.event("agent:a", "land.start", h.s.change, { pid: init.pid, pid_start: init.start });
    const r = await result(follower(h.s.worktree, ["--stop"], false));
    expect(r.code).toBe(4);
    expect(r.err).toContain("cannot signal the landing process 1");
  }, TIMED);

  test("BR-2393 BR-2022: --stop exits 4 naming kill -KILL when a group the landing recorded as left after SIGKILL still has a process", async () => {
    const h = heldProject();
    const termed = `${h.root}.termed`;
    const done = `${h.root}.done`;
    // reason: a stand-in landing that, on SIGTERM, waits until the test has recorded its land.killed, as the real one records it before it ends (BR-2099)
    const lander = Bun.spawn(["sh", "-c", `trap 'touch ${termed}; ${boundedLoop(`[ ! -e ${done} ]`)}; exit 143' TERM; ${runsUntilKilled}`], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
    const live = Bun.spawn(["sh", "-c", runsUntilKilled], { stdout: "ignore", stderr: "ignore", stdin: "ignore", detached: true });
    try {
      const w = ws(h.s.worktree);
      await waitFor("the stand-in landing to start", () => processOf(lander.pid) !== undefined);
      w.db.event("agent:a", "land.start", h.s.change, { pid: lander.pid, pid_start: processOf(lander.pid)!.start });
      const stop = follower(h.s.worktree, ["--stop"], false);
      await waitFor("the stand-in landing to get SIGTERM", () => existsSync(termed));
      w.db.event("agent:a", "land.killed", h.s.change, { signal: "SIGTERM", left_running: [live.pid] });
      writeFileSync(done, "");
      const r = await result(stop);
      expect(r.code).toBe(4);
      expect(r.err).toContain(`kill -KILL -${live.pid}`);
      expect(r.out).not.toContain("stopped the landing");
    } finally {
      lander.kill("SIGKILL");
      try {
        process.kill(-live.pid, "SIGKILL");
      } catch {
        // reason: the group may already be gone; this cleanup only makes sure nothing of it is left running
      }
    }
  }, TIMED);
});

/**
 * A project whose before_land hook starts a child, as a mutation tool does: the child writes its pid, appends a line to
 * the tracked app.txt and runs until it is killed. With `restores`, SIGTERM makes it put app.txt back and exit; without,
 * it ignores SIGTERM. The hook script lives outside the repository so the worktree stays clean (BR-2013).
 */
function hookProject(restores: boolean) {
  const root = project();
  const f = { childpid: `${root}.child.pid`, script: `${root}.hook.sh` };
  const onTerm = restores ? `trap "git checkout -q -- app.txt; exit 0" TERM` : `trap "" TERM`;
  writeFileSync(f.script, `sh -c '${onTerm}; echo mutant >> app.txt; echo $$ > ${f.childpid}; ${boundedLoop("true")}'\n`);
  writeFileSync(join(root, "canon/config.yaml"), `floor: "true"\ntests: []\nreview: none\nhooks:\n  before_land: "sh ${f.script}"\n`);
  sh(root, "commit", "-qam", "hook that starts a child");
  const s = startNew(root, "Hook child");
  return { root, s, ...f };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("canon work land --stop stops what the landing started (#262)", () => {
  test("BR-2099 BR-2393: --stop stops the before_land hook's child with SIGTERM first, so it can put the worktree back, before it reports stopped", async () => {
    const h = hookProject(true);
    const first = follower(h.s.worktree);
    await waitFor("the hook's child to start", () => existsSync(h.childpid) && readFileSync(h.childpid, "utf8").endsWith("\n"));
    const child = Number(readFileSync(h.childpid, "utf8").trim());
    try {
      const stop = await result(follower(h.s.worktree, ["--stop"], false));
      expect(stop.code).toBe(0);
      expect(stop.out).toContain("stopped the landing");
      expect(alive(child)).toBe(false);
      expect(sh(h.s.worktree, "status", "--porcelain", "--untracked-files=no")).toBe("");
      expect(stop.err).not.toContain("tracked files differ");
      expect(`${stop.out}${stop.err}`).not.toContain("SIGKILL");
      expect((await result(first)).code).toBe(143);
    } finally {
      if (alive(child)) process.kill(child, "SIGKILL");
    }
  }, TIMED);

  test("BR-2099 BR-2393: a hook's child that ignores SIGTERM is killed; --stop names the files it left changed", async () => {
    const h = hookProject(false);
    const first = follower(h.s.worktree);
    await waitFor("the hook's child to start", () => existsSync(h.childpid) && readFileSync(h.childpid, "utf8").endsWith("\n"));
    const child = Number(readFileSync(h.childpid, "utf8").trim());
    try {
      const stop = await result(follower(h.s.worktree, ["--stop"], false));
      expect(stop.code).toBe(0);
      expect(alive(child)).toBe(false);
      expect(`${stop.out}${stop.err}`).toContain("sent SIGKILL");
      expect(stop.err).toContain("tracked files differ from HEAD after the landing stopped: app.txt");
      expect((await result(first)).code).toBe(143);
    } finally {
      if (alive(child)) process.kill(child, "SIGKILL");
    }
  }, TIMED);

  test("BR-2393: --stop counts as still running only the groups recorded as left after SIGKILL that still have a process", async () => {
    const root = project();
    const w = ws(root);
    const live = Bun.spawn(["sh", "-c", runsUntilKilled], { stdout: "ignore", stderr: "ignore", stdin: "ignore", detached: true });
    const ended = Bun.spawnSync(["true"]).pid;
    try {
      w.db.event("agent:a", "land.start", null, { pid: process.pid, pid_start: "x" });
      const start = w.db.db.query<{ id: number }, []>("SELECT MAX(id) AS id FROM events WHERE kind = 'land.start'").get()!.id;
      expect(leftRunning(w, start)).toEqual([]);
      w.db.event("agent:a", "land.killed", null, { signal: "SIGTERM", left_running: [live.pid, ended] });
      expect(leftRunning(w, start)).toEqual([live.pid]);
      process.kill(-live.pid, "SIGKILL");
      await live.exited;
      // reason: the loop's last child is reaped by init, not by this test, and counts as a process of the group until then
      await waitFor("the killed group's last child to be reaped", () => leftRunning(w, start).length === 0);
      expect(leftRunning(w, start)).toEqual([]);
    } finally {
      live.kill("SIGKILL");
    }
  });
});
