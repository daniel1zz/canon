import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { land } from "../../work/land/land.ts";
import { dueItems } from "../../work/reminders/agenda.ts";
import { recordReport } from "../../work/verify/ledger.ts";
import type { TestCase } from "../../work/verify/report.ts";
import { FAST, project, sh, startNew, ws } from "../../work/testkit.ts";
import { ACCEPT_ACTOR, runAcceptances, sampled } from "./landed.ts";
import { selfProcess } from "../../work/claims/liveness.ts";

// reason: every case lands real changes through the queue and runs the acceptance runner on real worktrees, seconds each under load
setDefaultTimeout(240_000);

const MAIN = join(import.meta.dir, "../../invocation/main.ts");
// Fixture ids are assembled at runtime, so this file's own text names no rule.
const br = (n: number) => ["BR", n].join("-");
const Q = (n: number) => ["Q", n].join("-");

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const ruleText = (n: number, examples = `- input ${n} → output ${n}`) => `---\nid: ${br(n)}\ntitle: Rule ${n}\nbusiness: x\n---\n## 规则\n\nStatement ${n}${n === 2 ? `, as ${br(1)} says` : ""}.\n\n## 例子\n\n${examples}\n`;
const readme = (name: string) => `# ${name}\n\n## 术语\n\n- **账**：钱\n\n## 业务\n\n- **x**：y\n`;
const standard = (n: number, judge: string, covers: string) => `---\nid: ${Q(n)}\ntitle: 标准${n}\nstatus: draft\naspect: 手感\njudge: ${judge}\ncovers: [${covers}]\n---\n\n## 门槛\n\n一局 15 到 30 分钟。\n\n## 来源\n\n- 实测\n`;

function write(root: string, files: Record<string, string>): void {
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), text);
  }
}

/** Records a report for a fixture test file, one running case per `it("name"` line, as `canon work test` would (BR-2337). */
function report(root: string, path: string, text: string): void {
  const cases: TestCase[] = [...text.matchAll(/^it\("([^"]+)"/gm)].map((m) => ({ suites: [], classname: "", name: m[1]!, runs: true }));
  recordReport(ws(root).db, path, sh(root, "hash-object", path), cases, "test_command");
}

interface Fixture {
  readonly root: string;
  /** Where accept_command writes the prompt it read (prompt.txt) and reads its answer (answer.json). */
  readonly dir: string;
}

/**
 * Two domains (billing, shipping) under code_root src, src/kernel shared; BR-1 and BR-2 in billing, both named by a running
 * test; accept_command copies its stdin to dir/prompt.txt and prints dir/answer.json; `extra` is appended to the config.
 */
function fixture(extra = "", files: Record<string, string> = {}): Fixture {
  const root = project();
  const dir = mkdtempSync(join(tmpdir(), "canon-accept-"));
  roots.push(root, dir);
  const command = `cat > ${dir}/prompt.txt; cat ${dir}/answer.json`;
  const test = `it("${br(1)}: case", () => {});\nit("${br(2)}: case", () => {});\n`;
  write(root, {
    "canon/config.yaml": `floor: "true"\ntests: ["src/**/*.test.ts"]\nreview: none\ncode_root: src\nshared: [src/kernel]\naccept_command: ${JSON.stringify(command)}\n${extra}`,
    "canon/rules/billing/README.md": readme("billing"),
    "canon/rules/shipping/README.md": readme("shipping"),
    [`canon/rules/billing/${br(1)}.md`]: ruleText(1),
    [`canon/rules/billing/${br(2)}.md`]: ruleText(2),
    "src/billing/a.test.ts": test,
    "src/billing/a.ts": "a\n",
    "src/shipping/b.ts": "b\n",
    "src/kernel/k.ts": "k\n",
    "canon/quality/README.md": "# 质量标准\n\n## 方面\n\n- **手感**：\n",
    ...files,
  });
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "fixture");
  report(root, "src/billing/a.test.ts", test);
  return { root, dir };
}

const answer = (f: Fixture, results: unknown) => writeFileSync(join(f.dir, "answer.json"), JSON.stringify({ results }));

