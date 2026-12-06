import { resolve } from "node:path";
import { err, ok } from "../../kernel/result.ts";
import { configKey, HOUR, optionalString, positiveNumber, positiveValue, REL_DIR, relPath, stringValue, TUNABLE, optional } from "../../invocation/key.ts";
import type { Result } from "../../kernel/result.ts";
import type { WorktreeCheckout } from "../../kernel/git.ts";
import type { TemplateSpec } from "../../kernel/worktree-template.ts";

/** Build output, dependency and cache directories of common toolchains: rebuilt by `setup` or a build, never hand-made. */
export const DEFAULT_REGENERABLE: readonly string[] = [
  "node_modules", "dist", "build", "out", "coverage", ".next", ".nuxt", ".turbo", ".cache", ".parcel-cache",
  "target", "__pycache__", ".pytest_cache", ".mypy_cache", ".venv", "venv", ".gradle", "*.pyc", ".DS_Store",
];

/** How many cleaned worktrees wait in the pool for the next start when `worktree.pool` is not written (BR-2703, D-193). */
export const DEFAULT_WORKTREE_POOL = 4;

const POOL_DOC = "How many cleaned change worktrees canon keeps in `<worktrees>/.pool/` for the next `canon work start` or `canon chore start` to reuse, switching only the files that differ instead of a full checkout (BR-2703); 0 turns the pool off, so cleaned worktrees are deleted. Each pooled worktree keeps a checkout and its regenerable ignored files (such as node_modules) on disk.";

/** An environment variable name `worktree.env` may set (BR-2702). */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const isMapping = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** One directory list of `worktree.sparse` (BR-2702). */
function dirList(name: string, v: unknown): Result<readonly string[]> {
  if (!Array.isArray(v) || v.length === 0) return err("invalid", `\`${name}\` must be a non-empty list of repository-relative directories`);
  for (const d of v) {
    if (typeof d !== "string" || !REL_DIR.test(d)) return err("invalid", `\`${name}\` must list repository-relative directories (no leading /, no . or .. segment, no trailing /), got ${JSON.stringify(d)}`);
  }
  return ok(v as string[]);
}

/** `worktree` of canon/config.yaml: a sparse checkout declaration and a checkout environment (BR-2702). */
function readWorktreeCheckout(v: unknown): Result<WorktreeCheckout | undefined> {
  if (v === null) return ok(undefined);
  if (!isMapping(v)) return err("invalid", "`worktree` must be a mapping of sparse, env, pool and template");
  // reason: `pool` and `template` are their own keys, `worktree.pool` (BR-2703) and `worktree.template` (BR-2705)
  for (const k of Object.keys(v)) if (k !== "sparse" && k !== "env" && k !== "pool" && k !== "template") return err("invalid", `unknown entry \`worktree.${k}\` (known: sparse, env, pool, template)`);
  let sparse: WorktreeCheckout["sparse"];
  if (v["sparse"] !== undefined && v["sparse"] !== null) {
    const s = v["sparse"];
    if (!isMapping(s)) return err("invalid", "`worktree.sparse` must be a mapping with `include` or `exclude`");
    const keys = Object.keys(s);
    if (keys.length !== 1 || (keys[0] !== "include" && keys[0] !== "exclude")) return err("invalid", "`worktree.sparse` must have exactly one of `include` and `exclude`");
    const which = keys[0];
    const dirs = dirList(`worktree.sparse.${which}`, s[which]);
    if (!dirs.ok) return dirs;
    // reason: canon reads and writes canon/ in every worktree it makes (change files, the corpus, config), so it is never left out (BR-2702)
    if (which === "include" && !dirs.value.includes("canon")) return err("invalid", "`worktree.sparse.include` must list `canon`: canon reads and writes canon/ in every worktree");
    if (which === "exclude") {
      const bad = dirs.value.find((d) => d === "canon" || d.startsWith("canon/"));
      if (bad !== undefined) return err("invalid", `\`worktree.sparse.exclude\` cannot leave out ${bad}: canon reads and writes canon/ in every worktree`);
    }
    sparse = which === "include" ? { include: dirs.value } : { exclude: dirs.value };
  }
  const env: Record<string, string> = {};
  if (v["env"] !== undefined && v["env"] !== null) {
    const e = v["env"];
    if (!isMapping(e)) return err("invalid", "`worktree.env` must be a mapping of variable names to strings");
    for (const [name, value] of Object.entries(e)) {
      if (!ENV_NAME.test(name)) return err("invalid", `\`worktree.env\` has an invalid variable name ${JSON.stringify(name)}`);
      if (typeof value !== "string") return err("invalid", `\`worktree.env.${name}\` must be a string (quote numbers: "1")`);
      env[name] = value;
    }
  }
  // reason: a declaration that asks for nothing checks out exactly as no declaration does (BR-2702)
  if (sparse === undefined && Object.keys(env).length === 0) return ok(undefined);
  return ok(sparse === undefined ? { env } : { sparse, env });
}

