import { describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claims, takeClaim } from "../../claims/claims.ts";
import { enqueue, finishEntry, tryTurn } from "../queue/queue.ts";
import { handoffs, writeHandoff } from "../../session/handoffs.ts";
import { readCorpus } from "../../../knowledge/documents/read.ts";
import { land } from "../land.ts";
import { reopen } from "./finish.ts";
import { moveBranch } from "../../../kernel/git.ts";
import { FAST, gapCommit, lessonsRefuse, project, quiet, sh, startNew, waitFor, ws } from "../../testkit.ts";

// reason: these tests wait out real time on purpose (sleeps, leases, stale times) or drive a spawned `canon work land`;
// under load that alone came within 0.4 s of the 5 s default (C-111), so they get room, not the rest of the file.
const TIMED = 30_000;

describe("lessons when a change closes", () => {
  const setLessons = (wt: string, change: string, lessons: string | undefined) => {
    const name = readdirSync(join(wt, "canon/changes")).find((f) => f === `${change}.md` || f.startsWith(`${change}-`))!;
    const path = join(wt, "canon/changes", name);
    const text = readFileSync(path, "utf8").replace(/\n## 教训\n\n[^#]*/, "\n");
    writeFileSync(path, lessons === undefined ? text : text.replace("\n## 任务", `\n## 教训\n\n${lessons}\n\n## 任务`));
    sh(wt, "commit", "-qam", "lessons");
  };
  const subjects = (root: string) => sh(root, "log", "--format=%s", "main");

  test("BR-2161: --finish refuses an open change without a filled lessons section, before any close commit", async () => {
    const root = project();
    lessonsRefuse(root);
    const s = startNew(root, "No lessons");
    setLessons(s.worktree, s.change, undefined);
    const out = await land(ws(s.worktree), { ...FAST, finish: true }, quiet);
    expect(out).toMatchObject({ kind: "refused", reason: "lessons" });
    expect(out.kind === "refused" && out.message).toContain("## 教训");
    expect(sh(s.worktree, "log", "-1", "--format=%s")).toBe("lessons"); // no close commit
    expect(subjects(root)).not.toContain(`close ${s.change}`);

    setLessons(s.worktree, s.change, "<每条教训一行>");
    expect(await land(ws(s.worktree), { ...FAST, finish: true }, quiet)).toMatchObject({ kind: "refused", reason: "lessons" });
  });

  test("BR-2161 BR-2596: --finish with ## 教训 twice (an unfilled copy, then a filled one) is refused naming both lines, not as unfilled", async () => {
    const root = project();
    const s = startNew(root, "Lessons twice");
    const name = readdirSync(join(s.worktree, "canon/changes")).find((f) => f.startsWith(s.change))!;
    const path = join(s.worktree, "canon/changes", name);
    const text = readFileSync(path, "utf8").replace(/\n## 教训\n\n[^#]*/, "\n## 教训\n\n<每条一行>\n\n");
    writeFileSync(path, `${text.trimEnd()}\n\n## 教训\n\n- a real lesson → 待负责人确认是否固化\n`);
    sh(s.worktree, "commit", "-qam", "lessons twice");
    const lines = readFileSync(path, "utf8").split("\n").flatMap((l, i) => (l === "## 教训" ? [i + 1] : []));
    expect(lines).toHaveLength(2);
    const out = await land(ws(s.worktree), { ...FAST, finish: true }, quiet);
    expect(out).toMatchObject({ kind: "refused", reason: "lessons" });
    expect(out.kind === "refused" && out.message).toContain(`## 教训 appears on lines ${lines[0]} and ${lines[1]}`);
    expect(subjects(root)).not.toContain(`close ${s.change}`);
  });

  test("BR-2161: a lessons section saying 无 closes the change; land without --finish never asks for it", async () => {
    const root = project();
    const plain = startNew(root, "Plain land");
    setLessons(plain.worktree, plain.change, undefined);
    expect((await land(ws(plain.worktree), FAST, quiet)).kind).toBe("landed");
    const s = startNew(root, "With lessons"); // startNew writes "## 教训\n\n无。"
    const out = await land(ws(s.worktree), { ...FAST, finish: true }, quiet);
    expect(out.kind === "landed" && out.finished).toBe(true);
  });
});

describe("the claim during a landing", () => {
  test("BR-2108: queue entry refreshes a lease spent in preflight and keeps renewing through a longer wait", async () => {
    const root = project();
    // reason: renewals come every third of the lease; about 6 s leaves 4 s for a loaded machine's event loop to fall behind, where about 1 s left under a second (#364)
    writeFileSync(join(root, "canon/config.yaml"), "floor: \"true\"\ntests: []\nclaim_lease_hours: 0.0017\n"); // about 6 s
    sh(root, "commit", "-qam", "tiny lease");
    const s = startNew(root, "Long wait");
    const other = ws(root, "agent:b");
    const ahead = enqueue(other.db, "/elsewhere", "C-99", "agent:b");
    expect(tryTurn(other.db, ahead).mine).toBe(true);
    const landing = land(ws(s.worktree), { finish: true, timeoutMs: 40_000 }, quiet);
    const expires = () => other.db.db.query<{ expires_at: string }, [string]>("SELECT expires_at FROM claims WHERE subject = ?").get(s.change)?.expires_at;
    await waitFor("the landing to wait in the queue", () => other.db.db.query("SELECT 1 FROM queue WHERE worktree = ? AND state = 'waiting'").get(s.worktree) !== null);
    const lease = Date.parse(expires()!); // the lease the landing waits under runs out at this time
    await waitFor("the lease to run out", () => Date.now() > lease + 100);
    expect(takeClaim(other.db, s.change, s.worktree, "agent:b", 1000).ok).toBe(false);
    expect(Date.parse(expires()!)).toBeGreaterThan(lease); // it was renewed meanwhile, not just still unexpired
    finishEntry(other.db, ahead, "landed", "x");
    expect((await landing).kind).toBe("landed");
  }, 60_000);

  test("BR-2018: a refused --finish landing takes its close commit back, so the change stays open", async () => {
    const root = project();
    const s = startNew(root, "Refused finish");
    writeFileSync(join(s.worktree, "FAIL"), "x\n"); // the floor is `test ! -e FAIL`
    sh(s.worktree, "add", "FAIL");
    sh(s.worktree, "commit", "-qm", "breaks the floor");
    const head = sh(s.worktree, "rev-parse", "HEAD");
    const before = sh(root, "rev-parse", "main");
    const lines: string[] = [];
    const out = await land(ws(s.worktree), { ...FAST, finish: true }, (l) => lines.push(l));
    expect(out.kind === "refused" && out.reason).toBe("floor");
    expect(sh(root, "rev-parse", "main")).toBe(before);
    expect(sh(s.worktree, "rev-parse", "HEAD")).toBe(head);
    expect(sh(s.worktree, "status", "--porcelain")).toBe("");
    const change = readCorpus(s.worktree).corpus.docs.find((d) => d.id === s.change);
    expect(change?.kind === "change" && change.status).toBe("open");
    expect(lines.join("\n")).toContain(`${s.change} reopened`);
    expect(claims(ws(root).db).map((c) => c.subject)).toEqual([s.change]);
  });

  test("BR-2018: taking the close commit back never drops a commit made after the check, nor local edits to the change file", () => {
    const root = project();
    const s = startNew(root, "Reopen race");
    const path = sh(s.worktree, "diff", "--name-only", "main", "HEAD");
    const closeIt = () => {
      writeFileSync(join(s.worktree, path), readFileSync(join(s.worktree, path), "utf8").replace("status: open", "status: done"));
      sh(s.worktree, "commit", "-qam", `canon: close ${s.change}`);
    };
    closeIt();
    const checked = { ok: true as const, value: sh(s.worktree, "rev-parse", "HEAD") };
    writeFileSync(join(s.worktree, "fix.txt"), "fix\n"); // the session commits a fix meanwhile
    sh(s.worktree, "add", "fix.txt");
    sh(s.worktree, "commit", "-qm", "fix");
    const fix = sh(s.worktree, "rev-parse", "HEAD");
    const lines: string[] = [];
    expect(reopen(s.worktree, { subject: s.change, doc: s.change, path, stamped: [] }, (l) => lines.push(l), checked)).toBe(false);
    expect(sh(s.worktree, "rev-parse", "HEAD")).toBe(fix);
    expect(readFileSync(join(s.worktree, "fix.txt"), "utf8")).toBe("fix\n");
    expect(lines.join("\n")).toContain("was not reopened");
    expect(lines.join("\n")).toContain("says done although it did not land");

    sh(s.worktree, "reset", "-q", "--hard", checked.value);
    writeFileSync(join(s.worktree, path), readFileSync(join(s.worktree, path), "utf8") + "\nlocal note\n");
    const dirty: string[] = [];
    expect(reopen(s.worktree, { subject: s.change, doc: s.change, path, stamped: [] }, (l) => dirty.push(l))).toBe(false);
    expect(dirty.join("\n")).toContain("was not reopened");
    expect(sh(s.worktree, "rev-parse", "HEAD")).toBe(checked.value);
    expect(readFileSync(join(s.worktree, path), "utf8")).toContain("local note");
  });

  test("BR-2258: a commit tried right after reopen moves the branch is refused by git, so HEAD and the files agree that the change is open", () => {
    const root = project();
    const s = startNew(root, "Reopen gap");
    const path = sh(s.worktree, "diff", "--name-only", "main", "HEAD");
    writeFileSync(join(s.worktree, path), readFileSync(join(s.worktree, path), "utf8").replace("status: open", "status: done"));
    sh(s.worktree, "commit", "-qam", `canon: close ${s.change}`);
    const parent = sh(s.worktree, "rev-parse", "HEAD~1");
    writeFileSync(join(s.worktree, "app.txt"), "fix\n"); // the session's fix, not committed yet
    const tried = gapCommit(root, s.worktree, parent);
    const lines: string[] = [];
    const reopened = reopen(s.worktree, { subject: s.change, doc: s.change, path, stamped: [] }, (l) => lines.push(l));
    expect(existsSync(tried)).toBe(true); // the commit was tried in the gap
    expect(reopened).toBe(true);
    expect(sh(s.worktree, "rev-parse", "HEAD")).toBe(parent);
    expect(sh(s.worktree, "show", `HEAD:${path}`)).toContain("status: open");
    expect(sh(s.worktree, "status", "--porcelain")).toBe("M app.txt"); // the change file matches HEAD; the fix is still there, uncommitted
    expect(readFileSync(tried, "utf8")).toContain("index.lock");
  });

  test("BR-2258 BR-2018: while another git command holds the worktree's index lock, reopen leaves the branch, the index and the files as they are and says why", () => {
    const root = project();
    const s = startNew(root, "Reopen locked");
    const path = sh(s.worktree, "diff", "--name-only", "main", "HEAD");
    writeFileSync(join(s.worktree, path), readFileSync(join(s.worktree, path), "utf8").replace("status: open", "status: done"));
    sh(s.worktree, "commit", "-qam", `canon: close ${s.change}`);
    const top = sh(s.worktree, "rev-parse", "HEAD");
    const lock = sh(s.worktree, "rev-parse", "--path-format=absolute", "--git-path", "index.lock");
    writeFileSync(lock, ""); // a git command that is still running
    const lines: string[] = [];
    expect(reopen(s.worktree, { subject: s.change, doc: s.change, path, stamped: [] }, (l) => lines.push(l))).toBe(false);
    expect(existsSync(lock)).toBe(true); // not ours to remove
    rmSync(lock);
    expect(sh(s.worktree, "rev-parse", "HEAD")).toBe(top);
    expect(sh(s.worktree, "status", "--porcelain")).toBe("");
    expect(lines.join("\n")).toContain("was not reopened");
    expect(lines.join("\n")).toContain("index.lock");
  });

  test("BR-2258: when the index cannot be copied or replaced (a full disk), the branch, the index and the files are left as they were", () => {
    const root = project();
    const s = startNew(root, "Reopen disk full");
    const path = sh(s.worktree, "diff", "--name-only", "main", "HEAD");
    writeFileSync(join(s.worktree, path), readFileSync(join(s.worktree, path), "utf8").replace("status: open", "status: done"));
    sh(s.worktree, "commit", "-qam", `canon: close ${s.change}`);
    const top = sh(s.worktree, "rev-parse", "HEAD");
    const parent = sh(s.worktree, "rev-parse", "HEAD~1");
    const lock = sh(s.worktree, "rev-parse", "--path-format=absolute", "--git-path", "index.lock");
    const full = () => {
      throw new Error("ENOSPC: no space left on device");
    };
    for (const files of [{ copy: full, rename: renameSync }, { copy: copyFileSync, rename: full }]) {
      const failed = moveBranch(s.worktree, top, parent, "test", 0, files);
      expect(failed?.kind).toBe("io");
      expect(failed?.message).toContain("ENOSPC");
      expect(sh(s.worktree, "rev-parse", "HEAD")).toBe(top);
      expect(sh(s.worktree, "status", "--porcelain")).toBe("");
      expect(readFileSync(join(s.worktree, path), "utf8")).toContain("status: done");
      expect(existsSync(lock)).toBe(false);
    }
  });

  test("BR-2258 BR-2018: when the index cannot be replaced and the files cannot be put back either, the result says so instead of saying nothing changed", () => {
    const root = project();
    const s = startNew(root, "Reopen undo fails");
    const path = sh(s.worktree, "diff", "--name-only", "main", "HEAD");
    writeFileSync(join(s.worktree, path), readFileSync(join(s.worktree, path), "utf8").replace("status: open", "status: done"));
    sh(s.worktree, "commit", "-qam", `canon: close ${s.change}`);
    const top = sh(s.worktree, "rev-parse", "HEAD");
    const parent = sh(s.worktree, "rev-parse", "HEAD~1");
    const rename = () => {
      writeFileSync(join(s.worktree, path), readFileSync(join(s.worktree, path), "utf8") + "\nedited meanwhile\n"); // an editor, not git
      throw new Error("EIO: i/o error");
    };
    const failed = moveBranch(s.worktree, top, parent, "test", 0, { copy: copyFileSync, rename });
    expect(failed?.kind).toBe("undo");
    expect(failed?.message).toContain("the files could not be put back");
    expect(failed?.message).not.toContain("the branch and the files were left as they were");
    expect(sh(s.worktree, "rev-parse", "HEAD")).toBe(top);
    expect(readFileSync(join(s.worktree, path), "utf8")).toContain("edited meanwhile"); // the edit is kept
  });

  test("BR-2258 BR-2018: when local edits stop the files from following and moving HEAD back fails too, the result says where HEAD is instead of saying nothing changed", () => {
    const root = project();
    const s = startNew(root, "Reopen head undo fails");
    const path = sh(s.worktree, "diff", "--name-only", "main", "HEAD");
    writeFileSync(join(s.worktree, path), readFileSync(join(s.worktree, path), "utf8").replace("status: open", "status: done"));
    sh(s.worktree, "commit", "-qam", `canon: close ${s.change}`);
    const top = sh(s.worktree, "rev-parse", "HEAD");
    const parent = sh(s.worktree, "rev-parse", "HEAD~1");
    writeFileSync(join(s.worktree, path), readFileSync(join(s.worktree, path), "utf8") + "\nlocal edit\n"); // read-tree refuses to overwrite it
    // A reference-transaction hook that refuses moving HEAD back to the close commit stands in for a git that cannot.
    const hooks = sh(s.worktree, "rev-parse", "--path-format=absolute", "--git-path", "hooks");
    const hook = join(hooks, "reference-transaction");
    const saved = existsSync(hook) ? readFileSync(hook, "utf8") : undefined;
    writeFileSync(hook, `#!/bin/sh\n[ "$1" = prepared ] || exit 0\nwhile read old new ref; do [ "$new" = "${top}" ] && exit 1; done\nexit 0\n`, { mode: 0o755 });
    try {
      const failed = moveBranch(s.worktree, top, parent, "test", 0);
      expect(failed?.kind).toBe("undo");
      expect(failed?.message).toContain(`HEAD could not be moved back to ${top.slice(0, 9)}`);
      expect(failed?.message).toContain(`HEAD is ${parent.slice(0, 9)}`);
      expect(sh(s.worktree, "rev-parse", "HEAD")).toBe(parent);
      expect(readFileSync(join(s.worktree, path), "utf8")).toContain("local edit"); // the edit is kept
    } finally {
      if (saved === undefined) rmSync(hook, { force: true });
      else writeFileSync(hook, saved, { mode: 0o755 });
    }
  });

  test("BR-2018: a --finish landing that times out in the queue takes its close commit back too", async () => {
    const root = project();
    const s = startNew(root, "Timed out finish");
    const head = sh(s.worktree, "rev-parse", "HEAD");
    const other = ws(root, "agent:b");
    const ahead = enqueue(other.db, "/elsewhere", "C-99", "agent:b");
    expect(tryTurn(other.db, ahead).mine).toBe(true);
    const out = await land(ws(s.worktree), { finish: true, timeoutMs: 0 }, quiet);
    expect(out.kind).toBe("timeout");
    expect(sh(s.worktree, "rev-parse", "HEAD")).toBe(head);
    const change = readCorpus(s.worktree).corpus.docs.find((d) => d.id === s.change);
    expect(change?.kind === "change" && change.status).toBe("open");
  });

  test("BR-2018: --finish leaves alone a claim and handoff that another session took over during the landing", async () => {
    const root = project();
    const s = startNew(root, "Taken over");
    const other = ws(root, "agent:b");
    const ahead = enqueue(other.db, "/elsewhere", "C-99", "agent:b");
    expect(tryTurn(other.db, ahead).mine).toBe(true);
    const lines: string[] = [];
    const landing = land(ws(s.worktree), { finish: true, timeoutMs: 20_000 }, (l) => lines.push(l));
    await Bun.sleep(300);
    other.db.db.query("UPDATE claims SET holder = 'agent:b' WHERE subject = ?").run(s.change); // taken over after the lease ran out
    writeHandoff(other.db, { subject: s.change, worktree: s.worktree, actor: "agent:b", next: "mine now", note: null, reason: "partial", on: null });
    finishEntry(other.db, ahead, "landed", "x");
    expect((await landing).kind).toBe("landed");
    expect(claims(other.db).map((c) => [c.subject, c.actor])).toEqual([[s.change, "agent:b"]]);
    expect(handoffs(other.db).map((h) => h.next)).toEqual(["mine now"]);
    expect(lines.join("\n")).toContain("claimed by another session now");
  });
});
