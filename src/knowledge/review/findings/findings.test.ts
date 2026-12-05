import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { recordReport } from "../../../work/verify/ledger.ts";
import { land } from "../../../work/land/land.ts";
import { recordVerdict } from "../../../work/stats/verdict.ts";
import type { CoordDb } from "../../../work/db.ts";
import { FAST, project, reviewLandings, sh, startNew, ws } from "../../../work/testkit.ts";
import { amendFinding, closeFinding, renderClosed } from "./close.ts";
import { APPROVE, REJECT, advise, askOwner, callerOf, isWorker, setTier, type Caller } from "./tier.ts";
import { ask, withdraw } from "../../../work/humans/questions.ts";
import { closeRetired, findingOf, identityOf, namedIds, openFindings, quotedSpans, readmesOf, recordFindings, renderFinding, type Finding, type Readmes } from "./findings.ts";

// Ids are built at run time so this file names no real document (canon check reads ids in test files).
const id = (prefix: string, n: number) => [prefix, n].join("-");
const BR = (n: number) => id("BR", n);
const MAIN = join(import.meta.dir, "..", "..", "..", "invocation", "main.ts");

function canon(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["bun", MAIN, ...args], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CANON_ACTOR: "agent:test" } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

const f = (criterion: string, text: string): Finding => ({ criterion, text });

/** Records `findings` as one review that reviewed `reviewed`, from a fresh event. */
function record(db: CoordDb, findings: readonly Finding[], reviewed: readonly string[] = [], change: string | null = id("C", 9)) {
  const event = db.event("agent:x", "review.test", change, {});
  const r = recordFindings(db, { findings, reviewed, change, event, sha: "abc123" });
  if (!r.ok) throw new Error(r.error.message);
  return { ...r.value, event };
}

const ruleFile = (n: number, status = "active") => `---\nid: ${BR(n)}\ntitle: Rule ${n}\nstatus: ${status}\nuntested: fixture\nbusiness: x\n---\n## 规则\n\nRule ${n}.\n\n## 例子\n\n- a → b\n`;

/** A project with a billing domain holding BR-1, BR-2, BR-3 and a reviewer that answers with no findings, or `review: none`. */
function billing(review: "none" | "empty" = "none") {
  const root = project();
  const reviewer = review === "none" ? "none" : `"echo '{\\"findings\\":[]}'"`;
  writeFileSync(join(root, "canon/config.yaml"), `floor: "true"\ntests: []\nreview: ${reviewer}\n`);
  mkdirSync(join(root, "canon/rules/billing"), { recursive: true });
  writeFileSync(join(root, "canon/rules/billing/README.md"), "---\ncode: [src/billing]\n---\n# billing\n\n## 术语\n\n- **退款**：钱退回\n\n## 业务\n\n- **x**：y\n");
  mkdirSync(join(root, "src/billing"), { recursive: true });
  writeFileSync(join(root, "src/billing/.keep"), "");
  for (const n of [1, 2, 3]) writeFileSync(join(root, `canon/rules/billing/${BR(n)}.md`), ruleFile(n));
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "billing");
  return root;
}

/**
 * Lands a change that rewrites the given rules with the given status, and runs the review after it (BR-2441). `s`: the
 * change, started before the findings were recorded, as a parallel session's would be (no new change starts while findings are owed, BR-2464).
 */
async function landRules(root: string, title: string, rules: readonly [number, string][], s = startNew(root, title)) {
  for (const [n, status] of rules) writeFileSync(join(s.worktree, `canon/rules/billing/${BR(n)}.md`), ruleFile(n, status).replace(`Rule ${n}.`, `Rule ${n}, ${title}.`));
  sh(s.worktree, "add", "-A");
  sh(s.worktree, "commit", "-qm", title);
  const out = await land(ws(s.worktree), FAST, () => {});
  await reviewLandings(root);
  return out;
}

describe("finding identity", () => {
  test("BR-2433: paraphrases quoting the same words with the same ids and criterion are one finding; another criterion or quote is another", () => {
    const a = f("contradiction", `${BR(1)} 的「退款三天内到账」和 ${BR(2)} 的「退款七天内到账」矛盾`);
    const b = f("contradiction", `${BR(2)} 写「退款七天内到账」，与 ${BR(1)} 的「退款三天内到账」冲突`);
    expect(identityOf(a)).toBe(identityOf(b));
    expect(identityOf(f("restatement", a.text))).not.toBe(identityOf(a));
    expect(identityOf(f("contradiction", b.text.replace("七天", "五天")))).not.toBe(identityOf(a));
    // Quote marks and id order do not matter.
    expect(identityOf(f("contradiction", `${BR(1)} 和 ${BR(2)} 的“三天”矛盾`))).toBe(identityOf(f("contradiction", `${BR(2)}、${BR(1)} 互相矛盾：「三天」`)));
  });

  test("BR-2433 D-110: restatements of one pair of documents are one finding whatever words they quote; other pairs are others", () => {
    const one = f("restatement", `${BR(1)} 复述了 ${BR(2)} 的「七天内到账」`);
    const other = f("restatement", `${BR(2)} 的「原路退回」又写在 ${BR(1)} 里`);
    expect(identityOf(one)).toBe(identityOf(other));
    expect(identityOf(f("restatement", `${BR(1)} 复述了 ${BR(3)} 的「七天内到账」`))).not.toBe(identityOf(one));
  });

  test("BR-2433: spans holding only ids quote nothing; with no quote the whole squashed text counts; ids match whole", () => {
    expect(quotedSpans(`\`${BR(1)}\` 和 \`${BR(2)}, ${BR(3)}\` 矛盾`)).toEqual([]);
    expect(quotedSpans("「 a   b 」 and `x` and “”")).toEqual(["a b", "x"]);
    expect(identityOf(f("contradiction", `\`${BR(1)}\` 和 \`${BR(2)}\` 矛盾`))).not.toBe(identityOf(f("contradiction", `${BR(1)} 与 ${BR(2)} 矛盾`)));
    expect(identityOf(f("untestable", `  ${BR(1)} 写得   太含糊`))).toBe(identityOf(f("untestable", `${BR(1)} 写得 太含糊`)));
    expect(namedIds(`${BR(201)} 和 ${id("D", 3)}、${id("R", 2)} 与 X${BR(5)}`)).toEqual([BR(201), id("D", 3), id("R", 2)]);
    expect(identityOf(f("untestable", `${BR(1)} vague`)).split(" ")[1]).toBe(BR(1));
  });

  test("BR-2433: a stored finding's criterion is the bracketed criterion name, otherwise note", () => {
    expect(findingOf(`[contradiction] ${BR(1)} x`)).toEqual({ criterion: "contradiction", text: `${BR(1)} x` });
    expect(findingOf("[duplication] twice")).toEqual({ criterion: "duplication", text: "twice" });
    // a criterion retired from the prompt (D-142) is still read back from events stored before
    expect(findingOf("[no-rejected-options] D-9 x")).toEqual({ criterion: "no-rejected-options", text: "D-9 x" });
    expect(findingOf("措辞可以更短")).toEqual({ criterion: "note", text: "措辞可以更短" });
    expect(findingOf("[nonsense] x")).toEqual({ criterion: "note", text: "[nonsense] x" });
  });
});

