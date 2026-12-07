import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Cloner, cloneFile } from "./clonefile.ts";
import { addDeclaredWorktree, git, gitEnv } from "./git.ts";
import { err } from "./result.ts";
import { dropTemplate, templateDir, type TemplateSpec } from "./worktree-template.ts";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const onMac = process.platform === "darwin";

function must<T>(r: { ok: true; value: T } | { ok: false; error: { message: string } }): T {
  if (!r.ok) throw new Error(r.error.message);
  return r.value;
}

/**
 * A primary checkout on main with two commits (the second adds `new.txt`), a big directory, ignored files the template
 * should carry (`node_modules/`) and one the project leaves out (`.claude/settings.local.json`), and an untracked file the
 * template must not carry. `manyFiles` turns on what `feature.manyFiles` brings: index v4, index.skipHash, untracked cache.
 */
function project(manyFiles = false): { base: string; primary: string; spec: TemplateSpec; template: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "canon-template-"))); dirs.push(base);
  const primary = join(base, "repo");
  mkdirSync(join(primary, "src"), { recursive: true });
  must(git(primary, "init", "-q", "-b", "main"));
  if (manyFiles) must(git(primary, "config", "feature.manyFiles", "true"));
  writeFileSync(join(primary, ".gitignore"), "node_modules/\n.claude/*.local.json\n.env\nsecrets/\n");
  writeFileSync(join(primary, "a.txt"), "a\n");
  writeFileSync(join(primary, "src", "b.txt"), "b\n");
  mkdirSync(join(primary, "big"));
  for (let i = 0; i < 20; i++) writeFileSync(join(primary, "big", `f${i}.txt`), `big ${i}\n`);
  mkdirSync(join(primary, ".claude"));
  writeFileSync(join(primary, ".claude", "settings.json"), "{}\n");
  must(git(primary, "add", "-A"));
  must(git(primary, "commit", "-qm", "one"));
  writeFileSync(join(primary, "new.txt"), "new\n");
  writeFileSync(join(primary, "src", "b.txt"), "b changed\n");
  must(git(primary, "add", "-A"));
  must(git(primary, "commit", "-qm", "two"));
  mkdirSync(join(primary, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(primary, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
  writeFileSync(join(primary, ".claude", "settings.local.json"), "{\"secret\": true}\n");
  writeFileSync(join(primary, ".env"), "TOKEN=secret\n");
  mkdirSync(join(primary, "secrets", "node_modules"), { recursive: true });
  writeFileSync(join(primary, "secrets", "node_modules", "key.pem"), "secret\n");
  writeFileSync(join(primary, "scratch.txt"), "not committed\n");
  const common = must(git(primary, "rev-parse", "--path-format=absolute", "--git-common-dir"));
  return { base, primary, spec: { main: "main", exclude: [".claude/*.local.json"], worktrees: `${primary}.worktrees`, regenerable: ["node_modules", "dist"] }, template: templateDir(common) };
}

/** The total of trace2's refresh/sum_scan in `trace`: how many index entries git hashed again because their stat differed. */
function rescans(trace: string): number {
  return [...readFileSync(trace, "utf8").matchAll(/sum_scan:(\d+)/g)].reduce((n, m) => n + Number(m[1]), 0);
}

test.skipIf(!onMac)("BR-2705: a new worktree is a clone of the template: clean, at its target, with the ignored files and without the excluded and untracked ones", () => {
  for (const manyFiles of [false, true]) {
    const { base, primary, spec, template } = project(manyFiles);
    const said: string[] = [];
    const dir = join(base, `wt-${manyFiles}`);
    const trace = join(base, `trace-${manyFiles}.log`);
    // reason: the checkout environment reaches every git command of the add, in the template and the clone (BR-2702)
    const r = addDeclaredWorktree(primary, { env: { GIT_TRACE2_PERF: trace } }, dir, ["-q", "--detach", dir, "main~1"], { template: spec, say: (l) => said.push(l) });
    expect(r.ok).toBe(true);
    expect(said).toEqual([]);
    // the template exists, registered as its own worktree at main
    expect(must(git(template, "rev-parse", "HEAD"))).toBe(must(git(primary, "rev-parse", "main")));
    expect(must(git(primary, "worktree", "list", "--porcelain"))).toContain(`worktree ${template}\n`);
    // the clone is main~1, clean by git's default check, and no git command hashed a file again
    expect(must(git(dir, "rev-parse", "HEAD"))).toBe(must(git(primary, "rev-parse", "main~1")));
    expect(git(dir, "status", "--porcelain")).toEqual({ ok: true, value: "" });
    expect(readFileSync(trace, "utf8")).toContain("sum_scan:");
    expect(rescans(trace)).toBe(0);
    expect(readFileSync(join(dir, "src", "b.txt"), "utf8")).toBe("b\n");
    expect(existsSync(join(dir, "new.txt"))).toBe(false);
    expect(readFileSync(join(dir, "node_modules", "pkg", "index.js"), "utf8")).toBe("module.exports = 1;\n");
    expect(existsSync(join(dir, ".claude", "settings.json"))).toBe(true);
    expect(existsSync(join(dir, ".claude", "settings.local.json"))).toBe(false);
    expect(existsSync(join(dir, "scratch.txt"))).toBe(false);
    if (manyFiles) expect(readFileSync(must(git(dir, "rev-parse", "--path-format=absolute", "--git-path", "index"))).readUInt32BE(4)).toBe(4);
    // git's default check holds afterwards: a same-size edit that keeps the exact mtime is seen
    const a = join(dir, "a.txt");
    const { mtime } = statSync(a);
    writeFileSync(`${a}.tmp`, "A\n");
    renameSync(`${a}.tmp`, a);
    utimesSync(a, mtime, mtime);
    expect(must(git(dir, "status", "--porcelain"))).toBe("M a.txt");
  }
});

test.skipIf(!onMac)("BR-2705: a template behind main is fast-forwarded before it is cloned, and a template someone changed is reset first", () => {
  const { base, primary, spec, template } = project();
  const first = join(base, "first");
  must(addDeclaredWorktree(primary, undefined, first, ["-q", "--detach", first, "main"], { template: spec }));
  const before = must(git(template, "rev-parse", "HEAD"));
  writeFileSync(join(primary, "third.txt"), "third\n");
  must(git(primary, "add", "third.txt"));
  must(git(primary, "commit", "-qm", "three"));
  writeFileSync(join(template, "a.txt"), "edited in the template\n");
  writeFileSync(join(template, "stray.txt"), "untracked in the template\n");
  const said: string[] = [];
  const second = join(base, "second");
  must(addDeclaredWorktree(primary, undefined, second, ["-q", "--no-track", "-b", "topic", second, "main"], { template: spec, say: (l) => said.push(l) }));
  expect(said).toEqual([]);
  const tip = must(git(primary, "rev-parse", "main"));
  expect(tip).not.toBe(before);
  expect(must(git(template, "rev-parse", "HEAD"))).toBe(tip);
  expect(must(git(second, "symbolic-ref", "--short", "HEAD"))).toBe("topic");
  expect(readFileSync(join(second, "third.txt"), "utf8")).toBe("third\n");
  expect(readFileSync(join(second, "a.txt"), "utf8")).toBe("a\n");
  expect(existsSync(join(second, "stray.txt"))).toBe(false);
  expect(git(second, "status", "--porcelain")).toEqual({ ok: true, value: "" });
  expect(git(template, "status", "--porcelain")).toEqual({ ok: true, value: "" });
});

test.skipIf(!onMac)("BR-2705: when clonefile fails (another file system), the worktree is checked out in full and one line says why", () => {
  const exdev: Cloner = (from) => err("io", `clonefile ${from}: EXDEV: the source and the target are on different volumes`);
  // no template yet: making it fails, nothing is added, the full checkout follows
  const one = project();
  const said: string[] = [];
  const dir = join(one.base, "wt");
  must(addDeclaredWorktree(one.primary, undefined, dir, ["-q", "--no-track", "-b", "topic", dir, "main~1"], { template: one.spec, say: (l) => said.push(l), clone: exdev }));
  expect(said.length).toBe(1);
  expect(said[0]).toStartWith(`worktree ${dir}: checked out in full, not cloned from the worktree template: `);
  expect(said[0]).toContain("EXDEV");
  expect(existsSync(one.template)).toBe(false);
  expect(must(git(dir, "symbolic-ref", "--short", "HEAD"))).toBe("topic");
  expect(readFileSync(join(dir, "src", "b.txt"), "utf8")).toBe("b\n");
  expect(existsSync(join(dir, "node_modules"))).toBe(false);
  expect(git(dir, "status", "--porcelain")).toEqual({ ok: true, value: "" });

  // a template exists, cloning into the new worktree fails: the registered worktree is emptied and checked out in full
  const two = project();
  const warm = join(two.base, "warm");
  must(addDeclaredWorktree(two.primary, undefined, warm, ["-q", "--detach", warm, "main"], { template: two.spec }));
  let calls = 0;
  const half: Cloner = (from, to) => (++calls > 2 ? exdev(from, to) : cloneFile(from, to));
  const said2: string[] = [];
  const dir2 = join(two.base, "wt");
  must(addDeclaredWorktree(two.primary, { env: {}, sparse: { exclude: ["big"] } }, dir2, ["-q", "--no-track", "-b", "topic", dir2, "main~1"], { template: two.spec, say: (l) => said2.push(l), clone: half }));
  expect(said2.length).toBe(1);
  expect(said2[0]).toContain("EXDEV");
  expect(must(git(dir2, "symbolic-ref", "--short", "HEAD"))).toBe("topic");
  expect(existsSync(join(dir2, "big"))).toBe(false);
  expect(existsSync(join(dir2, "node_modules"))).toBe(false);
  expect(readFileSync(join(dir2, "src", "b.txt"), "utf8")).toBe("b\n");
  expect(git(dir2, "status", "--porcelain")).toEqual({ ok: true, value: "" });
});

test.skipIf(!onMac)("BR-2705: top-level directories the sparse exclude leaves out are never cloned, and BR-2702's sparse and env still hold", () => {
  const { base, primary, spec } = project();
  const cloned: string[] = [];
  const spy: Cloner = (from, to) => {
    cloned.push(from);
    return cloneFile(from, to);
  };
  const dir = join(base, "wt");
  must(addDeclaredWorktree(primary, { env: { CANON_TEMPLATE_TEST: "1" }, sparse: { exclude: ["big"] } }, dir, ["-q", "--detach", dir, "main"], { template: spec, clone: spy }));
  expect(cloned.some((p) => p.endsWith("/repo/big"))).toBe(true); // the template took it from the primary
  expect(cloned.some((p) => p.includes("worktree-template/big"))).toBe(false);
  expect(existsSync(join(dir, "big"))).toBe(false);
  expect(existsSync(join(dir, "node_modules", "pkg", "index.js"))).toBe(true);
  expect(must(git(dir, "sparse-checkout", "list"))).toBe("/*\n!/big/");
  expect(git(dir, "status", "--porcelain")).toEqual({ ok: true, value: "" });
  const gitdir = must(git(dir, "rev-parse", "--path-format=absolute", "--git-dir"));
  expect(JSON.parse(readFileSync(join(gitdir, "canon-checkout-env.json"), "utf8"))).toEqual({ CANON_TEMPLATE_TEST: "1" });
});

test.skipIf(!onMac)("BR-2705: an ignored file created in the primary after the template's scans but before its directory is cloned stays out of the template and the worktree (#378)", () => {
  const { base, primary, spec, template } = project();
  const late = join(primary, "big", ".env");
  // reason: the file appears between the scan of ignored paths and the clone of its directory, as a tool writing a secret then would
  const racing: Cloner = (from, to) => {
    if (from.endsWith("/repo/big")) writeFileSync(late, "TOKEN=late\n");
    return cloneFile(from, to);
  };
  const dir = join(base, "wt");
  must(addDeclaredWorktree(primary, undefined, dir, ["-q", "--detach", dir, "main"], { template: spec, clone: racing }));
  expect(existsSync(late)).toBe(true);
  expect(existsSync(join(template, "big", ".env"))).toBe(false);
  expect(existsSync(join(dir, "big", ".env"))).toBe(false);
  expect(readFileSync(join(dir, "node_modules", "pkg", "index.js"), "utf8")).toBe("module.exports = 1;\n"); // regenerable ones stay
});

test.skipIf(!onMac)("BR-2705: the post-checkout hook runs once for a cloned worktree, not when hooks are off; a failing hook removes the worktree", () => {
  const { base, primary, spec } = project();
  const hook = join(primary, ".git", "hooks", "post-checkout");
  mkdirSync(join(primary, ".git", "hooks"), { recursive: true });
  writeFileSync(hook, `#!/bin/sh\necho "$1 $3" >> "${base}/hook.log"\n`);
  chmodSync(hook, 0o755);
  const a = join(base, "a");
  must(addDeclaredWorktree(primary, undefined, a, ["-q", "--detach", a, "main"], { template: spec }));
  const b = join(base, "b");
  must(addDeclaredWorktree(primary, undefined, b, ["-q", "--detach", b, "main"], { template: spec, hooks: false }));
  expect(readFileSync(join(base, "hook.log"), "utf8")).toBe(`${"0".repeat(40)} 1\n`);
  writeFileSync(hook, "#!/bin/sh\necho refused >&2\nexit 3\n");
  const c = join(base, "c");
  const r = addDeclaredWorktree(primary, undefined, c, ["-q", "--detach", c, "main"], { template: spec });
  expect(r.ok).toBe(false);
  expect(existsSync(c)).toBe(false);
});

test.skipIf(!onMac)("BR-2705: an ignored .env in the primary checkout never reaches a new worktree, an ignored node_modules (regenerable) does; a changed `regenerable` makes the template again", () => {
  const { base, primary, spec, template } = project();
  const dir = join(base, "wt");
  must(addDeclaredWorktree(primary, undefined, dir, ["-q", "--detach", dir, "main"], { template: spec }));
  expect(readFileSync(join(dir, "node_modules", "pkg", "index.js"), "utf8")).toBe("module.exports = 1;\n");
  expect(existsSync(join(dir, ".env"))).toBe(false);
  expect(existsSync(join(template, ".env"))).toBe(false);
  // an ignored directory that is not regenerable stays out whole, even with a regenerable name inside it
  expect(existsSync(join(dir, "secrets"))).toBe(false);
  expect(git(dir, "status", "--porcelain")).toEqual({ ok: true, value: "" });
  // the project stops counting node_modules as regenerable: the next worktree comes from a template made again without it
  const next = join(base, "next");
  must(addDeclaredWorktree(primary, undefined, next, ["-q", "--detach", next, "main"], { template: { ...spec, regenerable: ["dist"] } }));
  expect(existsSync(join(next, "node_modules"))).toBe(false);
  expect(existsSync(join(template, "node_modules"))).toBe(false);
  expect(existsSync(join(next, ".env"))).toBe(false);
  expect(git(next, "status", "--porcelain")).toEqual({ ok: true, value: "" });
});

test.skipIf(!onMac)("BR-2705: dropTemplate removes the template and its registration (canon uninstall)", () => {
  const { base, primary, spec, template } = project();
  const dir = join(base, "wt");
  must(addDeclaredWorktree(primary, undefined, dir, ["-q", "--detach", dir, "main"], { template: spec }));
  expect(dropTemplate(primary)).toEqual({ ok: true, value: true });
  expect(existsSync(template)).toBe(false);
  expect(must(git(primary, "worktree", "list", "--porcelain"))).not.toContain(template);
  expect(dropTemplate(primary)).toEqual({ ok: true, value: false });
});

test("BR-2705: without a template, or off macOS, addDeclaredWorktree checks out in full as before", () => {
  const { base, primary, spec } = project();
  const dir = join(base, "plain");
  must(addDeclaredWorktree(primary, undefined, dir, ["-q", "--detach", dir, "main"]));
  expect(existsSync(join(dir, "node_modules"))).toBe(false);
  expect(must(gitEnv(dir, {}, "status", "--porcelain"))).toBe("");
  if (onMac) return;
  const said: string[] = [];
  const other = join(base, "other");
  must(addDeclaredWorktree(primary, undefined, other, ["-q", "--detach", other, "main"], { template: spec, say: (l) => said.push(l) }));
  expect(said).toEqual([`worktree ${other}: checked out in full, not cloned from the worktree template: clonefile(2) needs macOS, this is ${process.platform}`]);
});
