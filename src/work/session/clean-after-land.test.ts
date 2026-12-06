import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { land } from "../land/land.ts";
import { renderAfterLandAll, waitAfterLand } from "../hooks/after-land.ts";
import { FAST, project, quiet, sh, startNew, ws } from "../testkit.ts";
import { git } from "../../kernel/git.ts";
import { handoffs } from "./handoffs.ts";
import { start, stop } from "./session.ts";
import { CLEAN_AFTER_LAND_ENV, cleanAfterLanding } from "./clean-after-land.ts";

// reason: the stop --release cases spawn the CLI, which under load can take seconds per run (C-111)
setDefaultTimeout(60_000);

async function landed(root: string, title: string) {
  const s = startNew(root, title);
  const out = await land(ws(s.worktree), { ...FAST, finish: true }, quiet);
  if (out.kind !== "landed") throw new Error(`expected landed, got ${out.kind}`);
  return s;
}

/** A process whose current directory is `dir`, as a landing's shell would be. */
const sitIn = (dir: string, seconds: number) => Bun.spawn(["sleep", String(seconds)], { cwd: dir, stdout: "ignore", stderr: "ignore", stdin: "ignore" });

const subjectOf = (worktree: string) => worktree.split("/").pop()!;

describe("the landed worktree removed after land --finish (BR-2486)", () => {
  test("BR-2486, BR-2167: land --finish says the worktree is removed in the background, and canon work after-land --wait waits for the removal and reports it removed", async () => {
    const root = project();
    const s = startNew(root, "Removed after landing");
    const said: string[] = [];
    process.env[CLEAN_AFTER_LAND_ENV] = "1";
    let out: Awaited<ReturnType<typeof land>>;
    try {
      out = await land(ws(s.worktree), { ...FAST, finish: true }, (l) => said.push(l));
    } finally {
      process.env[CLEAN_AFTER_LAND_ENV] = "0";
    }
    expect(out.kind).toBe("landed");
    const subject = subjectOf(s.worktree);
    expect(said.join("\n")).toContain(`${subject}'s worktree is removed in the background once nothing runs inside it`);
    expect(said.join("\n")).not.toContain("once you have left it");
    // with no change named, after-land finds the latest removal (BR-2486)
    const r = await waitAfterLand(ws(root), undefined, 25_000, 200);
    expect(r.clean?.done).toBe(true);
    const text = renderAfterLandAll(r);
    expect(text).toContain("removal of the landed worktree");
    expect(text).toContain(`removed ${s.worktree}`);
    expect(existsSync(s.worktree)).toBe(false);
  });

  test.skipIf(process.platform === "linux")("BR-2486: a process still inside is waited for; once it exits the worktree is removed", async () => {
    const root = project();
    const s = await landed(root, "Shell inside");
    const p = sitIn(s.worktree, 1);
    const said: string[] = [];
    const r = await cleanAfterLanding(ws(root), (l) => said.push(l), subjectOf(s.worktree), [500, 1000, 2000, 4000]);
    await p.exited;
    if (!r.ok) throw new Error(r.error.message);
    expect(r.value.removed).toEqual([s.worktree]);
    // reason: a landed worktree goes into the worktree pool while it has room, and the line says so (BR-2703)
    expect(said).toEqual([`removed ${s.worktree} (into the worktree pool, for the next start to reuse)`]);
  });

  test.skipIf(process.platform === "linux")("BR-2486: a process that stays inside past the last try keeps the worktree, saying so and how to remove it later", async () => {
    const root = project();
    const s = await landed(root, "Shell stays");
    const p = sitIn(s.worktree, 20);
    try {
      const said: string[] = [];
      const r = await cleanAfterLanding(ws(root), (l) => said.push(l), subjectOf(s.worktree), [50, 50]);
      if (!r.ok) throw new Error(r.error.message);
      expect(r.value.removed).toEqual([]);
      expect(said.join("\n")).toContain(`kept ${s.worktree}: in use by`);
      expect(said.join("\n")).toContain(`run canon work clean ${subjectOf(s.worktree)} once you have left it`);
      expect(existsSync(s.worktree)).toBe(true);
    } finally {
      p.kill();
    }
  });

  test("BR-2486: a worktree kept for another reason than a process is kept at once, with that reason", async () => {
    const root = project();
    const s = await landed(root, "Left a file");
    writeFileSync(join(s.worktree, "draft.txt"), "x\n");
    const said: string[] = [];
    const started = Date.now();
    const r = await cleanAfterLanding(ws(root), (l) => said.push(l), subjectOf(s.worktree), [60_000]);
    if (!r.ok) throw new Error(r.error.message);
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(said).toEqual([`kept ${s.worktree}: uncommitted changes`]);
  });
});

const MAIN = join(import.meta.dir, "../../invocation/main.ts");