describe("recording findings", () => {
  test("BR-2434: a blocking finding attaches to every document it names, reviewed or not; one naming none to the reviewed ones; notes are skipped", () => {
    const db = ws(project()).db;
    const r = record(db, [f("contradiction", `${BR(1)} 和 ${BR(7)} 的「三天」矛盾`), f("untestable", "「尽快」无法测试"), f("note", "措辞可以更短")], [BR(2), BR(1)]);
    expect(r.opened.length).toBe(2);
    const open = openFindings(db);
    expect(open.map((x) => [x.criterion, x.docs])).toEqual([
      ["contradiction", [BR(1), BR(7)]],
      ["untestable", [BR(1), BR(2)]],
    ]);
    expect(open[0]).toMatchObject({ change: id("C", 9), event: r.event, sha: "abc123", ids: [BR(1), BR(7)] });
    expect(openFindings(db, [BR(7)]).map((x) => x.criterion)).toEqual(["contradiction"]);
    expect(openFindings(db, [BR(3)])).toEqual([]);
  });

  test("BR-2434: duplication keeps both a cited decision and the reviewed file, including records from older builds", () => {
    const root = project();
    const db = ws(root).db;
    const reviewed = [".claude/skills/example/SKILL.md"];
    const decision = id("D", 3);
    const event = db.event("agent:a", "review.block", null, { review: "duplicate", reviewed });
    const added = recordFindings(db, { findings: [f("duplication", `Repeats ${decision}`)], reviewed, change: null, event, sha: null });
    expect(added.ok).toBe(true);
    expect(openFindings(db)[0]?.docs).toEqual([...reviewed, decision]);
    db.db.query("UPDATE review_findings SET docs=?").run(JSON.stringify([decision]));
    db.db.exec("PRAGMA user_version=0");
    db.close();
    const reopened = ws(root).db;
    expect(openFindings(reopened, reviewed)[0]?.docs).toEqual([...reviewed, decision]);
    reopened.close();
  });

  test("BR-2434 #300: a contradiction or business overlap also attaches its named rules' domain READMEs and the READMEs its text names; other criteria do not", () => {
    const readmes: Readmes = {
      rules: new Map([[BR(1), "billing"], [BR(7), "app/entry"]]),
      domains: [
        { name: "billing", path: "canon/rules/billing/README.md" },
        { name: "app/entry", path: "canon/rules/app/entry/README.md" },
        { name: "entry", path: "canon/rules/entry/README.md" },
        { name: "shop", path: "canon/rules/shop/README.md" },
      ],
    };
    expect(readmesOf(`${BR(7)} 和 app/entry README 相反`, [BR(7)], readmes)).toEqual(["canon/rules/app/entry/README.md"]);
    expect(readmesOf("shop/README.md 和 canon/rules/billing/README.md 重叠", [], readmes)).toEqual(["canon/rules/billing/README.md", "canon/rules/shop/README.md"]);
    const db = ws(project()).db;
    const event = db.event("agent:x", "review.test", null, {});
    const r = recordFindings(db, {
      findings: [f("contradiction", `${BR(1)} 和 shop README 的「三天」矛盾`), f("business-overlap", `${BR(7)} 的业务和「退款」重叠`), f("untestable", `${BR(1)} 的「尽快」无法测试`)],
      reviewed: [BR(1)], change: null, event, sha: null, readmes,
    });
    if (!r.ok) throw new Error(r.error.message);
    expect(openFindings(db).map((x) => [x.criterion, x.ids, x.docs])).toEqual([
      ["contradiction", [BR(1)], [BR(1), "canon/rules/billing/README.md", "canon/rules/shop/README.md"]],
      ["business-overlap", [BR(7)], [BR(7), "canon/rules/app/entry/README.md"]],
      ["untestable", [BR(1)], [BR(1)]],
    ]);
  });

  test("BR-2434, BR-2367: a source-mismatch finding is recorded as an open finding on the decision it names, like the other criteria", () => {
    const db = ws(project()).db;
    const D = id("D", 3);
    // read back from the stored `[criterion] text` form, as the review after landing does
    const r = record(db, [findingOf(`[source-mismatch] ${D} 的方案「只在合入时核对」下的摘录「合入后不再核对」反驳了它`)], [D]);
    expect(r.opened.length).toBe(1);
    expect(openFindings(db).map((x) => [x.criterion, x.ids, x.docs])).toEqual([["source-mismatch", [D], [D]]]);
  });

  test("BR-2434: the same identity is recorded once while open, with new documents added; after it closes it is recorded anew", () => {
    const db = ws(project()).db;
    const first = record(db, [f("untestable", "「尽快」无法测试")], [BR(1)]);
    const again = record(db, [f("untestable", "「尽快」这个词无法测试")], [BR(2)]);
    expect(again.opened).toEqual([]);
    expect(again.existing).toEqual(first.opened);
    expect(openFindings(db).map((x) => x.docs)).toEqual([[BR(1), BR(2)]]);
    expect(closeRetired(db, new Set([BR(1), BR(2)]), again.event)).toEqual([...first.opened]);
    const third = record(db, [f("untestable", "「尽快」无法测试")], [BR(1)]);
    expect(third.opened.length).toBe(1);
    expect(third.opened[0]).not.toBe(first.opened[0]);
  });

  test("BR-2434: a finding that names nothing in a review of nothing fails and the batch records nothing", () => {
    const db = ws(project()).db;
    const event = db.event("agent:x", "review.test", null, {});
    const r = recordFindings(db, { findings: [f("contradiction", `${BR(1)} x`), f("untestable", "vague")], reviewed: [], change: null, event, sha: null });
    expect(r.ok).toBe(false);
    expect(openFindings(db)).toEqual([]);
  });
});

describe("closing findings", () => {
  test("BR-2435: a landing that retires a named rule closes the finding; one that only edits it does not; one naming none closes when all its documents are retired", async () => {
    const root = billing();
    const [e, r2, r3] = [startNew(root, "Edit"), startNew(root, "Retire"), startNew(root, "Retire three")];
    const db = ws(root).db;
    const named = record(db, [f("contradiction", `${BR(1)} 和 ${BR(2)} 的「三天」矛盾`)]).opened[0]!;
    const unnamed = record(db, [f("untestable", "「尽快」无法测试")], [BR(2), BR(3)]).opened[0]!;
    const edited = await landRules(root, "Edit", [[1, "active"]], e);
    expect(edited.kind).toBe("landed");
    expect(openFindings(ws(root).db).map((x) => x.id)).toEqual([named, unnamed]);
    const retired = await landRules(root, "Retire", [[2, "retired"]], r2);
    expect(retired.kind).toBe("landed");
    expect(openFindings(ws(root).db).map((x) => x.id)).toEqual([unnamed]);
    const row = ws(root).db.db.query<{ closed_how: string; closed_event: number; kind: string }, [number]>("SELECT closed_how, closed_event, (SELECT kind FROM events WHERE id = closed_event) AS kind FROM review_findings WHERE id = ?").get(named)!;
    expect(row).toEqual({ closed_how: "retired", closed_event: row.closed_event, kind: "land.ok" });
    const both = await landRules(root, "Retire three", [[3, "retired"]], r3);
    expect(both.kind).toBe("landed");
    expect(openFindings(ws(root).db)).toEqual([]);
  });

  test("BR-2435: superseded decisions close the findings naming them; other ids do not", () => {
    const db = ws(project()).db;
    const a = record(db, [f("amends", `${id("D", 3)} 改了「范围」`)]).opened[0]!;
    const b = record(db, [f("amends", `${id("D", 4)} 改了「范围」`)]).opened[0]!;
    const event = db.event("agent:x", "land.ok", null, {});
    expect(closeRetired(db, new Set([id("D", 3)]), event)).toEqual([a]);
    expect(openFindings(db).map((x) => x.id)).toEqual([b]);
  });

  test("BR-2438: a human spurious verdict closes the open finding of the same identity; real, an agent's refused verdict, or another identity does not", () => {
    const root = project();
    const db = ws(root).db;
    const text = `[contradiction] ${BR(1)} 的「三天」和 ${BR(2)} 矛盾`;
    const block = db.event("agent:x", "review.block", id("C", 4), { findings: ["措辞", text, `[contradiction] ${BR(1)} 的「五天」和 ${BR(2)} 矛盾`], commit: "abc" });
    const open = record(db, [findingOf(`[contradiction] ${BR(2)} 写的「三天」与 ${BR(1)} 冲突`)]).opened[0]!;
    expect(recordVerdict(db, "agent:b", String(block), "2", "spurious", "no").ok).toBe(false);
    expect(recordVerdict(db, "human:alice", String(block), "3", "spurious", "other quote").ok).toBe(true);
    const later = db.event("agent:x", "review.block", id("C", 5), { findings: [text], commit: "def" });
    expect(recordVerdict(db, "human:bob", String(later), "1", "real", "it is real").ok).toBe(true);
    expect(openFindings(db).map((x) => x.id)).toEqual([open]);
    expect(recordVerdict(db, "human:alice", String(block), "2", "spurious", "the scopes differ").ok).toBe(true);
    expect(openFindings(db)).toEqual([]);
    const row = db.db.query<{ closed_how: string; kind: string }, [number]>("SELECT closed_how, (SELECT kind FROM events WHERE id = closed_event) AS kind FROM review_findings WHERE id = ?").get(open)!;
    expect(row).toEqual({ closed_how: "spurious", kind: "review.verdict" });
  });

  test("BR-2434: a later review that does not mention an open finding leaves it open", async () => {
    const root = billing("empty");
    const quiet = startNew(root, "Quiet review");
    const open = record(ws(root).db, [f("contradiction", `${BR(1)} 和 ${BR(2)} 的「三天」矛盾`)]).opened[0]!;
    expect((await landRules(root, "Quiet review", [[1, "active"]], quiet)).kind).toBe("landed");
    expect(ws(root).db.db.query("SELECT 1 FROM events WHERE kind = 'review.ok'").get()).not.toBeNull();
    expect(openFindings(ws(root).db).map((x) => x.id)).toEqual([open]);
  });
});