/** `worktree.template` of canon/config.yaml: false turns the template off, else the paths it leaves out (BR-2705). */
export type TemplateDeclaration = false | { readonly exclude: readonly string[] };

const TEMPLATE_DOC = "The worktree template on macOS APFS (BR-2705): canon keeps one checkout of main under the git common directory, made once from the primary checkout with only the ignored files `regenerable` names (dependencies, caches; never other ignored files such as .env, never untracked files), and makes every new worktree as a clonefile copy of it, switching only the files that differ, instead of a full checkout. `exclude` lists repository-relative globs of regenerable files the template still leaves out; `false` turns the template off. Elsewhere, or when a clone cannot be made, worktrees are checked out in full and one line says why.";

/** A glob of `worktree.template.exclude`: repository-relative, no `..` segment, not inside `.git`. */
function templateGlob(g: unknown): g is string {
  if (typeof g !== "string" || g.trim() === "" || g.startsWith("/") || g.endsWith("/")) return false;
  const segs = g.split("/");
  return !segs.some((s) => s === "" || s === "." || s === "..") && segs[0] !== ".git";
}

function readTemplate(v: unknown): Result<TemplateDeclaration> {
  if (v === false) return ok(false);
  if (v === null) return ok({ exclude: [] });
  if (!isMapping(v)) return err("invalid", "`worktree.template` must be false or a mapping with `exclude`");
  for (const k of Object.keys(v)) if (k !== "exclude") return err("invalid", `unknown entry \`worktree.template.${k}\` (known: exclude)`);
  const ex = v["exclude"] ?? [];
  if (!Array.isArray(ex)) return err("invalid", "`worktree.template.exclude` must be a list of repository-relative globs");
  const bad = ex.find((g) => !templateGlob(g));
  if (bad !== undefined) return err("invalid", `\`worktree.template.exclude\` must list repository-relative globs (no leading or trailing /, no . or .. segment, not under .git), got ${JSON.stringify(bad)}`);
  return ok({ exclude: ex as string[] });
}