/** `canon work <args>` run inside `cwd` as agent:a, as a session stops in its own worktree. */
function work(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["bun", MAIN, "work", ...args], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CANON_ACTOR: "agent:a" } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

/** A started change with one commit of its own that main does not have. */
function withCommit(root: string, title: string) {
  const s = startNew(root, title);
  writeFileSync(join(s.worktree, "work.txt"), "done so far\n");
  sh(s.worktree, "add", "work.txt");
  sh(s.worktree, "commit", "-qm", "work so far");
  return { ...s, tip: sh(s.worktree, "rev-parse", "HEAD") };
}

const hasBranch = (root: string, branch: string) => git(root, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).ok;

describe("stop --release removes the stopped change's worktree and keeps its branch (BR-2025, #315)", () => {
  test("BR-2025: a clean change with unlanded commits: the worktree is removed, the branch and handoff stay, and canon work start checks it out again with its commits", () => {
    const root = project();
    const s = withCommit(root, "Released");
    const r = work(s.worktree, "stop", "--reason", "partial", "--release", "--next", "write the test");
    expect(r.code).toBe(0);
    expect(r.out).toContain(`${s.change}: removed its worktree ${s.worktree}; its branch is kept, and canon work start ${s.change} checks it out again`);
    expect(existsSync(s.worktree)).toBe(false);
    expect(hasBranch(root, s.branch)).toBe(true);
    expect(sh(root, "rev-parse", s.branch)).toBe(s.tip);
    expect(handoffs(ws(root).db).map((h) => [h.subject, h.next])).toEqual([[s.change, "write the test"]]);
    const again = start(ws(root), { change: s.change }, quiet);
    if (!again.ok) throw new Error(again.error.message);
    expect(again.value.worktree).toBe(s.worktree);
    expect(again.value.created).toBe(true);
    expect(sh(s.worktree, "rev-parse", "HEAD")).toBe(s.tip);
    expect(readFileSync(join(s.worktree, "work.txt"), "utf8")).toBe("done so far\n");
    const brief = Bun.spawnSync(["bun", MAIN, "brief"], { cwd: s.worktree, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CANON_ACTOR: "agent:a" } });
    expect(brief.stdout.toString()).toContain("next — write the test");
  });

  test("BR-2025, BR-2019: uncommitted changes keep the worktree, saying why", () => {
    const root = project();
    const s = withCommit(root, "Left a draft");
    writeFileSync(join(s.worktree, "draft.txt"), "x\n");
    const r = work(s.worktree, "stop", "--reason", "partial", "--release", "--next", "go on");
    expect(r.code).toBe(0);
    expect(r.out).toContain(`${s.change}: kept its worktree ${s.worktree}: uncommitted changes`);
    expect(existsSync(join(s.worktree, "draft.txt"))).toBe(true);
    expect(hasBranch(root, s.branch)).toBe(true);
  });

  test("BR-2025, BR-2019: an ignored file that cannot be regenerated keeps the worktree, naming it", () => {
    const root = project();
    const s = withCommit(root, "Has env");
    writeFileSync(join(s.worktree, ".gitignore"), ".env\n");
    sh(s.worktree, "add", ".gitignore");
    sh(s.worktree, "commit", "-qm", "ignore .env");
    writeFileSync(join(s.worktree, ".env"), "SECRET=1\n");
    const r = work(s.worktree, "stop", "--reason", "partial", "--release", "--next", "go on");
    expect(r.code).toBe(0);
    expect(r.out).toContain(`${s.change}: kept its worktree ${s.worktree}: ignored files that cannot be regenerated: .env`);
    expect(existsSync(join(s.worktree, ".env"))).toBe(true);
  });

  test("BR-2025: a plain stop keeps the worktree and says nothing of removing it", () => {
    const root = project();
    const s = withCommit(root, "Kept");
    const r = work(s.worktree, "stop", "--reason", "partial", "--next", "go on");
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("worktree");
    expect(existsSync(join(s.worktree, "work.txt"))).toBe(true);
  });

  test.skipIf(process.platform === "linux")("BR-2025, BR-2486: with the shell that ran stop --release still inside, the worktree is removed in the background once it leaves, and the branch stays", async () => {
    const root = project();
    const s = withCommit(root, "Shell ran stop");
    const p = sitIn(s.worktree, 2);
    const r = Bun.spawnSync(["bun", MAIN, "work", "stop", "--reason", "partial", "--release", "--next", "go on"], { cwd: s.worktree, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CANON_ACTOR: "agent:a", [CLEAN_AFTER_LAND_ENV]: "1" } });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toContain(`${s.change}: its worktree ${s.worktree} is removed in the background once nothing runs inside it (log: `);
    expect(r.stdout.toString()).toContain(`its branch is kept, and canon work start ${s.change} checks it out again`);
    await p.exited;
    const done = await waitAfterLand(ws(root), s.change, 30_000, 200);
    expect(done.clean?.done).toBe(true);
    expect(done.clean?.lines).toContain(`removed ${s.worktree}; its branch is kept, and canon work start ${s.change} checks it out again`);
    expect(existsSync(s.worktree)).toBe(false);
    expect(sh(root, "rev-parse", s.branch)).toBe(s.tip);
  });

  test.skipIf(process.platform === "linux")("BR-2025, BR-2486: --after-release waits for a process inside, then removes the released worktree with unlanded commits and keeps its branch; a plain clean keeps it", async () => {
    const root = project();
    const s = withCommit(root, "Shell inside");
    expect(work(s.worktree, "stop", "--reason", "partial", "--next", "go on").code).toBe(0);
    // the claim is still held after a plain stop: neither removes it
    const held = await cleanAfterLanding(ws(root), quiet, s.change, [], true);
    if (!held.ok) throw new Error(held.error.message);
    expect(held.value.kept).toEqual([`${s.worktree}: claimed`]);
    ws(root).db.db.query("DELETE FROM claims").run();
    const plain = await cleanAfterLanding(ws(root), quiet, s.change, []);
    if (!plain.ok) throw new Error(plain.error.message);
    expect(plain.value.kept).toEqual([`${s.worktree}: 2 commit(s) not on main`]);
    const p = sitIn(s.worktree, 1);
    const said: string[] = [];
    const r = await cleanAfterLanding(ws(root), (l) => said.push(l), s.change, [500, 1000, 2000, 4000], true);
    await p.exited;
    if (!r.ok) throw new Error(r.error.message);
    expect(said).toEqual([`removed ${s.worktree}; its branch is kept, and canon work start ${s.change} checks it out again`]);
    expect(existsSync(s.worktree)).toBe(false);
    expect(sh(root, "rev-parse", s.branch)).toBe(s.tip);
  });
});