/** Starts a change writing `files`, listing `rules`, and lands it; what the landing said and its change. */
async function landing(root: string, title: string, files: Record<string, string>, o: { rules?: number[]; critical?: string } = {}) {
  const s = startNew(root, title);
  write(s.worktree, files);
  if (o.rules) {
    const dir = join(s.worktree, "canon/changes");
    const path = join(dir, readdirSync(dir).find((n) => n.startsWith(s.change))!);
    writeFileSync(path, readFileSync(path, "utf8").replace(/^rules:.*\n((?:  - .*\n)*)/m, `rules: [${o.rules.map(br).join(", ")}]\n`));
  }
  sh(s.worktree, "add", "-A");
  sh(s.worktree, "commit", "-qm", title);
  const said: string[] = [];
  const out = await land(ws(s.worktree), { ...FAST, ...(o.critical !== undefined ? { critical: o.critical } : {}) }, (l) => said.push(l));
  expect(out.kind === "landed" ? "landed" : JSON.stringify(out).slice(0, 600)).toBe("landed");
  return { change: s.change, said: said.join("\n"), head: sh(root, "rev-parse", "main") };
}

const events = (root: string, kind: string) =>
  ws(root).db.db.query<{ id: number; actor: string; subject: string | null; detail: string }, [string]>("SELECT id, actor, subject, detail FROM events WHERE kind = ? ORDER BY id").all(kind).map((r) => ({ id: r.id, actor: r.actor, subject: r.subject, detail: JSON.parse(r.detail) as Record<string, unknown> }));
const criticality = (root: string, change: string) => events(root, "land.ok").filter((e) => e.subject === change).at(-1)!.detail["criticality"] as { level: string; reasons: string[] } | undefined;
const queued = (root: string) => ws(root).db.db.query<{ change: string; items: string; state: string }, []>("SELECT change, items, state FROM acceptances ORDER BY id").all().map((r) => ({ ...r, items: JSON.parse(r.items) as { rules: string[]; quality: string[] } }));
const runIn = (root: string) => runAcceptances(ws(root, ACCEPT_ACTOR), () => {});

function cli(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["bun", MAIN, ...args], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CANON_ACTOR: "agent:a" } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

