import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { CoordDb } from "../db.ts";
import { CHECK_AS_COMMAND } from "../../install/hook.ts";
import { checkCommand } from "./as-check.ts";
import { nestedIn } from "./liveness.ts";
import { currentActor } from "../workspace.ts";
import { recordActor } from "../humans/questions.ts";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { project } from "../testkit.ts";

// reason: the hook is driven the way Claude Code runs it: `canon work check-as --hook` with the hook input as JSON on stdin (BR-2340, D-62).
const CLI = join(import.meta.dir, "../../invocation/main.ts");
const SESSION = "s1abcdef-0000";

const EXIT = "canon-test-hook-exit=";

async function hook(stdin: string, cwd: string, env: Record<string, string> = {}) {
  const base: Record<string, string | undefined> = { ...process.env, CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: SESSION, CLAUDE_PID: undefined, CLAUDE_DELEGATE_CHILD: undefined, CANON_SUBAGENT: undefined, ...env };
  delete base["CANON_ACTOR"];
  // reason: the hook judges a worker from the claude processes above it (BR-2468); started through a shell that exits at once, it is
  // adopted by init and its ancestry no longer holds the claude processes above this test runner, so a worker session running the test
  // sees the same results as the main session (#279). The shell after it waits until its parent is gone, then reports the exit code on stderr.
  const p = Bun.spawn(["/bin/sh", "-c", `exec 3<&0; ( while kill -0 $$ 2>/dev/null; do sleep 0.01; done; "$@" <&3 3<&-; echo "${EXIT}$?" >&2 ) & exit 0`, "sh", "bun", CLI, "work", "check-as", "--hook"], { cwd, stdin: new Response(stdin), stdout: "pipe", stderr: "pipe", env: base as Record<string, string> });
  const [out, all] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  const at = all.lastIndexOf(EXIT);
  if (at < 0) throw new Error(`the hook reported no exit code: ${all}`);
  return { out, err: all.slice(0, at), code: Number(all.slice(at + EXIT.length).trim()) };
}

const input = (command: string, cwd: string, agentId?: string) => JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", cwd, tool_input: { command }, ...(agentId ? { agent_id: agentId } : {}) });

const events = (root: string): { actor: string; reason?: string; sub?: string }[] => {
  const path = CoordDb.pathFor(root);
  if (!path.ok || !existsSync(path.value)) return [];
  const db = CoordDb.open(path.value, root);
  if (!db.ok) throw new Error(db.error.message);
  return db.value.db.query<{ actor: string; detail: string }, []>("SELECT actor, detail FROM events WHERE kind = 'hook.skip' ORDER BY id").all().map((e) => ({ actor: e.actor, ...(JSON.parse(e.detail) as Record<string, string>) }));
};

/** Subagent `a1` (agent id) or the main session (undefined). */
const A1 = "a1";
const denied = (out: string) => (out === "" ? undefined : (JSON.parse(out) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string; hookEventName: string } }).hookSpecificOutput);

const root = project();

type Case = [label: string, command: string, agent: string | undefined, reasonHas: string | undefined];

