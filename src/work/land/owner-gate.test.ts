import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAST, project, quiet, sh, startNew, waitFor, ws } from "../testkit.ts";
import { enqueue, finishEntry, tryTurn } from "./queue/queue.ts";
import { land } from "./land.ts";
import { approvalOf, gateRefusal, recordVerdict, type Verdict } from "./owner-gate.ts";
import { agenda, dueList, type Readings } from "../reminders/agenda.ts";

// reason: each case lands or spawns canon several times; a loaded machine took longer than bun's 5 s default
setDefaultTimeout(60_000);

const MAIN = join(import.meta.dir, "../../invocation/main.ts");
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) { rmSync(root, { recursive: true, force: true }); rmSync(`${root}.worktrees`, { recursive: true, force: true }); } });
const CALM: Readings = () => ({ memory: { tight: false, text: "memory pressure normal" }, machine: { load5: 1, cpus: 8 } });
const must = <T>(r: { ok: true; value: T } | { ok: false; error: { message: string } }): T => { if (!r.ok) throw new Error(r.error.message); return r.value; };
function cli(cwd: string, actor: string, args: readonly string[]) {
  const p = Bun.spawnSync(["bun", MAIN, ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, CANON_ACTOR: actor, CANON_MACHINE: "normal,1,8", CANON_MACHINE_DIR: mkdtempSync(join(tmpdir(), "canon-machine-")) } });
  return { code: p.exitCode, text: p.stdout.toString() + p.stderr.toString() };
}

/** A change agent:s1 holds whose file carries `owner_gate` (or `front` instead), committed on its branch. */
function gated(front = 'owner_gate: "设计稿"\n') {
  const root = project(); roots.push(root);
  writeFileSync(join(root, "canon/product.md"), "# Product\n\nShared work.\n");
  sh(root, "add", "-A"); sh(root, "commit", "-qm", "product");
  const s = startNew(root, "Design draft", "agent:s1");
  const dir = join(s.worktree, "canon/changes");
  const path = join(dir, readdirSync(dir).find((p) => p.startsWith(`${s.change}-`) || p === `${s.change}.md`)!);
  // reason: startNew states owner_gate as none (BR-2620); this fixture replaces it with the gate under test
  writeFileSync(path, readFileSync(path, "utf8").replace(/owner_gate: .*\n/, "").replace("status: open\n", `status: open\n${front}`));
  writeFileSync(join(s.worktree, "draft.md"), "draft\n");
  sh(s.worktree, "add", "-A"); sh(s.worktree, "commit", "-qm", "draft");
  return { root, ...s };
}
/** The owner's verdict on `subject`, recorded by the main session as canon approve or canon reject does (BR-2725). */
function verdict(root: string, subject: string, v: Verdict) {
  const w = ws(root, "agent:s2");
  expect(recordVerdict(w.db, "agent:s2", subject, v).ok).toBe(true);
  w.db.close();
}
const finish = (wt: string, actor = "agent:s1") => land(ws(wt, actor), { ...FAST, finish: true }, quiet);

test("BR-2615: owner_gate is a non-empty text or none: <reason>; empty, not text or a none without reason is file-invalid", () => {
  for (const [front, bad] of [['owner_gate: "设计稿"\n', false], ['owner_gate: "none: 内部工具"\n', false], ['owner_gate: "  "\n', true], ["owner_gate: true\n", true], ['owner_gate: "none:"\n', true]] as const) {
    const f = gated(front);
    const r = cli(f.worktree, "agent:s1", ["check"]);
    expect(r.text.includes("`owner_gate` must be a non-empty text")).toBe(bad);
  }
});

test("BR-2615 BR-2623 BR-2616 BR-2617: owner_gate none: <reason> is no gate: no agenda item, and land --finish does not wait for the owner", async () => {
  const f = gated('owner_gate: "none: 内部工具"\n');
  expect(dueList(must(agenda(ws(f.root, "agent:s2"), { read: CALM }))).some((i) => i.key === `owner-gate:${f.change}`)).toBe(false);
  expect(await finish(f.worktree)).toMatchObject({ kind: "landed", finished: true });
});

