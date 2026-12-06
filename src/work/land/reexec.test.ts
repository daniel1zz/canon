import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boundedLoop, project, sh, startNew, waitFor, ws } from "../testkit.ts";
import { isGone, processOf } from "../claims/liveness.ts";
import { enqueue, finishEntry } from "./queue/queue.ts";
import { HANDOVER_ENV, InstallWatch, installedAt, takeOver, type Handover } from "./reexec.ts";
import { LAUNCHER_ENV } from "./detach.ts";
import { NO_PARK_ENV } from "./park.ts";

// reason: these tests start the real CLI through a launcher script they replace, as installing a new canon does (BR-2704).
const TIMED = 120_000;
const CLI = join(import.meta.dir, "../../invocation/main.ts");

/** A launcher that appends `<tag> <its pid>` to `log` and runs `body`; written beside and renamed, as a release installs. */
function installLauncher(path: string, log: string, tag: string, body = `exec bun ${CLI} "$@"`): void {
  writeFileSync(`${path}.new`, `#!/bin/sh\necho "${tag} $$" >> ${log}\n${body}\n`);
  chmodSync(`${path}.new`, 0o755);
  renameSync(`${path}.new`, path);
}

const launches = (log: string) => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter((l) => l !== "").map((l) => { const [tag, pid] = l.split(" "); return { tag: tag!, pid: Number(pid) }; }) : []);

function setup(floor = "true") {
  const root = project();
  writeFileSync(join(root, "canon/config.yaml"), `floor: '${floor}'\ntests: []\nreview: none\n`);
  sh(root, "commit", "-qam", "floor");
  const s = startNew(root, "Handover");
  const dir = mkdtempSync(join(tmpdir(), "canon-launcher-"));
  const launcher = join(dir, "canon");
  const log = join(dir, "launches");
  installLauncher(launcher, log, "v1");
  return { root, s, launcher, log, dir };
}

/** An entry ahead that holds the turn and never lets go until the test finishes it: a live process, a fresh heartbeat. */
function blocker(root: string): number {
  const db = ws(root).db;
  const id = enqueue(db, join(root, "elsewhere"), null, "agent:b", processOf(process.pid)!);
  db.db.query("UPDATE queue SET state = 'landing' WHERE id = ?").run(id);
  return id;
}

function follower(cwd: string, launcher: string) {
  // reason: these are the tests of a landing that waits itself; a landing that parks with the dispatcher hands over as BR-2707 says (D-197)
  const env: Record<string, string | undefined> = { ...process.env, CANON_ACTOR: "agent:a", [LAUNCHER_ENV]: launcher, [NO_PARK_ENV]: "0" };
  delete env["CLAUDECODE"];
  return Bun.spawn(["bun", CLI, "work", "land"], { cwd, stdout: "pipe", stderr: "pipe", env });
}

async function result(p: { stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array>; exited: Promise<number> }) {
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}

const entryOf = (root: string, wt: string) => ws(root).db.db.query<{ id: number; pid: number; state: string }, [string]>("SELECT id, pid, state FROM queue WHERE worktree = ? ORDER BY id DESC LIMIT 1").get(wt);
const events = (root: string, kind: string) => ws(root).db.db.query<{ detail: string }, [string]>("SELECT detail FROM events WHERE kind = ? ORDER BY id").all(kind).map((r) => JSON.parse(r.detail) as Record<string, unknown>);