describe("canon finding close (BR-2453)", () => {
  /** billing with open finding #n on BR-1 and BR-2, recorded at main's commit; `edit` commits a change to BR-1 on main afterwards. */
  function opened() {
    const root = billing();
    const db = ws(root).db;
    const event = db.event("agent:x", "review.block", id("C", 9), {});
    const r = recordFindings(db, { findings: [f("contradiction", `${BR(1)} 和 ${BR(2)} 的「三天」矛盾`)], reviewed: [], change: id("C", 9), event, sha: sh(root, "rev-parse", "main") });
    if (!r.ok) throw new Error(r.error.message);
    const commit = (file: string, text: string) => {
      writeFileSync(join(root, file), text);
      sh(root, "add", "-A");
      sh(root, "commit", "-qm", file);
      return sh(root, "rev-parse", "HEAD");
    };
    return { root, db, n: r.value.opened[0]!, commit };
  }
  const input = (root: string, n: number | string, more: { fixed?: string; spurious?: string; reason?: string }) => ({ cwd: root, main: "main", actor: "agent:test", id: String(n), reason: "why", caller: { key: "human:test", root: "human:test", human: true }, ...more });
  const row = (db: CoordDb, n: number) => db.db.query<{ closed_how: string | null; closed_event: number | null }, [number]>("SELECT closed_how, closed_event FROM review_findings WHERE id = ?").get(n)!;

  test("BR-2502, BR-2477, BR-2478: a worker (agent:<session>:<name>) cannot tier, close or amend a finding; it stays open; a main session still can", () => {
    const { root, db, n, commit } = opened();
    const fix = commit(`canon/rules/billing/${BR(1)}.md`, ruleFile(1).replace("Rule 1.", "Rule 1, only overseas."));
    const worker = "agent:s7:w1";
    const closed = closeFinding(db, { ...input(root, n, { fixed: fix }), actor: worker });
    expect(!closed.ok && closed.error.code).toBe("invalid");
    expect(!closed.ok && closed.error.message).toContain("canon work need-design");
    const tiered = setTier(db, { actor: worker, caller: { key: "claude:s7:w1", root: "claude:s7", human: false }, id: String(n), tier: "A", reason: "x" });
    expect(!tiered.ok && tiered.error.code).toBe("invalid");
    const amended = amendFinding(db, { ...input(root, n, { fixed: fix }), actor: worker });
    expect(!amended.ok && amended.error.code).toBe("invalid");
    expect(row(db, n).closed_how).toBeNull();
    expect(db.db.query<{ n: number }, []>("SELECT count(*) AS n FROM events WHERE kind IN ('finding.close', 'finding.tier', 'finding.amend')").get()!.n).toBe(0);
    expect(isWorker("agent:s1")).toBe(false);
    expect(isWorker("agent:codex-abc:thread-1")).toBe(true);
    expect(isWorker("human:owner")).toBe(false);
    const main = setTier(db, { actor: "agent:s1", caller: { key: "claude:s1", root: "claude:s1", human: false }, id: String(n), tier: "A", reason: "a fix settles it" });
    expect(main.ok).toBe(true);
  });

  test("BR-2453: a test-only fix needs running evidence for its blob and a wording fix needs the rule in its landing", () => {
    const { root, db, n, commit } = opened();
    const criterion = (name: string) => db.db.query("UPDATE review_findings SET criterion=? WHERE id=?").run(name, n);
    commit("canon/config.yaml", 'floor: "true"\ntests: ["*.test.ts"]\nreview: none\n');
    const change = id("C", 9);
    mkdirSync(join(root, "canon/changes"), { recursive: true });

    const before = commit(`canon/changes/${change}.md`, `---\nid: ${change}\nrules: [${BR(1)}]\n---\nFix the rule.\n`);
    const file = "billing.test.ts";
    const fix = commit(file, "test('refund', checkRefund);\n");
    const close = () => closeFinding(db, input(root, n, { fixed: fix }));
    criterion("untestable");
    expect(close().ok).toBe(false);
    recordReport(db, file, sh(root, "rev-parse", `${fix}:${file}`), [{ name: BR(1), suites: [], classname: "", runs: true, line: 1 }], "test_command");
    criterion("wording");
    expect(close().ok).toBe(false);
    db.event("agent:test", "land.ok", change, { base: before, sha: fix });
    expect(close().ok).toBe(true);
  });

  test("BR-2453: --fixed with a later commit on main that changed a document it is attached to closes it with a finding.close event; again is a conflict", () => {
    const { root, db, n, commit } = opened();
    const fix = commit(`canon/rules/billing/${BR(1)}.md`, ruleFile(1).replace("Rule 1.", "Rule 1, only overseas."));
    const c = closeFinding(db, input(root, n, { fixed: fix.slice(0, 9), reason: "narrowed" }));
    expect(c.ok && c.value).toEqual({ id: n, how: "fixed", by: fix });
    const ev = db.db.query<{ id: number; subject: string; actor: string; detail: string }, []>("SELECT id, subject, actor, detail FROM events WHERE kind = 'finding.close'").get()!;
    expect(JSON.parse(ev.detail)).toEqual({ finding: n, how: "fixed", commit: fix, reason: "narrowed", tier: null, by: "owner" });
    expect([ev.subject, ev.actor]).toEqual([id("C", 9), "agent:test"]);
    expect(row(db, n)).toEqual({ closed_how: "fixed", closed_event: ev.id });
    const again = closeFinding(db, input(root, n, { fixed: fix }));
    expect(!again.ok && again.error.code).toBe("conflict");
    expect(!again.ok && again.error.message).toContain("fixed");
  });

  test("BR-2453: --fixed finds a feature's file by its id like a rule's: a later commit changing it closes a finding on the feature; one changing only code does not", () => {
    const root = billing();
    const F = id("F", 3);
    const feature = (goal: string) => `---\nid: ${F}\ntitle: 监控\nstatus: active\n---\n\n## 目标\n\n${goal}\n\n## 成功标准\n\n- S1 议程显示整组测试。\n`;
    mkdirSync(join(root, "canon/features"), { recursive: true });
    writeFileSync(join(root, `canon/features/${F}.md`), feature("看到每个 worker 在做什么。"));
    sh(root, "add", "-A");
    sh(root, "commit", "-qm", "feature");
    const db = ws(root).db;
    const event = db.event("agent:x", "review.block", id("C", 9), {});
    const r = recordFindings(db, { findings: [f("untestable", `${F} 的目标没有验收方式`)], reviewed: [F], change: id("C", 9), event, sha: sh(root, "rev-parse", "main") });
    if (!r.ok) throw new Error(r.error.message);
    const n = r.value.opened[0]!;
    const commit = (file: string, text: string) => {
      writeFileSync(join(root, file), text);
      sh(root, "add", "-A");
      sh(root, "commit", "-qm", file);
      return sh(root, "rev-parse", "HEAD");
    };
    const code = commit("src/billing/a.ts", "x\n");
    const other = closeFinding(db, input(root, n, { fixed: code }));
    expect(!other.ok && other.error.message).toContain("changes none");
    const fix = commit(`canon/features/${F}.md`, feature("看到每个 worker 在做什么。").replace("- S1 议程显示整组测试。", "- S1 议程显示整组测试。\n- S2 每个 worker 的状态和时长（测试证明）。"));
    const c = closeFinding(db, input(root, n, { fixed: fix, reason: "S2 added" }));
    expect(c.ok && c.value).toEqual({ id: n, how: "fixed", by: fix });
  });

  test("BR-2453: --fixed refuses the commit the review saw, one that changes none of its documents, and one not on main", () => {
    const { root, db, n, commit } = opened();
    const seen = closeFinding(db, input(root, n, { fixed: "main" }));
    expect(!seen.ok && [seen.error.code, seen.error.message.includes("must come after")]).toEqual(["refused", true]);
    const code = commit("src/billing/a.ts", "x\n");
    const other = closeFinding(db, input(root, n, { fixed: code }));
    expect(!other.ok && [other.error.code, other.error.message.includes("changes none")]).toEqual(["refused", true]);
    sh(root, "checkout", "-qb", "side");
    const off = commit(`canon/rules/billing/${BR(2)}.md`, ruleFile(2).replace("Rule 2.", "Rule 2, side."));
    sh(root, "checkout", "-q", "main");
    const offMain = closeFinding(db, input(root, n, { fixed: off }));
    expect(!offMain.ok && [offMain.error.code, offMain.error.message.includes("not on main")]).toEqual(["refused", true]);
    expect(row(db, n).closed_how).toBeNull();
  });

  test("BR-2453: an overview finding also accepts a fix or a quote in canon/architecture.md; other criteria do not", () => {
    const root = billing();
    const db = ws(root).db;
    const event = db.event("agent:x", "review.block", id("C", 9), {});
    const r = recordFindings(db, {
      findings: [f("overview", `总览和 ${BR(1)} 矛盾`), f("contradiction", `${BR(2)} 和总览矛盾`)],
      reviewed: [], change: id("C", 9), event, sha: sh(root, "rev-parse", "main"),
    });
    if (!r.ok) throw new Error(r.error.message);
    const [over, contra] = r.value.opened;
    const commit = (file: string, text: string) => {
      writeFileSync(join(root, file), text);
      sh(root, "add", "-A");
      sh(root, "commit", "-qm", file);
      return sh(root, "rev-parse", "HEAD");
    };
    const fix = commit("canon/architecture.md", "# 总览\n\n主 checkout 签出 main，细节见规则。\n");
    const refused = closeFinding(db, input(root, contra!, { fixed: fix, reason: "overview only counts for overview findings" }));
    expect(!refused.ok && [refused.error.code, refused.error.message.includes("changes none")]).toEqual(["refused", true]);
    const closed = closeFinding(db, input(root, over!, { fixed: fix, reason: "the overview now matches the rule" }));
    expect(closed.ok && closed.value).toEqual({ id: over!, how: "fixed", by: fix });
    const quoted = closeFinding(db, input(root, contra!, { spurious: "主 checkout 签出 main，细节见规则。", reason: "quote is only in the overview" }));
    expect(!quoted.ok && quoted.error.code).toBe("refused");
    const r2 = recordFindings(db, {
      findings: [f("overview", `总览和 ${BR(3)} 矛盾`)],
      reviewed: [], change: id("C", 9), event: db.event("agent:x", "review.block", id("C", 9), {}), sha: sh(root, "rev-parse", "main"),
    });
    if (!r2.ok) throw new Error(r2.error.message);
    const over2 = r2.value.opened[0]!;
    const byQuote = closeFinding(db, input(root, over2, { spurious: "主 checkout 签出 main，细节见规则。", reason: "the overview already says so" }));
    expect(byQuote.ok && byQuote.value).toEqual({ id: over2, how: "spurious", by: "canon/architecture.md" });
  });

  test("BR-2453 #300: a contradiction whose wrong side is its rule's domain README is closed by the commit fixing the README; an unrelated commit is still refused", () => {
    const root = billing();
    const db = ws(root).db;
    const readmes: Readmes = { rules: new Map([[BR(1), "billing"]]), domains: [{ name: "billing", path: "canon/rules/billing/README.md" }] };
    const r = recordFindings(db, { findings: [f("contradiction", `${BR(1)} 写「三天」，billing README 写「五天」，两者相反`)], reviewed: [], change: id("C", 9), event: db.event("agent:x", "review.block", id("C", 9), {}), sha: sh(root, "rev-parse", "main"), readmes });
    if (!r.ok) throw new Error(r.error.message);
    const n = r.value.opened[0]!;
    const commit = (file: string, text: string) => {
      writeFileSync(join(root, file), text);
      sh(root, "add", "-A");
      sh(root, "commit", "-qm", file);
      return sh(root, "rev-parse", "HEAD");
    };
    expect(canon(root, "finding", "tier", String(n), "A", "--reason", "the README must follow the rule").code).toBe(0);
    const code = commit("src/billing/a.ts", "x\n");
    const unrelated = canon(root, "finding", "close", String(n), "--fixed", code, "--reason", "code only");
    expect([unrelated.code, unrelated.err.includes("changes none")]).toEqual([1, true]);
    const fix = commit("canon/rules/billing/README.md", "---\ncode: [src/billing]\n---\n# billing\n\n退款三天。\n\n## 术语\n\n- **退款**：钱退回\n\n## 业务\n\n- **x**：y\n");
    const closed = canon(root, "finding", "close", String(n), "--fixed", fix, "--reason", "the README now follows the rule");
    expect([closed.code, closed.out.trim()]).toEqual([0, `closed review finding #${n}: fixed by ${fix.slice(0, 9)}`]);
  });

  test("BR-2453: --spurious closes with a quote of 8 or more characters found word for word in one of its documents on main, across a line break; 7 or not there is refused", () => {
    const { root, db, n, commit } = opened();
    commit(`canon/rules/billing/${BR(2)}.md`, ruleFile(2).replace("Rule 2.", "本规则只适用于\n海外订单的退款。"));
    const short = closeFinding(db, input(root, n, { spurious: "海外订单的退款" }));
    expect(!short.ok && short.error.code).toBe("refused");
    const absent = closeFinding(db, input(root, n, { spurious: "的「三天」矛盾，确实如此" }));
    expect(!absent.ok && [absent.error.code, absent.error.message.includes(`${BR(1)}, ${BR(2)}`)]).toEqual(["refused", true]);
    const c = closeFinding(db, input(root, n, { spurious: "海外订单的退款。" }));
    expect(c.ok && c.value).toEqual({ id: n, how: "spurious", by: BR(2) });
    expect(row(db, n).closed_how).toBe("spurious");
  });

  test("BR-2453, BR-2478: usage errors exit 2, an unknown finding or commit 3, a closed one 5; an agent closes one once it has a tier, #n works as n, and the line says how", () => {
    const { root, n, commit } = opened();
    expect(canon(root, "finding", "close", "0", "--fixed", "main", "--reason", "x").code).toBe(2);
    expect(canon(root, "finding", "close", String(n), "--reason", "x").code).toBe(2);
    expect(canon(root, "finding", "close", String(n), "--fixed", "main", "--spurious", "Rule 1 text", "--reason", "x").code).toBe(2);
    expect(canon(root, "finding", "close", String(n), "--fixed", "main", "--reason", "  ").code).toBe(2);
    expect(canon(root, "finding", "close", "99", "--fixed", "main", "--reason", "x").code).toBe(3);
    expect(canon(root, "finding", "close", String(n), "--fixed", "nosuchref", "--reason", "x").code).toBe(3);
    const fix = commit(`canon/rules/billing/${BR(1)}.md`, ruleFile(1).replace("Rule 1.", "Rule 1, fixed."));
    expect(canon(root, "finding", "close", `#${n}`, "--fixed", fix, "--reason", "x").code).toBe(1);
    expect(canon(root, "finding", "tier", String(n), "A", "--reason", "wording the code already decides").code).toBe(0);
    const done = canon(root, "finding", "close", `#${n}`, "--fixed", fix, "--reason", "x");
    expect([done.code, done.out.trim()]).toEqual([0, `closed review finding #${n}: fixed by ${fix.slice(0, 9)}`]);
    expect(canon(root, "finding", "close", String(n), "--fixed", fix, "--reason", "x").code).toBe(5);
  });
});