test("BR-2616: land --finish waits for the latest canon approve; the refusal names the gate, that nothing is recorded or the latest word was no, and canon approve, and makes no close commit and no queue entry; a later reject revokes; without --finish it lands", async () => {
  const f = gated();
  const head = sh(f.worktree, "rev-parse", "HEAD");
  const none = await finish(f.worktree);
  expect(none).toMatchObject({ kind: "refused", reason: "owner-gate" });
  expect(sh(f.worktree, "rev-parse", "HEAD")).toBe(head);
  expect(sh(f.worktree, "status", "--porcelain")).toBe("");
  expect(ws(f.root).db.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM queue WHERE subject = ?").get(f.change)!.n).toBe(0);
  expect(none.kind === "refused" && none.message).toContain("no approval is recorded");
  expect(none.kind === "refused" && none.message).toContain(`once they approve run canon approve ${f.change}`);
  verdict(f.root, `${f.change}0`, "approve"); // another change
  expect(await finish(f.worktree)).toMatchObject({ kind: "refused", reason: "owner-gate" });
  verdict(f.root, f.change, "approve");
  verdict(f.root, f.change, "reject");
  const no = await finish(f.worktree);
  expect(no.kind === "refused" && no.message).toContain("the owner's latest word was no");
  expect(await land(ws(f.worktree, "agent:s1"), FAST, quiet)).toMatchObject({ kind: "landed", finished: false });
  verdict(f.root, f.change, "approve");
  expect(await finish(f.worktree)).toMatchObject({ kind: "landed", finished: true });
});

test("BR-2616: an approve question answered 批准 is no approval; once recorded, an approval survives a reworded owner_gate", async () => {
  const f = gated();
  const w = ws(f.root);
  const now = new Date().toISOString();
  w.db.db.query("INSERT INTO questions(subject, asked_by, question, options, answer, answered_by, asked_at, answered_at) VALUES (NULL, 'agent:s1', ?, '[]', '批准', 'human:dz', ?, ?)").run(`approve ${f.change}: 设计稿?`, now, now);
  expect(approvalOf(w.db, f.change).approved).toBe(false);
  verdict(f.root, f.change, "approve");
  const path = join(f.worktree, "canon/changes", readdirSync(join(f.worktree, "canon/changes")).find((p) => p.startsWith(f.change))!);
  writeFileSync(path, readFileSync(path, "utf8").replace('owner_gate: "设计稿"', 'owner_gate: "设计稿（含封面）"'));
  sh(f.worktree, "add", "-A"); sh(f.worktree, "commit", "-qm", "reworded gate");
  expect(await finish(f.worktree)).toMatchObject({ kind: "landed", finished: true });
});

test("BR-2616: an approval revoked while the landing waits in the queue refuses it at its turn, main unchanged; one not revoked lands", async () => {
  for (const revoke of [true, false]) {
    const f = gated();
    verdict(f.root, f.change, "approve");
    const other = ws(f.root, "agent:b");
    const ahead = enqueue(other.db, "/elsewhere", "C-99", "agent:b");
    expect(tryTurn(other.db, ahead).mine).toBe(true);
    const pending = land(ws(f.worktree, "agent:s1"), { ...FAST, finish: true, timeoutMs: 60_000 }, quiet);
    await waitFor("waiting change", () => !!other.db.db.query("SELECT 1 FROM queue WHERE worktree=? AND state='waiting'").get(f.worktree));
    if (revoke) verdict(f.root, f.change, "reject");
    const before = sh(f.root, "rev-parse", "main");
    finishEntry(other.db, ahead, "landed", "ok");
    const r = await pending;
    if (revoke) {
      expect(r).toMatchObject({ kind: "refused", reason: "owner-gate" });
      expect(r.kind === "refused" && r.message).toContain("the owner's latest word was no");
      expect(sh(f.root, "rev-parse", "main")).toBe(before);
    } else expect(r).toMatchObject({ kind: "landed", finished: true });
  }
});

test("BR-2725: canon approve and canon reject record the verdict with no text; a worker (1), a change without owner_gate or with none (2), an unknown change or line (3) record nothing", () => {
  const f = gated();
  const count = () => ws(f.root).db.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM events WHERE kind IN ('owner.approve','owner.reject')").get()!.n;
  expect(cli(f.root, "agent:s1:w1", ["approve", f.change]).code).toBe(1);
  expect(cli(f.root, "agent:s2", ["approve", "C-999"]).code).toBe(3);
  expect(cli(f.root, "agent:s2", ["approve", "line-nope"]).code).toBe(3);
  const plain = startNew(f.root, "No gate", "agent:s3");
  expect(cli(f.root, "agent:s2", ["approve", plain.change]).code).toBe(2);
  expect(count()).toBe(0);
  const ok = cli(f.root, "agent:s2", ["approve", f.change]);
  expect(ok.code).toBe(0);
  expect(ok.text).toContain(`${f.change}: the owner's approval is recorded`);
  const row = ws(f.root).db.db.query<{ actor: string; detail: string }, [string]>("SELECT actor, detail FROM events WHERE kind = 'owner.approve' AND subject = ?").get(f.change)!;
  expect([row.actor, row.detail]).toEqual(["agent:s2", "{}"]);
  expect(approvalOf(ws(f.root).db, f.change).approved).toBe(true);
  expect(cli(f.root, "agent:s2", ["reject", f.change]).code).toBe(0);
  expect(approvalOf(ws(f.root).db, f.change)).toMatchObject({ approved: false, latest: { verdict: "reject", actor: "agent:s2" } });
});

test("BR-2616: a worker refused for the owner gate is told it cannot record the owner's approval and hands the change back", () => {
  const msg = gateRefusal(["C", 9].join("-"), "设计稿", { approved: false }, true);
  expect(msg).toContain("canon work stop --reason owner");
  expect(gateRefusal(["C", 9].join("-"), "设计稿", { approved: false }, false)).not.toContain("canon work stop --reason owner");
});

test("BR-2617: until approved the main session's agenda says to show it and run canon approve, and names a latest no; approved, it is gone; a worker's agenda has no such item", () => {
  const f = gated();
  const item = () => dueList(must(agenda(ws(f.root, "agent:s2"), { read: CALM }))).find((i) => i.key === `owner-gate:${f.change}`);
  expect(item()!.summary).toBe(`${f.change} needs the owner's approval of: 设计稿; show it when it is ready`);
  expect(item()!.next).toBe(`canon approve ${f.change}`);
  verdict(f.root, f.change, "reject");
  expect(item()!.summary).toBe(`${f.change} needs the owner's approval of: 设计稿; show it when it is ready; the owner's latest word was no`);
  verdict(f.root, f.change, "approve");
  expect(item()).toBeUndefined();
  expect(dueList(must(agenda(ws(f.root, "agent:s1:w1"), { read: CALM }))).some((i) => i.kind === "owner-gate")).toBe(false);
});

test("BR-2618: delegating a gated change not approved says the worker cannot finish it; approved, it does not", () => {
  const f = gated();
  expect(cli(f.worktree, "agent:s1", ["work", "stop", "--reason", "partial", "--next", "x", "--release"]).code).toBe(0);
  const r = cli(f.root, "agent:s1", ["work", "delegate", f.change, "--to", "w1"]);
  expect(r.code).toBe(0);
  expect(r.text).toContain(`owner gate: ${f.change} needs the owner's approval of "设计稿" before it can finish`);
  verdict(f.root, f.change, "approve");
  const again = cli(f.root, "agent:s1", ["work", "delegate", f.change, "--to", "w1"]);
  expect(again.code).toBe(0);
  expect(again.text).not.toContain("owner gate:");
});

/** A gated change `actor` holds in `root`, committed on its branch with `file`. */
function gatedIn(root: string, title: string, actor: string, file: string) {
  const s = startNew(root, title, actor);
  const dir = join(s.worktree, "canon/changes");
  const path = join(dir, readdirSync(dir).find((p) => p.startsWith(`${s.change}-`) || p === `${s.change}.md`)!);
  writeFileSync(path, readFileSync(path, "utf8").replace(/owner_gate: .*\n/, "").replace("status: open\n", 'status: open\nowner_gate: "设计稿"\n'));
  writeFileSync(join(s.worktree, file), `${file}\n`);
  sh(s.worktree, "add", "-A"); sh(s.worktree, "commit", "-qm", file);
  return s;
}

test("BR-2616 BR-2172 BR-2173: a batch landing checks again, at its turn, each gated change it newly closes on that change's own current answer: the one revoked while waiting is refused, the other lands", async () => {
  for (const revoked of ["leader", "member"] as const) {
    const root = project(); roots.push(root);
    writeFileSync(join(root, "canon/product.md"), "# Product\n\nShared work.\n");
    writeFileSync(join(root, "canon/config.yaml"), "floor: test ! -e FAIL\ntests: []\nreview: none\nland_batch_max: 3\n");
    sh(root, "add", "-A"); sh(root, "commit", "-qm", "product and batches");
    const a = gatedIn(root, "Leader draft", "agent:s1", "a.md");
    const b = gatedIn(root, "Member draft", "agent:s2", "b.md");
    for (const c of [a, b]) verdict(root, c.change, "approve");
    const other = ws(root, "agent:b");
    const ahead = enqueue(other.db, "/elsewhere", "C-99", "agent:b");
    expect(tryTurn(other.db, ahead).mine).toBe(true);
    const waiting = (wt: string) => !!other.db.db.query("SELECT 1 FROM queue WHERE worktree=? AND state='waiting'").get(wt);
    const first = land(ws(a.worktree, "agent:s1"), { ...FAST, finish: true, timeoutMs: 60_000 }, quiet);
    await waitFor("leader waiting", () => waiting(a.worktree));
    const second = land(ws(b.worktree, "agent:s2"), { ...FAST, finish: true, timeoutMs: 60_000 }, quiet);
    await waitFor("member waiting", () => waiting(b.worktree));
    const gone = revoked === "leader" ? a : b;
    verdict(root, gone.change, "reject");
    finishEntry(other.db, ahead, "landed", "ok");
    const [ra, rb] = await Promise.all([first, second]);
    const [refused, landed] = revoked === "leader" ? [ra, rb] : [rb, ra];
    expect(refused).toMatchObject({ kind: "refused", reason: "owner-gate" });
    expect(refused.kind === "refused" && refused.message).toContain("the owner's latest word was no");
    expect(landed).toMatchObject({ kind: "landed", finished: true });
    const log = sh(root, "log", "--format=%s", "main");
    expect(log).toContain(`canon: close ${revoked === "leader" ? b.change : a.change}`);
    expect(log).not.toContain(`canon: close ${gone.change}`);
    // reason: a member refused in the leader's batch goes back to the queue and is refused on its own turn (BR-2173); the batch ran
    const drops = other.db.db.query<{ subject: string | null; detail: string }, []>("SELECT subject, detail FROM events WHERE kind = 'batch.drop'").all().map((e) => ({ subject: e.subject, ...(JSON.parse(e.detail) as { reason: string; step?: string }) }));
    expect(drops).toEqual([expect.objectContaining(revoked === "member" ? { subject: b.change, reason: "steps", step: "owner-gate" } : { subject: b.change, reason: "leader-refused" })]);
  }
});

test("BR-2616 BR-2634: an approval revoked while the landing's floor runs refuses it just before main moves, main unchanged; one not withdrawn lands", async () => {
  for (const revoke of [true, false]) {
    const f = gated();
    const sync = mkdtempSync(join(tmpdir(), "canon-floor-sync-"));
    roots.push(sync);
    // reason: the floor holds until the test says go, so the answer lands while it runs, after the turn's own checks
    writeFileSync(join(sync, "floor.sh"), `touch ${sync}/started\ni=0; while [ ! -e ${sync}/go ] && [ $i -lt 1200 ]; do sleep 0.05; i=$((i+1)); done\n`);
    writeFileSync(join(f.root, "canon/config.yaml"), `floor: "sh ${join(sync, "floor.sh")}"\ntests: []\nreview: none\n`);
    sh(f.root, "commit", "-qam", "holding floor");
    // reason: the landing runs the floor its worktree's config names
    sh(f.worktree, "rebase", "-q", "main");
    verdict(f.root, f.change, "approve");
    const before = sh(f.root, "rev-parse", "main");
    const pending = land(ws(f.worktree, "agent:s1"), { ...FAST, finish: true, timeoutMs: 60_000 }, quiet);
    await waitFor("floor running", () => existsSync(join(sync, "started")), 40_000);
    if (revoke) verdict(f.root, f.change, "reject");
    writeFileSync(join(sync, "go"), "");
    const r = await pending;
    if (revoke) {
      expect(r).toMatchObject({ kind: "refused", reason: "owner-gate" });
      expect(r.kind === "refused" && r.message).toContain("the owner's latest word was no");
      expect(sh(f.root, "rev-parse", "main")).toBe(before);
    } else expect(r).toMatchObject({ kind: "landed", finished: true });
  }
});