describe("the criticality of a landing", () => {
  test("BR-2543: a changed rule in force is critical with its id; a links-only edit or a move is not; a code-only landing in one domain with its rules tested is normal", async () => {
    const f = fixture("accept_sample: 0\n");
    const edited = await landing(f.root, "Edit the rule", { [`canon/rules/billing/${br(1)}.md`]: ruleText(1, "- input 1 → output 9") });
    expect(criticality(f.root, edited.change)).toEqual({ level: "critical", reasons: expect.arrayContaining([`rules or decisions: ${br(1)}`]) });
    const links = await landing(f.root, "Record a link", { [`canon/rules/billing/${br(2)}.md`]: ruleText(2).replace("business: x\n", `business: x\nlinks:\n  ${br(1)}: 0123456789abcdef\n`) });
    expect(criticality(f.root, links.change)).toEqual({ level: "normal", reasons: [] });
    const s = startNew(f.root, "Move the rule");
    sh(s.worktree, "mv", `canon/rules/billing/${br(2)}.md`, `canon/rules/shipping/${br(2)}.md`);
    sh(s.worktree, "add", "-A");
    sh(s.worktree, "commit", "-qm", "move");
    const moved = await land(ws(s.worktree), FAST, () => {});
    expect(moved.kind === "landed" ? "landed" : JSON.stringify(moved).slice(0, 600)).toBe("landed");
    expect(criticality(f.root, s.change)?.reasons.some((r) => r.startsWith("rules or decisions"))).toBe(false);
    const code = await landing(f.root, "Code only", { "src/billing/a.ts": "a2\n" });
    expect(criticality(f.root, code.change)).toEqual({ level: "normal", reasons: [] });
  });

  test("BR-2543: two domains under code_root are critical, a shared directory is no domain; critical_paths come from main before the landing", async () => {
    const f = fixture("accept_sample: 0\n");
    const two = await landing(f.root, "Two domains", { "src/billing/a.ts": "a2\n", "src/shipping/b.ts": "b2\n" });
    expect(criticality(f.root, two.change)?.reasons).toEqual(["domains: billing, shipping"]);
    const shared = await landing(f.root, "Kernel and one domain", { "src/billing/a.ts": "a3\n", "src/kernel/k.ts": "k2\n" });
    expect(criticality(f.root, shared.change)?.level).toBe("normal");
    const config = readFileSync(join(f.root, "canon/config.yaml"), "utf8");
    const adds = await landing(f.root, "Add critical paths", { "canon/config.yaml": `${config}critical_paths: ["db/**"]\n`, "db/0001.sql": "create\n" });
    expect(criticality(f.root, adds.change)?.level).toBe("normal");
    const next = await landing(f.root, "Migrate", { "db/0002.sql": "alter\n" });
    expect(criticality(f.root, next.change)?.reasons).toEqual(["critical_paths: db/0002.sql"]);
  });

  test("BR-2543: a file a landing reverted within 14 days changed makes a landing critical, one reverted 15 days ago does not; a rule whose behaviour changed with no running test naming it is critical", async () => {
    const f = fixture("accept_sample: 0\n");
    const first = await landing(f.root, "Touch a", { "src/billing/a.ts": "a2\n" });
    const db = ws(f.root).db;
    const day = 86_400_000;
    db.db.query("INSERT INTO events(ts, actor, kind, subject, detail) VALUES (?, 'agent:w', 'land.revert', ?, ?)").run(new Date(Date.now() - 15 * day).toISOString(), first.change, JSON.stringify({ landing: first.head }));
    const old = await landing(f.root, "Touch a again", { "src/billing/a.ts": "a3\n" });
    expect(criticality(f.root, old.change)?.level).toBe("normal");
    db.db.query("INSERT INTO events(ts, actor, kind, subject, detail) VALUES (?, 'agent:w', 'land.revert', ?, ?)").run(new Date(Date.now() - 10 * day).toISOString(), first.change, JSON.stringify({ landing: first.head }));
    const recent = await landing(f.root, "Touch a once more", { "src/billing/a.ts": "a4\n" });
    expect(criticality(f.root, recent.change)?.reasons).toEqual(["reverted: src/billing/a.ts"]);
    // a rule with untested: has no running test naming it
    const added = await landing(f.root, "New rule", { [`canon/rules/shipping/${br(3)}.md`]: ruleText(3).replace("business: x\n", "business: x\nuntested: judged by hand\n") });
    expect(criticality(f.root, added.change)?.reasons).toEqual([`rules or decisions: ${br(3)}`, `untested: ${br(3)}`]);
  });

  test("BR-2543: --critical raises a normal landing with its reason; an empty reason is exit 2 and queues nothing", async () => {
    const f = fixture("accept_sample: 0\n");
    const raised = await landing(f.root, "Queue lock", { "src/billing/a.ts": "a2\n" }, { critical: "touches the queue lock" });
    expect(criticality(f.root, raised.change)).toEqual({ level: "critical", reasons: ["session: touches the queue lock"] });
    const s = startNew(f.root, "Empty reason");
    write(s.worktree, { "src/billing/a.ts": "a3\n" });
    sh(s.worktree, "add", "-A");
    sh(s.worktree, "commit", "-qm", "x");
    const r = cli(s.worktree, "work", "land", "--critical", "");
    expect([r.code, r.err.includes("--critical needs the reason")]).toEqual([2, true]);
    expect(ws(f.root).db.db.query("SELECT COUNT(*) AS n FROM queue WHERE subject = ?").get(s.change)).toEqual({ n: 0 });
  });
});

