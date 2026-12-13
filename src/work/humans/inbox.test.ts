import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { inboxView } from "./inbox.ts";
import { project, sh, ws } from "../testkit.ts";

// reason: each case spawns canon several times; a loaded machine took longer than bun's 5 s default
setDefaultTimeout(60_000);

// reason: driven the way Claude Code runs the hook: the CLI with the hook input as JSON on stdin (BR-2692)
const MAIN = join(import.meta.dir, "..", "..", "invocation", "main.ts");
const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

function repo(): string {
  const root = project();
  roots.push(root);
  return root;
}

/** Runs canon with no host identity of the developer's session leaking in; `env` adds or removes (undefined) variables. */
function canon(cwd: string, args: string[], stdin = "", env: Record<string, string | undefined> = {}) {
  const base: Record<string, string | undefined> = { ...process.env, CLAUDECODE: undefined, CLAUDE_CODE_SESSION_ID: undefined, CLAUDE_DELEGATE_CHILD: undefined, CANON_SUBAGENT: undefined, CODEX_SESSION_ID: undefined, CODEX_THREAD_ID: undefined, CANON_ACTOR: "human:t", ...env };
  for (const k of Object.keys(base)) if (base[k] === undefined) delete base[k];
  const p = Bun.spawnSync([process.execPath, MAIN, ...args], { cwd, stdin: new Response(stdin), stdout: "pipe", stderr: "pipe", env: base as Record<string, string> });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}

/**
 * Claude Code's UserPromptSubmit hook input.
 * Verified against https://code.claude.com/docs/en/hooks, "UserPromptSubmit input" (session_id, transcript_path, cwd,
 * permission_mode, hook_event_name, prompt; agent_id inside a subagent), and src/work/claims/as-hook.ts:24-30, which reads
 * cwd and agent_id from the same hook input.
 */
const prompt = (cwd: string, text: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ session_id: "3b9f74d5-5bc9-4f0c-9d2e-0a1b2c3d4e5f", transcript_path: "/Users/x/.claude/projects/p/3b9f74d5.jsonl", cwd, permission_mode: "default", hook_event_name: "UserPromptSubmit", prompt: text, ...extra });

const record = (root: string, input: string, env: Record<string, string | undefined> = {}) => canon(root, ["owner", "record", "--hook"], input, env);
const list = (root: string, ...flags: string[]) => canon(root, ["owner", "list", ...flags]);