const CASES: Case[] = [
  // the triggering sides
  ["subagent land without --as is refused with the id to use", "canon work land --finish", A1, "--as a1"],
  ["subagent land --as a1 passes", "canon work land --as a1 --finish", A1, undefined],
  ["subagent land --as=a1 passes", "canon work land --as=a1", A1, undefined],
  ["subagent land --as with another id is refused and says what it got", "canon work land --as b2", A1, "Got --as 'b2'"],
  ["main session land --as is refused", "cd /x && canon work land --as abc", undefined, "--as is only for subagents"],
  ["main session land without --as passes", "cd /x && canon work land", undefined, undefined],
  ["a second segment after ; is checked", "cd /x; canon work stop --release --next y", A1, "--as a1"],
  ["the segment after a pipe and ; is checked", "canon work test | tail -5; canon work land", A1, "--as a1"],
  ["a claim command on a later line is checked: subagent take refused", "ls\ncanon work take C-5 --from abc", A1, "canon work take is for the main session only"],
  ["a claim command on a later line: main session take passes", "ls\ncanon work take C-5 --from abc", undefined, undefined],
  ["subagent take with --as is refused too", "canon work take C-5 --from abc --as a1", A1, "canon work take is for the main session only"],
  ["subagent unstall, with or without --as, is refused", "canon work unstall C-5 --reason x", A1, "canon work unstall is for the main session only"],
  ["main session unstall without --as passes", "canon work unstall C-5 --reason x", undefined, undefined],
  ["CANON_ACTOR prefix is refused for a subagent", "CANON_ACTOR=agent:x:y canon work land", A1, "do not set CANON_ACTOR"],
  ["CANON_ACTOR prefix is refused for the main session", "CANON_ACTOR=agent:x:y canon work land", undefined, "do not set CANON_ACTOR"],
  ["an absolute canon path counts", "/usr/local/bin/canon work land", A1, "--as a1"],
  ["a time prefix and a subshell are looked through", "time canon work land", A1, "--as a1"],
  ["a subshell paren is looked through", "(cd x && canon work land)", A1, "--as a1"],
  ["a quoted --as is not the option", 'canon work land "--as a1"', A1, "--as a1"],
  ["--as with no value is refused", "canon work land --as", A1, "Got --as ''"],
  ["a && inside quotes does not split: only the real second segment counts and it is right", 'git commit -m "a && canon work land" && canon work land --as a1', A1, undefined],
  ["start and drop are checked like land", "canon work start --title x", A1, "canon work start --as a1"],
  ["one wrong segment among several refuses the call", "canon work land --as a1 && canon work stop --next x", A1, "--as a1"],
  // the non-triggering sides
  ["commit message mentioning the command passes", 'git commit -m "fix: canon work land refused"', A1, undefined],
  ["echo of the command passes", 'echo "canon work land"', A1, undefined],
  ["grep for the command passes", 'grep "canon work land" notes.md', A1, undefined],
  ["heredoc body mentioning the command passes", "git commit -F- <<EOF\ncanon work land\nEOF", A1, undefined],
  ["comment mentioning the command passes", "# canon work land", A1, undefined],
  ["grep of a decision file passes", "cat canon/decisions/D-62.md | grep 'canon work take'", A1, undefined],
  ["status is not a checked subcommand", "canon work status", A1, undefined],
  ["test is not a checked subcommand", "canon work test", A1, undefined],
  ["a command with no canon in it passes", "ls -la", A1, undefined],
];

describe("the hook refuses canon claim commands with the wrong --as (BR-2340)", () => {
  for (const [label, command, agent, reasonHas] of CASES) {
    test(`BR-2340: ${label}`, async () => {
      const r = await hook(input(command, root, agent), root);
      expect(r.code).toBe(0);
      const d = denied(r.out);
      if (reasonHas === undefined) {
        expect(r.out).toBe("");
      } else {
        expect(d?.permissionDecision).toBe("deny");
        expect(d?.hookEventName).toBe("PreToolUse");
        expect(d?.permissionDecisionReason).toContain(reasonHas);
        // never rewrites, never allows
        expect(r.out).not.toContain("updatedInput");
        expect(r.out).not.toContain('"allow"');
      }
    });
  }

  test("BR-2340 BR-2455: a subagent's canon work unstall is refused with or without its own --as, and the reason says to tell the main session", async () => {
    for (const command of ["canon work unstall C-5 --reason x", "canon work unstall C-5 --reason x --as a1"]) {
      const d = denied((await hook(input(command, root, A1), root)).out);
      expect([d?.permissionDecision, d?.permissionDecisionReason.includes("report the refusals to the main session")]).toEqual(["deny", true]);
    }
  });

  test("BR-2340: a deny names the subagent's real agent id in the way to re-run", async () => {
    const r = await hook(input("canon work land", root, "af46bebbe7bc17e68"), root);
    expect(denied(r.out)?.permissionDecisionReason).toContain("--as af46bebbe7bc17e68");
  });

  test("BR-2340: a call with no canon in it opens no coordination database", async () => {
    const bare = mkdtempSync(join(tmpdir(), "canon-nodb-"));
    expect((await hook(input("ls", bare, A1), bare)).out).toBe("");
    expect(events(bare)).toEqual([]);
  });
});

