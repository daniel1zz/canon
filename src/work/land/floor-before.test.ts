import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { land } from "./land.ts";
import { enqueue, finishEntry } from "./queue/queue.ts";
import { recordReport } from "../verify/ledger.ts";
import { FAST, project, sh, startNew, ws } from "../testkit.ts";

// reason: these drive real landings through queue polls, floors and test files run as processes
setDefaultTimeout(120_000);

// D-200: with the floor before main moves, a failing test file is run again before it refuses, a batch bisects with only
// the failing files, and the tests a landing selects are left to the floor and run after it only when its report lacks them.

/** The floor: runs the files listed in floor-files, failing one when the tree has fail-<name> or flaky-<name>; logs `floor`. */
const FLOOR_SH = [
  'report="$1"; sync="$2"',
  'echo floor >> "$sync/log"',
  'tc=""; bad=""',
  "for f in $(cat floor-files); do",
  '  n=$(basename "$f" _test.sh)',
  '  if [ -e "fail-$n" ] || [ -e "flaky-$n" ]; then tc="$tc<testcase classname=\\"c\\" name=\\"t\\" file=\\"$f\\"><failure message=\\"x\\"/></testcase>"; bad=1;',
  '  else tc="$tc<testcase classname=\\"c\\" name=\\"t\\" file=\\"$f\\"/>"; fi',
  "done",
  'printf "<testsuites><testsuite name=\\"s\\">%s</testsuite></testsuites>" "$tc" > "$report"',
  '[ -z "$bad" ]',
  "",
].join("\n");
/** test_command: one file, failing only when the tree has fail-<name>, so flaky-<name> fails only in the floor; logs `unit <file>`. */
const UNIT_SH = [
  'f="$1"; report="$2"; sync="$3"; n=$(basename "$f" _test.sh)',
  'echo "unit $f" >> "$sync/log"',
  'if [ -e "fail-$n" ]; then tc="<testcase classname=\\"c\\" name=\\"t\\" file=\\"$f\\"><failure message=\\"x\\"/></testcase>"; else tc="<testcase classname=\\"c\\" name=\\"t\\" file=\\"$f\\"/>"; fi',
  'printf "<testsuites><testsuite name=\\"s\\">%s</testsuite></testsuites>" "$tc" > "$report"',
  'test ! -e "fail-$n"',
  "",
].join("\n");

/** A project with floor_timing before, a floor with {report} over `floorFiles`, test_command, and a selector picking both test files. */
function floorBefore(floorFiles: string, extra: readonly string[] = []) {
  const root = project();
  const sync = mkdtempSync(join(tmpdir(), "canon-floor-before-"));
  mkdirSync(join(root, "t"), { recursive: true });
  for (const n of ["a", "b"]) writeFileSync(join(root, `t/${n}_test.sh`), `# ${n}\n`);
  writeFileSync(join(root, "floor-files"), `${floorFiles}\n`);
  writeFileSync(join(root, "floor.sh"), FLOOR_SH);
  writeFileSync(join(root, "unit.sh"), UNIT_SH);
  writeFileSync(join(root, "select.sh"), 'cat > /dev/null; printf "t/a_test.sh\\nt/b_test.sh\\n"\n');
  writeFileSync(join(root, "canon/config.yaml"), [
    `floor: "sh floor.sh {report} ${sync}"`,
    "review: none",
    'tests: ["t/*_test.sh"]',
    `test_command: "sh unit.sh {file} {report} ${sync}"`,
    'test_select_command: "sh select.sh"',
    ...extra,
    "",
  ].join("\n"));
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "floor before");
  // reason: both test files have reports of their content, so only the selector, not BR-2542, would run them before the floor
  for (const f of ["t/a_test.sh", "t/b_test.sh"]) recordReport(ws(root).db, f, sh(root, "rev-parse", `HEAD:${f}`), [{ suites: ["s"], classname: "c", name: "t", runs: true }], "test_command");
  const log = () => (existsSync(join(sync, "log")) ? readFileSync(join(sync, "log"), "utf8").split("\n").filter(Boolean) : []);
  return { root, log };
}

function change(root: string, title: string, files: Record<string, string>) {
  const s = startNew(root, title);
  for (const [p, text] of Object.entries(files)) {
    writeFileSync(join(s.worktree, p), text);
    sh(s.worktree, "add", p);
    sh(s.worktree, "commit", "-qm", p);
  }
  return s;
}
const events = (root: string, kind: string) =>
  ws(root).db.db.query<{ subject: string | null; detail: string }, [string]>("SELECT subject, detail FROM events WHERE kind = ? ORDER BY id").all(kind).map((r): Record<string, unknown> => ({ subject: r.subject, ...(JSON.parse(r.detail) as Record<string, unknown>) }));

