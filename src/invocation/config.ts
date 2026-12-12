import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { parse } from "yaml";
import { repoLocation } from "../kernel/git.ts";
import { err, ok, type Result } from "../kernel/result.ts";
import { checkKeys } from "../knowledge/check/config-keys.ts";
import { documentKeys, readTemplates } from "../knowledge/documents/config-keys.ts";
import { reviewKeys } from "../knowledge/review/config-keys.ts";
import { linksKeys } from "../knowledge/links/config-keys.ts";
import { queryKeys } from "../knowledge/query/config-keys.ts";
import { qualityKeys } from "../knowledge/quality/config-keys.ts";
import { acceptKeys } from "../knowledge/accept/config-keys.ts";
import { claimKeys } from "../work/claims/config-keys.ts";
import { landKeys } from "../work/land/config-keys.ts";
import { sessionKeys } from "../work/session/config-keys.ts";
import { delegationKeys } from "../work/delegation/config-keys.ts";
import { statsKeys } from "../work/stats/config-keys.ts";
import { verifyKeys } from "../work/verify/config-keys.ts";
import { watchKeys } from "../work/watch/config-keys.ts";
import { remoteKeys } from "../work/remote/config-keys.ts";
import { hookKeys } from "../work/hooks/config-keys.ts";
import { POLICIES, rawAt, type ConfigKey, type FieldsOf, type KeySet } from "./key.ts";
import { reminderKeys } from "../work/reminders/config-keys.ts";
import { lineKeys } from "../work/line/config-keys.ts";

/**
 * `canon/config.yaml`: the project facts canon cannot infer and every extension point (D-2, D-3).
 * Reading is strict (BR-2045): an unknown key, a wrong type, a missing script or a template for an
 * undeclared type makes every command fail with exit 2 instead of silently using a default.
 *
 * Every key is declared (name, type, default, validation, doc) by the domain that uses it, in `config-keys.ts` in that
 * domain's directory; this file only composes them, so it changes when a domain is added, not when a key is (C-135).
 */
const DOMAINS = [hookKeys, checkKeys, documentKeys, reviewKeys, claimKeys, landKeys, sessionKeys, delegationKeys, statsKeys, verifyKeys, watchKeys, remoteKeys, linksKeys, queryKeys, qualityKeys, acceptKeys, reminderKeys, lineKeys] as const;

type Sections = typeof DOMAINS[number];
type UnionToIntersection<U> = (U extends unknown ? (x: U) => void : never) extends (x: infer I) => void ? I : never;

export type Config = UnionToIntersection<Sections extends infer S ? (S extends KeySet ? FieldsOf<S> : never) : never> & {
  /** Type name → template body from `canon/templates/<name>.md`. */
  readonly templates: Readonly<Record<string, string>>;
};

/** Every key with the Config field it fills. A field or key name two domains declare is a bug in canon and throws. */
export const CONFIG_KEYS: readonly (readonly [string, ConfigKey<unknown>])[] = (() => {
  const fields = new Set<string>();
  const names = new Set<string>();
  const out: (readonly [string, ConfigKey<unknown>])[] = [];
  for (const set of DOMAINS as readonly KeySet[]) {
    for (const [field, k] of Object.entries(set)) {
      if (fields.has(field) || names.has(k.key)) throw new Error(`two domains declare the config field ${field} or key ${k.key}`);
      fields.add(field);
      names.add(k.key);
      out.push([field, k]);
    }
  }
  return out;
})();

const LISTED = [...new Set([...CONFIG_KEYS].sort((a, b) => a[1].listed - b[1].listed).map(([, k]) => k.key.split(".")[0]!))];
/** The groups of `policies:`, each a key some domain declares as `policies.<group>` (BR-2638). */
const GROUPS = CONFIG_KEYS.map(([, k]) => k.key).filter((k) => k.startsWith(`${POLICIES}.`)).map((k) => k.slice(POLICIES.length + 1));
const CHECKED = [...CONFIG_KEYS].sort((a, b) => a[1].checked - b[1].checked);
const MOVED: Record<string, string> = Object.assign({}, ...CONFIG_KEYS.map(([, k]) => k.replaces ?? {}));

/**
 * Keys canon no longer reads, each with what replaced it and how to fix the file: still an error like any unknown key
 * (BR-2045), but the message says to delete the line rather than listing every known key.
 */