describe("the acceptance after landing", () => {
  test("BR-2544 BR-2667 BR-2527: a critical landing is accepted with the rules it executes; pass leaves the agenda empty, fail puts acceptance:C-n with the rule, what was seen and the lander in its first tier until a later acceptance passes", async () => {
    const f = fixture("accept_sample: 0\n");
    const one = await landing(f.root, "Edit the rule", { [`canon/rules/billing/${br(1)}.md`]: ruleText(1, "- input 1 → output 9") }, { rules: [2] });
    expect(queued(f.root)).toEqual([{ change: one.change, items: { rules: [br(1), br(2)], quality: [] }, state: "queued" }]);
    expect(one.said).toContain(`canon work after-land --wait ${one.change}`);
    answer(f, [{ id: br(1), result: "pass", saw: "ran it, output 9" }, { id: br(2), result: "pass", saw: "ran it, output 2" }]);
    await runIn(f.root);
    const prompt = readFileSync(join(f.dir, "prompt.txt"), "utf8");
    expect([prompt.includes(`## ${br(1)} Rule 1`), prompt.includes("- input 1 → output 9"), prompt.includes(one.head), prompt.includes('"result":"pass"|"fail"')]).toEqual([true, true, true, true]);
    expect(events(f.root, "accept.landed").map((e) => [e.subject, e.actor, e.detail["commit"], (e.detail["results"] as { result: string }[]).map((x) => x.result)])).toEqual([[one.change, ACCEPT_ACTOR, one.head, ["pass", "pass"]]]);
    let due = dueItems(ws(f.root));
    expect(due.ok && due.value.some((d) => d.key.startsWith("acceptance:"))).toBe(false);

    const two = await landing(f.root, "Edit the rule again", { [`canon/rules/billing/${br(1)}.md`]: ruleText(1, "- input 1 → output 8") });
    answer(f, [{ id: br(1), result: "fail", saw: "canon work land exited 0 but main did not move" }]);
    await runIn(f.root);
    const r = cli(f.root, "work", "due", "--json");
    const judge = (JSON.parse(r.out) as { judge: { key: string; summary: string }[] }).judge;
    const item = judge.find((d) => d.key === `acceptance:${two.change}`);
    expect([item?.summary.includes(br(1)), item?.summary.includes("main did not move"), item?.summary.includes("agent:a")]).toEqual([true, true, true]);
    const after = cli(f.root, "work", "after-land", two.change);
    expect([after.code, after.out.includes(`${br(1)}: fail — canon work land exited 0`)]).toEqual([0, true]);

    await landing(f.root, "Fix it", { [`canon/rules/billing/${br(1)}.md`]: ruleText(1, "- input 1 → output 7") });
    answer(f, [{ id: br(1), result: "pass", saw: "fixed" }]);
    await runIn(f.root);
    due = dueItems(ws(f.root));
    expect(due.ok && due.value.some((d) => d.key.startsWith("acceptance:"))).toBe(false);
  });

  test("BR-2544: the sample is the commit's first 8 hex digits over 16^8 below accept_sample; accept_sample 0 accepts no normal landing, 1 accepts every one", async () => {
    expect([sampled("2fffffff00", 0.2), sampled("40000000ff", 0.2), sampled("00000000", 0), sampled("ffffffff", 1)]).toEqual([true, false, false, true]);
    const zero = fixture("accept_sample: 0\n");
    await landing(zero.root, "Code", { "src/billing/a.ts": "a2\n" }, { rules: [1] });
    expect(queued(zero.root)).toEqual([]);
    const all = fixture("accept_sample: 1\n");
    const c = await landing(all.root, "Code", { "src/billing/a.ts": "a2\n" }, { rules: [1] });
    expect(queued(all.root)).toEqual([{ change: c.change, items: { rules: [br(1)], quality: [] }, state: "queued" }]);
  });

  test("BR-2544: a critical landing executing no active rule queues nothing and says so; with no accept_command a landing that would be accepted says so and records no acceptance", async () => {
    const f = fixture("accept_sample: 0\n");
    const none = await landing(f.root, "Code", { "src/billing/a.ts": "a2\n" }, { critical: "risky" });
    expect([queued(f.root), none.said.includes("executes no active rule")]).toEqual([[], true]);
    const config = readFileSync(join(f.root, "canon/config.yaml"), "utf8").replace(/^accept_command:.*\n/m, "");
    await landing(f.root, "Drop the command", { "canon/config.yaml": config });
    const off = await landing(f.root, "Edit the rule", { [`canon/rules/billing/${br(1)}.md`]: ruleText(1, "- input 1 → output 9") });
    expect([queued(f.root).length, off.said.includes("sets no accept_command"), events(f.root, "accept.landed")]).toEqual([0, true, []]);
  });

  test("BR-2544 BR-2667 BR-2166: no JSON, a missing id, an empty saw, a result other than pass or fail, a non-zero exit and a timeout are accept.fail with the reason; after-land says could not run with --again and exits 1; the agenda has no acceptance item", async () => {
    const f = fixture("accept_sample: 0\naccept_timeout_minutes: 0.02\n");
    const cases: [string, unknown, string][] = [
      ["no json", undefined, "printed no JSON"],
      ["missing", [{ id: br(2), result: "pass", saw: "x" }], `no answer (result pass or fail with a non-empty saw) for ${br(1)}`],
      ["empty saw", [{ id: br(1), result: "pass", saw: " " }], `for ${br(1)}`],
      ["ok", [{ id: br(1), result: "ok", saw: "x" }], `for ${br(1)}`],
    ];
    let n = 2;
    for (const [title, results, reason] of cases) {
      if (results === undefined) writeFileSync(join(f.dir, "answer.json"), "looks fine to me");
      else answer(f, results);
      const l = await landing(f.root, title, { [`canon/rules/billing/${br(1)}.md`]: ruleText(1, `- input 1 → output ${n++}`) });
      await runIn(f.root);
      const fail = events(f.root, "accept.fail").at(-1)!;
      expect([fail.subject, String(fail.detail["reason"]).includes(reason)]).toEqual([l.change, true]);
      const a = cli(f.root, "work", "after-land", l.change);
      expect([a.code, a.out.includes("could not run:"), a.out.includes(`canon work accept-landed --again ${l.change}`)]).toEqual([1, true, true]);
    }
    await landing(f.root, "exit", { "canon/config.yaml": readFileSync(join(f.root, "canon/config.yaml"), "utf8").replace(/^accept_command:.*\n/m, 'accept_command: "exit 3"\n') });
    await landing(f.root, "exits", { [`canon/rules/billing/${br(1)}.md`]: ruleText(1, "- input 1 → output 50") });
    await runIn(f.root);
    expect(String(events(f.root, "accept.fail").at(-1)!.detail["reason"])).toContain("accept_command exited 3");
    await landing(f.root, "slow", { "canon/config.yaml": readFileSync(join(f.root, "canon/config.yaml"), "utf8").replace(/^accept_command:.*\n/m, 'accept_command: "sleep 30"\n') });
    const t = await landing(f.root, "times out", { [`canon/rules/billing/${br(1)}.md`]: ruleText(1, "- input 1 → output 51") });
    const started = Date.now();
    await runIn(f.root);
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(events(f.root, "accept.fail").at(-1)!).toMatchObject({ subject: t.change, detail: { reason: expect.stringContaining("did not finish within") } });
    expect(events(f.root, "accept.landed")).toEqual([]);
    const due = dueItems(ws(f.root));
    expect(due.ok && due.value.some((d) => d.key.startsWith("acceptance:"))).toBe(false);
  });

  test("BR-2544: an accept_command changed only in the landing does not accept that landing: main's command before it does", async () => {
    const f = fixture("accept_sample: 0\n");
    answer(f, [{ id: br(1), result: "fail", saw: "main's command ran" }]);
    const config = readFileSync(join(f.root, "canon/config.yaml"), "utf8").replace(/^accept_command:.*\n/m, `accept_command: ${JSON.stringify(`echo '{"results":[{"id":"${br(1)}","result":"pass","saw":"own command"}]}'`)}\n`);
    await landing(f.root, "Swap the command", { "canon/config.yaml": config, [`canon/rules/billing/${br(1)}.md`]: ruleText(1, "- input 1 → output 9") });
    await runIn(f.root);
    expect((events(f.root, "accept.landed")[0]!.detail["results"] as { saw: string }[])[0]!.saw).toBe("main's command ran");
  });
});

