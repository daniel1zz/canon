import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CoordDb } from "../db.ts";
import { selfProcess } from "../claims/liveness.ts";
import { activeQueue, batchCandidates, enter, tryTurn } from "../land/queue/queue.ts";
import { project } from "../testkit.ts";

function db(): CoordDb {
  const r = CoordDb.open(join(mkdtempSync(join(tmpdir(), "canon-line-queue-")), "state.db"));
  if (!r.ok) throw new Error(r.error.message);
  return r.value;
}

describe("a queue per target (BR-2718, D-207)", () => {
  test("BR-2718: a landing on a line does not wait for a landing on main that holds its turn, and the other way round; landings on the same line take turns", () => {
    const d = db();
    const me = selfProcess()!;
    const main = enter(d, "/wt/m", "C-1", "agent:a", me).id;
    expect(tryTurn(d, main).mine).toBe(true);
    const line = enter(d, "/wt/l", "C-2", "agent:a", me, false, undefined, "line/d").id;
    expect(tryTurn(d, line)).toEqual({ mine: true, ahead: 0 });
    const second = enter(d, "/wt/l2", "C-3", "agent:a", me, false, undefined, "line/d").id;
    expect(tryTurn(d, second)).toEqual({ mine: false, ahead: 1 });
    const other = enter(d, "/wt/e", "C-4", "agent:a", me, false, undefined, "line/e").id;
    expect(tryTurn(d, other)).toEqual({ mine: true, ahead: 0 });
    const mainNext = enter(d, "/wt/m2", "C-5", "agent:a", me).id;
    expect(tryTurn(d, mainNext)).toEqual({ mine: false, ahead: 1 });
    expect(activeQueue(d).map((q) => [q.subject, q.target])).toEqual([["C-1", null], ["C-2", "line/d"], ["C-3", "line/d"], ["C-4", "line/e"], ["C-5", null]]);
  });

  test("BR-2718: a batch leader takes as members only entries of its own target", () => {
    const d = db();
    const me = selfProcess()!;
    const lead = enter(d, "/wt/a", "C-1", "agent:a", me).id;
    enter(d, "/wt/b", "C-2", "agent:a", me, false, undefined, "line/d");
    enter(d, "/wt/c", "C-3", "agent:a", me);
    const lineLead = enter(d, "/wt/d", "C-4", "agent:a", me, false, undefined, "line/d").id;
    // reason: these entries stand for landers that understand batches (solo = 0, BR-2172)
    d.db.query("UPDATE queue SET solo = 0").run();
    expect(batchCandidates(d, lead, 10).map((c) => c.subject)).toEqual(["C-3"]);
    expect(batchCandidates(d, lineLead, 10).map((c) => c.subject)).toEqual(["C-2"]);
  });

  test("BR-2715: lines with floor_timing: after are a configuration error, exit 2", () => {
    const root = project();
    appendFileSync(join(root, "canon/config.yaml"), "floor_timing: after\nlines:\n  - name: d\n    paths: [packs/d/]\n");
    const r = Bun.spawnSync(["bun", join(import.meta.dir, "../../invocation/main.ts"), "line", "list"], { cwd: root, stdout: "pipe", stderr: "pipe", env: { ...process.env, CANON_ACTOR: "agent:test" } });
    expect([r.exitCode, r.stderr.toString().includes("floor_timing: before")]).toEqual([2, true]);
  });
});
