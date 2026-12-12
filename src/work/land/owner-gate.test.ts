import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAST, project, quiet, sh, startNew, waitFor, ws } from "../testkit.ts";
import { enqueue, finishEntry, tryTurn } from "./queue/queue.ts";
import { land } from "./land.ts";
import { approvalOf, gateRefusal } from "./owner-gate.ts";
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
/** An answered question: by a human at a terminal unless `relayed` (then `witness`) or `by` say otherwise. */
function answered(root: string, question: string, answer: string, opts: { by?: string; relayed?: string; witness?: string } = {}) {
  const w = ws(root);
  const now = new Date().toISOString();
  w.db.db.query("INSERT INTO questions(subject, asked_by, question, options, answer, answered_by, relayed, witness, asked_at, answered_at) VALUES (NULL, 'agent:s1', ?, '[\"批准\",\"不批准\"]', ?, ?, ?, ?, ?, ?)")
    .run(question, answer, opts.by ?? "human:dz", opts.relayed ?? null, opts.witness ?? null, now, now);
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

test("BR-2616: land --finish waits for the owner's latest approve answer; the refusal names the gate, the latest question and answer (or not asked yet) and how to ask, and makes no close commit and no queue entry; a later no revokes; an agent's own answer does not count; without --finish it lands", async () => {
  const f = gated();
  const head = sh(f.worktree, "rev-parse", "HEAD");
  const none = await finish(f.worktree);
  expect(none).toMatchObject({ kind: "refused", reason: "owner-gate" });
  expect(sh(f.worktree, "rev-parse", "HEAD")).toBe(head);
  expect(sh(f.worktree, "status", "--porcelain")).toBe("");
  expect(ws(f.root).db.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM queue WHERE subject = ?").get(f.change)!.n).toBe(0);
  expect(none.kind === "refused" && none.message).toContain("the owner has not been asked yet");
  expect(none.kind === "refused" && none.message).toContain(`canon human ask "approve ${f.change}: 设计稿?" --option 批准,不批准 --change ${f.change}`);
  answered(f.root, `approve ${f.change}0: other`, "批准");
  expect(await finish(f.worktree)).toMatchObject({ kind: "refused", reason: "owner-gate" });
  answered(f.root, `approve ${f.change}: 设计稿?`, "批准", { by: "agent:s1" });
  const agent = await finish(f.worktree);
  expect(agent.kind === "refused" && agent.message).toContain("not the owner's own answer");
  answered(f.root, `approve ${f.change}: 设计稿?`, "批准", { by: "agent:s1", relayed: "可以。", witness: "match" });
  answered(f.root, `approve ${f.change}: 设计稿?`, "不批准");
  const no = await finish(f.worktree);
  expect(no.kind === "refused" && no.message).toContain('answered "不批准"');
  expect(await land(ws(f.worktree, "agent:s1"), FAST, quiet)).toMatchObject({ kind: "landed", finished: false });
  answered(f.root, `approve ${f.change}: 设计稿?`, "可以。", { by: "agent:s1", relayed: "可以。", witness: "match" });
  expect(await finish(f.worktree)).toMatchObject({ kind: "landed", finished: true });
});

test("BR-2616: an approval the owner gave in conversation and the session relayed counts with no question-tool record; a relay the tool's record contradicts does not", async () => {
  const f = gated();
  answered(f.root, `approve ${f.change}: 设计稿?`, "批准", { by: "agent:s1", relayed: "批准", witness: "differs" });
  const differs = await finish(f.worktree);
  expect(differs.kind === "refused" && differs.message).toContain("not the owner's own answer");
  for (const witness of ["unasked", "no-record"]) {
    answered(f.root, `approve ${f.change}: 设计稿?`, "批准", { by: "agent:s1", relayed: "可以", witness });
  }
  expect(await finish(f.worktree)).toMatchObject({ kind: "landed", finished: true });
});

test("BR-2616: an approval the owner revokes while the landing waits in the queue refuses it at its turn, main unchanged; one not revoked lands", async () => {
  for (const revoke of [true, false]) {
    const f = gated();
    answered(f.root, `approve ${f.change}: 设计稿?`, "批准");
    const other = ws(f.root, "agent:b");
    const ahead = enqueue(other.db, "/elsewhere", "C-99", "agent:b");
    expect(tryTurn(other.db, ahead).mine).toBe(true);
    const pending = land(ws(f.worktree, "agent:s1"), { ...FAST, finish: true, timeoutMs: 60_000 }, quiet);
    await waitFor("waiting change", () => !!other.db.db.query("SELECT 1 FROM queue WHERE worktree=? AND state='waiting'").get(f.worktree));
    if (revoke) answered(f.root, `approve ${f.change}: 设计稿?`, "不批准");
    const before = sh(f.root, "rev-parse", "main");
    finishEntry(other.db, ahead, "landed", "ok");
    const r = await pending;
    if (revoke) {
      expect(r).toMatchObject({ kind: "refused", reason: "owner-gate" });
      expect(r.kind === "refused" && r.message).toContain('answered "不批准"');
      expect(sh(f.root, "rev-parse", "main")).toBe(before);
    } else expect(r).toMatchObject({ kind: "landed", finished: true });
  }
});

test("BR-2616: an approval is one of 批准 同意 可以 是 yes, any case, trimmed and without trailing punctuation; only a question naming the whole id counts", () => {
  const f = gated();
  const approved = () => approvalOf(ws(f.root).db, f.change, "设计稿").approved;
  for (const [answer, yes] of [[" 可以。", true], ["YES", true], ["同意！", true], ["批准了", false], ["不批准", false], ["是", true], ["好的", false]] as const) {
    answered(f.root, `approve ${f.change}: 设计稿?`, answer);
    expect([answer, approved()]).toEqual([answer, yes]);
  }
  answered(f.root, `approve ${f.change}: 设计稿?`, "不批准");
  answered(f.root, `approve ${f.change}0: other?`, "批准"); // C-n0 is another change: the latest answer for C-n is still 不批准
  expect(approved()).toBe(false);
});

test("BR-2616: an approval counts only for the owner_gate text its question asked about; after the text changes, land --finish is refused naming the old question and its text; full-width colon and question mark count", async () => {
  const f = gated();
  answered(f.root, `approve ${f.change}: 设计稿?`, "批准");
  // the worker changes what the owner is to approve after the approval (#296)
  const path = join(f.worktree, "canon/changes", readdirSync(join(f.worktree, "canon/changes")).find((p) => p.startsWith(f.change))!);
  writeFileSync(path, readFileSync(path, "utf8").replace('owner_gate: "设计稿"', 'owner_gate: "上线到生产"'));
  sh(f.worktree, "add", "-A"); sh(f.worktree, "commit", "-qm", "new gate");
  const refused = await finish(f.worktree);
  expect(refused).toMatchObject({ kind: "refused", reason: "owner-gate" });
  expect(refused.kind === "refused" && refused.message).toMatch(/the owner has not been asked about this text yet: question #\d+ was about "设计稿", and owner_gate has changed since/);
  expect(refused.kind === "refused" && refused.message).toContain(`canon human ask "approve ${f.change}: 上线到生产?"`);
  answered(f.root, `approve ${f.change}: 上线到生产 v2?`, "批准"); // another text again: not this one either
  answered(f.root, `approve ${f.change}0: 上线到生产?`, "批准"); // another change
  expect(approvalOf(ws(f.root).db, f.change, "上线到生产").approved).toBe(false);
  answered(f.root, `approve ${f.change}：上线到生产？`, "批准"); // full-width colon and question mark
  expect(approvalOf(ws(f.root).db, f.change, "上线到生产").approved).toBe(true);
});

test("BR-2626: the main session keeps an approval for a reworded owner_gate with a reason and land --finish closes; a worker, an empty reason, a question about the current text, an unapproved or unknown question are refused and record nothing", async () => {
  const f = gated('owner_gate: "设计稿（含封面）"\n');
  answered(f.root, `approve ${f.change}: 设计稿?`, "不批准");
  const id = () => Number(ws(f.root).db.db.query<{ id: number }, []>("SELECT MAX(id) AS id FROM questions").get()!.id);
  const keep = (actor: string, q: number, reason = "封面原本就在稿里") => cli(f.root, actor, ["work", "keep-approval", f.change, "--question", String(q), "--reason", reason]);
  const kept = () => ws(f.root).db.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM events WHERE kind = 'owner-gate.keep'").get()!.n;
  expect(keep("agent:s2", id()).code).toBe(1); // the owner said no to the earlier text
  answered(f.root, `approve ${f.change}: 设计稿?`, "批准");
  const old = id();
  const refused = await finish(f.worktree);
  expect(refused.kind === "refused" && refused.message).toContain(`canon work keep-approval ${f.change} --question ${old} --reason`);
  expect(gateRefusal(f.change, "设计稿（含封面）", approvalOf(ws(f.root).db, f.change, "设计稿（含封面）"), true)).not.toContain("keep-approval");
  expect(keep("agent:s1:w1", old).code).toBe(1);
  expect(keep("agent:s2", old, " ").code).toBe(2);
  expect(keep("agent:s2", 999).code).toBe(3);
  answered(f.root, `approve ${f.change}: 设计稿（含封面）?`, "不批准");
  expect(keep("agent:s2", id()).code).toBe(1); // it asks about the current text: nothing to keep
  expect(kept()).toBe(0);
  const ok = keep("agent:s2", old);
  expect(ok.code).toBe(0);
  expect(ok.text).toContain(`the owner's approval in question #${old} of "设计稿" now covers "设计稿（含封面）"`);
  // the owner's later no about the new text still decides
  expect(approvalOf(ws(f.root).db, f.change, "设计稿（含封面）").approved).toBe(false);
  ws(f.root).db.db.query("DELETE FROM questions WHERE question LIKE '%含封面%'").run();
  expect(approvalOf(ws(f.root).db, f.change, "设计稿（含封面）")).toMatchObject({ approved: true, kept: { question: old, from: "设计稿" } });
  expect(await finish(f.worktree)).toMatchObject({ kind: "landed", finished: true });
});

test("BR-2626: a kept approval lapses once the owner's latest answer about the earlier text is no", () => {
  const f = gated('owner_gate: "设计稿（含封面）"\n');
  answered(f.root, `approve ${f.change}: 设计稿?`, "批准");
  const old = Number(ws(f.root).db.db.query<{ id: number }, []>("SELECT MAX(id) AS id FROM questions").get()!.id);
  expect(cli(f.root, "agent:s2", ["work", "keep-approval", f.change, "--question", String(old), "--reason", "措辞"]).code).toBe(0);
  expect(approvalOf(ws(f.root).db, f.change, "设计稿（含封面）").approved).toBe(true);
  answered(f.root, `approve ${f.change}: 设计稿?`, "不批准");
  expect(approvalOf(ws(f.root).db, f.change, "设计稿（含封面）").approved).toBe(false);
});

test("BR-2617: the agenda item of a gate whose text changed after an approval names the old question and says to ask again", () => {
  const f = gated('owner_gate: "上线到生产"\n');
  answered(f.root, `approve ${f.change}: 设计稿?`, "批准");
  const item = dueList(must(agenda(ws(f.root, "agent:s2"), { read: CALM }))).find((i) => i.key === `owner-gate:${f.change}`);
  expect(item!.summary).toMatch(/question #\d+ was about an earlier owner_gate text, "设计稿", so ask again, or keep its approval if the new text asks nothing more: canon work keep-approval /);
  expect(item!.next).toBe(`canon human ask "approve ${f.change}: 上线到生产?" --option 批准,不批准 --change ${f.change}`);
});

test("BR-2616: a worker refused for the owner gate is told it cannot ask the owner and hands the change back", () => {
  const msg = gateRefusal(["C", 9].join("-"), "设计稿", { approved: false }, true);
  expect(msg).toContain("canon work stop --reason owner");
  expect(gateRefusal(["C", 9].join("-"), "设计稿", { approved: false }, false)).not.toContain("canon work stop --reason owner");
});

test("BR-2617: until approved the main session's agenda says to ask, then that it waits for the answer; approved, it is gone; a worker's agenda has no such item", () => {
  const f = gated();
  const item = () => dueList(must(agenda(ws(f.root, "agent:s2"), { read: CALM }))).find((i) => i.key === `owner-gate:${f.change}`);
  expect(item()!.summary).toBe(`${f.change} needs the owner's approval of: 设计稿; ask when it is ready to show`);
  expect(item()!.next).toBe(`canon human ask "approve ${f.change}: 设计稿?" --option 批准,不批准 --change ${f.change}`);
  expect(cli(f.worktree, "agent:s1", ["human", "ask", `approve ${f.change}: 设计稿?`, "--option", "批准,不批准", "--change", f.change]).code).toBe(0);
  expect(item()!.summary).toMatch(/waiting for the answer to question #\d+/);
  answered(f.root, `approve ${f.change}: 设计稿?`, "不批准");
  answered(f.root, `approve ${f.change}: 设计稿?`, "批准");
  expect(item()).toBeUndefined();
  expect(dueList(must(agenda(ws(f.root, "agent:s1:w1"), { read: CALM }))).some((i) => i.kind === "owner-gate")).toBe(false);
});

test("BR-2618: delegating a gated change not approved says the worker cannot finish it; approved, it does not", () => {
  const f = gated();
  expect(cli(f.worktree, "agent:s1", ["work", "stop", "--reason", "partial", "--next", "x", "--release"]).code).toBe(0);
  const r = cli(f.root, "agent:s1", ["work", "delegate", f.change, "--to", "w1"]);
  expect(r.code).toBe(0);
  expect(r.text).toContain(`owner gate: ${f.change} needs the owner's approval of "设计稿" before it can finish`);
  answered(f.root, `approve ${f.change}: 设计稿?`, "批准");
  const again = cli(f.root, "agent:s1", ["work", "delegate", f.change, "--to", "w1"]);
  expect(again.code).toBe(0);
  expect(again.text).not.toContain("owner gate:");
});

test("BR-2616: a matching question without --change explains the non-approving relay when the recorded answer says yes", async () => {
  const f = gated();
  answered(f.root, `approve ${f.change}: 设计稿?`, "批准", { by: "agent:s1", relayed: "批准（推荐）", witness: "match" });
  const r = await finish(f.worktree);
  expect(r.kind === "refused" && r.message).toContain('the relayed words "批准（推荐）" must also be an approval');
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
    for (const c of [a, b]) answered(root, `approve ${c.change}: 设计稿?`, "批准");
    const other = ws(root, "agent:b");
    const ahead = enqueue(other.db, "/elsewhere", "C-99", "agent:b");
    expect(tryTurn(other.db, ahead).mine).toBe(true);
    const waiting = (wt: string) => !!other.db.db.query("SELECT 1 FROM queue WHERE worktree=? AND state='waiting'").get(wt);
    const first = land(ws(a.worktree, "agent:s1"), { ...FAST, finish: true, timeoutMs: 60_000 }, quiet);
    await waitFor("leader waiting", () => waiting(a.worktree));
    const second = land(ws(b.worktree, "agent:s2"), { ...FAST, finish: true, timeoutMs: 60_000 }, quiet);
    await waitFor("member waiting", () => waiting(b.worktree));
    const gone = revoked === "leader" ? a : b;
    answered(root, `approve ${gone.change}: 设计稿?`, "不批准");
    finishEntry(other.db, ahead, "landed", "ok");
    const [ra, rb] = await Promise.all([first, second]);
    const [refused, landed] = revoked === "leader" ? [ra, rb] : [rb, ra];
    expect(refused).toMatchObject({ kind: "refused", reason: "owner-gate" });
    expect(refused.kind === "refused" && refused.message).toContain('answered "不批准"');
    expect(landed).toMatchObject({ kind: "landed", finished: true });
    const log = sh(root, "log", "--format=%s", "main");
    expect(log).toContain(`canon: close ${revoked === "leader" ? b.change : a.change}`);
    expect(log).not.toContain(`canon: close ${gone.change}`);
    // reason: a member refused in the leader's batch goes back to the queue and is refused on its own turn (BR-2173); the batch ran
    const drops = other.db.db.query<{ subject: string | null; detail: string }, []>("SELECT subject, detail FROM events WHERE kind = 'batch.drop'").all().map((e) => ({ subject: e.subject, ...(JSON.parse(e.detail) as { reason: string; step?: string }) }));
    expect(drops).toEqual([expect.objectContaining(revoked === "member" ? { subject: b.change, reason: "steps", step: "owner-gate" } : { subject: b.change, reason: "leader-refused" })]);
  }
});

test("BR-2616 BR-2634: an approval the owner withdraws while the landing's floor runs refuses it just before main moves, main unchanged; one not withdrawn lands", async () => {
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
    answered(f.root, `approve ${f.change}: 设计稿?`, "批准");
    const before = sh(f.root, "rev-parse", "main");
    const pending = land(ws(f.worktree, "agent:s1"), { ...FAST, finish: true, timeoutMs: 60_000 }, quiet);
    await waitFor("floor running", () => existsSync(join(sync, "started")), 40_000);
    if (revoke) answered(f.root, `approve ${f.change}: 设计稿?`, "不批准");
    writeFileSync(join(sync, "go"), "");
    const r = await pending;
    if (revoke) {
      expect(r).toMatchObject({ kind: "refused", reason: "owner-gate" });
      expect(r.kind === "refused" && r.message).toContain('answered "不批准"');
      expect(sh(f.root, "rev-parse", "main")).toBe(before);
    } else expect(r).toMatchObject({ kind: "landed", finished: true });
  }
});
