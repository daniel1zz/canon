import { enqueue, finishEntry, tryTurn } from "../queue/queue.ts";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FAST, project, quiet, sh, startNew, waitFor, ws } from "../../testkit.ts";
import { land } from "../land.ts";
import { start } from "../../session/session.ts";

// reason: each case lands; a loaded machine took longer than bun's 5 s default
setDefaultTimeout(60_000);

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) { rmSync(root, { recursive: true, force: true }); rmSync(`${root}.worktrees`, { recursive: true, force: true }); } });

/**
 * A change agent:s1 holds, whose file gets `front` in its front matter and `body` in place of its sections, committed with one more file.
 * Main's policies.checks.lessons is `lessons` (refuse, which these cases test), or canon's default when null.
 */
function change(front: string, body: string | null, extra: Record<string, string> = {}, lessons: string | null = "refuse") {
  const root = project(); roots.push(root);
  if (lessons !== null) {
    writeFileSync(join(root, "canon/config.yaml"), `${readFileSync(join(root, "canon/config.yaml"), "utf8")}policies:\n  checks:\n    lessons: ${lessons}\n`);
    sh(root, "commit", "-qam", `lessons ${lessons}`);
  }
  const s = startNew(root, "Preflight", "agent:s1");
  const dir = join(s.worktree, "canon/changes");
  const path = join(dir, readdirSync(dir).find((p) => p.startsWith(`${s.change}-`) || p === `${s.change}.md`)!);
  let text = readFileSync(path, "utf8").replace(/owner_gate: .*\n/, "").replace("status: open\n", `status: open\n${front}`);
  if (body !== null) text = `${text.slice(0, text.indexOf("---\n", 4) + 4)}\n${body}`;
  writeFileSync(path, text);
  for (const [p, t] of Object.entries({ "work.md": "work\n", ...extra })) writeFileSync(join(s.worktree, p), t);
  sh(s.worktree, "add", "-A"); sh(s.worktree, "commit", "-qm", "work");
  return { root, ...s };
}
const SECTIONS = "## 为什么\n\nWhy.\n\n## 要改什么\n\nWhat.\n";
const LESSONS = `${SECTIONS}\n## 教训\n\n无。\n`;
const events = (root: string) => ws(root).db.db.query<{ detail: string }, []>("SELECT detail FROM events WHERE kind = 'land.refuse' ORDER BY id").all().map((r) => JSON.parse(r.detail) as { reason: string; refusals?: string[] });

test("BR-2634: --finish with no lessons and no owner approval is refused once, naming both, before the queue; the event lists both reasons", async () => {
  const c = change('owner_gate: "设计稿"\n', SECTIONS);
  const r = await land(ws(c.worktree, "agent:s1"), { ...FAST, finish: true }, quiet);
  expect(r.kind).toBe("refused");
  if (r.kind !== "refused") return;
  expect(r.reason).toBe("lessons");
  expect(r.message).toStartWith("2 things to fix before this landing can go on:");
  expect(r.message).toContain("1. [lessons]");
  expect(r.message).toContain("2. [owner-gate]");
  expect(r.message).not.toContain("note: canon check");
  const last = events(c.root).at(-1)!;
  expect(last).toMatchObject({ reason: "lessons", refusals: ["lessons", "owner-gate"] });
  expect(ws(c.root).db.db.query<{ n: number }, []>("SELECT count(*) AS n FROM events WHERE kind = 'land.enqueue'").get()!.n).toBe(0);
});

test("BR-2161 BR-2641: by default lessons is off: --finish closes a change with no ## 教训, and a new change's template has none; with refuse on main it has one", async () => {
  const c = change('owner_gate: "none: test"\n', SECTIONS, {}, null);
  expect(await land(ws(c.worktree, "agent:s1"), { ...FAST, finish: true }, quiet)).toMatchObject({ kind: "landed" });
  const template = (root: string) => {
    // reason: the real start, not startNew, which writes its own body over the template
    const r = start(ws(root, "agent:s2"), { title: "Template", fields: { owner_gate: "none: test", advances: "none: test" } }, quiet);
    if (!r.ok) throw new Error(r.error.message);
    const dir = join(r.value.worktree, "canon/changes");
    return readFileSync(join(dir, readdirSync(dir).find((p) => p.startsWith(`${r.value.change}-`) || p === `${r.value.change}.md`)!), "utf8");
  };
  expect(template(c.root)).not.toContain("## 教训");
  expect(template(change('owner_gate: "none: test"\n', SECTIONS).root)).toContain("## 教训");
});

