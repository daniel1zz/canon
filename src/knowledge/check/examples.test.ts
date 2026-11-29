import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { project, sh, startNew, ws } from "../../work/testkit.ts";
import { recordReport } from "../../work/verify/ledger.ts";

/** Test names that name one example `BR-n#e<k>` and the notes `canon check` prints for a changed rule (BR-2670), through the real command line. */

// reason: every case spawns canon in a temporary repository, slow on a loaded machine (C-111)
setDefaultTimeout(30_000);

const MAIN = join(import.meta.dir, "..", "..", "invocation", "main.ts");
const br = (n: number) => ["BR", n].join("-");
const RULE = `canon/rules/billing/${br(1)}.md`;

function canon(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["bun", MAIN, ...args], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CANON_ACTOR: "agent:a" } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

const write = (root: string, files: Record<string, string>) => {
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), text);
  }
};

const rule = (examples: string, front = "last_example: 4\n", statement = "S.") => `---\nid: ${br(1)}\ntitle: Rule\nstatus: active\n${front}---\n\n## 规则\n\n${statement}\n\n## 例子\n\n${examples}\n`;
const FOUR = "- [e1] a → b\n- [e2] c → d\n- [e3] e → f\n- [e4] g → h";

/** BR-1 in billing on main with `examples`; a.test.ts is the test file whose report each case records itself. */
function fixture(examples = FOUR, front?: string) {
  const root = project();
  write(root, {
    "canon/config.yaml": 'floor: "true"\ntests: ["src/**/*.test.ts"]\ntest_command: "sh run.sh {file} {report}"\nreview: none\n',
    "canon/rules/billing/README.md": "---\ncode: [src/billing]\n---\n# billing\n\n## 术语\n\n- **x**：y\n",
    [RULE]: rule(examples, front),
    "src/billing/a.test.ts": "a\n",
  });
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "fixture");
  const record = (dir: string, ...names: string[]) =>
    recordReport(ws(root).db, "src/billing/a.test.ts", sh(dir, "hash-object", "src/billing/a.test.ts"), names.map((name) => ({ suites: [], classname: "", name, runs: true })), "test_command");
  const skipped = (dir: string, name: string) =>
    recordReport(ws(root).db, "src/billing/a.test.ts", sh(dir, "hash-object", "src/billing/a.test.ts"), [{ suites: [], classname: "", name: `${br(1)}: x`, runs: true }, { suites: [], classname: "", name, runs: false }], "test_command");
  return { root, record, skipped };
}

/** A change worktree in which BR-1 is changed to `examples` (its statement gains a word, so the file differs from main). */
function changed(root: string, examples = FOUR, front?: string): string {
  const wt = startNew(root, "touch BR-1").worktree;
  write(wt, { [RULE]: rule(examples, front, "S changed.") });
  return wt;
}

const NOTE = (rest: string) => `note: ${RULE}: ${br(1)} ${rest} (BR-2670)`;

describe("canon check reads BR-n#e<k> in test names", () => {
  test("BR-2670: BR-n#e<k> names the rule and one example; several examples in one name; a malformed suffix names only the rule", () => {
    const { root, record } = fixture();
    record(root, `${br(1)}#e2: refuses day 31`);
    expect(canon(root, "check").code).toBe(0);
    const wt = changed(root);
    record(root, `${br(1)}#e1 ${br(1)}#e3: both sides`, `${br(1)}#e02 x`, `${br(1)}#e2x y`, `${br(1)} #e4 z`);
    const r = canon(wt, "check");
    expect(r.code).toBe(0);
    expect(r.err).toContain(NOTE("example(s) e2, e4: no running test names them; title a test BR-1#e<k>"));
  });

  test("BR-2670: a test naming an example the rule does not have is ref-dangling; a missing rule is reported once, by its id", () => {
    const { root, record } = fixture();
    record(root, `${br(1)}: x`, `${br(1)}#e7: gone`, `${br(99999)}#e1: no rule`);
    const r = canon(root, "check");
    expect(r.code).toBe(1);
    expect(r.out).toContain(`test names ${br(1)}#e7, which ${br(1)} has no example e7`);
    expect(r.out).toContain(`test names ${br(99999)}, which does not exist`);
    expect(r.out).not.toContain(`${br(99999)}#e1`);
    record(root, `${br(1)}: x`, `${br(1)}#e4: kept`);
    expect(canon(root, "check").code).toBe(0);
  });
});