describe("a call the hook cannot check passes and is recorded (BR-2341)", () => {
  for (const [label, command, sub] of [
    ["sh -c", 'sh -c "canon work land"', "land"],
    ["eval", 'eval "canon work stop"', "stop"],
    ["xargs", "echo C-1 | xargs canon work land", "land"],
    ["a $() assignment", "x=$(canon work land)", "land"],
  ] as const) {
    test(`BR-2341: ${label} passes with a hook.skip naming the subcommand`, async () => {
      const dir = project();
      const r = await hook(input(command, dir, A1), dir);
      expect([r.code, r.out]).toEqual([0, ""]);
      expect(events(dir)).toEqual([{ actor: `agent:s1abcdef:${A1}`, reason: "unparsable", sub }]);
    });
  }

  test("BR-2341: an unreadable call next to a correct one is recorded; next to a wrong one it is refused and not recorded", async () => {
    const dir = project();
    const ok = await hook(input('sh -c "canon work stop" ; canon work land --as a1', dir, A1), dir);
    expect(ok.out).toBe("");
    expect(events(dir).length).toBe(1);
    const bad = await hook(input('sh -c "canon work stop" ; canon work land --as b2', dir, A1), dir);
    expect(denied(bad.out)?.permissionDecision).toBe("deny");
    expect(events(dir).length).toBe(1);
  });

  test("BR-2341 BR-2686 #281: run from inside .git, the hook records the unreadable call in the project as it does from the work tree, with no git error", async () => {
    const dir = project();
    const logs = join(dir, ".git", "canon", "logs");
    mkdirSync(logs, { recursive: true });
    const r = await hook(input('sh -c "canon work land"', logs, A1), logs);
    expect([r.code, r.out, r.err]).toEqual([0, "", ""]);
    expect(events(dir)).toEqual([{ actor: `agent:s1abcdef:${A1}`, reason: "unparsable", sub: "land" }]);
  });

  test("BR-2341: a plain mention is not recorded, and neither is a script the hook cannot see into", async () => {
    const dir = project();
    for (const c of ['echo "canon work land"', 'git commit -m "canon work land"', "bash run.sh"]) expect((await hook(input(c, dir, A1), dir)).out).toBe("");
    expect(events(dir)).toEqual([]);
  });

  test("BR-2341: input that is not JSON passes with a bad-input record", async () => {
    const dir = project();
    const r = await hook("not json", dir);
    expect([r.code, r.out]).toEqual([0, ""]);
    expect(events(dir).map((e) => e.reason)).toEqual(["bad-input"]);
  });

  test("BR-2341: when the event cannot be written the call passes with a systemMessage naming the reason, and nothing is recorded", async () => {
    const bare = mkdtempSync(join(tmpdir(), "canon-nogit-"));
    const r = await hook(input('sh -c "canon work land"', bare, A1), bare);
    expect(r.code).toBe(0);
    const m = JSON.parse(r.out) as { systemMessage: string };
    expect(m.systemMessage).toContain("unparsable");
    expect(m.systemMessage).toContain("--as was not checked");
  });

  test("BR-2341: a hook command that fails prints the systemMessage and exits 0 through its || echo", () => {
    const r = Bun.spawnSync(["/bin/sh", "-c", CHECK_AS_COMMAND], { env: { PATH: "/nonexistent" } });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toContain("systemMessage");
    expect(r.stdout.toString()).toContain("canon is not on PATH");
  });
});

describe("the check-as command itself", () => {
  test("BR-2340: without --hook it is a usage error", async () => {
    const p = Bun.spawn(["bun", CLI, "work", "check-as"], { cwd: root, stdout: "pipe", stderr: "pipe" });
    expect(await p.exited).toBe(2);
  });
});