describe("a waiting background landing hands over to a newly installed canon (BR-2704)", () => {
  test("BR-2704 BR-2390 BR-2392: replacing the launcher while the landing waits starts the new one on the same entry and run; the old one exits, the follower keeps following the new one and gets its final code, and landing again follows it too", async () => {
    const h = setup();
    const block = blocker(h.root);
    const p = follower(h.s.worktree, h.launcher);
    await waitFor("the landing to queue", () => entryOf(h.root, h.s.worktree)?.state === "waiting", 60_000);
    const before = entryOf(h.root, h.s.worktree)!;
    const oldProc = processOf(before.pid)!;
    const [first] = launches(h.log);
    expect(first).toEqual({ tag: "v1", pid: before.pid });

    installLauncher(h.launcher, h.log, "v2");
    await waitFor("the new canon to take the entry over", () => entryOf(h.root, h.s.worktree)!.pid !== before.pid, 60_000);
    const after = entryOf(h.root, h.s.worktree)!;
    const second = launches(h.log)[1]!;
    expect(second).toEqual({ tag: "v2", pid: after.pid }); // the process holding the entry was started by the new launcher
    expect([after.id, after.state]).toEqual([before.id, "waiting"]); // same entry, so the same place in the queue
    await waitFor("the old landing to exit", () => isGone(oldProc) === true, 30_000);
    const [reexec] = events(h.root, "land.reexec");
    expect(reexec).toMatchObject({ entry: before.id, from_pid: before.pid, installed: h.launcher });
    const starts = events(h.root, "land.start");
    expect(starts.length).toBe(2);
    expect(starts[1]).toMatchObject({ pid: after.pid, run: starts[0]!["run"], reexec_of: before.id });
    const run = String(starts[0]!["run"]);
    expect(Number(readFileSync(join(run, "pid"), "utf8").split(/\s/)[0])).toBe(after.pid); // the follower now follows the process that took over
    expect(existsSync(join(run, "exit"))).toBe(false); // the old landing left without an exit code
    expect(p.exitCode).toBeNull(); // and the follower did not end with it

    // landing again from the worktree follows the latest land.start, the new process, instead of starting a landing (BR-2392)
    const again = follower(h.s.worktree, h.launcher);
    await Bun.sleep(3_000); // time to start a landing of its own, which it must not
    expect(again.exitCode).toBeNull();

    finishEntry(ws(h.root).db, block, "landed", "x");
    const r = await result(p);
    expect([r.code, r.err]).toEqual([0, ""]);
    const r2 = await result(again);
    expect(r2.code).toBe(0);
    expect(r2.out).toContain("landed");
    expect(events(h.root, "land.start").length).toBe(2); // neither follower started a landing of its own
    expect(r.out).toContain("handing this landing over to it at its place in the queue");
    expect(r.out).toContain(`took over queue entry ${before.id} from process ${before.pid}`);
    expect(r.out).toContain("landed");
    expect(readFileSync(join(run, "exit"), "utf8")).toBe("0");
    expect(ws(h.root).db.db.query<{ state: string }, [number]>("SELECT state FROM queue WHERE id = ?").get(before.id)!.state).toBe("landed");
  }, TIMED);

  test("BR-2704: a new canon that exits before taking the entry leaves the old landing waiting on it, says why, and is not tried again", async () => {
    const h = setup();
    const block = blocker(h.root);
    const p = follower(h.s.worktree, h.launcher);
    await waitFor("the landing to queue", () => entryOf(h.root, h.s.worktree)?.state === "waiting", 60_000);
    const before = entryOf(h.root, h.s.worktree)!;

    installLauncher(h.launcher, h.log, "bad", "exit 9");
    await waitFor("the failed handover to be recorded", () => events(h.root, "land.reexec").length > 0, 60_000);
    expect(events(h.root, "land.reexec")[0]).toMatchObject({ entry: before.id, installed: h.launcher, failed: "it exited 9 before taking the queue entry; what it said is in this landing's standard error" });
    await Bun.sleep(5_000); // more than two polls: the same file is not tried again
    expect(launches(h.log).map((l) => l.tag)).toEqual(["v1", "bad"]);
    const still = entryOf(h.root, h.s.worktree)!;
    expect([still.id, still.pid, still.state]).toEqual([before.id, before.pid, "waiting"]);
    expect(processOf(before.pid)).toBeDefined();
    expect(events(h.root, "land.start").length).toBe(1);

    finishEntry(ws(h.root).db, block, "landed", "x");
    const r = await result(p);
    expect(r.code).toBe(0);
    expect(r.out).toContain("the newly installed canon did not take this landing over: it exited 9 before taking the queue entry");
    expect(r.out).toContain("landed");
  }, TIMED);

  test("BR-2704 BR-2022: a new canon that cannot take the entry over (the handover names another branch) exits 4, and the old landing keeps waiting on it", async () => {
    const h = setup();
    const block = blocker(h.root);
    const p = follower(h.s.worktree, h.launcher);
    await waitFor("the landing to queue", () => entryOf(h.root, h.s.worktree)?.state === "waiting", 60_000);
    const before = entryOf(h.root, h.s.worktree)!;

    // reason: a real new canon whose handover does not match this landing, so it runs its take-over check and refuses (BR-2704)
    const retarget = `const f = process.env.${HANDOVER_ENV}; await Bun.write(f, JSON.stringify({ ...(await Bun.file(f).json()), branch: "elsewhere" }));`;
    installLauncher(h.launcher, h.log, "v2", `bun -e '${retarget}'\nexec bun ${CLI} "$@"`);
    await waitFor("the failed handover to be recorded", () => events(h.root, "land.reexec").length > 0, 60_000);
    // the real new canon ran its take-over check and refused: exit 4 is an environment error, not a refusal (BR-2022)
    expect(events(h.root, "land.reexec")).toEqual([{ entry: before.id, installed: h.launcher, failed: "it exited 4 before taking the queue entry; what it said is in this landing's standard error" }]);
    const [, second] = launches(h.log);
    expect(second?.tag).toBe("v2");
    const still = entryOf(h.root, h.s.worktree)!;
    expect([still.id, still.pid, still.state]).toEqual([before.id, before.pid, "waiting"]);
    expect(events(h.root, "land.start").length).toBe(1);
    const run = String(events(h.root, "land.start")[0]!["run"]);
    expect(existsSync(join(run, "exit"))).toBe(false); // the run is still the old landing's, which writes its code at the end
    expect(readFileSync(join(run, "err"), "utf8")).toContain(`did not take over the landing waiting as process ${before.pid}: the handover is for branch elsewhere, but ${sh(h.s.worktree, "rev-parse", "--abbrev-ref", "HEAD").trim()} is checked out`);

    finishEntry(ws(h.root).db, block, "landed", "x");
    const r = await result(p);
    expect(r.code).toBe(0);
    expect(r.out).toContain("the newly installed canon did not take this landing over: it exited 4 before taking the queue entry");
    expect(r.out).toContain("landed");
    expect(readFileSync(join(run, "exit"), "utf8")).toBe("0");
  }, TIMED);

  test("BR-2704 BR-2022: a new canon acting as another actor is refused by the claim renewal before the take-over check, exits 5, and the old landing keeps waiting on it", async () => {
    const h = setup();
    const block = blocker(h.root);
    const p = follower(h.s.worktree, h.launcher);
    await waitFor("the landing to queue", () => entryOf(h.root, h.s.worktree)?.state === "waiting", 60_000);
    const before = entryOf(h.root, h.s.worktree)!;

    installLauncher(h.launcher, h.log, "v2", `CANON_ACTOR=agent:z exec bun ${CLI} "$@"`);
    await waitFor("the failed handover to be recorded", () => events(h.root, "land.reexec").length > 0, 60_000);
    // a claim held by another actor is a claim conflict, 5, not the environment error 4 of a refused take-over (BR-2022)
    expect(events(h.root, "land.reexec")).toEqual([{ entry: before.id, installed: h.launcher, failed: "it exited 5 before taking the queue entry; what it said is in this landing's standard error" }]);
    expect(launches(h.log).map((l) => l.tag)).toEqual(["v1", "v2"]);
    const still = entryOf(h.root, h.s.worktree)!;
    expect([still.id, still.pid, still.state]).toEqual([before.id, before.pid, "waiting"]);
    expect(events(h.root, "land.start").length).toBe(1);
    const run = String(events(h.root, "land.start")[0]!["run"]);
    expect(existsSync(join(run, "exit"))).toBe(false);
    const said = readFileSync(join(run, "err"), "utf8");
    expect(said).toContain("canon: land refused (claimed): ");
    expect(said).not.toContain("did not take over the landing waiting as process"); // it never reached the take-over check

    finishEntry(ws(h.root).db, block, "landed", "x");
    const r = await result(p);
    expect(r.code).toBe(0);
    expect(r.out).toContain("the newly installed canon did not take this landing over: it exited 5 before taking the queue entry");
    expect(r.out).toContain("landed");
    expect(readFileSync(join(run, "exit"), "utf8")).toBe("0");
  }, TIMED);

  test("BR-2704: a landing that has its turn and runs its floor does not hand over; it lands with the canon it started with", async () => {
    const base = join(mkdtempSync(join(tmpdir(), "canon-held-")), "f");
    const h = setup(`echo $$ > ${base}.pid; ${boundedLoop(`[ ! -e ${base}.release ]`)}`);
    const p = follower(h.s.worktree, h.launcher);
    await waitFor("the floor to run", () => existsSync(`${base}.pid`), 60_000);
    installLauncher(h.launcher, h.log, "v2");
    await Bun.sleep(5_000); // more than two polls of a waiting landing
    writeFileSync(`${base}.release`, "");
    const r = await result(p);
    expect(r.code).toBe(0);
    expect(launches(h.log).map((l) => l.tag)).toEqual(["v1"]);
    expect(events(h.root, "land.reexec")).toEqual([]);
  }, TIMED);
});