describe("showing findings", () => {
  test("BR-2436: canon context lists each open finding once with criterion, ids, text, change and age; closed ones and none give no section", () => {
    const root = billing();
    expect(canon(root, "context", "billing").out).not.toContain("Open review findings");
    const db = ws(root).db;
    const first = record(db, [f("contradiction", `${BR(1)} 和 ${BR(7)} 的「三天」矛盾`)]).opened[0]!;
    record(db, [f("untestable", "「尽快」无法测试")], [BR(1), BR(2)], null);
    const today = new Date().toISOString().slice(0, 10);
    const out = canon(root, "context", "billing").out;
    expect(out).toContain("# Open review findings\n\nGive each a tier with canon finding tier <n> A|B|C")
    expect(out).toContain("Settle each now: fixed, canon finding close <n> --fixed <commit> --reason \"<why>\";");
    expect(out).toContain(`- #${first} untriaged [contradiction] ${BR(1)}, ${BR(7)}: ${BR(1)} 和 ${BR(7)} 的「三天」矛盾 (${id("C", 9)}, opened ${today}, 0 days ago)`);
    expect(out.match(/untriaged \[untestable\] -: 「尽快」无法测试 \(opened \d{4}-\d{2}-\d{2}, 0 days ago\)/g)?.length).toBe(1);
    // BR-7 lives in another domain; asked about directly, it shows the finding too.
    mkdirSync(join(root, "canon/rules/shipping"), { recursive: true });
    writeFileSync(join(root, "canon/rules/shipping/README.md"), "---\ncode: [src/shipping]\n---\n# shipping\n\nParcels.\n");
    writeFileSync(join(root, `canon/rules/shipping/${BR(7)}.md`), ruleFile(7));
    expect(canon(root, "context", BR(7)).out).toContain(`- #${first} untriaged [contradiction]`);
    db.db.query("UPDATE review_findings SET closed_at = 'x', closed_how = 'spurious' WHERE criterion = 'untestable'").run();
    expect(canon(root, "context", "billing").out).not.toContain("[untestable]");
    db.db.query("UPDATE review_findings SET closed_at = 'x', closed_how = 'spurious'").run();
    expect(canon(root, "context", "billing").out).not.toContain("Open review findings");
  });

  test("BR-2436, BR-2477: the age is whole days since recording, one day singular; the tier, or untriaged, follows the number", () => {
    const base = { id: 1, identity: "x", criterion: "untestable", ids: [], docs: [BR(1)], text: "t", change: null, event: 1, sha: null, openedAt: "2026-11-01T10:00:00.000Z", tier: null };
    expect(renderFinding(base, new Date("2026-11-04T09:00:00.000Z"))).toBe("#1 untriaged [untestable] -: t (opened 2026-11-01, 2 days ago)");
    expect(renderFinding({ ...base, tier: "B" }, new Date("2026-11-04T09:00:00.000Z"))).toBe("#1 tier B [untestable] -: t (opened 2026-11-01, 2 days ago)");
    expect(renderFinding(base, new Date("2026-11-04T10:00:00.000Z"))).toBe("#1 untriaged [untestable] -: t (opened 2026-11-01, 3 days ago)");
    expect(renderFinding(base, new Date("2026-11-02T10:00:00.000Z"))).toBe("#1 untriaged [untestable] -: t (opened 2026-11-01, 1 day ago)");
  });

  test("BR-2437, BR-2477: brief in a change worktree lists the findings on the documents the change names; elsewhere a count, none no line", () => {
    const root = billing();
    expect(canon(root, "brief").out).not.toContain("open review finding");
    mkdirSync(join(root, "canon/changes"), { recursive: true });
    const change = (n: number, body: string, extra = "") => writeFileSync(join(root, `canon/changes/${id("C", n)}.md`), `---\nid: ${id("C", n)}\ntitle: Change ${n}\nstatus: open\n${extra}---\n\n## 为什么\n\n${body}\n\n## 要改什么\n\nx.\n\n## 任务\n\n- [ ] x\n`);
    change(2, "x.", `rules: [${BR(1)}]\n`);
    change(3, `\`${BR(1)}\` only as an example.`);
    sh(root, "add", "-A");
    sh(root, "commit", "-qm", "changes");
    const wt = (c: string) => canon(root, "work", "start", c).out.match(/cd (.+)/)![1]!.trim();
    // both started before the findings, as parallel sessions' would be (BR-2464)
    const [w2, w3] = [wt(id("C", 2)), wt(id("C", 3))];
    const db = ws(root).db;
    const one = record(db, [f("contradiction", `${BR(1)} 和 ${BR(7)} 的「三天」矛盾`)]).opened[0]!;
    record(db, [f("untestable", "「尽快」无法测试")], [BR(1)]);
    const inChange = canon(w2, "brief").out;
    expect(inChange).toContain(`Open review finding #${one} untriaged [contradiction] ${BR(1)}, ${BR(7)}: `);
    expect(inChange.match(/Open review finding #/g)?.length).toBe(2);
    expect(inChange).not.toContain("open review finding(s)");
    expect(canon(w3, "brief").out).not.toContain("Open review finding");
    expect(canon(root, "brief").out).toContain("2 open review finding(s) on 2 document(s) (A 0, B 0, C 0, untriaged 2): canon context <id> lists them");
  });
});

describe("finding tiers (BR-2477, BR-2478, BR-2479, BR-2480, D-118)", () => {
  /** billing with open finding #n on BR-1 and BR-2, and a later fix of BR-1 on main. */
  function fixture() {
    const root = billing();
    const db = ws(root).db;
    const event = db.event("agent:x", "review.block", id("C", 9), {});
    const r = recordFindings(db, { findings: [f("contradiction", `${BR(1)} 和 ${BR(2)} 的「三天」矛盾`)], reviewed: [], change: id("C", 9), event, sha: sh(root, "rev-parse", "main") });
    if (!r.ok) throw new Error(r.error.message);
    const commit = (text: string) => {
      writeFileSync(join(root, `canon/rules/billing/${BR(1)}.md`), ruleFile(1).replace("Rule 1.", text));
      sh(root, "add", "-A");
      sh(root, "commit", "-qm", text);
      return sh(root, "rev-parse", "HEAD");
    };
    return { root, db, n: r.value.opened[0]!, fix: commit("Rule 1, fixed."), commit };
  }
  const main: Caller = { key: "claude:main-session", root: "claude:main-session", human: false };
  const owner: Caller = { key: "human:owner", root: "human:owner", human: true };
  const advisor: Caller = { key: "codex:advisor", root: "codex:advisor", human: false };
  const close = (root: string, db: CoordDb, n: number, caller: Caller, more: { fixed?: string; spurious?: string; owner?: string; covers?: string }) => closeFinding(db, { cwd: root, main: "main", actor: "agent:test", id: String(n), reason: "why", caller, ...more });
  const tier = (db: CoordDb, n: number, t: string, caller: Caller = main) => setTier(db, { actor: "agent:test", caller, id: String(n), tier: t, reason: "because" });
  const adv = (root: string, db: CoordDb, n: number, caller: Caller, verdict: "support" | "oppose", target: { fixed?: string; spurious?: string }) => advise(db, { cwd: root, main: "main", actor: "agent:a", caller, id: String(n), verdict, reason: "checked", ...target });
  const why = (r: { ok: boolean; error?: { message: string } }) => (r.ok ? "ok" : r.error!.message);

  test("BR-2477: a finding starts untriaged; a session sets and raises its tier with a reason but never lowers it; the owner may", () => {
    const { db, n } = fixture();
    expect(openFindings(db)[0]!.tier).toBeNull();
    expect(setTier(db, { actor: "a", caller: main, id: String(n), tier: "D", reason: "x" }).ok).toBe(false);
    expect(setTier(db, { actor: "a", caller: main, id: String(n), tier: "A", reason: " " }).ok).toBe(false);
    expect(tier(db, n, "a").ok).toBe(true);
    expect(tier(db, n, "C").ok).toBe(true);
    expect(why(tier(db, n, "B"))).toContain("a session only raises a tier");
    expect(tier(db, n, "B", owner).ok).toBe(true);
    expect(openFindings(db)[0]!.tier).toBe("B");
    expect(db.db.query<{ n: number }, []>("SELECT count(*) AS n FROM events WHERE kind = 'finding.tier'").get()!.n).toBe(3);
  });

  test("BR-2478: an untriaged finding is not closed by a session, not even with an approved --owner; tier A closes as fixed alone but not as spurious; the owner closes any", () => {
    const { root, db, n, fix } = fixture();
    expect(why(close(root, db, n, main, { fixed: fix }))).toContain("has no tier yet");
    const approved = askOwner(db, { cwd: root, main: "main", actor: "agent:test", id: String(n), fixed: fix, reason: "x" });
    if (!approved.ok) throw new Error(approved.error.message);
    db.db.query("UPDATE questions SET answer = ?, answered_by = 'human:owner' WHERE id = ?").run(APPROVE, approved.value.question);
    expect(why(close(root, db, n, main, { fixed: fix, owner: String(approved.value.question) }))).toContain("has no tier yet");
    tier(db, n, "A");
    expect(why(close(root, db, n, main, { spurious: "untested: fixture" }))).toContain("a spurious close needs another session's support");
    expect(close(root, db, n, main, { fixed: fix }).ok).toBe(true);
    const other = fixture();
    expect(close(other.root, other.db, other.n, owner, { fixed: other.fix }).ok).toBe(true);
  });

  test("BR-2478, BR-2479: tier B needs another session's support for this very close; its own, an objection, or support for an older fix does not do", () => {
    const { root, db, n, fix, commit } = fixture();
    tier(db, n, "B");
    expect(why(close(root, db, n, main, { fixed: fix }))).toContain("another session must support");
    adv(root, db, n, main, "support", { fixed: fix });
    expect(why(close(root, db, n, main, { fixed: fix }))).toContain("another session must support");
    adv(root, db, n, advisor, "support", { fixed: fix });
    const newer = commit("Rule 1, fixed again.");
    expect(why(close(root, db, n, main, { fixed: newer }))).toContain("another session must support");
    adv(root, db, n, advisor, "oppose", { fixed: fix });
    expect(why(close(root, db, n, main, { fixed: fix }))).toContain("opposes");
    adv(root, db, n, advisor, "support", { fixed: newer });
    const c = close(root, db, n, main, { fixed: newer });
    expect(c.ok).toBe(true);
    const ev = db.db.query<{ detail: string }, []>("SELECT detail FROM events WHERE kind = 'finding.close'").get()!;
    expect(JSON.parse(ev.detail)).toMatchObject({ tier: "B", advisors: ["codex:advisor"] });
  });

  test("BR-2480: a spurious ask checks the quote as the close will: too short or not in its documents is refused before any question; the CLI prints the options to copy", () => {
    const { root, db, n } = fixture();
    const asked = () => db.db.query<{ n: number }, []>("SELECT count(*) AS n FROM questions").get()!.n;
    const before = asked();
    expect(why(askOwner(db, { cwd: root, main: "main", actor: "agent:test", id: String(n), spurious: "Rule 2", reason: "x" }))).toContain("at least 8 characters");
    expect(why(askOwner(db, { cwd: root, main: "main", actor: "agent:test", id: String(n), spurious: "nowhere in any document", reason: "x" }))).toContain("in none of the documents");
    expect(asked()).toBe(before);
    tier(db, n, "C");
    const r = canon(root, "finding", "ask", String(n), "--spurious", "untested: fixture", "--reason", "x");
    expect(r.code).toBe(0);
    expect(r.out.trim().split("\n").at(-1)).toBe(`options, word for word: "${APPROVE}" and "${REJECT}"`);
    expect(asked()).toBe(before + 1);
  });

  test("BR-2478, BR-2480: with no advisor, a tier B finding goes to the owner: the refusal says so, and the owner's approval closes it", () => {
    const { root, db, n, fix } = fixture();
    tier(db, n, "B");
    expect(why(close(root, db, n, main, { fixed: fix }))).toContain(`ask the owner instead (canon finding ask ${n}, then --owner <question>)`);
    const a = askOwner(db, { cwd: root, main: "main", actor: "agent:test", id: String(n), fixed: fix, reason: "no advisor online" });
    if (!a.ok) throw new Error(a.error.message);
    db.db.query("UPDATE questions SET answer = ?, answered_by = 'human:owner' WHERE id = ?").run(APPROVE, a.value.question);
    expect(close(root, db, n, main, { fixed: fix, owner: String(a.value.question) }).ok).toBe(true);
  });

  /** `db` whose next write transaction first runs `other`, as another session's write landing between a read and this write (#224). */
  function between(db: CoordDb, other: () => void): CoordDb {
    let pending = true;
    const sqlite = new Proxy(db.db, {
      get(target, key) {
        if (key === "transaction")
          return (fn: () => unknown) => ({
            immediate() {
              if (pending) {
                pending = false;
                other();
              }
              return target.transaction(fn).immediate();
            },
          });
        const v = Reflect.get(target, key) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    return new Proxy(db, {
      get(target, key) {
        if (key === "db") return sqlite;
        const v = Reflect.get(target, key) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
  }

  test("BR-2477, BR-2478, BR-2480: a raise to C, an objection or an owner question another session commits before this one writes is seen: the stale lower, the close and the second ask are refused (#222, #223, #224)", () => {
    const one = fixture();
    const other = ws(one.root).db;
    tier(one.db, one.n, "A");
    expect(why(setTier(between(one.db, () => tier(other, one.n, "C")), { actor: "a", caller: main, id: String(one.n), tier: "B", reason: "stale" }))).toContain("a session only raises a tier");
    expect(openFindings(one.db)[0]!.tier).toBe("C");
    const two = fixture();
    tier(two.db, two.n, "A");
    expect(why(close(two.root, between(two.db, () => tier(ws(two.root).db, two.n, "C")), two.n, main, { fixed: two.fix }))).toContain("is tier C");
    const three = fixture();
    tier(three.db, three.n, "B");
    adv(three.root, three.db, three.n, advisor, "support", { fixed: three.fix });
    expect(why(close(three.root, between(three.db, () => adv(three.root, ws(three.root).db, three.n, advisor, "oppose", { fixed: three.fix })), three.n, main, { fixed: three.fix }))).toContain("opposes");
    const four = fixture();
    tier(four.db, four.n, "C");
    let raced: unknown;
    const second = askOwner(between(four.db, () => (raced = askOwner(ws(four.root).db, { cwd: four.root, main: "main", actor: "b", id: String(four.n), fixed: four.fix, reason: "other" }))), { cwd: four.root, main: "main", actor: "a", id: String(four.n), fixed: four.fix, reason: "first" });
    expect((raced as { ok: boolean }).ok).toBe(true);
    expect(why(second)).toContain("already waits on owner question");
    expect(four.db.db.query<{ n: number }, []>("SELECT count(*) AS n FROM questions WHERE answer IS NULL").get()!.n).toBe(1);
  });

  test("BR-2628 BR-2480: once the owner question a finding waits on is withdrawn, canon finding ask may ask again", () => {
    const f = fixture();
    tier(f.db, f.n, "C");
    const first = askOwner(f.db, { cwd: f.root, main: "main", actor: "agent:a", id: String(f.n), fixed: f.fix, reason: "first" });
    expect(first.ok).toBe(true);
    expect(why(askOwner(f.db, { cwd: f.root, main: "main", actor: "agent:a", id: String(f.n), fixed: f.fix, reason: "again" }))).toContain("already waits on owner question");
    const q = f.db.db.query<{ id: number }, []>("SELECT MAX(id) AS id FROM questions").get()!.id;
    expect(withdraw(f.db, "agent:a", q, "问法不对，重问", undefined, false).ok).toBe(true);
    expect(askOwner(f.db, { cwd: f.root, main: "main", actor: "agent:a", id: String(f.n), fixed: f.fix, reason: "again" }).ok).toBe(true);
  });

  test("BR-2478: support from the closer's own session does not count: a subagent closing on its parent's support is refused, a sibling's too; a subagent or worker may still close on the owner's approval (#225)", () => {
    const { root, db, n, fix } = fixture();
    tier(db, n, "B");
    const parent = callerOf({ CODEX_SESSION_ID: "root-s", CODEX_THREAD_ID: "root-s" }, "agent:root");
    const child = callerOf({ CODEX_SESSION_ID: "root-s", CODEX_THREAD_ID: "child-t" }, "agent:root:child");
    expect(child.root).toBe(parent.root);
    adv(root, db, n, parent, "support", { fixed: fix });
    expect(why(close(root, db, n, child, { fixed: fix }))).toContain("this is a subagent");
    const sibling = callerOf({ CODEX_SESSION_ID: "root-s", CODEX_THREAD_ID: "other-t" }, "agent:root:other");
    const top = callerOf({ CODEX_SESSION_ID: "root-s", CODEX_THREAD_ID: "root-s" }, "agent:root");
    db.db.query("INSERT INTO finding_advice(finding, session, actor, verdict, how, target, reason, at, docs_at) VALUES (?, ?, 'x', 'support', 'fixed', ?, 'r', 'now', NULL)").run(n, sibling.key, fix);
    expect(why(close(root, db, n, top, { fixed: fix }))).toContain("another session must support");
    const worker = callerOf({ CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "w1", CLAUDE_DELEGATE_CHILD: "1" }, "agent:w1");
    adv(root, db, n, advisor, "support", { fixed: fix });
    expect(why(close(root, db, n, worker, { fixed: fix }))).toContain("this is a delegated worker");
    const a = askOwner(db, { cwd: root, main: "main", actor: "agent:test", id: String(n), fixed: fix, reason: "worker's fix" });
    if (!a.ok) throw new Error(a.error.message);
    db.db.query("UPDATE questions SET answer = ?, answered_by = 'human:owner' WHERE id = ?").run(APPROVE, a.value.question);
    expect(close(root, db, n, child, { fixed: fix, owner: String(a.value.question) }).ok).toBe(true);
  });

  test("BR-2479, BR-2480: a spurious close's support or owner approval stops counting once a document the finding names changes on main; a change to another file does not matter, and a fix's support is bound to its commit only (#226)", () => {
    const quote = "untested: fixture";
    const one = fixture();
    tier(one.db, one.n, "B");
    adv(one.root, one.db, one.n, advisor, "support", { spurious: quote });
    writeFileSync(join(one.root, "README.md"), "unrelated\n");
    sh(one.root, "add", "-A");
    sh(one.root, "commit", "-qm", "unrelated");
    expect(close(one.root, one.db, one.n, main, { spurious: quote }).ok).toBe(true);
    const two = fixture();
    tier(two.db, two.n, "B");
    adv(two.root, two.db, two.n, advisor, "support", { spurious: quote });
    two.commit("Rule 1, fixed. Exception: orders below 100 get no refund.");
    expect(why(close(two.root, two.db, two.n, main, { spurious: quote }))).toContain("another session must support");
    adv(two.root, two.db, two.n, advisor, "support", { spurious: quote });
    expect(close(two.root, two.db, two.n, main, { spurious: quote }).ok).toBe(true);
    const three = fixture();
    tier(three.db, three.n, "C");
    const a = askOwner(three.db, { cwd: three.root, main: "main", actor: "agent:test", id: String(three.n), spurious: quote, reason: "holds" });
    if (!a.ok) throw new Error(a.error.message);
    three.db.db.query("UPDATE questions SET answer = ?, answered_by = 'human:owner' WHERE id = ?").run(APPROVE, a.value.question);
    three.commit("Rule 1, changed after the approval.");
    expect(why(close(three.root, three.db, three.n, main, { spurious: quote, owner: String(a.value.question) }))).toContain("changed on main since the owner approved");
    const four = fixture();
    tier(four.db, four.n, "B");
    adv(four.root, four.db, four.n, advisor, "support", { fixed: four.fix });
    four.commit("Rule 1, edited again after the fix.");
    expect(close(four.root, four.db, four.n, main, { fixed: four.fix }).ok).toBe(true);
  });

  test("BR-2479: a subagent, a delegated worker or an unnamed session cannot advise; callerOf reads the host environment, not CANON_ACTOR", () => {
    const { root, db, n, fix } = fixture();
    const sub = callerOf({ CODEX_SESSION_ID: "s1", CODEX_THREAD_ID: "t2" }, "agent:x");
    expect(why(adv(root, db, n, sub, "support", { fixed: fix }))).toContain("a subagent");
    const worker = callerOf({ CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "w1", CLAUDE_DELEGATE_CHILD: "1" }, "agent:w1");
    expect(why(adv(root, db, n, worker, "support", { fixed: fix }))).toContain("a delegated worker");
    expect(why(adv(root, db, n, callerOf({ CLAUDECODE: "1" }, "agent:unknown"), "support", { fixed: fix }))).toContain("cannot name");
    expect(callerOf({ CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "abc", CANON_ACTOR: "agent:someone" }, "agent:someone")).toEqual({ key: "claude:abc", root: "claude:abc", human: false });
    expect(callerOf({}, "human:me")).toEqual({ key: "human:me", root: "human:me", human: true });
  });

  test("BR-2478, BR-2480: tier C closes only with the owner's approval of this close; a pending question exempts it from the debt, a rejection or another close does not do", () => {
    const { root, db, n, fix, commit } = fixture();
    tier(db, n, "C");
    expect(why(close(root, db, n, main, { fixed: fix }))).toContain("the owner decides");
    const a = askOwner(db, { cwd: root, main: "main", actor: "agent:test", id: String(n), fixed: fix, reason: "narrows BR-1 to domestic orders" });
    expect(a.ok).toBe(true);
    if (!a.ok) return;
    expect(a.value.text).toStartWith(`Close review finding #${n} ([contradiction] ${BR(1)}, ${BR(2)}: `);
    expect(db.db.query<{ question: number }, [number]>("SELECT question FROM review_findings WHERE id = ?").get(n)!.question).toBe(a.value.question);
    expect(why(askOwner(db, { cwd: root, main: "main", actor: "agent:test", id: String(n), fixed: fix, reason: "again" }))).toContain("already waits on owner question");
    const q = String(a.value.question);
    expect(why(close(root, db, n, main, { fixed: fix, owner: q }))).toContain("not answered yet");
    db.db.query("UPDATE questions SET answer = ?, answered_by = 'human:owner' WHERE id = ?").run(REJECT, a.value.question);
    expect(why(close(root, db, n, main, { fixed: fix, owner: q }))).toContain("did not approve");
    const b = askOwner(db, { cwd: root, main: "main", actor: "agent:test", id: String(n), fixed: fix, reason: "second try" });
    if (!b.ok) throw new Error(b.error.message);
    db.db.query("UPDATE questions SET answer = ?, answered_by = 'agent:x', relayed = 'approve', witness = 'differs' WHERE id = ?").run(APPROVE, b.value.question);
    expect(why(close(root, db, n, main, { fixed: fix, owner: String(b.value.question) }))).toContain("not backed");
    db.db.query("UPDATE questions SET witness = 'match' WHERE id = ?").run(b.value.question);
    const newer = commit("Rule 1, other fix.");
    expect(why(close(root, db, n, main, { fixed: newer, owner: String(b.value.question) }))).toContain("ask again for this close");
    expect(close(root, db, n, main, { fixed: fix, owner: String(b.value.question) }).ok).toBe(true);
  });

  test("BR-2480: an older owner answer that decides the close is reused with a quote of its words; one about another finding, or an absent quote, is not", () => {
    const { root, db, n, fix } = fixture();
    tier(db, n, "C");
    const older = ask(db, "agent:x", null, "Should domestic orders keep the three-day refund window?", ["yes, keep three days", "no"]);
    expect(why(close(root, db, n, main, { fixed: fix, owner: String(older) }))).toContain("not answered yet");
    db.db.query("UPDATE questions SET answer = 'yes, keep three days', answered_by = 'human:owner' WHERE id = ?").run(older);
    expect(why(close(root, db, n, main, { fixed: fix, owner: String(older) }))).toContain("add --covers");
    expect(why(close(root, db, n, main, { fixed: fix, owner: String(older), covers: "overseas orders only" }))).toContain("not in its question or answer");
    const elsewhere = fixture();
    tier(elsewhere.db, elsewhere.n, "C");
    const foreign = askOwner(elsewhere.db, { cwd: elsewhere.root, main: "main", actor: "agent:test", id: String(elsewhere.n), fixed: elsewhere.fix, reason: "x" });
    if (!foreign.ok) throw new Error(foreign.error.message);
    db.db.query("INSERT INTO finding_asks(question, finding, how, target) VALUES (?, ?, 'fixed', ?)").run(older, n + 1, fix);
    expect(why(close(root, db, n, main, { fixed: fix, owner: String(older), covers: "keep the three-day refund window" }))).toContain(`asked about finding #${n + 1}`);
    db.db.query("DELETE FROM finding_asks WHERE question = ?").run(older);
    const c = close(root, db, n, main, { fixed: fix, owner: String(older), covers: "keep the three-day refund window" });
    expect(c.ok).toBe(true);
    const ev = db.db.query<{ detail: string }, []>("SELECT detail FROM events WHERE kind = 'finding.close'").get()!;
    expect(JSON.parse(ev.detail)).toMatchObject({ tier: "C", owner: older, covers: "keep the three-day refund window" });
  });

  test("BR-2480 BR-2478: with no other session to advise, a tier B finding closes as spurious by citing the owner's standing authorization (#66)", () => {
    const { root, db, n } = fixture();
    tier(db, n, "B");
    expect(why(close(root, db, n, main, { spurious: "untested: fixture" }))).toContain("another session");
    const standing = ask(db, "agent:x", null, "长期授权：没有别的会话能出意见时，由主会话自己判断并关闭误判的意见？", ["approve: 主会话自己判断误判的意见，判断不了再问我", "reject: 每次仍然问我"]);
    db.db.query("UPDATE questions SET answer = 'approve: 主会话自己判断误判的意见，判断不了再问我', answered_by = 'human:owner' WHERE id = ?").run(standing);
    expect(why(close(root, db, n, main, { spurious: "untested: fixture", owner: String(standing), covers: "每次都由负责人批准" }))).toContain("not in its question or answer");
    const c = close(root, db, n, main, { spurious: "untested: fixture", owner: String(standing), covers: "主会话自己判断误判的意见" });
    expect(c.ok).toBe(true);
    const ev = db.db.query<{ detail: string }, []>("SELECT detail FROM events WHERE kind = 'finding.close'").get()!;
    expect(JSON.parse(ev.detail)).toMatchObject({ tier: "B", owner: standing, covers: "主会话自己判断误判的意见" });
  });

  test("BR-2483: a closed finding's closing is corrected with amend: spurious to fixed by a later commit; the earlier close event stays and the row points at the amend", () => {
    const { root, db, n, fix } = fixture();
    tier(db, n, "B");
    adv(root, db, n, advisor, "support", { spurious: "untested: fixture" });
    expect(close(root, db, n, main, { spurious: "untested: fixture" }).ok).toBe(true);
    const first = db.db.query<{ closed_event: number }, [number]>("SELECT closed_event FROM review_findings WHERE id = ?").get(n)!.closed_event;
    const amend = (more: { fixed?: string; spurious?: string; reason?: string }, caller: Caller = main) => amendFinding(db, { cwd: root, main: "main", actor: "agent:test", id: String(n), reason: "the advisor showed it was real", caller, ...more });
    expect(why(amend({ fixed: fix, reason: " " }))).toContain("say why the earlier closing was wrong");
    expect(why(amend({ fixed: fix }))).toContain("another session must support");
    adv(root, db, n, advisor, "support", { fixed: fix });
    const a = amend({ fixed: fix });
    expect(a.ok).toBe(true);
    if (!a.ok) return;
    expect(renderClosed(a.value)).toBe(`amended review finding #${n}: now fixed by ${fix.slice(0, 9)}; was spurious (event ${first})`);
    const row = db.db.query<{ closed_how: string; closed_event: number }, [number]>("SELECT closed_how, closed_event FROM review_findings WHERE id = ?").get(n)!;
    expect(row.closed_how).toBe("fixed");
    const ev = db.db.query<{ kind: string; detail: string }, [number]>("SELECT kind, detail FROM events WHERE id = ?").get(row.closed_event)!;
    expect(ev.kind).toBe("finding.amend");
    expect(JSON.parse(ev.detail)).toMatchObject({ finding: n, how: "fixed", commit: fix, reason: "the advisor showed it was real", tier: "B", from: { how: "spurious", target: "untested: fixture", event: first } });
    expect(db.db.query<{ kind: string }, [number]>("SELECT kind FROM events WHERE id = ?").get(first)!.kind).toBe("finding.close");
    expect(why(amend({ fixed: fix }))).toContain("is already closed as fixed by");
  });

  test("BR-2483, BR-2453: amend applies close's checks and the tier's; closing a closed finding points at amend; an open finding is closed, not amended; an untriaged closed finding is tiered first", () => {
    const { root, db, n, fix, commit } = fixture();
    const amend = (more: { fixed?: string; spurious?: string }, caller: Caller = main) => amendFinding(db, { cwd: root, main: "main", actor: "agent:test", id: String(n), reason: "r", caller, ...more });
    expect(why(amend({ fixed: fix }))).toContain("is still open");
    expect(close(root, db, n, owner, { fixed: fix }).ok).toBe(true);
    expect(why(close(root, db, n, owner, { fixed: fix }))).toContain(`canon finding amend ${n}`);
    expect(why(amend({ fixed: fix }, owner))).toContain("is already closed as fixed by");
    const later = commit("Rule 1, fixed properly.");
    expect(why(amend({ fixed: later }))).toContain("has no tier yet");
    expect(tier(db, n, "A").ok).toBe(true);
    expect(why(amend({ spurious: "not in any document at all" }))).toContain("the quote is in none of the documents");
    expect(why(amend({ spurious: "untested: fixture" }))).toContain("a spurious close needs another session's support");
    expect(amend({ fixed: later }).ok).toBe(true);
    expect(amend({ spurious: "untested: fixture" }, owner).ok).toBe(true);
  });
});