describe("a worker session started by another session", () => {
  const worker = () => true;
  const reason = (command: string, isWorker: () => boolean | undefined = worker) => {
    const v = checkCommand(command, undefined, isWorker);
    return v.kind === "deny" ? v.reason : v.kind;
  };

  test("BR-2468: a session with a claude process above its own claude process is a worker; the main session is not", () => {
    // pid ppid comm: canon 40 under sh 30 under the worker's claude 20, started through 15 by the main session's claude 10
    const nested = "  10 1 /usr/local/bin/claude\n  15 10 /bin/zsh\n  20 15 /Users/x/.local/bin/claude\n  30 20 /bin/sh\n  40 30 bun\n";
    expect(nestedIn(nested, 40)).toBe(true);
    expect(nestedIn(nested, 15)).toBe(false); // the main session's own Bash: one claude above it
    expect(nestedIn("  10 1 Claude\n  20 10 claude\n  40 20 bun\n", 40)).toBe(false); // an app named Claude is not a session
    expect(nestedIn("  10 1 claude-helper\n  20 10 claude\n  40 20 bun\n", 40)).toBe(false);
  });

  test("BR-2468: a worker's claim command needs one valid --as of its own choosing; take and unstall are refused; others pass", () => {
    expect(reason("canon work start --title x")).toContain("Re-run the same command with --as <your worker name> appended");
    expect(reason("canon work land --finish --as worker-w6")).toBe("allow");
    expect(reason("canon chore start x --as=w1")).toBe("allow");
    expect(reason("canon work land --as w1 --as w2")).toContain("Got --as 'w1', 'w2'");
    expect(reason("canon work land --as a:b")).toContain("Got --as 'a:b'");
    expect(reason("canon work land --as ''")).toContain("Got --as ''");
    expect(reason("canon work take C-5 --from x --as w1")).toContain("canon work take is for the main session only");
    expect(reason("canon work unstall C-5 --reason x")).toContain("canon work unstall is for the main session only");
    expect(reason("canon work test --as w1")).toBe("allow"); // not a claim command: not checked
    expect(reason("CANON_ACTOR=agent:x canon work land")).toContain("do not set CANON_ACTOR");
    // the main session (no claude above its own) keeps BR-2340
    expect(reason("canon work land --as w1", () => false)).toContain("--as is only for subagents");
    expect(reason("canon work land", () => false)).toBe("allow");
  });

  test("BR-2468 BR-2341: the process table is read only for a claim command without an agent id; when it cannot be read the call passes as a process-table skip", () => {
    let asked = 0;
    const count = () => { asked++; return true; };
    checkCommand("ls -la; canon work test", undefined, count);
    checkCommand("canon work land", "a1", count);
    expect(asked).toBe(0);
    const v = checkCommand("canon work land --as w1", undefined, () => undefined);
    expect(v).toEqual({ kind: "skip", reason: "process-table", sub: "land" });
  });

  test("BR-2023 BR-2468: a worker session's own --as name is recorded after its own session id, like a subagent's", () => {
    const env = { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "a69bb94c-570e-4fcb" };
    const named = currentActor(env, "worker-w6");
    expect(named.ok ? named.value : named.error.message).toBe("agent:a69bb94c:worker-w6");
    const bare = currentActor(env);
    expect(bare.ok ? bare.value : bare.error.message).toBe("agent:a69bb94c");
  });

  test("BR-2468: a session whose launcher marked it with CLAUDE_DELEGATE_CHILD=1 is a worker even with no claude above it; another value is not", async () => {
    const marked = { CLAUDE_DELEGATE_CHILD: "1" };
    expect(denied((await hook(input("canon work land --finish", root), root, marked)).out)?.permissionDecisionReason).toContain("--as <your worker name>");
    expect(denied((await hook(input("canon work land --finish --as worker-t2", root), root, marked)).out)).toBeUndefined();
    expect(denied((await hook(input("canon work take C-618 --from x --as worker-t2", root), root, marked)).out)?.permissionDecisionReason).toContain("canon work take is for the main session only");
    expect(denied((await hook(input("canon work land --as w1", root), root, { CLAUDE_DELEGATE_CHILD: "0" })).out)?.permissionDecisionReason).toContain("--as is only for subagents");
  });

  test("BR-2468: the hook run under two claude processes refuses a worker's land without --as and lets it through with one", async () => {
    // reason: ps names a process after the file it was started from, so a link called claude to bun stands in for a session
    const dir = mkdtempSync(join(tmpdir(), "canon-worker-"));
    mkdirSync(join(dir, "bin"));
    const claude = join(dir, "bin", "claude");
    symlinkSync(process.execPath, claude);
    const step = join(dir, "step.ts");
    // each claude runs the next argument list as a child and passes its output through
    writeFileSync(step, "const p = Bun.spawn(process.argv.slice(2), { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' }); process.exit(await p.exited);\n");
    const run = async (command: string) => {
      const env: Record<string, string | undefined> = { ...process.env, CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: SESSION };
      delete env["CANON_ACTOR"];
      const p = Bun.spawn([claude, step, claude, step, "bun", CLI, "work", "check-as", "--hook"], { cwd: root, stdin: new Response(input(command, root)), stdout: "pipe", stderr: "pipe", env: env as Record<string, string> });
      const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
      expect(code).toBe(0);
      return denied(out);
    };
    expect((await run("canon work land --finish"))?.permissionDecisionReason).toContain("--as <your worker name>");
    expect(await run("canon work land --finish --as worker-w6")).toBeUndefined();
  }, 20_000);
});