describe("noticing a new canon and taking an entry over (BR-2704)", () => {
  test("BR-2704: the watch answers a replaced file once it looked the same twice, and never a file it failed with", () => {
    const dir = mkdtempSync(join(tmpdir(), "canon-watch-"));
    const file = join(dir, "canon");
    writeFileSync(file, "one");
    const w = new InstallWatch(installedAt(file)!);
    expect(w.due()).toBeUndefined();
    writeFileSync(`${file}.new`, "two");
    renameSync(`${file}.new`, file);
    expect(w.due()).toBeUndefined(); // seen once
    const due = w.due();
    expect(due?.ino).toBe(installedAt(file)!.ino);
    w.failed(due!);
    expect([w.due(), w.due()]).toEqual([undefined, undefined]);
    writeFileSync(`${file}.new`, "three!");
    renameSync(`${file}.new`, file);
    expect([w.due(), w.due()?.size]).toEqual([undefined, 6]);
  });

  test("BR-2704 BR-2142: taking over moves the waiting entry and the claim bound to the old lander in one step, and refuses an entry in a batch", () => {
    const root = project();
    const s = startNew(root, "Take over");
    const w = ws(s.worktree);
    const me = processOf(process.pid)!;
    const old = { pid: me.pid, start: "Thu Jan  1 00:00:00 1970" };
    const id = enqueue(w.db, w.root, s.change, w.actor, old);
    w.db.db.query("UPDATE claims SET pid = ?, pid_start = ? WHERE worktree = ?").run(old.pid, old.start, w.root);
    const branch = sh(s.worktree, "rev-parse", "--abbrev-ref", "HEAD").trim();
    const h: Handover = { v: 1, entry: id, from: old, actor: w.actor, worktree: w.root, subject: s.change, branch, close: false, prior: { pid: 7, pid_start: "p" }, deadline: 1, queued: 0, build: "old", installed: "/x/canon" };

    w.db.db.query("UPDATE queue SET batch = 99 WHERE id = ?").run(id);
    const refused = takeOver(w, h, { subject: s.change, branch, lander: me, run: "/r" });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect([refused.error.code, refused.error.message]).toEqual(["io", `queue entry ${id} is no longer waiting for process ${old.pid}: it is in the batch of entry 99`]);
    expect(w.db.db.query<{ pid_start: string }, [number]>("SELECT pid_start FROM queue WHERE id = ?").get(id)!.pid_start).toBe(old.start);

    w.db.db.query("UPDATE queue SET batch = NULL WHERE id = ?").run(id);
    const taken = takeOver(w, h, { subject: s.change, branch, lander: me, run: "/r" });
    expect(taken.ok).toBe(true);
    if (taken.ok) expect([taken.value.entry, taken.value.binding?.lander, taken.value.binding?.prior, taken.value.deadline]).toEqual([id, me, { pid: 7, pid_start: "p" }, 1]);
    expect(w.db.db.query<{ pid_start: string }, [number]>("SELECT pid_start FROM queue WHERE id = ?").get(id)!.pid_start).toBe(me.start);
    expect(w.db.db.query<{ pid_start: string }, [string]>("SELECT pid_start FROM claims WHERE worktree = ?").get(w.root)!.pid_start).toBe(me.start);
    expect(events(root, "land.reexec")).toEqual([{ entry: id, from_pid: old.pid, from_pid_start: old.start, from_build: "old", installed: "/x/canon" }]);

    const wrongActor = takeOver(w, { ...h, actor: "agent:z" }, { subject: s.change, branch, lander: me, run: "/r" });
    expect(wrongActor.ok ? "" : wrongActor.error.message).toBe(`the handover is for agent:z, but this process acts as ${w.actor}`);
  });
});