test("BR-2634: with other refusals, what canon check finds on the branch before the rebase is added as a note", async () => {
  const c = change('owner_gate: "设计稿"\n', `${SECTIONS}\nSee [the missing one](../nowhere/N-999.md).\n`);
  const r = await land(ws(c.worktree, "agent:s1"), { ...FAST, finish: true }, quiet);
  expect(r.kind).toBe("refused");
  if (r.kind !== "refused") return;
  expect(r.message).toContain("note: canon check on this branch, before the rebase onto main, also finds");
});

test("BR-2634 BR-2616: --finish with only the owner approval missing is the owner-gate refusal alone, with no list and no note", async () => {
  const c = change('owner_gate: "设计稿"\n', LESSONS);
  const r = await land(ws(c.worktree, "agent:s1"), { ...FAST, finish: true }, quiet);
  expect(r).toMatchObject({ kind: "refused", reason: "owner-gate" });
  if (r.kind !== "refused") return;
  expect(r.message).not.toContain("things to fix");
  expect(r.message).not.toContain("note: canon check");
});

test("BR-2634 BR-2161: without --finish an unfilled lessons section is no refusal, and nothing missing lands as usual", async () => {
  const c = change('owner_gate: "none: test"\n', SECTIONS);
  expect(await land(ws(c.worktree, "agent:s1"), FAST, quiet)).toMatchObject({ kind: "landed" });
});

test("BR-2161: a waiting close with no lessons is refused if main tightens its policy", async () => {
  const c = change('owner_gate: "none: test"\n', SECTIONS);
  const cfg = join(c.root, "canon/config.yaml");
  const initial = readFileSync(cfg, "utf8");
  writeFileSync(cfg, initial.replace("lessons: refuse", "lessons: remind"));
  sh(c.root, "commit", "-qam", "allow reminders");
  const other = ws(c.root, "agent:b");
  const ahead = enqueue(other.db, "/elsewhere", "C-99", "agent:b");
  expect(tryTurn(other.db, ahead).mine).toBe(true);
  const pending = land(ws(c.worktree, "agent:s1"), { ...FAST, finish: true, timeoutMs: 60_000 }, quiet);
  await waitFor("waiting change", () => !!other.db.db.query("SELECT 1 FROM queue WHERE worktree=? AND state='waiting'").get(c.worktree));
  writeFileSync(cfg, initial);
  sh(c.root, "commit", "-qam", "restore refusal");
  const before = sh(c.root, "rev-parse", "main");
  finishEntry(other.db, ahead, "landed", "ok");
  expect(await pending).toMatchObject({ kind: "refused", reason: "lessons" });
  expect(sh(c.root, "rev-parse", "main")).toBe(before);
});

test("BR-2634 BR-2596: a waiting close whose rebase onto main gives the change file a second ## 教训 is refused at its turn, main unchanged; without main's edit it lands", async () => {
  for (const twice of [true, false]) {
    const c = change('owner_gate: "none: test"\n', LESSONS);
    const rel = sh(c.worktree, "diff", "--name-only", "main", "HEAD", "--", "canon/changes");
    // reason: main gets the branch's change file first (as a brief commit does), so main's later edit and the close commit merge cleanly
    sh(c.root, "merge", "-q", "--ff-only", sh(c.worktree, "rev-parse", "--abbrev-ref", "HEAD"));
    const other = ws(c.root, "agent:b");
    const ahead = enqueue(other.db, "/elsewhere", "C-99", "agent:b");
    expect(tryTurn(other.db, ahead).mine).toBe(true);
    const pending = land(ws(c.worktree, "agent:s1"), { ...FAST, finish: true, timeoutMs: 60_000 }, quiet);
    await waitFor("waiting change", () => !!other.db.db.query("SELECT 1 FROM queue WHERE worktree=? AND state='waiting'").get(c.worktree));
    if (twice) {
      const path = join(c.root, rel);
      writeFileSync(path, readFileSync(path, "utf8").replace("## 要改什么\n", "## 教训\n\n无。\n\n## 要改什么\n"));
      sh(c.root, "commit", "-qam", "main edits the change file");
    }
    const before = sh(c.root, "rev-parse", "main");
    finishEntry(other.db, ahead, "landed", "ok");
    const r = await pending;
    if (twice) {
      expect(r).toMatchObject({ kind: "refused", reason: "lessons" });
      expect(r.kind === "refused" && r.message).toContain("after the rebase onto main");
      expect(sh(c.root, "rev-parse", "main")).toBe(before);
    } else expect(r).toMatchObject({ kind: "landed", finished: true });
  }
});