const RETIRED: Readonly<Record<string, string>> = {
  // reason: open review findings no longer hold new changes back, they are reminded instead (BR-2530, D-136)
  debt_max_findings: "open review findings no longer hold new changes back; canon work start and canon work due remind of them instead (BR-2530, D-136)",
  debt_max_age_hours: "open review findings no longer hold new changes back; canon work start and canon work due remind of them instead (BR-2530, D-136)",
  // reason: watch says only what changes, never again on a timer (BR-2528, D-151)
  remind_every_minutes: "canon work watch no longer repeats open items on a timer; it says only what changes (BR-2528, D-151)",
};

/** The keys this clone's local.yaml may set (D-182). */
const LOCAL_KEYS = CONFIG_KEYS.map(([, k]) => k).filter((k) => k.local);
/** The keys only local.yaml may set: they belong to this machine alone (BR-2688, D-184). */
const LOCAL_ONLY = LOCAL_KEYS.filter((k) => k.local === "only").map((k) => k.key);

/** `<git common dir>/canon/local.yaml` of the repository at `root`; undefined outside a git repository, which has no such file (D-182). */
export function localConfigPath(root: string): string | undefined {
  const common = repoLocation(root, "absolute-git-common-dir");
  return common.ok ? join(common.value, "canon", "local.yaml") : undefined;
}

/** This clone's local.yaml: where it is and what it writes, every key one it may set. */
export interface LocalConfig {
  readonly path: string;
  readonly raw: Readonly<Record<string, unknown>>;
}

/**
 * Reads `<git common dir>/canon/local.yaml`, the machine's own values for the capacity keys declared `local` (D-182);
 * undefined when there is none. A key it may not set, an unknown one, or a file that is not a YAML mapping is a
 * configuration error naming the file and the key (BR-2045). The values are checked by readConfig with the rest.
 */
