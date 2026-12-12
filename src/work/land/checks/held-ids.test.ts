import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FAST, project, sh, startNew, waitFor, ws } from "../../testkit.ts";
import { land } from "../land.ts";

// reason: each case runs two landings, one of which waits for the other (C-111)
setDefaultTimeout(120_000);

// Ids are assembled at runtime so this file does not itself name documents when canon check scans the repo.
const did = (n: number) => ["D", n].join("-");
const decision = (n: number) => `---\nid: ${did(n)}\ntitle: Pick ${n}\nstatus: proposed\namends: "none: t"\n---\n## 背景\n\nB.\n\n## 方案\n\n1. [采用] A：理由。\n2. [否决] B：理由。\n\n## 决定\n\nA.\n\n## 后果\n\nC.\n`;

/** A change that adds decision `n` on its branch, and optionally cites `cites` in its change file. */
function holding(root: string, title: string, n: number, cites?: number) {
  const s = startNew(root, title);
  mkdirSync(join(s.worktree, "canon/decisions"), { recursive: true });
  writeFileSync(join(s.worktree, `canon/decisions/${did(n)}.md`), decision(n));
  if (cites !== undefined) cite(s, cites);
  sh(s.worktree, "add", "-A");
  sh(s.worktree, "commit", "-qm", title);
  return s;
}

/** Appends a line naming decision `n` to the change file of `s`. */
function cite(s: { worktree: string; change: string }, n: number): void {
  const dir = join(s.worktree, "canon/changes");
  const file = readdirSync(dir).find((f) => f.startsWith(`${s.change}-`) || f === `${s.change}.md`)!;
  appendFileSync(join(dir, file), `\n按 ${did(n)} 做。\n`);
}

const events = (root: string, kind: string) => ws(root).db.db.query<{ subject: string; detail: string }, [string]>("SELECT subject, detail FROM events WHERE kind = ? ORDER BY id").all(kind);

describe("a landing that cites an id only another change's branch has", () => {
  test("BR-2714: waits outside the queue until that change lands, then lands; a reference no branch explains is still refused at once", async () => {
    const root = project();
    const holder = holding(root, "Holder", 901);
    const citing = startNew(root, "Citing");
    cite(citing, 901);
    sh(citing.worktree, "commit", "-qam", "cite");
    const said: string[] = [];
    const waiting = land(ws(citing.worktree), FAST, (l) => said.push(l));
    await waitFor("the citing landing to wait", () => events(root, "land.wait-held").length > 0);
    expect(said.join("\n")).toContain(`waiting for ${holder.change} to land`);
    expect(ws(root).db.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM queue WHERE subject = ?").get(citing.change)!.n).toBe(0);
    expect((await land(ws(holder.worktree), FAST, () => {})).kind).toBe("landed");
    expect((await waiting).kind).toBe("landed");
    expect(said.join("\n")).toContain(`${holder.change} landed`);

    const lone = startNew(root, "Lone");
    cite(lone, 902);
    sh(lone.worktree, "commit", "-qam", "cite missing");
    const refused = await land(ws(lone.worktree), FAST, () => {});
    expect(refused).toMatchObject({ kind: "refused", reason: "check" });
    expect(events(root, "land.wait-held").filter((e) => e.subject === lone.change)).toEqual([]);
  });

  test("BR-2714: two changes that each cite an id only the other has are refused, naming each other; the first stops waiting at its timeout", async () => {
    const root = project();
    const a = holding(root, "A", 911, 912);
    const b = holding(root, "B", 912, 911);
    const first = land(ws(a.worktree), { ...FAST, timeoutMs: 4_000 }, () => {});
    await waitFor("A to wait", () => events(root, "land.wait-held").some((e) => e.subject === a.change));
    const second = await land(ws(b.worktree), FAST, () => {});
    expect(second).toMatchObject({ kind: "refused", reason: "check" });
    expect(second.kind === "refused" && second.message).toContain(`${a.change} is waiting for ${b.change} to land in turn`);
    const timedOut = await first;
    expect(timedOut).toMatchObject({ kind: "refused", reason: "check" });
    expect(timedOut.kind === "refused" && timedOut.message).toContain(`${b.change} did not land within the landing's wait`);
  });
});