/** canon/config.yaml keys of change worktrees (C-135). */
export const sessionKeys = {
  setup: configKey<string | undefined>({
    key: "setup",
    doc: 'Shell command run once in a new worktree, with CANON_PORT (BR-2267); keep it to installing dependencies: "bun install" with bun\'s defaults, or "pnpm install" with `virtualStoreType: global` in pnpm-workspace.yaml (C-103).',
    default: undefined,
    schema: optionalString,
    read: stringValue("setup"),
    commands: (v) => (v === undefined ? [] : [v]),
    flow: {
      steps: ["start.worktree"],
      role: optional("不写：新 worktree 不跑安装"),
    },
    listed: 50,
    checked: 30,
  }),
  worktrees: configKey<string | undefined>({
    key: "worktrees",
    doc: "Where change worktrees live, relative to the primary checkout; unset means `<primary>.worktrees` (BR-2047).",
    default: undefined,
    schema: optionalString,
    read: stringValue("worktrees"),
    flow: {
      steps: ["start.worktree"],
      role: TUNABLE,
    },
    listed: 120,
    checked: 50,
  }),
  worktree: configKey<WorktreeCheckout | undefined>({
    key: "worktree",
    doc: "How every worktree canon makes is checked out (BR-2702): `sparse` is `include: [dirs]` (cone mode: only these directories plus the files at the top; must list `canon`) or `exclude: [dirs]` (everything but these; never `canon` or a directory under it); `env` is a mapping of environment variables the checkout and every later git command canon runs in that worktree carry, e.g. `GIT_LFS_SKIP_SMUDGE: \"1\"`. Floor and selected tests run in these worktrees too, so they cannot read excluded directories. Unset: full checkouts, no extra environment.",
    default: undefined,
    schema: {
      type: ["object", "null"],
      additionalProperties: false,
      properties: {
        sparse: {
          type: "object",
          oneOf: [
            { additionalProperties: false, required: ["include"], properties: { include: { type: "array", minItems: 1, items: relPath } } },
            { additionalProperties: false, required: ["exclude"], properties: { exclude: { type: "array", minItems: 1, items: relPath } } },
          ],
        },
        env: { type: "object", propertyNames: { pattern: ENV_NAME.source }, additionalProperties: { type: "string" } },
      },
    },
    read: readWorktreeCheckout,
    flow: {
      steps: ["start.worktree"],
      role: optional("不写：worktree 是完整检出，检出时不加环境变量"),
    },
    listed: 125,
    checked: 55,
  }),
  worktreePool: configKey<number>({
    key: "worktree.pool",
    doc: POOL_DOC,
    default: DEFAULT_WORKTREE_POOL,
    schema: { type: "integer", minimum: 0, default: DEFAULT_WORKTREE_POOL },
    read: (v) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? ok(v) : err("invalid", `\`worktree.pool\` must be a whole number of 0 or more (0: no pool), got ${JSON.stringify(v)}`)),
    flow: {
      steps: ["start.worktree", "stop.clean"],
      role: TUNABLE,
    },
    listed: 126,
    checked: 56,
  }),
  worktreeTemplate: configKey<TemplateDeclaration>({
    key: "worktree.template",
    doc: TEMPLATE_DOC,
    default: { exclude: [] },
    schema: {
      oneOf: [
        { const: false },
        { type: ["object", "null"], additionalProperties: false, properties: { exclude: { type: "array", items: { type: "string", minLength: 1 } } } },
      ],
      default: { exclude: [] },
    },
    read: readTemplate,
    flow: {
      steps: ["start.worktree"],
      role: optional("不写：macOS 的 APFS 上从模板克隆新 worktree，没有要排除的路径"),
    },
    listed: 127,
    checked: 57,
  }),
  regenerable: configKey<readonly string[]>({
    key: "regenerable",
    doc: "Names (globs, matched against each path segment) of git-ignored files a worktree can rebuild, such as node_modules; removing a worktree loses nothing by deleting them (BR-2019). Any other ignored file counts as work.",
    default: DEFAULT_REGENERABLE,
    schema: { type: "array", items: { type: "string", pattern: "^[^/]*[^\\s/][^/]*$" }, default: DEFAULT_REGENERABLE },
    read: (v) =>
      !Array.isArray(v) || v.some((t) => typeof t !== "string" || t.trim() === "" || t.includes("/"))
        ? err("invalid", "`regenerable` must be a list of file or directory names (globs allowed, no `/`)")
        : ok(v as string[]),
    flow: {
      steps: ["stop.clean"],
      role: TUNABLE,
    },
    listed: 140,
    checked: 80,
  }),
};

/**
 * The worktree template every worktree canon makes is cloned from (BR-2705), as addDeclaredWorktree takes it; undefined when
 * the project turned it off.
 */
export function templateSpec(ws: { readonly primary: string; readonly config: { readonly main: string; readonly worktrees: string | undefined; readonly worktreeTemplate: TemplateDeclaration; readonly regenerable: readonly string[] } }): TemplateSpec | undefined {
  const t = ws.config.worktreeTemplate;
  if (t === false) return undefined;
  // reason: the template takes only the ignored files `canon work clean` counts as regenerable, never a local secret (BR-2705, BR-2019)
  return { main: ws.config.main, exclude: t.exclude, worktrees: worktreesDirOf(ws.config, ws.primary), regenerable: ws.config.regenerable };
}

/** Where change worktrees live (BR-2047): configured (relative to the primary checkout) or `<primary>.worktrees`. */
export function worktreesDirOf(config: { readonly worktrees: string | undefined }, primary: string): string {
  if (!config.worktrees) return `${primary.replace(/\/+$/, "")}.worktrees`;
  return resolve(primary, config.worktrees).replace(/\/+$/, "");
}