describe("the acceptance runner", () => {
  test("BR-2667: one acceptance per land.ok, run in queue order by one runner; a live runner makes another one exit; a job a dead runner left running is run again; a reverted landing is skipped", async () => {
    const f = fixture("accept_sample: 0\n");
    answer(f, [{ id: br(1), result: "pass", saw: "ok" }]);
    const a = await landing(f.root, "First", { [`canon/rules/billing/${br(1)}.md`]: ruleText(1, "- input 1 → output 9") });
    const b = await landing(f.root, "Second", { [`canon/rules/billing/${br(1)}.md`]: ruleText(1, "- input 1 → output 8") });
    const db = ws(f.root).db;
    expect(queued(f.root).map((q) => [q.change, q.state])).toEqual([[a.change, "queued"], [b.change, "queued"]]);
    const queuedAgain = cli(f.root, "work", "after-land", b.change);
    expect([queuedAgain.code, queuedAgain.out.includes("queued, not started yet")]).toEqual([75, true]);
    // a live runner: this test process, recorded with its real start time
    const self = selfProcess()!;
    db.db.query("INSERT INTO accept_runner(id, pid, pid_start, started_at) VALUES (1, ?, ?, ?)").run(self.pid, self.start, new Date().toISOString());
    const other = cli(f.root, "work", "accept-landed");
    expect([other.code, other.out.includes("another runner")]).toEqual([0, true]);
    // a dead runner that left the first job running
    db.db.query("UPDATE accept_runner SET pid = 999999").run();
    db.db.query("UPDATE acceptances SET state = 'running' WHERE change = ?").run(a.change);
    db.db.query("INSERT INTO events(ts, actor, kind, subject, detail) VALUES (?, 'agent:w', 'land.revert', ?, ?)").run(new Date().toISOString(), b.change, JSON.stringify({ landing: b.head }));
    await runIn(f.root);
    expect(queued(f.root).map((q) => [q.change, q.state])).toEqual([[a.change, "done"], [b.change, "skipped"]]);
    expect(events(f.root, "accept.skip").map((e) => e.subject)).toEqual([b.change]);
    expect(cli(f.root, "work", "after-land", b.change).out).toContain("skipped (reverted)");
    expect(ws(f.root).db.db.query("SELECT COUNT(*) AS n FROM accept_runner").get()).toEqual({ n: 0 });
  });

  test("BR-2667: concurrent --again calls queue one retry of an acceptance that could not run; one that passed is exit 5; a change with none is exit 3", async () => {
    const f = fixture("accept_sample: 0\n");
    writeFileSync(join(f.dir, "answer.json"), "no json");
    const l = await landing(f.root, "Edit", { [`canon/rules/billing/${br(1)}.md`]: ruleText(1, "- input 1 → output 9") });
    await runIn(f.root);
    answer(f, [{ id: br(1), result: "pass", saw: "ok now" }]);
    const retry = () => Bun.spawn(["bun", MAIN, "work", "accept-landed", "--again", l.change], {
      cwd: f.root, env: { ...process.env, CANON_ACTOR: "agent:a" }, stdout: "ignore", stderr: "ignore",
    }).exited;
    expect((await Promise.all([retry(), retry()])).sort()).toEqual([0, 5]);
    expect(ws(f.root).db.db.query("SELECT COUNT(*) AS n FROM acceptances WHERE change = ? AND state = 'queued'").get(l.change)).toEqual({ n: 1 });
    await runIn(f.root);
    const report = cli(f.root, "work", "after-land", l.change);
    expect([report.code, report.out.includes(`${br(1)}: pass — ok now`)]).toEqual([0, true]);
    expect(cli(f.root, "work", "accept-landed", "--again", l.change).code).toBe(5);
    expect(cli(f.root, "work", "accept-landed", "--again", "C-999").code).toBe(3);
  });
});