test("BR-2692: a message the owner sends in the main session is recorded with its number, session and exact text; stdout stays empty; the same words twice are two messages", () => {
  const root = repo();
  const first = record(root, prompt(root, "你还没设计火器"));
  expect([first.code, first.out, first.err]).toEqual([0, "", ""]);
  const shown = list(root);
  expect(shown.code).toBe(0);
  expect(shown.out).toMatch(/^#1 {2}\S+ {2}agent:3b9f74d5 {2}你还没设计火器\n/);
  expect(record(root, prompt(root, "你还没设计火器")).code).toBe(0);
  const multi = "设计长按攻击\n或者多段攻击";
  expect(record(root, JSON.stringify({ ...JSON.parse(prompt(root, multi)), session_id: "77aa11bb-0000" })).code).toBe(0);
  const all = list(root, "--full").out;
  expect(all).toMatch(/^#2 {2}\S+ {2}agent:3b9f74d5 {2}你还没设计火器$/m);
  expect(all).toMatch(/^#3 {2}\S+ {2}agent:77aa11bb {2}设计长按攻击 或者多段攻击$/m);
  // the full text is kept as sent, newline included
  expect(all).toContain("    设计长按攻击\n    或者多段攻击\n");
  expect(all).toContain("3 unresolved; point each at tracked work: canon owner resolve <n…> --to C-n|#n|D-n|BR-n|none:\"<reason>\"");
});

test("BR-2692: the text stays in the local coordination database: nothing in the repository changes and no event carries it", () => {
  const root = repo();
  expect(record(root, prompt(root, "秘密的需求 7f3a")).code).toBe(0);
  expect(sh(root, "status", "--porcelain")).toBe("");
  const w = ws(root);
  try {
    const n = w.db.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM events WHERE detail LIKE '%7f3a%'").get()!.n;
    expect(n).toBe(0);
  } finally { w.db.close(); }
  expect(list(root).out).toContain("秘密的需求 7f3a");
});

test("BR-2692: a delegated worker, a launcher-named worker, a subagent, a blank prompt and a background task's completion notice are not recorded, and nothing is printed", () => {
  const root = repo();
  const cases: [string, Record<string, string | undefined>][] = [
    [prompt(root, "worker prompt"), { CLAUDE_DELEGATE_CHILD: "1" }],
    [prompt(root, "named worker prompt"), { CANON_SUBAGENT: "w1" }],
    [prompt(root, "subagent prompt", { agent_id: "a5c068b0823e1706c", agent_type: "general-purpose" }), {}],
    [prompt(root, "   \n "), {}],
    [prompt(root, "<task-notification>\n<task-id>bx03uofvd</task-id>\n<tool-use-id>toolu_0187</tool-use-id>\n<output-file>/tmp/x.output</output-file>\n<status>completed</status>\n<summary>Background command \"run tests\" completed (exit code 0)</summary>\n</task-notification>"), {}],
    [prompt(root, "\n  <task-notification>\n<task-id>bx03uofvd</task-id>\n<tool-use-id>toolu_0187</tool-use-id>\n<output-file>/tmp/x.output</output-file>\n<status>completed</status>\n<summary>Background command \"run tests\" completed (exit code 0)</summary>\n</task-notification>"), {}],
  ];
  for (const [input, env] of cases) expect(record(root, input, env)).toEqual({ code: 0, out: "", err: "" });
  expect(list(root).out).toBe("(no unresolved owner messages)\n");
  // the negative control: the same input without the worker marker is recorded
  expect(record(root, prompt(root, "worker prompt"), { CLAUDE_DELEGATE_CHILD: "0" }).code).toBe(0);
  expect(list(root).out).toContain("#1  ");
  // the owner quoting the tag inside their own words is still the owner talking
  expect(record(root, prompt(root, "why was <task-notification> recorded?"), {}).code).toBe(0);
  expect(list(root).out).toContain("#2  ");
});

test("BR-2692: input it cannot record never blocks the message: one systemMessage JSON line on stdout saying why, exit 0, nothing recorded", () => {
  const root = repo();
  const outside = mkdtempSync(join(tmpdir(), "canon-outside-"));
  roots.push(outside);
  const bad = [
    "not json",
    "[1]",
    JSON.stringify({ ...JSON.parse(prompt(root, "x")), session_id: undefined }),
    JSON.stringify({ ...JSON.parse(prompt(root, "x")), hook_event_name: "Stop" }),
    prompt(root, 42),
    prompt(outside, "outside any repository"),
  ];
  for (const input of bad) {
    const r = record(root, input);
    expect(r.code).toBe(0);
    // one JSON line on stdout: Claude Code shows its systemMessage to the owner and does not add it to the model's context (BR-2692)
    expect(r.out.endsWith("\n") && r.out.trimEnd().split("\n").length === 1).toBe(true);
    expect(JSON.parse(r.out).systemMessage).toMatch(/^canon owner record: .+; this message was not recorded$/);
  }
  expect(list(root).out).toBe("(no unresolved owner messages)\n");
});

test("BR-2692: canon owner record without --hook is a usage error", () => {
  const root = repo();
  expect(canon(root, ["owner", "record"], prompt(root, "y")).code).toBe(2);
  expect(list(root).out).toBe("(no unresolved owner messages)\n");
});

test("BR-2694: unresolved messages oldest first, the text cut to 120 characters with …, --full prints it whole; empty says so", () => {
  const root = repo();
  expect(list(root)).toEqual({ code: 0, out: "(no unresolved owner messages)\n", err: "" });
  const long = "长".repeat(130) + "尾";
  expect(record(root, prompt(root, long)).code).toBe(0);
  expect(record(root, prompt(root, "第一行\n\n第二行   第三段")).code).toBe(0);
  const out = list(root).out.trimEnd().split("\n");
  expect(out).toHaveLength(3);
  expect(out[0]).toMatch(new RegExp(`^#1 {2}\\S+ {2}agent:3b9f74d5 {2}${"长".repeat(120)}…$`));
  expect(out[1]).toMatch(/^#2 {2}\S+ {2}agent:3b9f74d5 {2}第一行 第二行 第三段$/);
  expect(out[2]).toBe("2 unresolved; point each at tracked work: canon owner resolve <n…> --to C-n|#n|D-n|BR-n|none:\"<reason>\"");
  const full = list(root, "--full").out;
  expect(full).toContain(`\n    ${long}\n`);
  expect(full).toContain("\n    第一行\n    \n    第二行   第三段\n");
});

const rule = (id: string) => `---\nid: ${id}\ntitle: Rule ${id}\nstatus: active\nuntested: demo\n---\n\n## 规则\n\nSENTINEL-${id}.\n\n## 例子\n\n- x → y\n`;
const decision = (id: string) => `---\nid: ${id}\ntitle: Decision ${id}\nstatus: accepted\n---\n\n## 背景\n\nx.\n\n## 方案\n\n1. A：采用。\n2. B：否决。\n\n## 决定\n\nA.\n\n## 后果\n\nnone.\n`;
const changeDoc = (id: string) => `---\nid: ${id}\ntitle: Change ${id}\nstatus: open\n---\n\n## 为什么\n\nx.\n\n## 要改什么\n\ny.\n`;

/** Writes `files` and commits them on the branch checked out at `root`. */
function commitFiles(root: string, files: Record<string, string>, message: string) {
  for (const [p, text] of Object.entries(files)) {
    const full = join(root, p);
    Bun.spawnSync(["mkdir", "-p", join(full, "..")]);
    Bun.write(full, text);
  }
  // reason: Bun.write is async; the files are written before git reads them only once the writes settle
  Bun.sleepSync(50);
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", message);
}

/**
 * A repo with C-12, D-1 and BR-10 on main; C-40 only on its own branch change/C-40; D-9 only on another change's branch
 * change/C-41; and `n` owner messages recorded.
 */
function inbox(n: number): string {
  const root = repo();
  commitFiles(root, {
    "canon/rules/game/README.md": "---\ncode: [src/game]\n---\n# game\n\n## 术语\n\n- **x**：y\n\n## 业务\n\n- **x**：y\n",
    "canon/rules/game/BR-10.md": rule("BR-10"),
    "canon/decisions/D-1.md": decision("D-1"),
    "canon/changes/C-12.md": changeDoc("C-12"),
  }, "docs on main");
  sh(root, "switch", "-qc", "change/C-40");
  commitFiles(root, { "canon/changes/C-40.md": changeDoc("C-40") }, "C-40 on its branch");
  sh(root, "switch", "-q", "main");
  sh(root, "switch", "-qc", "change/C-41");
  commitFiles(root, { "canon/changes/C-41.md": changeDoc("C-41"), "canon/decisions/D-9.md": decision("D-9") }, "C-41 with D-9");
  sh(root, "switch", "-q", "main");
  for (let i = 1; i <= n; i++) expect(record(root, prompt(root, `消息 ${i}`)).code).toBe(0);
  return root;
}

/** A PATH with git and a fake gh: `issue view <n>` succeeds for the numbers in `issues`, says it cannot resolve others, or fails with `fail`. */
function fakeGh(issues: number[], fail?: string): string {
  const bin = mkdtempSync(join(tmpdir(), "canon-fake-gh-"));
  roots.push(bin);
  Bun.spawnSync(["ln", "-s", Bun.which("git")!, join(bin, "git")]);
  // Verified against src/work/issues/issues.test.ts:17-34 (the fake gh canon issues is tested with) and gh 2.x `gh issue view`,
  // which exits 1 with "GraphQL: Could not resolve to an issue or pull request with the number of <n>. (repository.issue)"
  const script = [
    "#!/bin/sh",
    `echo "$*" >> ${bin}/calls.log`,
    fail ? `echo "${fail}" >&2; exit 1` : "",
    'if [ "$1 $2" = "issue view" ]; then',
    `  case " ${issues.join(" ")} " in *" $3 "*) echo "{\\"number\\":$3}"; exit 0;; esac`,
    '  echo "GraphQL: Could not resolve to an issue or pull request with the number of $3. (repository.issue)" >&2; exit 1',
    "fi",
    "exit 9",
  ].join("\n");
  Bun.write(join(bin, "gh"), `${script}\n`);
  Bun.sleepSync(50);
  Bun.spawnSync(["chmod", "755", join(bin, "gh")]);
  return bin;
}

const resolve = (root: string, args: string[], env: Record<string, string | undefined> = {}) => canon(root, ["owner", "resolve", ...args], "", env);
const resolveEvents = (root: string) => {
  const w = ws(root);
  try { return w.db.db.query<{ detail: string }, []>("SELECT detail FROM events WHERE kind = 'owner.resolve' ORDER BY id").all().map((r) => JSON.parse(r.detail)); } finally { w.db.close(); }
};

test("BR-2693: a message pointed at a change on main, a change only on its branch, a decision on another change's branch or a rule on main is resolved; several at once; --all shows the targets", () => {
  const root = inbox(5);
  const r = resolve(root, ["1", "--to", "C-12"]);
  expect([r.code, r.out]).toEqual([0, "#1 → C-12\n"]);
  expect(resolve(root, ["#2", "--to", "c-40"]).out).toBe("#2 → C-40\n");
  expect(resolve(root, ["3", "--to", "D-9"]).out).toBe("#3 → D-9\n");
  expect(resolve(root, ["4", "5", "4", "--to", "BR-10"]).out).toBe("#4 → BR-10\n#5 → BR-10\n");
  expect(list(root).out).toBe("(no unresolved owner messages)\n");
  expect(resolveEvents(root)).toEqual([{ messages: [1], target: "C-12" }, { messages: [2], target: "C-40" }, { messages: [3], target: "D-9" }, { messages: [4, 5], target: "BR-10" }]);
  const all = list(root, "--all").out.trimEnd().split("\n");
  expect(all[0]).toMatch(/^#1 {2}.* {2}消息 1 → C-12$/);
  expect(all[4]).toMatch(/^#5 {2}.* {2}消息 5 → BR-10$/);
  expect(all.at(-1)).toBe("(no unresolved owner messages)");
});

test("BR-2693 BR-2694: none: with a reason resolves several messages; list --all shows the reason and counts only the unresolved", () => {
  const root = inbox(3);
  const r = resolve(root, ["2", "3", "--to", "none: 闲聊"]);
  expect([r.code, r.out]).toEqual([0, "#2 → none: 闲聊\n#3 → none: 闲聊\n"]);
  const shown = list(root).out.trimEnd().split("\n");
  expect(shown).toHaveLength(2);
  expect(shown[0]).toMatch(/^#1 /);
  const all = list(root, "--all").out.trimEnd().split("\n");
  expect(all[1]).toMatch(/ {2}消息 2 → none: 闲聊$/);
  expect(all.at(-1)).toMatch(/^1 unresolved; /);
});

test("BR-2693 BR-2022: a target found nowhere is refused with 3 naming it; usage errors are 2; an unknown message is 3; nothing changes", () => {
  const root = inbox(2);
  const missing = resolve(root, ["1", "--to", "C-99"]);
  expect(missing.code).toBe(3);
  expect(missing.err).toContain("C-99");
  expect(resolve(root, ["1", "--to", "BR-12"]).code).toBe(3);
  // a decision id that names a change, or a rule id that is a decision, is not found either
  expect(resolve(root, ["1", "--to", "D-12"]).code).toBe(3);
  for (const args of [["1", "--to", "none:"], ["1", "--to", "none:   "], ["1", "--to", "X-1"], ["1", "--to", "12"], ["0", "--to", "C-12"], ["abc", "--to", "C-12"], ["1"], ["--to", "C-12"]]) {
    expect([args.join(" "), resolve(root, args).code]).toEqual([args.join(" "), 2]);
  }
  const unknown = resolve(root, ["99", "--to", "C-12"]);
  expect(unknown.code).toBe(3);
  expect(unknown.err).toContain("#99");
  expect(list(root).out).toContain("2 unresolved");
  expect(resolveEvents(root)).toEqual([]);
});

test("BR-2693 BR-2022: a message already resolved is refused with 5 naming its target, keeps it, and stops the others in the same call", () => {
  const root = inbox(3);
  expect(resolve(root, ["3", "--to", "C-12"]).code).toBe(0);
  const again = resolve(root, ["3", "--to", "C-40"]);
  expect(again.code).toBe(5);
  expect(again.err).toContain("#3");
  expect(again.err).toContain("C-12");
  const mixed = resolve(root, ["2", "3", "--to", "C-12"]);
  expect(mixed.code).toBe(5);
  expect(list(root, "--all").out).toMatch(/消息 3 → C-12\n/);
  expect(list(root).out).toContain("2 unresolved");
});

test("BR-2693: an issue gh finds is a target; one gh cannot resolve is 3 with gh's answer; no gh or a failing gh is 4; nothing changes on a refusal", () => {
  const root = inbox(3);
  const ok = resolve(root, ["1", "--to", "#313"], { PATH: fakeGh([313]) });
  expect([ok.code, ok.out]).toEqual([0, "#1 → #313\n"]);
  const gone = resolve(root, ["2", "--to", "#999"], { PATH: fakeGh([313]) });
  expect(gone.code).toBe(3);
  expect(gone.err).toContain("#999");
  expect(gone.err).toContain("Could not resolve to an issue");
  const bare = mkdtempSync(join(tmpdir(), "canon-no-gh-"));
  roots.push(bare);
  Bun.spawnSync(["ln", "-s", Bun.which("git")!, join(bare, "git")]);
  const none = resolve(root, ["2", "--to", "#313"], { PATH: bare });
  expect(none.code).toBe(4);
  expect(none.err).toContain("not installed or not on PATH");
  const auth = resolve(root, ["2", "--to", "#313"], { PATH: fakeGh([313], "To get started with GitHub CLI, please run:  gh auth login") });
  expect(auth.code).toBe(4);
  expect(auth.err).toContain("gh auth login");
  expect(list(root).out).toContain("2 unresolved");
  expect(resolveEvents(root)).toEqual([{ messages: [1], target: "#313" }]);
});

test("BR-2693 BR-2022: a worker cannot resolve owner messages: exit 1 after the usage checks, nothing changes; the main session can", () => {
  const root = inbox(1);
  const worker = { CANON_ACTOR: "agent:s1:w1" };
  // a usage error is still a usage error for a worker
  expect(resolve(root, ["1", "--to", "none:"], worker).code).toBe(2);
  const r = resolve(root, ["1", "--to", "C-12"], worker);
  expect(r.code).toBe(1);
  expect(r.err).toContain("worker");
  // refused before the message and target checks: an unknown message or target is still 1 for a worker
  expect(resolve(root, ["99", "--to", "C-99"], worker).code).toBe(1);
  expect(list(root).out).toContain("1 unresolved");
  expect(resolveEvents(root)).toEqual([]);
  expect(resolve(root, ["1", "--to", "C-12"], { CANON_ACTOR: "agent:s1" }).out).toBe("#1 → C-12\n");
});

test("BR-2527: the inbox count and the listed messages come from one snapshot, even when another session records a message in between (#371)", () => {
  const root = repo();
  const w = ws(root);
  const add = (db: Database, text: string) => db.query("INSERT INTO owner_messages(at, session, text) VALUES (?, 's', ?)").run(new Date().toISOString(), text);
  add(w.db.db, "first");
  const other = new Database(w.db.db.filename);
  other.exec("PRAGMA busy_timeout = 5000;");
  // the other session's hook writes between the count query and the list query
  const query = w.db.db.query.bind(w.db.db);
  let n = 0;
  (w.db.db as unknown as { query: typeof query }).query = ((sql: string) => { if (n++ === 1) add(other, "second"); return query(sql); }) as typeof query;
  const view = inboxView(w.db);
  (w.db.db as unknown as { query: typeof query }).query = query;
  other.close();
  expect(view.oldest.length).toBe(view.count);
  expect(inboxView(w.db).count).toBe(2);
  w.db.close();
});
