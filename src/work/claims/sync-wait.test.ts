import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// reason: a loop that waits with Bun.sleepSync never runs the event loop, so a Subprocess's exitCode and signalCode stay
// null after the child ended; such a loop reads the process table with childEnded instead (C-924, BR-2724)
const SRC = join(import.meta.dir, "../..");
const code = [...new Bun.Glob("**/*.ts").scanSync({ cwd: SRC })].filter((f) => !f.endsWith(".test.ts")).map((f) => join(SRC, f));

/** The top-level declarations of a file: each chunk starts at a line that begins a function, const, class or interface. */
const chunks = (text: string): string[] => text.split(/\n(?=(?:export )?(?:async )?(?:function|const|class|interface|type) )/);

/** The chunks that wait with Bun.sleepSync and read a child's exit through Bun without asking the process table. */
export function blindWaits(text: string): string[] {
  return chunks(text)
    .filter((c) => c.includes("Bun.sleepSync(") && /\.exitCode\b|\.signalCode\b|exitedOf\(/.test(c) && !c.includes("childEnded("))
    .map((c) => c.split("\n")[0]!.trim());
}

describe("a synchronous wait reads a child's end from the process table (C-924)", () => {
  test("C-924: a function that waits with Bun.sleepSync and reads exitCode is found unless it also calls childEnded", () => {
    const blind = "export function wait(child: Subprocess) {\n  while (child.exitCode === null) Bun.sleepSync(50);\n}\n";
    const seeing = "export function wait(child: Subprocess) {\n  while (child.exitCode === null && !childEnded(child.pid)) Bun.sleepSync(50);\n}\n";
    const asynchronous = "export async function wait(child: Subprocess) {\n  while (child.exitCode === null) await Bun.sleep(50);\n}\n";
    expect(blindWaits(blind)).toEqual(["export function wait(child: Subprocess) {"]);
    expect(blindWaits(seeing)).toEqual([]);
    expect(blindWaits(asynchronous)).toEqual([]);
  });

  test("C-924: no function in src waits with Bun.sleepSync on a child's exitCode alone", () => {
    const found = code.flatMap((f) => blindWaits(readFileSync(f, "utf8")).map((head) => `${f.slice(SRC.length + 1)}: ${head}`));
    expect(found).toEqual([]);
  });
});