export function readLocal(root: string): Result<LocalConfig | undefined> {
  const path = localConfigPath(root);
  if (path === undefined || !existsSync(path)) return ok(undefined);
  const bad = (message: string) => err("invalid", `${path}: ${message}`);
  let raw: unknown;
  try {
    raw = parse(readFileSync(path, "utf8")) ?? {};
  } catch (e) {
    return bad(`not valid YAML: ${(e as Error).message}`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return bad("must be a mapping");
  const allowed = LOCAL_KEYS.map((k) => k.key).join(", ");
  // reason: only capacity numbers may differ by machine; anything that changes what a check concludes lands through canon/config.yaml (D-182, D-28)
  const refuse = (key: string) => bad(`\`${key}\` cannot be set in local.yaml, only in canon/config.yaml (local.yaml may set ${allowed})`);
  const name = (key: string) => (CONFIG_KEYS.some(([, k]) => k.key === key) ? refuse(key) : bad(`unknown key \`${key}\` (local.yaml may set ${allowed})`));
  for (const [key, value] of Object.entries(raw)) {
    if (key === POLICIES && value !== null) {
      if (typeof value !== "object" || Array.isArray(value)) return bad(`\`${POLICIES}\` must be a mapping of groups (local.yaml may set ${allowed})`);
      for (const g of Object.keys(value)) if (!LOCAL_KEYS.some((k) => k.key === `${POLICIES}.${g}`)) return name(`${POLICIES}.${g}`);
      continue;
    }
    if (!LOCAL_KEYS.some((k) => k.key === key)) return name(key);
  }
  return ok({ path, raw: raw as Record<string, unknown> });
}

/** canon/config.yaml as parsed with every key local.yaml writes put in its place; a policy group replaces that group whole (D-182). */
function overlay(raw: Readonly<Record<string, unknown>>, local: LocalConfig | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw };
  if (local === undefined) return out;
  for (const k of LOCAL_KEYS) {
    const at = rawAt(local.raw, k.key);
    if (!at.set) continue;
    const [head, ...rest] = k.key.split(".");
    if (rest.length === 0) out[k.key] = at.value;
    else {
      const parent = out[head!];
      out[head!] = { ...(typeof parent === "object" && parent !== null && !Array.isArray(parent) ? parent : {}), [rest.join(".")]: at.value };
    }
  }
  return out;
}

export function readConfig(root: string): Result<Config> {
  const path = join(root, "canon", "config.yaml");
  const bad = (message: string) => err("invalid", `canon/config.yaml: ${message}`);
  let c: Record<string, unknown> = {};
  if (existsSync(path)) {
    let raw: unknown;
    try {
      raw = parse(readFileSync(path, "utf8")) ?? {};
    } catch (e) {
      return bad(`not valid YAML: ${(e as Error).message}`);
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return bad("must be a mapping");
    c = raw as Record<string, unknown>;
  }
  for (const key of Object.keys(c)) {
    if (MOVED[key]) return bad(`\`${key}\` moved to \`${MOVED[key]}\``);
    if (RETIRED[key]) return bad(`\`${key}\` was removed: ${RETIRED[key]}. Delete the \`${key}\` line from canon/config.yaml`);
    if (!LISTED.includes(key)) return bad(`unknown key \`${key}\` (known: ${LISTED.join(", ")})`);
    // reason: a key that belongs to one machine is never in git, where other clones would read it (BR-2688, D-184)
    if (LOCAL_ONLY.includes(key)) return bad(`\`${key}\` can only be set in local.yaml (${localConfigPath(root) ?? "<git common dir>/canon/local.yaml"}), not in canon/config.yaml: it belongs to this machine alone`);
  }
  // reason: a policy group no domain declares is a mistake said loudly, like an unknown key (BR-2638, BR-2045)
  const policies = c[POLICIES];
  if (policies !== undefined && policies !== null) {
    if (typeof policies !== "object" || Array.isArray(policies)) return bad(`\`${POLICIES}\` must be a mapping of groups (known: ${GROUPS.join(", ")})`);
    for (const g of Object.keys(policies)) if (!GROUPS.includes(g)) return bad(`unknown policy group \`${POLICIES}.${g}\` (known: ${GROUPS.join(", ")})`);
  }

  const local = readLocal(root);
  if (!local.ok) return local;
  const merged = overlay(c, local.value);

  const values: Record<string, unknown> = {};
  const commands: string[] = [];
  for (const [field, k] of CHECKED) {
    const v = rawAt(merged, k.key).value;
    const r = v === undefined ? ok(k.default) : k.read(v, { root, raw: merged });
    if (!r.ok) {
      // reason: a bad value names the file it is written in, which for a local key may be local.yaml (BR-2045, D-182)
      const from = local.value && rawAt(local.value.raw, k.key).set ? local.value.path : undefined;
      return from === undefined ? bad(r.error.message) : err("invalid", `${from}: ${r.error.message}`);
    }
    values[field] = r.value;
    commands.push(...(k.commands?.(r.value) ?? []));
  }
  for (const cmd of commands) {
    const missing = missingScript(root, cmd);
    if (missing) return bad(`command \`${cmd}\` runs ${missing}, which does not exist`);
  }
  const config = values as Omit<Config, "templates">;
  const templates = readTemplates(root, config.types);
  if (!templates.ok) return bad(templates.error.message);
  return ok({ ...config, templates: templates.value } as Config);
}

/**
 * The script a command starts with when its first word is a path, read the way `sh` reads it (BR-2197): quotes group
 * the word, `~/` is the home directory, `/` is absolute, any other `/` is relative to the repository. Undefined when the
 * file exists or the word is not checked: a program name on PATH (D-3), or a word the shell would expand or unescape.
 */
function missingScript(root: string, command: string): string | undefined {
  const text = command.trim();
  const quote = text[0] === "'" || text[0] === '"' ? text[0] : undefined;
  const end = quote ? text.indexOf(quote, 1) : -1;
  if (quote && end < 0) return undefined; // reason: an unclosed quote is the shell's error to report (BR-2197)
  const first = quote ? text.slice(1, end) : (text.split(/\s+/)[0] ?? "");
  if (!first.includes("/") || /[$`\\'"]/.test(first)) return undefined;
  // reason: the shell expands a leading ~ only outside quotes, and ~name is another user's home (BR-2197, issue #63)
  const home = !quote && first.startsWith("~");
  if (home && !first.startsWith("~/")) return undefined;
  const full = home ? join(homedir(), first.slice(2)) : isAbsolute(first) ? first : resolve(root, first);
  return existsSync(full) ? undefined : first;
}
