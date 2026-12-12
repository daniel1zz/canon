import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../../kernel/git.ts";
import { land } from "../../work/land/land.ts";
import { FAST, project, reviewLandings, sh, startNew, ws } from "../../work/testkit.ts";
import { readCorpus } from "../documents/read.ts";
import { recordFindings, type Finding } from "../review/findings/findings.ts";
import { accept, acceptAfterFloor, acceptDocs, ACCEPTED_REF } from "./accept.ts";
import { watch } from "../../work/watch/watch.ts";
import { fingerprintOf } from "../links/links.ts";

const quiet = () => {};
const f = (criterion: string, text: string): Finding => ({ criterion, text });

/** A billing project whose reviewer answers with no findings, so landings review clean (BR-2441). */
function fixture(review = `"echo '{\\"findings\\":[]}'"`) {
  const root = project();
  writeFileSync(join(root, "canon/config.yaml"), `floor: "true"\ntests: []\nreview: ${review}\n`);
  mkdirSync(join(root, "canon/rules/billing"), { recursive: true });
  writeFileSync(join(root, "canon/rules/billing/README.md"), "---\ncode: [src/billing]\n---\n# billing\n\n## 术语\n\n- **退款**：钱退回\n\n## 业务\n\n- **x**：y\n");
  mkdirSync(join(root, "src/billing"), { recursive: true });
  writeFileSync(join(root, "src/billing/.keep"), "");
  writeFileSync(join(root, "canon/rules/billing/BR-1.md"), rule(1));
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "billing");
  const first = sh(root, "rev-parse", "HEAD");
  writeFileSync(join(root, "canon/config.yaml"), `floor: "true"\ntests: []\nreview: ${review}\nlinks_since: "${first}"\n`);
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "links_since");
  return root;
}
const rule = (n: number, extra = "") => `---\nid: BR-${n}\ntitle: Rule ${n}\nstatus: active\nuntested: fixture\nbusiness: x\n---\n## 规则\n\nRule ${n}.${extra}\n\n## 例子\n\n- a → b\n`;

async function landRule(root: string, title: string, text: string) {
  const s = startNew(root, title);
  writeFileSync(join(s.worktree, "canon/rules/billing/BR-1.md"), text);
  sh(s.worktree, "add", "-A");
  sh(s.worktree, "commit", "-qm", title);
  const out = await land(ws(s.worktree), FAST, quiet);
  if (out.kind !== "landed") throw new Error(`landing failed: ${JSON.stringify(out)}`);
  return out;
}

const run = (root: string) => accept(ws(root), quiet, readCorpus(root));

