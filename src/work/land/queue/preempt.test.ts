import { describe, expect, test } from "bun:test";
import { selfProcess } from "../../claims/liveness.ts";
import { enqueue, enterGate, tryTurn, type Priority } from "./queue.ts";
import { declinePreemption, preemptedBy, preemptRequested, requestPreemption, stepBack } from "./preempt.ts";
import { project, ws } from "../../testkit.ts";
import type { Tier } from "../../priority/tiers.ts";

const tiers = (t: Record<string, Tier>): Priority => ({ urgent: new Set(), tiers: new Map(Object.entries(t)) });
const quiet = () => {};

/** A queue whose first entry, C-1, holds the turn with this test's process as its lander, and C-9 waits behind it. */
function holding(priority: Priority) {
  const d = ws(project()).db;
  const self = selfProcess()!;
  const c1 = enqueue(d, "/wt/1", "C-1", "x", self);
  expect(tryTurn(d, c1, undefined, priority).mine).toBe(true);
  const c9 = enqueue(d, "/wt/9", "C-9", "x", self);
  return { d, self, c1, c9 };
}

describe("BR-2724: a P0 entry interrupts a lower-tier landing under way", () => {
  test("BR-2724: a waiting P0 entry is told the lower-tier landing that holds it back; a P1 entry is not", () => {
    const p0 = tiers({ "C-9": "P0" });
    const { d, self, c1, c9 } = holding(p0);
    const turn = tryTurn(d, c9, undefined, p0);
    expect(turn.mine).toBe(false);
    expect(turn.preempt).toEqual([{ id: c1, pid: self.pid, pidStart: self.start, subject: "C-1", by: "C-9" }]);
    expect(tryTurn(d, c9, undefined, tiers({ "C-9": "P1" })).preempt).toBeUndefined();
  });

  test("BR-2724: a P0 landing under way is not interrupted by another P0 entry", () => {
    const p = tiers({ "C-1": "P0", "C-9": "P0" });
    const { d, c9 } = holding(p);
    expect(tryTurn(d, c9, undefined, p).preempt).toBeUndefined();
  });

  test("BR-2724: the request is recorded and signalled once; the landing that declines is not asked again this turn", () => {
    const p0 = tiers({ "C-9": "P0" });
    const { d, self, c1, c9 } = holding(p0);
    const sent: [number, string][] = [];
    const kill = (pid: number, sig: NodeJS.Signals) => void sent.push([pid, sig]);
    expect(requestPreemption(d, "x", tryTurn(d, c9, undefined, p0).preempt!, quiet, kill)).toEqual([c1]);
    expect(sent).toEqual([[self.pid, "SIGUSR2"]]);
    expect(preemptRequested(d, c1, self)).toBe(true);
    expect(preemptedBy(d, c1)).toBe("C-9");
    // asked already: tryTurn no longer offers it, and a stale list does not ask twice
    expect(tryTurn(d, c9, undefined, p0).preempt).toBeUndefined();
    expect(requestPreemption(d, "x", [{ id: c1, pid: self.pid, pidStart: self.start, subject: "C-1", by: "C-9" }], quiet, kill)).toEqual([]);
    declinePreemption(d, "x", c1, "C-1", "it has started moving main");
    expect(preemptRequested(d, c1, self)).toBe(false);
    expect(tryTurn(d, c9, undefined, p0).preempt).toBeUndefined();
    const kinds = d.db.query<{ kind: string }, []>("SELECT kind FROM events WHERE kind LIKE 'land.preempt%' ORDER BY id").all().map((r) => r.kind);
    expect(kinds).toEqual(["land.preempt", "land.preempt.declined"]);
  });

  test("BR-2724: stepping back puts the entry back to waiting at the same id, and the P0 entry takes the turn before it", () => {
    const p0 = tiers({ "C-9": "P0" });
    const { d, self, c1, c9 } = holding(p0);
    requestPreemption(d, "x", tryTurn(d, c9, undefined, p0).preempt!, quiet, () => {});
    expect(stepBack(d, "x", c1, self, "C-1", "turn")).toBe(true);
    expect(d.db.query<{ state: string; preempt: string | null }, [number]>("SELECT state, preempt FROM queue WHERE id = ?").get(c1)).toEqual({ state: "waiting", preempt: null });
    expect(tryTurn(d, c1, undefined, p0).mine).toBe(false);
    expect(tryTurn(d, c9, undefined, p0).mine).toBe(true);
    // a step back that was not asked for does nothing
    expect(stepBack(d, "x", c1, self, "C-1", "turn")).toBe(false);
  });

  test("BR-2724: a landing in the gate that moves main is neither offered nor stepped back", () => {
    const p0 = tiers({ "C-9": "P0" });
    const { d, self, c1, c9 } = holding(p0);
    requestPreemption(d, "x", tryTurn(d, c9, undefined, p0).preempt!, quiet, () => {});
    enterGate(d, c1);
    expect(preemptRequested(d, c1, self)).toBe(false);
    expect(stepBack(d, "x", c1, self, "C-1", "turn")).toBe(false);
  });

  test("BR-2724: an entry taking a new turn starts with no request left from the last one", () => {
    const p0 = tiers({ "C-9": "P0" });
    const { d, self, c1, c9 } = holding(p0);
    requestPreemption(d, "x", tryTurn(d, c9, undefined, p0).preempt!, quiet, () => {});
    stepBack(d, "x", c1, self, "C-1", "turn");
    d.db.query("UPDATE queue SET preempt = 'declined' WHERE id = ?").run(c1);
    d.db.query("UPDATE queue SET state = 'landed' WHERE id = ?").run(c9);
    expect(tryTurn(d, c1, undefined, p0).mine).toBe(true);
    expect(d.db.query<{ preempt: string | null }, [number]>("SELECT preempt FROM queue WHERE id = ?").get(c1)?.preempt).toBeNull();
  });
});
