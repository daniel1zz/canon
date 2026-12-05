import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { project, sh, ws } from "../../../work/testkit.ts";
import { recordFindings } from "./findings.ts";
import { checkCommand } from "../../../work/claims/as-check.ts";

// Ids are built at run time so this file names no real document (canon check reads ids in test files).
const id = (prefix: string, n: number) => [prefix, n].join("-");
const BR = (n: number) => id("BR", n);
const MAIN = join(import.meta.dir, "..", "..", "..", "invocation", "main.ts");

function canon(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["bun", MAIN, ...args], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CANON_ACTOR: "agent:test" } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

const RULE = `---\nid: ${BR(1)}\ntitle: Rule 1\nstatus: active\nuntested: fixture\nbusiness: x\n---\n## 规则\n\n退款在三天内原路退回。\n\n## 例子\n\n- a → b\n`;

// reason: longer than the agenda's 120-character clip and over two lines, so only the full text passes (#346)
const TEXT = `${BR(1)} 写「三天」，${BR(7)} 写「五天」，同一笔退款的期限两者相反；这一句故意写得很长，长到议程的摘要一定会把它截断，只有完整的意见文字才会带上结尾这几个字：尾巴在这里。\n第二行也要原样打印。`;

/** A project with BR-1 in a billing domain on main and one open contradiction naming BR-1 and BR-7 (BR-7 not on main). */
function opened() {
  const root = project();
  mkdirSync(join(root, "canon/rules/billing"), { recursive: true });
  writeFileSync(join(root, "canon/rules/billing/README.md"), "---\ncode: [src/billing]\n---\n# billing\n\n## 术语\n\n- **退款**：钱退回\n\n## 业务\n\n- **x**：y\n");
  writeFileSync(join(root, `canon/rules/billing/${BR(1)}.md`), RULE);
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "billing");
  const db = ws(root).db;
  const event = db.event("agent:x", "review.block", id("C", 9), {});
  const sha = sh(root, "rev-parse", "main");
  const r = recordFindings(db, { findings: [{ criterion: "contradiction", text: TEXT }], reviewed: [], change: id("C", 9), event, sha });
  if (!r.ok) throw new Error(r.error.message);
  return { root, n: r.value.opened[0]!, event, sha };
}

describe("canon finding show (#346)", () => {
  test("BR-2687: prints the full text, the named ids, each attached document with its file on main, the change and event it came from, and open; a number written with a leading # gives the same output", () => {
    const { root, n, event, sha } = opened();
    const r = canon(root, "finding", "show", String(n));
    expect([r.code, r.err]).toEqual([0, ""]);
    expect(r.out).toContain(`review finding #${n}\n`);
    expect(r.out).toContain("criterion: contradiction\n");
    expect(r.out).toContain("tier: untriaged\n");
    expect(r.out).toContain("state: open\n");
    expect(r.out).toContain(`names: ${BR(1)}, ${BR(7)}\n`);
    expect(r.out).toContain(`  ${BR(1)} canon/rules/billing/${BR(1)}.md\n`);
    expect(r.out).toContain(`  ${BR(7)} (not on main)\n`);
    expect(r.out).toContain(`from: ${id("C", 9)}, event ${event} (review.block), commit ${sha.slice(0, 9)}, opened `);
    expect(r.out).toContain(`text:\n${TEXT}\n`);
    expect(canon(root, "finding", "show", `#${n}`).out).toBe(r.out);
  });

  test("BR-2687: --json gives the same fields; a closed finding shows how, by what and why", () => {
    const { root, n, event, sha } = opened();
    expect(canon(root, "finding", "tier", String(n), "A", "--reason", "the session settles it").code).toBe(0);
    writeFileSync(join(root, `canon/rules/billing/${BR(1)}.md`), RULE.replace("三天", "五天"));
    sh(root, "commit", "-qam", "fix");
    const fix = sh(root, "rev-parse", "HEAD");
    const closed = canon(root, "finding", "close", String(n), "--fixed", fix, "--reason", "the rule now says five days");
    expect([closed.code, closed.err]).toEqual([0, ""]);
    const r = canon(root, "finding", "show", String(n), "--json");
    expect([r.code, r.err]).toEqual([0, ""]);
    const j = JSON.parse(r.out) as Record<string, unknown>;
    expect(j).toMatchObject({
      id: n,
      criterion: "contradiction",
      tier: "A",
      tierReason: "the session settles it",
      state: "closed",
      closed: { how: "fixed", target: fix, reason: "the rule now says five days" },
      text: TEXT,
      ids: [BR(1), BR(7)],
      docs: [
        { id: BR(1), path: `canon/rules/billing/${BR(1)}.md` },
        { id: BR(7), path: null },
      ],
      change: id("C", 9),
      event,
      eventKind: "review.block",
      sha,
      question: null,
    });
    expect(typeof (j["closed"] as { event: unknown }).event).toBe("number");
    const text = canon(root, "finding", "show", String(n));
    expect(text.out).toMatch(new RegExp(`state: closed fixed \\(${fix.slice(0, 9)}\\) \\S+, event \\d+: the rule now says five days\\n`));
    expect(text.out).toContain("tier: A (the session settles it)\n");
  });

  test("BR-2687: an unknown number exits 3; a number that is not a positive whole number, or no number at all, exits 2", () => {
    const { root, n } = opened();
    const missing = canon(root, "finding", "show", String(n + 99));
    expect([missing.code, missing.err.includes(`#${n + 99} does not exist`), missing.out]).toEqual([3, true, ""]);
    for (const bad of ["abc", "0", "-1", "1.5"]) expect([bad, canon(root, "finding", "show", bad).code]).toEqual([bad, 2]);
    expect(canon(root, "finding", "show").code).toBe(2);
  });

  test("BR-2687: show is read-only and a worker can use it: a delegated worker gets the same output, the hook lets it through, no event is written, and it works when the state directory cannot be written", () => {
    const { root, n } = opened();
    const plain = canon(root, "finding", "show", String(n));
    expect(plain.code).toBe(0);
    const count = () => ws(root).db.db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM events").get()!.c;
    const before = count();
    const worker = Bun.spawnSync(["bun", MAIN, "finding", "show", String(n)], { cwd: root, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CANON_ACTOR: "agent:test", CLAUDE_DELEGATE_CHILD: "1" } });
    expect([worker.exitCode, worker.stdout.toString()]).toEqual([0, plain.out]);
    expect(checkCommand(`canon finding show ${n}`, undefined, () => true)).toEqual({ kind: "allow" });
    expect(count()).toBe(before);
    const state = join(root, ".git", "canon");
    const files = readdirSync(state).map((f) => join(state, f));
    for (const p of [...files, state]) chmodSync(p, 0o555);
    try {
      const locked = canon(root, "finding", "show", String(n));
      expect([locked.code, locked.out]).toEqual([0, plain.out]);
    } finally {
      for (const p of [state, ...files]) chmodSync(p, 0o755);
    }
    expect(count()).toBe(before);
  });
});