async function landHere(wt: string) {
  const said: string[] = [];
  const out = await land(ws(wt), FAST, (l) => said.push(l));
  return { out, said };
}

describe("a landing alone with the floor before main moves (D-200)", () => {
  test("BR-2534: a test file failing in the floor but passing alone is flaky; the landing goes on", async () => {
    const { root } = floorBefore("t/a_test.sh t/b_test.sh");
    const s = change(root, "Flaky", { "flaky-a": "x\n" });
    const r = await landHere(s.worktree);
    expect(r.out.kind).toBe("landed");
    expect(r.said.some((l) => l.includes("floor: passed once its failing test file(s) passed alone; they are flaky: t/a_test.sh"))).toBe(true);
    expect(events(root, "floor.flaky").at(-1)).toMatchObject({ files: ["t/a_test.sh"], landing: true });
  });

  test("BR-2534: a test file failing in the floor and again alone refuses with floor and names the file", async () => {
    const { root } = floorBefore("t/a_test.sh t/b_test.sh");
    const s = change(root, "Broken", { "fail-a": "x\n" });
    const r = await landHere(s.worktree);
    expect(r.out).toMatchObject({ kind: "refused", reason: "floor" });
    expect(r.out.kind === "refused" && r.out.message).toContain("failing test file(s): t/a_test.sh");
    expect(events(root, "floor.flaky")).toEqual([]);
  });

  test("BR-2381 BR-2645: the selected tests are left to the floor; only the one its report lacks runs after it", async () => {
    const { root, log } = floorBefore("t/a_test.sh");
    const s = change(root, "Covered", { "x.txt": "x\n" });
    const r = await landHere(s.worktree);
    expect(r.out.kind).toBe("landed");
    // the floor runs first; after it only b, which its report does not show; a is never run by the selector
    expect(log()).toEqual(["floor", "unit t/b_test.sh"]);
    expect(r.said.some((l) => l.includes("its report does not show 1 test file(s) this landing left to it; running them: t/b_test.sh"))).toBe(true);
  });

  test("BR-2381: a selected test the floor does not run still refuses the landing when it fails after the floor", async () => {
    const { root } = floorBefore("t/a_test.sh");
    const s = change(root, "Breaks b", { "fail-b": "x\n" });
    const r = await landHere(s.worktree);
    expect(r.out).toMatchObject({ kind: "refused", reason: "check" });
    expect(r.out.kind === "refused" && r.out.message).toContain("t/b_test.sh selected by test_select_command failed on the landing tree, after the floor, whose report does not show it");
  });
});

describe("a batch with the floor before main moves (D-200)", () => {
  test("BR-2173: a failing floor bisects with only the failing file, then the prefix that lands gets one whole floor", async () => {
    const { root, log } = floorBefore("t/a_test.sh t/b_test.sh", ["land_batch_max: 4"]);
    const lead = change(root, "Lead", { "l.txt": "l\n" });
    const m1 = change(root, "Member one", { "m1.txt": "m\n" });
    const m2 = change(root, "Member two breaks a", { "fail-a": "x\n" });
    // a silent entry holds the queue until all three wait behind it, so the first leads the other two
    const other = ws(root, "agent:b");
    const blocker = enqueue(other.db, "/elsewhere", "C-99", "agent:b");
    const runs = [lead, m1, m2].map((c) => land(ws(c.worktree), FAST, () => {}));
    const entries = () => ws(root).db.db.query<{ n: number }, []>("SELECT count(*) AS n FROM queue WHERE state = 'waiting'").get()!.n;
    for (let i = 0; i < 400 && entries() < 4; i++) await Bun.sleep(25);
    expect(entries()).toBe(4);
    finishEntry(other.db, blocker, "landed", "x");
    const [o0, o1, o2] = await Promise.all(runs);
    expect(o0!.kind).toBe("landed");
    expect(o1!.kind).toBe("landed");
    expect(o2).toMatchObject({ kind: "refused", reason: "floor" });
    // the top's floor, then a alone on the top (still failing), a on the prefixes, then one whole floor on lead + member one
    const floors = log().filter((l) => l === "floor").length;
    expect(floors).toBe(2);
    expect(log().filter((l) => l === "unit t/a_test.sh").length).toBeGreaterThanOrEqual(2);
    expect(events(root, "batch.fail").at(-1)).toMatchObject({ culprit: expect.any(Number) });
  });
});