describe("a worker its launcher named with CANON_SUBAGENT (BR-2495)", () => {
  test("BR-2495 BR-2023: CANON_SUBAGENT acts as --as unless an explicit --as or a Codex child names someone; CANON_ACTOR beside it, a bad name or no session is a usage error", () => {
    const env = { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "a69bb94c-570e-4fcb", CANON_SUBAGENT: "worker-w6" };
    const text = (r: ReturnType<typeof currentActor>) => (r.ok ? r.value : r.error.message);
    expect(text(currentActor(env))).toBe("agent:a69bb94c:worker-w6");
    expect(text(currentActor(env, "worker-w6"))).toBe("agent:a69bb94c:worker-w6");
    // an explicit --as names someone more specific (a native subagent of the worker); the hook checks it, as BR-2023 leaves --as to it
    expect(text(currentActor(env, "agent7"))).toBe("agent:a69bb94c:agent7");
    // a Codex child thread is a native subagent: it wins over the launcher's name
    const codex = { CODEX_SESSION_ID: "root", CODEX_THREAD_ID: "native-child", CANON_SUBAGENT: "worker-w6" };
    expect(text(currentActor(codex))).toBe("agent:codex-root:native-child");
    expect(text(currentActor(codex, "native-child"))).toBe("agent:codex-root:native-child");
    expect(text(currentActor({ ...env, CANON_SUBAGENT: "  worker-w6 " }))).toBe("agent:a69bb94c:worker-w6"); // trimmed
    expect(text(currentActor({ ...env, CANON_ACTOR: "agent:x" }))).toContain("both name the actor");
    expect(text(currentActor({ ...env, CANON_SUBAGENT: "a:b" }))).toContain('CANON_SUBAGENT="a:b"');
    expect(text(currentActor({ CANON_SUBAGENT: "w1" }))).toContain("CANON_SUBAGENT is only for workers");
    expect(text(currentActor({ ...env, CANON_SUBAGENT: "  " }))).toBe("agent:a69bb94c"); // blank is unset
    // the owner's answers it relays are recorded under the same name as its other commands
    const rec = recordActor("a69bb94c-570e-4fcb", env, "claude");
    expect(rec.ok ? rec.value : rec.error.message).toBe("agent:a69bb94c:worker-w6");
  });

  test("BR-2495 BR-2468: the hook lets a named worker's claim commands through without --as or with its own, and refuses another --as, CANON_ACTOR, take and a bad name", async () => {
    const root = project();
    const named = { CANON_SUBAGENT: "worker-w6" };
    const reason = async (command: string, env: Record<string, string> = named) => denied((await hook(input(command, root), root, env)).out)?.permissionDecisionReason;
    expect(await reason("canon work land --finish")).toBeUndefined();
    expect(await reason("canon work land --as worker-w6")).toBeUndefined();
    expect(await reason("canon work land --as w1")).toContain("started with CANON_SUBAGENT=worker-w6");
    expect(await reason("canon work take C-5 --from x")).toContain("canon work take is for the main session only");
    expect(await reason("canon work land", { CANON_SUBAGENT: "a:b" })).toContain('CANON_SUBAGENT="a:b"');
    expect(await reason("CANON_ACTOR=agent:x canon work land")).toContain("do not set CANON_ACTOR");
    // a native subagent of the worker carries its own agent id, as BR-2340 asks of any subagent
    expect(denied((await hook(input("canon work land --as agent7", root, "agent7"), root, named)).out)).toBeUndefined();
    let asked = 0;
    expect(checkCommand("canon work land", undefined, () => { asked++; return true; }, "worker-w6")).toEqual({ kind: "allow" });
    expect(asked).toBe(0); // the process table is not read
  }, 20_000);
});
