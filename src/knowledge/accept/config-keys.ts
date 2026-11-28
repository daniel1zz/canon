import { parse } from "yaml";
import { git } from "../../kernel/git.ts";
import { err, ok, type Result } from "../../kernel/result.ts";
import { configKey, MINUTE, optional, optionalString, positiveNumber, positiveValue, TUNABLE } from "../../invocation/key.ts";

/** The share of normal landings accepted after landing when canon/config.yaml says nothing (BR-2544). */
export const DEFAULT_ACCEPT_SAMPLE = 0.1;
export const DEFAULT_ACCEPT_TIMEOUT_MS = 30 * MINUTE;

const readCommand = (v: unknown): Result<string | undefined> => {
  if (v === null) return ok(undefined);
  if (typeof v !== "string") return err("invalid", "`accept_command` must be a string: the command of the independent agent that accepts a landing");
  return ok(v.trim() === "" ? undefined : v);
};

const readSample = (v: unknown): Result<number> =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1 ? ok(v) : err("invalid", "`accept_sample` must be a number from 0 to 1: the share of normal landings accepted after landing");

const readGlobs = (v: unknown): Result<readonly string[]> => {
  if (v === null) return ok([]);
  if (!Array.isArray(v) || v.some((g) => typeof g !== "string" || g.trim() === "")) return err("invalid", "`critical_paths` must be a list of globs, such as [\"db/migrations/**\"]");
  return ok(v as string[]);
};

/** canon/config.yaml keys of the criticality of a landing and the acceptance after it (BR-2543, BR-2544, D-173). */
export const acceptKeys = {
  acceptCommand: configKey<string | undefined>({
    key: "accept_command",
    doc: "The independent agent that accepts a landing after it, in the background (BR-2544, D-173): run in a temporary worktree at the landed commit, it reads on stdin the rules and quality standards to judge and prints JSON `{\"results\":[{\"id\":\"<id>\",\"result\":\"pass\"|\"fail\",\"saw\":\"<what it did and saw>\"}]}`. Read from main before the landing. Unset: no acceptance after landing.",
    default: undefined,
    schema: optionalString,
    read: readCommand,
    commands: (v) => (v === undefined ? [] : [v]),
    flow: { steps: ["after.accept"], role: optional("不写：合入后不验收，合入输出一行说明"), idle: (v) => (v === undefined ? "accept_command 没写" : undefined) },
    listed: 234,
    checked: 234,
  }),
  acceptSample: configKey<number>({
    key: "accept_sample",
    doc: "The share of normal landings accepted after landing, 0 to 1 (BR-2544); critical ones always are. The sample is the landed commit's first 8 hex digits over 16^8, so the same landing is always picked or not.",
    default: DEFAULT_ACCEPT_SAMPLE,
    schema: { type: "number", minimum: 0, maximum: 1, default: DEFAULT_ACCEPT_SAMPLE },
    read: readSample,
    flow: { steps: ["after.accept"], role: TUNABLE },
    listed: 235,
    checked: 235,
  }),
  acceptTimeoutMs: configKey<number>({
    key: "accept_timeout_minutes",
    doc: "How long one run of `accept_command` may take before canon stops it and its children; the acceptance is then recorded as failed (`accept.fail`, BR-2544).",
    default: DEFAULT_ACCEPT_TIMEOUT_MS,
    schema: positiveNumber(30),
    read: positiveValue("accept_timeout_minutes", MINUTE),
    flow: { steps: ["after.accept"], role: TUNABLE },
    listed: 236,
    checked: 236,
  }),
  criticalPaths: configKey<readonly string[]>({
    key: "critical_paths",
    doc: "Globs of the paths whose change makes a landing critical, such as persistent data's schema and migrations (BR-2543); read from main before the landing.",
    default: [],
    schema: { type: ["array", "null"], items: { type: "string" }, default: [] },
    read: readGlobs,
    flow: { steps: ["after.accept"], role: optional("[]：没有按路径算关键的文件") },
    listed: 237,
    checked: 237,
  }),
};

/** The acceptance settings canon/config.yaml has at `rev` (main before the landing, BR-2074); defaults when it has no config. */
export interface AcceptSettings {
  readonly command: string | undefined;
  readonly sample: number;
  readonly timeoutMs: number;
  readonly criticalPaths: readonly string[];
}

export function acceptSettingsOn(root: string, rev: string): Result<AcceptSettings> {
  const text = git(root, "show", `${rev}:canon/config.yaml`);
  let raw: Record<string, unknown> = {};
  if (text.ok) {
    try {
      const parsed = parse(text.value) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) raw = parsed as Record<string, unknown>;
    } catch (e) {
      return err("invalid", `canon/config.yaml at ${rev.slice(0, 9)} is not valid YAML: ${(e as Error).message}`);
    }
  }
  const ctx = { root, raw };
  const field = <T>(k: { key: string; default: T; read: (value: unknown, c: typeof ctx) => Result<T> }): Result<T> => (raw[k.key] === undefined ? ok(k.default) : k.read(raw[k.key], ctx));
  const command = field(acceptKeys.acceptCommand);
  if (!command.ok) return command;
  const sample = field(acceptKeys.acceptSample);
  if (!sample.ok) return sample;
  const timeoutMs = field(acceptKeys.acceptTimeoutMs);
  if (!timeoutMs.ok) return timeoutMs;
  const criticalPaths = field(acceptKeys.criticalPaths);
  if (!criticalPaths.ok) return criticalPaths;
  return ok({ command: command.value, sample: sample.value, timeoutMs: timeoutMs.value, criticalPaths: criticalPaths.value });
}
