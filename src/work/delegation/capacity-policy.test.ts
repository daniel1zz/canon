import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { diskFreeNow, MEMORY_LIMITS, memoryNow } from "../../kernel/machine.ts";
import { tmpdir } from "node:os";
import { project, sh, ws } from "../testkit.ts";
import { pressure, readings } from "./capacity.ts";
import { roomOf } from "../reminders/room.ts";

setDefaultTimeout(60_000);

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) { rmSync(root, { recursive: true, force: true }); rmSync(`${root}.worktrees`, { recursive: true, force: true }); } });
const mac = (level: string) => ({ platform: "darwin" as const, sysctl: () => level, file: () => undefined });
const linux = (psi: number) => ({ platform: "linux" as const, sysctl: () => undefined, file: (p: string) => (p === "/proc/pressure/memory" ? `some avg10=${psi} avg60=0 avg300=0 total=0\n` : undefined) });

test("BR-2640 BR-2526: memory_tight_level critical makes macOS warn not tight, critical still tight; the default counts warn", () => {
  const critical = { ...MEMORY_LIMITS, memory_tight_level: "critical" as const };
  expect(memoryNow(mac("2"))!.tight).toBe(true);
  expect(memoryNow(mac("2"), critical)!.tight).toBe(false);
  expect(memoryNow(mac("4"), critical)!.tight).toBe(true);
  expect(readings({ CANON_MACHINE: "warn,1,8" }, critical).memory!.tight).toBe(false);
  expect(readings({ CANON_MACHINE: "warn,1,8" }).memory!.tight).toBe(true);
});

test("BR-2640: memory_psi_percent sets the Linux PSI limit and is said in the reading", () => {
  expect(memoryNow(linux(12))!.tight).toBe(true);
  const r = memoryNow(linux(12), { ...MEMORY_LIMITS, memory_psi_percent: 20 })!;
  expect(r.tight).toBe(false);
  expect(r.text).toContain("limit 20%");
});

test("BR-2640 BR-2581 BR-2526: full_run_load_share lowers the agenda's load limit while a full test run is running; canon work delegate keeps the full limit", () => {
  // by default the share is 0.9: 8 CPUs at 15.0 is room with no full run, busy under 14.4 with one, and no delegate refusal
  const plain = project(); roots.push(plain);
  const at15 = { memory: { tight: false, text: "memory pressure normal" }, machine: { load5: 15, cpus: 8 } };
  const p = ws(plain, "agent:s1");
  try {
    expect(roomOf(p, at15, 0, 0)).toMatchObject({ room: true, limit: 16 });
    const lowered = roomOf(p, at15, 0, 1);
    expect(lowered.room).toBe(false);
    expect(lowered.reasons).toEqual(["5-minute load 15.0 on 8 CPUs (limit 14.4 while a full test run is running)"]);
    expect(pressure(p, at15)).toEqual([]);
  } finally { p.db.close(); }
  const root = project(); roots.push(root);
  appendFileSync(join(root, "canon/config.yaml"), "policies:\n  capacity:\n    full_run_load_share: 0.5\n");
  sh(root, "add", "-A"); sh(root, "commit", "-qm", "policy");
  const read = { memory: { tight: false, text: "memory pressure normal" }, machine: { load5: 9, cpus: 8 } };
  const w = ws(root, "agent:s1");
  try {
    expect(roomOf(w, read, 0, 0).room).toBe(true);
    const busy = roomOf(w, read, 0, 1);
    expect(busy.room).toBe(false);
    expect(busy.limit).toBe(8);
    // the same reading under the delegate's own limit of 16 is no load refusal (BR-2526)
    expect(pressure(w, read)).toEqual([]);
  } finally { w.db.close(); }
});

test("BR-2526: the free disk is read where the worktrees will go, at the nearest existing directory; an unreadable disk is undefined", () => {
  const seen: string[] = [];
  const stat = (p: string) => { seen.push(p); return { bavail: 3 * 262_144, bsize: 4096 }; };
  expect(diskFreeNow(join(tmpdir(), "canon-no-such-dir", "deeper"), stat)).toBe(3);
  expect(seen).toEqual([tmpdir()]);
  expect(diskFreeNow(tmpdir(), () => { throw new Error("EIO"); })).toBeUndefined();
  expect(diskFreeNow(tmpdir())).toBeGreaterThan(0);
});

test("BR-2526 BR-2581: CANON_MACHINE's fourth field fakes the free disk; the agenda's room says too little free disk, min_free_disk_gb 0 never does", () => {
  const check = { path: tmpdir(), min: 5 };
  expect(readings({ CANON_MACHINE: "normal,1,8,1.5" }, undefined, check).disk).toBe(1.5);
  expect(readings({ CANON_MACHINE: "normal,1,8,none" }, undefined, check).disk).toBe("unmeasured");
  expect("disk" in readings({ CANON_MACHINE: "normal,1,8" }, undefined, check)).toBe(false);
  expect("disk" in readings({ CANON_MACHINE: "normal,1,8,1" }, undefined, { ...check, min: 0 })).toBe(false);
  expect(() => readings({ CANON_MACHINE: "normal,1,8,lots" })).toThrow("CANON_MACHINE");
  const root = project(); roots.push(root);
  const w = ws(root, "agent:s1");
  try {
    const calm = { memory: { tight: false, text: "memory pressure normal" }, machine: { load5: 1, cpus: 8 } };
    const busy = roomOf(w, { ...calm, disk: 1 }, 0, 0);
    expect(busy.room).toBe(false);
    expect(busy.reasons).toEqual(["free disk 1.0 GB (limit 5 GB, policies.capacity.min_free_disk_gb)"]);
    expect(roomOf(w, { ...calm, disk: 10 }, 0, 0).room).toBe(true);
    const off = { ...w, config: { ...w.config, capacityPolicy: { ...w.config.capacityPolicy, min_free_disk_gb: 0 } } } as typeof w;
    expect(roomOf(off, { ...calm, disk: 1 }, 0, 0).room).toBe(true);
  } finally { w.db.close(); }
});