describe("agent-judged quality standards in the acceptance", () => {
  test("BR-2668: an agent standard never judged is judged with a landing on its paths, normal and unsampled, and recorded as an agent:accept verdict at the landed commit; off its paths, owner-judged or failed it is not queued", async () => {
    const f = fixture("accept_sample: 0\n", { [`canon/quality/${Q(1)}.md`]: standard(1, "agent", "src/shipping"), [`canon/quality/${Q(2)}.md`]: standard(2, "owner", "src/shipping") });
    await landing(f.root, "Billing", { "src/billing/a.ts": "a2\n" });
    expect(queued(f.root)).toEqual([]);
    const l = await landing(f.root, "Shipping", { "src/shipping/b.ts": "b2\n" });
    expect(queued(f.root)).toEqual([{ change: l.change, items: { rules: [], quality: [Q(1)] }, state: "queued" }]);
    answer(f, [{ id: Q(1), result: "fail", saw: "a run took 50 minutes" }]);
    await runIn(f.root);
    expect(readFileSync(join(f.dir, "prompt.txt"), "utf8")).toContain("一局 15 到 30 分钟。");
    expect(events(f.root, "quality.verdict").map((e) => [e.subject, e.actor, e.detail["by"], e.detail["result"], e.detail["self"], e.detail["commit"]])).toEqual([[Q(1), ACCEPT_ACTOR, "agent", "fail", false, l.head]]);
    const due = dueItems(ws(f.root));
    expect(due.ok && due.value.map((d) => d.key).filter((k) => k.includes(Q(1)) || k.startsWith("acceptance:"))).toEqual([`quality:${Q(1)}`]);
    await landing(f.root, "Shipping again", { "src/shipping/b.ts": "b3\n" });
    expect(queued(f.root).length).toBe(1);
  });
});