describe("canon accept (BR-2462)", () => {
  test("BR-2462: a clean, reviewed, tested project is accepted; the ref moves forward and a repeat changes nothing", async () => {
    const root = fixture();
    await landRule(root, "narrow", rule(1, " Only overseas."));
    await reviewLandings(root);
    const r = await run(root);
    if (!r.ok) throw new Error(r.error.message);
    expect([r.value.reasons, r.value.waiting, r.value.verdicts]).toEqual([[], [], []]);
    const tip = sh(root, "rev-parse", "main");
    expect(sh(root, "rev-parse", ACCEPTED_REF)).toBe(tip);
    const db = ws(root).db;
    expect(db.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM events WHERE kind = 'accept.ok'").get()!.n).toBe(1);
    const again = await run(root);
    expect(again.ok && again.value.reasons).toEqual([]);
    expect(sh(root, "rev-parse", ACCEPTED_REF)).toBe(tip);
  });

  test("BR-2462: open findings, verdict-awaiting findings, suspect references and a pending review are all listed at once", async () => {
    const root = fixture();
    await landRule(root, "narrow", rule(1, " Only overseas."));
    const db = ws(root).db;
    const event = db.event("agent:x", "review.block", "C-9", {});
    const rec = recordFindings(db, { findings: [f("contradiction", "BR-1 的「三天」矛盾"), f("restatement", "BR-1 复述了别处")], reviewed: [], change: "C-9", event, sha: sh(root, "rev-parse", "main") });
    if (!rec.ok) throw new Error(rec.error.message);
    const [plain, awaiting] = rec.value.opened as [number, number];
    db.db.query("INSERT INTO questions(subject, asked_by, question, options, multi, asked_at) VALUES (NULL, 'agent:x', 'which way?', '[]', 0, ?)").run(new Date().toISOString());
    const q = Number(db.db.query<{ id: number }, []>("SELECT MAX(id) AS id FROM questions").get()!.id);
    db.db.query("UPDATE review_findings SET question = ? WHERE id = ?").run(q, awaiting);
    const r = await run(root);
    if (!r.ok) throw new Error(r.error.message);
    expect(r.value.verdicts).toEqual([{ finding: awaiting, question: q, text: "BR-1 复述了别处" }]);
    expect(r.value.reasons.some((x) => x.includes(`#${plain}`))).toBe(true);
    expect(r.value.reasons.some((x) => x.includes("awaiting the owner's verdict"))).toBe(true);
    expect(r.value.waiting.some((x) => x.includes("queued") || x.includes("running"))).toBe(true);
    expect(sh(root, "rev-parse", "main")).not.toBe("");
  });

  test("BR-2462: a failed landed review and a doc commit without one are reasons; done reviews clear them", async () => {
    const root = fixture();
    await landRule(root, "narrow", rule(1, " Only overseas."));
    await reviewLandings(root);
    const first = await run(root);
    if (!first.ok) throw new Error(first.error.message);
    expect(first.value.reasons).toEqual([]);
    await landRule(root, "wider", rule(1, " Everywhere."));
    const db = ws(root).db;
    db.db.query("UPDATE landed_reviews SET state = 'failed', finished_at = ? WHERE state = 'queued'").run(new Date().toISOString());
    const failed = await run(root);
    if (!failed.ok) throw new Error(failed.error.message);
    expect(failed.value.reasons.some((x) => x.includes("--again"))).toBe(true);
    db.db.query("UPDATE landed_reviews SET state = 'done' WHERE state = 'failed'").run();
    const done = await run(root);
    expect(done.ok && done.value.reasons).toEqual([]);
  });

  test("BR-2462: a review covers every commit of its landing, and a landing that changed only links records needs none", async () => {
    const root = fixture();
    await reviewLandings(root);
    const s = startNew(root, "two commits");
    writeFileSync(join(s.worktree, "canon/rules/billing/BR-2.md"), rule(2, " After BR-1."));
    sh(s.worktree, "add", "-A");
    sh(s.worktree, "commit", "-qm", "add BR-2");
    writeFileSync(join(s.worktree, "canon/rules/billing/BR-1.md"), rule(1, " Only overseas."));
    sh(s.worktree, "add", "-A");
    sh(s.worktree, "commit", "-qm", "narrow BR-1");
    const out = await land(ws(s.worktree), FAST, quiet);
    if (out.kind !== "landed") throw new Error(`landing failed: ${JSON.stringify(out)}`);
    await reviewLandings(root);
    const both = await run(root);
    if (!both.ok) throw new Error(both.error.message);
    expect(both.value.reasons.filter((x) => x.includes("no review after its landing") || x.includes("failed"))).toEqual([]);
    const db = ws(root).db;
    const rows = () => db.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM landed_reviews").get()!.n;
    const before = rows();
    const c = startNew(root, "links only");
    const text = rule(2, " After BR-1.").replace("business: x\n", "business: x\nlinks:\n  BR-1: 0123456789abcdef\n");
    writeFileSync(join(c.worktree, "canon/rules/billing/BR-2.md"), text);
    sh(c.worktree, "add", "-A");
    sh(c.worktree, "commit", "-qm", "confirm");
    const linked = await land(ws(c.worktree), FAST, quiet);
    if (linked.kind !== "landed") throw new Error(`landing failed: ${JSON.stringify(linked)}`);
    expect(rows()).toBe(before);
    const after = await run(root);
    if (!after.ok) throw new Error(after.error.message);
    expect(after.value.reasons.filter((x) => x.includes("no review after its landing"))).toEqual([]);
  });

  test("BR-2462: refs/canon/accepted only moves to a descendant: on a forked history canon accept exits 1 and leaves the ref", async () => {
    const root = fixture();
    await landRule(root, "narrow", rule(1, " Only overseas."));
    await reviewLandings(root);
    const first = await run(root);
    expect(first.ok && first.value.reasons).toEqual([]);
    const tip = sh(root, "rev-parse", "main");
    const fork = sh(root, "commit-tree", `${tip}^{tree}`, "-p", `${tip}~1`, "-m", "fork");
    sh(root, "update-ref", ACCEPTED_REF, fork);
    const MAIN = join(import.meta.dir, "..", "..", "invocation", "main.ts");
    const r = Bun.spawnSync(["bun", MAIN, "accept"], { cwd: root, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CANON_ACTOR: "agent:test" } });
    const out = r.stdout.toString() + r.stderr.toString();
    expect(r.exitCode).toBe(1);
    expect(out).toContain(`not accepted: ${ACCEPTED_REF} is at ${fork.slice(0, 9)}, which is not an ancestor of ${tip.slice(0, 9)}; acceptance only moves forward`);
    expect(out).not.toContain("accepted " + tip);
    expect(sh(root, "rev-parse", ACCEPTED_REF)).toBe(fork);
  });

  test("BR-2462: when a concurrent acceptance moves refs/canon/accepted to this very commit first, this acceptance still succeeds; to another commit it fails", async () => {
    // reason: both races start from one history (an acceptance at the fixture, one reviewed landing after it); each landing costs
    // a few hundred git processes, so building that history once per race put this test near the 30 s timeout (#376, C-851)
    const root = fixture();
    const first = await run(root);
    expect(first.ok && first.value.reasons).toEqual([]);
    const old = sh(root, "rev-parse", ACCEPTED_REF);
    await landRule(root, "wider", rule(1, " Everywhere."));
    await reviewLandings(root);
    const tip = sh(root, "rev-parse", "main");
    expect(old).not.toBe(tip);
    const elsewhere = sh(root, "commit-tree", `${tip}^{tree}`, "-p", tip, "-m", "elsewhere");
    const common = sh(root, "rev-parse", "--path-format=absolute", "--git-common-dir");
    mkdirSync(join(common, "hooks"), { recursive: true });
    const hook = join(common, "hooks", "reference-transaction");
    for (const sameCommit of [true, false]) {
      // reason: the other acceptance writes the ref while this one's compare-and-swap holds the lock, then this one's update aborts, as a lost race does
      writeFileSync(
        hook,
        `#!/bin/sh\n[ "$1" = prepared ] || exit 0\ngrep -q " ${ACCEPTED_REF}$" || exit 0\nprintf '%s\\n' ${sameCommit ? tip : elsewhere} > ${join(common, ACCEPTED_REF)}\nexit 1\n`,
        { mode: 0o755 },
      );
      const r = await run(root);
      if (sameCommit) {
        if (!r.ok) throw new Error(r.error.message);
        expect(r.value.reasons).toEqual([]);
        expect(sh(root, "rev-parse", ACCEPTED_REF)).toBe(tip);
        const oks = ws(root).db.db.query<{ detail: string }, []>("SELECT detail FROM events WHERE kind = 'accept.ok' ORDER BY id").all();
        expect(oks.map((e) => JSON.parse(e.detail).commit)).toEqual([old, tip]);
        // the second race starts where the first did: the ref back at the earlier acceptance, with no hook in the way
        rmSync(hook);
        sh(root, "update-ref", ACCEPTED_REF, old);
      } else {
        expect(r.ok).toBe(false);
        if (r.ok) throw new Error("expected a conflict");
        expect(r.error.code).toBe("conflict");
        expect(r.error.message).toContain(`another acceptance moved ${ACCEPTED_REF} while this one ran`);
        expect(sh(root, "rev-parse", ACCEPTED_REF)).toBe(elsewhere);
      }
    }
  });

  test("BR-2462: with floor_timing after, an untested tip runs the floor at once and is accepted when it passes", async () => {
    const root = fixture();
    const first = sh(root, "rev-parse", "HEAD~1");
    writeFileSync(join(root, "canon/config.yaml"), `floor: "true"\ntests: []\nreview: "echo '{\\"findings\\":[]}'"\nlinks_since: "${first}"\nfloor_timing: after\nfloor_quiet_minutes: 0\n`);
    sh(root, "add", "-A");
    sh(root, "commit", "-qm", "after mode");
    const r = await run(root);
    if (!r.ok) throw new Error(r.error.message);
    expect([r.value.reasons, r.value.waiting]).toEqual([[], []]);
    expect(sh(root, "rev-parse", ACCEPTED_REF)).toBe(sh(root, "rev-parse", "main"));
    expect(sh(root, "rev-parse", "refs/canon/green")).toBe(sh(root, "rev-parse", "main"));
  });

  test("BR-2462: a dirty checkout or one not on main's tip is an environment error, nothing checked", async () => {
    const root = fixture();
    writeFileSync(join(root, "loose.txt"), "x\n");
    const dirty = await run(root);
    expect(!dirty.ok && [dirty.error.code, dirty.error.message.includes("uncommitted")]).toEqual(["io", true]);
    sh(root, "rm", "--cached", "--quiet", "--ignore-unmatch", "loose.txt");
    sh(root, "checkout", "-q", "HEAD~1");
    const behind = await run(root);
    expect(!behind.ok && [behind.error.code, behind.error.message.includes("check out")]).toEqual(["io", true]);
    const db = ws(root).db;
    expect(db.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM events WHERE kind = 'accept.ok'").get()!.n).toBe(0);
  });

  test("BR-2537 BR-2462: after an acceptance, only the documents changed since block; an unchanged document's finding is an older debt that does not", async () => {
    const root = fixture();
    // reason: committed to main before the first acceptance, which has no review range to check (BR-2462), instead of landed:
    // each landing costs a few hundred git processes and put these tests near the 30 s timeout (#376, C-851)
    writeFileSync(join(root, "canon/rules/billing/BR-2.md"), rule(2));
    writeFileSync(join(root, "canon/rules/billing/BR-1.md"), rule(1, " Only overseas."));
    sh(root, "add", "-A");
    sh(root, "commit", "-qm", "BR-2, narrow BR-1");
    const first = await run(root);
    expect(first.ok && first.value.reasons).toEqual([]);
    const db = ws(root).db;
    const docAccepts = () => db.db.query<{ subject: string; detail: string }, []>("SELECT subject, detail FROM events WHERE kind = 'doc.accept' ORDER BY id").all().map((r) => ({ subject: r.subject, ...JSON.parse(r.detail) }));
    expect(docAccepts().map((d) => d.subject).sort()).toEqual(["BR-1", "BR-2"]);
    expect(docAccepts()[0]).toEqual(expect.objectContaining({ commit: sh(root, "rev-parse", "main"), fingerprint: expect.any(String) }));
    // BR-2 is unchanged since the acceptance: its finding is an older debt
    const event = db.event("agent:x", "review.block", "C-9", {});
    const old = recordFindings(db, { findings: [f("contradiction", "BR-2 的说法不清")], reviewed: [], change: "C-9", event, sha: sh(root, "rev-parse", "main") });
    if (!old.ok) throw new Error(old.error.message);
    await landRule(root, "wider", rule(1, " Everywhere."));
    await reviewLandings(root);
    const second = await run(root);
    if (!second.ok) throw new Error(second.error.message);
    expect(second.value.reasons).toEqual([]);
    expect(second.value.older).toContain("older debts (do not block): 1 open finding(s)");
    expect(sh(root, "rev-parse", ACCEPTED_REF)).toBe(sh(root, "rev-parse", "main"));
    // BR-1 changed again and carries a finding: it blocks, by name
    const now = recordFindings(db, { findings: [f("contradiction", "BR-1 的「到处」说不通")], reviewed: [], change: "C-9", event, sha: sh(root, "rev-parse", "main") });
    if (!now.ok) throw new Error(now.error.message);
    await landRule(root, "narrower", rule(1, " Only at home."));
    await reviewLandings(root);
    const third = await run(root);
    if (!third.ok) throw new Error(third.error.message);
    expect(third.value.reasons).toEqual([`BR-1 changed since the last acceptance and is not accepted: open finding(s) #${now.value.opened[0]} (canon finding close)`]);
  });

  test("BR-2537: a document stays accepted while its text is unchanged, even after a document it names changes; a links-only update by canon links confirm is no text change", async () => {
    const root = fixture();
    const fpOf = (at: string, id: string) => fingerprintOf(readCorpus(at).corpus.docs.find((d) => d.id === id) as Parameters<typeof fingerprintOf>[0]);
    const withLinks = (fp: string) => rule(2, " 退款按 BR-1 处理。").replace("business: x\n", `business: x\nlinks:\n  BR-1: ${fp}\n`);
    // reason: BR-2 is committed to main before the first acceptance, which has no review range to check (BR-2462), instead of
    // landed: each landing costs a few hundred git processes and put this test near the 30 s timeout (#376, C-851)
    writeFileSync(join(root, "canon/rules/billing/BR-2.md"), withLinks(fpOf(root, "BR-1")));
    sh(root, "add", "-A");
    sh(root, "commit", "-qm", "BR-2");
    const first = await run(root);
    expect(first.ok && first.value.reasons).toEqual([]);
    const db = ws(root).db;
    const accepts = (id: string) => db.db.query<{ detail: string }, [string]>("SELECT detail FROM events WHERE kind = 'doc.accept' AND subject = ? ORDER BY id").all(id).map((e) => JSON.parse(e.detail).fingerprint as string);
    const fp2 = fpOf(root, "BR-2");
    expect(accepts("BR-2")).toEqual([fp2]);

    // BR-1, which BR-2 names, changes: BR-2's reference turns suspect, yet BR-2 is still accepted and does not block
    await landRule(root, "wider", rule(1, " Everywhere."));
    await reviewLandings(root);
    // reason: else the finished review counts as having re-read BR-2's reference (BR-2539); here nobody re-read it
    db.db.query("DELETE FROM events WHERE kind = 'link.reviewed'").run();
    const second = await run(root);
    if (!second.ok) throw new Error(second.error.message);
    expect(second.value.reasons).toEqual([]);
    expect(second.value.older).toContain("0 open finding(s), 1 suspect reference(s)");
    expect(sh(root, "rev-parse", ACCEPTED_REF)).toBe(sh(root, "rev-parse", "main"));
    expect(fpOf(root, "BR-2")).toBe(fp2);
    expect(accepts("BR-2")).toEqual([fp2]);

    // canon links confirm rewrites only BR-2's links record: same fingerprint, no new acceptance needed
    const c = startNew(root, "confirm");
    const confirm = Bun.spawnSync(["bun", join(import.meta.dir, "..", "..", "invocation", "main.ts"), "links", "confirm", "BR-2", "BR-1"], { cwd: c.worktree, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CANON_ACTOR: ws(c.worktree).actor } });
    expect([confirm.exitCode, confirm.stderr.toString()]).toEqual([0, ""]);
    expect(readFileSync(join(c.worktree, "canon/rules/billing/BR-2.md"), "utf8")).toContain(`links:\n  BR-1: ${fpOf(root, "BR-1")}\n`);
    sh(c.worktree, "commit", "-qam", "confirm");
    expect((await land(ws(c.worktree), FAST, quiet)).kind).toBe("landed");
    await reviewLandings(root);
    const third = await run(root);
    if (!third.ok) throw new Error(third.error.message);
    expect(third.value.reasons).toEqual([]);
    expect(third.value.older).toBeUndefined();
    expect(fpOf(root, "BR-2")).toBe(fp2);
    expect(accepts("BR-2")).toEqual([fp2]);
  });

  test("BR-2538: after the background floor passes, the passing commit is accepted and the point moves, marked as by the floor watch", async () => {
    const root = fixture();
    writeFileSync(join(root, "canon/config.yaml"), readFileSync(join(root, "canon/config.yaml"), "utf8") + "floor_timing: after\nfloor_quiet_minutes: 600\nfloor_max_untested: 100\nfloor_max_age_minutes: 600\n");
    sh(root, "add", "-A");
    sh(root, "commit", "-qm", "after mode");
    // reason: with no commit of main tested yet, the watcher the landing starts would test the landing at once, while its review
    // still runs, and not accept it (BR-2538); with the base tested it waits for its thresholds and the watch below takes its place (#283)
    await watch(ws(root), quiet, { now: true });
    await landRule(root, "narrow", rule(1, " Only overseas."));
    await reviewLandings(root);
    await watch(ws(root), quiet, { now: true });
    const tip = sh(root, "rev-parse", "main");
    expect(sh(root, "rev-parse", ACCEPTED_REF)).toBe(tip);
    const ok = ws(root).db.db.query<{ detail: string }, []>("SELECT detail FROM events WHERE kind = 'accept.ok' ORDER BY id DESC LIMIT 1").get();
    expect(JSON.parse(ok!.detail)).toEqual({ commit: tip, by: "floor watch" });
  });

  const docAccepts = (root: string, id: string) => ws(root).db.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM events WHERE kind = 'doc.accept' AND subject = ?").get(id)!.n;

  test("BR-2537: a document is not accepted while the review of the landing that changed its text is queued; once it is done with no finding, the next run accepts it", async () => {
    const root = fixture();
    await landRule(root, "narrow", rule(1, " Only overseas."));
    const tip = sh(root, "rev-parse", "main");
    const line = await acceptAfterFloor(ws(root), root, tip, readCorpus(root));
    expect(line).toStartWith("not accepted:");
    expect(docAccepts(root, "BR-1")).toBe(0);
    const queued = await run(root);
    if (!queued.ok) throw new Error(queued.error.message);
    expect(queued.value.reasons).toEqual([]);
    expect(queued.value.waiting.some((x) => x.includes("queued"))).toBe(true);
    expect(docAccepts(root, "BR-1")).toBe(0);
    await reviewLandings(root);
    expect(await acceptAfterFloor(ws(root), root, tip, readCorpus(root))).toBe(`accepted ${tip}`);
    expect(docAccepts(root, "BR-1")).toBe(1);
  });

  test("BR-2537 #359: a document whose landing is on main but whose review row is not inserted yet is not accepted", async () => {
    const root = fixture();
    await landRule(root, "narrow", rule(1, " Only overseas."));
    await reviewLandings(root);
    await landRule(root, "narrower", rule(1, " Only overseas, in euros."));
    // the moment between the landing moving main and queueing its review (BR-2441)
    const db = ws(root).db;
    const last = db.db.query<{ id: number }, []>("SELECT MAX(id) AS id FROM landed_reviews").get()!.id;
    db.db.query("DELETE FROM landed_reviews WHERE id = ?").run(last);
    const tip = sh(root, "rev-parse", "main");
    expect(await acceptAfterFloor(ws(root), root, tip, readCorpus(root))).toStartWith("not accepted:");
    expect(docAccepts(root, "BR-1")).toBe(0);
  });

  test("BR-2537 #361: with no acceptance and no review row yet, the first landing whose row is not inserted yet is not accepted", async () => {
    const root = fixture();
    await landRule(root, "narrow", rule(1, " Only overseas."));
    // the moment between the first landing ever moving main and queueing its review (BR-2441)
    ws(root).db.db.query("DELETE FROM landed_reviews").run();
    expect(git(root, "rev-parse", "--verify", "--quiet", ACCEPTED_REF).ok).toBe(false);
    const tip = sh(root, "rev-parse", "main");
    expect(await acceptAfterFloor(ws(root), root, tip, readCorpus(root))).toStartWith("not accepted:");
    expect(docAccepts(root, "BR-1")).toBe(0);
  });

  test("BR-2537 #360: a review row inserted while the floor's acceptance reads the rows does not count as coverage of the commit it read as uncovered", async () => {
    const root = fixture();
    await landRule(root, "narrow", rule(1, " Only overseas."));
    await reviewLandings(root);
    await landRule(root, "narrower", rule(1, " Only overseas, in euros."));
    const w = ws(root);
    const row = w.db.db.query<Record<string, unknown>, []>("SELECT * FROM landed_reviews ORDER BY id DESC LIMIT 1").get()!;
    w.db.db.query("DELETE FROM landed_reviews WHERE id = ?").run(row["id"] as number);
    // reason: forces #360's interleaving: the landing inserts its queued row right after the acceptance's first read of the rows
    const query = w.db.db.query.bind(w.db.db);
    let inserted = false;
    w.db.db.query = ((sql: string) => {
      const q = query(sql);
      if (inserted || !sql.includes("FROM landed_reviews")) return q;
      return new Proxy(q, {
        get(target, key) {
          const v = Reflect.get(target, key) as unknown;
          if ((key !== "all" && key !== "get") || typeof v !== "function") return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
          return (...args: unknown[]) => {
            const out = (v as (...a: unknown[]) => unknown).apply(target, args);
            if (!inserted) {
              inserted = true;
              query("INSERT INTO landed_reviews(id, entry, change, base, head, landed, log, state, queued_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?)").run(row["id"] as number, row["entry"] as number, row["change"] as string | null, row["base"] as string, row["head"] as string, row["landed"] as number, row["log"] as string, new Date().toISOString());
            }
            return out;
          };
        },
      });
    }) as typeof w.db.db.query;
    const tip = sh(root, "rev-parse", "main");
    // reason: with the links and findings given, the first read of landed_reviews is the review hold's own (BR-2537)
    const debts = acceptDocs(w, root, readCorpus(root).corpus, tip, false, { links: [], findings: [] });
    if (!debts.ok) throw new Error(debts.error.message);
    expect(inserted).toBe(true);
    expect(debts.value.has("BR-1")).toBe(true);
  });

  test("BR-2537 BR-2462: a document whose landing's review failed is not accepted; with no review command it is accepted at once", async () => {
    const root = fixture();
    await landRule(root, "narrow", rule(1, " Only overseas."));
    ws(root).db.db.query("UPDATE landed_reviews SET state = 'failed', finished_at = ? WHERE state = 'queued'").run(new Date().toISOString());
    const failed = await run(root);
    if (!failed.ok) throw new Error(failed.error.message);
    expect(failed.value.reasons.some((x) => x.includes("--again"))).toBe(true);
    expect(docAccepts(root, "BR-1")).toBe(0);

    const bare = fixture();
    const first = sh(bare, "rev-parse", "HEAD~1");
    writeFileSync(join(bare, "canon/config.yaml"), `floor: "true"\ntests: []\nlinks_since: "${first}"\n`);
    sh(bare, "add", "-A");
    sh(bare, "commit", "-qm", "no review");
    await landRule(bare, "narrow", rule(1, " Only overseas."));
    expect(ws(bare).db.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM landed_reviews").get()!.n).toBe(0);
    await run(bare);
    expect(docAccepts(bare, "BR-1")).toBe(1);
  });

  test("BR-2537 BR-2462: a finding the landed review records keeps the document unaccepted, and canon accept lists it", async () => {
    const root = fixture(`"echo '{\\"findings\\":[{\\"criterion\\":\\"contradiction\\",\\"text\\":\\"BR-1 「Only overseas.」 contradicts itself\\"}]}'"`);
    await landRule(root, "narrow", rule(1, " Only overseas."));
    const tip = sh(root, "rev-parse", "main");
    expect(await acceptAfterFloor(ws(root), root, tip, readCorpus(root))).toStartWith("not accepted:");
    await reviewLandings(root);
    const open = ws(root).db.db.query<{ id: number }, []>("SELECT id FROM review_findings WHERE closed_at IS NULL").all();
    expect(open.length).toBe(1);
    expect(await acceptAfterFloor(ws(root), root, tip, readCorpus(root))).toStartWith("not accepted:");
    const r = await run(root);
    if (!r.ok) throw new Error(r.error.message);
    expect(r.value.reasons).toEqual([`BR-1 changed since the last acceptance and is not accepted: open finding(s) #${open[0]!.id} (canon finding close)`]);
    expect(docAccepts(root, "BR-1")).toBe(0);
  });
});