describe("canon check notes the examples of a changed rule", () => {
  test("BR-2670: a changed rule's numbered examples no running test names are one note, in number order; a skipped test names none", () => {
    const { root, skipped } = fixture();
    const wt = changed(root, "- [e4] g → h\n- [e1] a → b\n- [e2] c → d\n- [e3] e → f");
    skipped(root, `${br(1)}#e1 ${br(1)}#e3: skipped`);
    const r = canon(wt, "check");
    expect(r.code).toBe(0);
    expect(r.err).toContain(NOTE("example(s) e1, e2, e3, e4: no running test names them; title a test BR-1#e<k>"));
  });

  test("BR-2670: every example named gives no note; the same rule unchanged, or the main checkout, gives none either", () => {
    const { root, record } = fixture();
    record(root, `${br(1)}#e1 ${br(1)}#e2: x`, `${br(1)}#e3 ${br(1)}#e4: y`);
    expect(canon(changed(root), "check").err).not.toContain("(BR-2670)");
    const other = fixture();
    other.record(other.root, `${br(1)}: x`);
    const wt = startNew(other.root, "touch nothing").worktree;
    expect(canon(wt, "check").err).not.toContain("(BR-2670)");
    write(other.root, { [RULE]: rule(FOUR, undefined, "S changed.") });
    expect(canon(other.root, "check").err).not.toContain("(BR-2670)");
  });

  test("BR-2670: an unnumbered example beside numbered ones, a number above last_example, no last_example and a number written twice each get a note", () => {
    const { root, record } = fixture();
    record(root, `${br(1)}: x`);
    const wt = changed(root, `${FOUR}\n- [e5] i → j\n- [e3] k → l\n- m → n`);
    const r = canon(wt, "check");
    expect(r.code).toBe(0);
    expect(r.err).toContain(NOTE("has 1 example(s) without a number: canon rewrite BR-1 numbers them"));
    expect(r.err).toContain(NOTE("example e5 was not numbered by canon (last_example: 4): remove [e5] and run canon rewrite BR-1"));
    expect(r.err).toContain(NOTE("example e3 is written 2 times: remove the number from all but one and run canon rewrite BR-1"));
    const bare = fixture("- [e1] a → b", "");
    bare.record(bare.root, `${br(1)}#e1: x`);
    expect(canon(changed(bare.root, "- [e1] a → b", ""), "check").err).toContain(NOTE("example e1 was not numbered by canon (last_example: none): remove [e1] and run canon rewrite BR-1"));
  });

  test("BR-2670: a changed rule with no numbered example, with untested:, or planned gets none of these notes", () => {
    const { root, record } = fixture("- a → b", "");
    record(root, `${br(1)}: x`);
    expect(canon(changed(root, "- a → b", ""), "check").err).not.toContain("(BR-2670)");
    for (const front of ["last_example: 4\nuntested: by contract\n", "last_example: 4\nstatus: planned\n"]) {
      const f = fixture();
      f.record(f.root, `${br(1)}: x`);
      const wt = changed(f.root, FOUR, front);
      // reason: status written twice would be invalid YAML; the planned case replaces the active line instead
      if (front.includes("planned")) write(wt, { [RULE]: rule(FOUR, "last_example: 4\n", "S changed.").replace("status: active", "status: planned") });
      expect(canon(wt, "check").err).not.toContain("(BR-2670)");
    }
  });
});