/** A change written on main, as a planned change is, with the given title. */
function onMain(root: string, id: string, title: string) {
  mkdirSync(join(root, "canon/changes"), { recursive: true });
  writeFileSync(join(root, `canon/changes/${id}.md`), `---\nid: ${id}\ntitle: ${title}\nstatus: open\n---\n## 为什么\n\nPlanned.\n`);
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", `plan ${id}: ${title}`);
}

describe("a change on main resumes on the branch it has (BR-2038, BR-2025)", () => {
  test("BR-2038: released with its worktree removed, then retitled on main: canon work start checks out its original branch with its commits", () => {
    const root = project();
    onMain(root, "C-1", "Old title");
    const first = start(ws(root), { change: "C-1" }, quiet);
    if (!first.ok) throw new Error(first.error.message);
    const s = first.value;
    expect(s.branch).toBe("change/C-1-old-title");
    writeFileSync(join(s.worktree, "work.txt"), "done so far\n");
    sh(s.worktree, "add", "work.txt");
    sh(s.worktree, "commit", "-qm", "work so far");
    const tip = sh(s.worktree, "rev-parse", "HEAD");
    expect(work(s.worktree, "stop", "--reason", "partial", "--release", "--next", "go on").code).toBe(0);
    expect(existsSync(s.worktree)).toBe(false);
    onMain(root, "C-1", "New title");
    const again = start(ws(root), { change: "C-1" }, quiet);
    if (!again.ok) throw new Error(again.error.message);
    expect(again.value.branch).toBe("change/C-1-old-title");
    expect(sh(again.value.worktree, "rev-parse", "HEAD")).toBe(tip);
    expect(readFileSync(join(again.value.worktree, "work.txt"), "utf8")).toBe("done so far\n");
    expect(hasBranch(root, "change/C-1-new-title")).toBe(false);
  });

  test("BR-2038, BR-2293: with two branches of the change and no worktree to tell them apart, start refuses with exit 2 naming both; with its worktree still there, start takes that one's branch", () => {
    const root = project();
    onMain(root, "C-1", "Old title");
    const first = start(ws(root), { change: "C-1" }, quiet);
    if (!first.ok) throw new Error(first.error.message);
    sh(root, "branch", "change/C-1-stray", "main");
    // released without removing the worktree: the worktree the claim named says which branch is the change's
    expect(stop(ws(first.value.worktree), "go on", undefined, true, { reason: "partial" }).ok).toBe(true);
    const kept = start(ws(root), { change: "C-1" }, quiet);
    if (!kept.ok) throw new Error(kept.error.message);
    expect(kept.value.branch).toBe("change/C-1-old-title");
    expect(stop(ws(first.value.worktree), "go on", undefined, true, { reason: "partial" }).ok).toBe(true);
    sh(root, "worktree", "remove", first.value.worktree);
    const r = work(root, "start", "C-1");
    expect(r.code).toBe(2);
    expect(r.err).toContain("C-1 has more than one branch (change/C-1-old-title, change/C-1-stray)");
    expect(existsSync(first.value.worktree)).toBe(false);
  });
});
