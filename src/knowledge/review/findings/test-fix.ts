import { parse } from "yaml";
import { git } from "../../../kernel/git.ts";
import type { CoordDb } from "../../../work/db.ts";
import { ACCEPTANCE_SECTION, hasAcceptanceLine, touchedRules } from "../../../work/execution/evidence.ts";
import { parseDocFile } from "../../documents/docfile.ts";
import { section } from "../../documents/templates.ts";
import { BUILTIN_TYPES } from "../../documents/types.ts";

/** The change whose landing brought the fix to main, with its document as it landed. */
function fixingChange(db: CoordDb, root: string, commit: string, main: string) {
  const later = git(root, "rev-list", "--ancestry-path", `${commit}..${main}`);
  if (!later.ok) return;
  const heads = JSON.stringify([commit, ...later.value.split("\n").filter(Boolean)]);
  const rows = db.db.query<{ subject: string; head: string; base: string }, [string]>(
    `SELECT subject, json_extract(detail,'$.sha') AS head, json_extract(detail,'$.base') AS base
     FROM events WHERE kind='land.ok' AND subject IS NOT NULL AND base IS NOT NULL
     AND head IN (SELECT value FROM json_each(?)) ORDER BY id`,
  ).all(heads);
  for (const row of rows) {
    if (git(root, "merge-base", "--is-ancestor", commit, row.base).ok) continue;
    const paths = git(root, "ls-tree", "-r", "--name-only", row.head, "--", "canon/changes");
    const path = paths.ok && paths.value.split("\n").find((p) => p.split("/").pop()?.match(/^C-\d+/)?.[0] === row.subject);
    if (!path) continue;
    const contents = git(root, "show", `${row.head}:${path}`);
    const doc = contents.ok && parseDocFile(contents.value, path);
    if (doc && doc.ok && Array.isArray(doc.value.meta.rules)) return { path, rules: doc.value.meta.rules };
  }
}

export function testFix(db: CoordDb, root: string, commit: string, main: string, criterion: string, docs: readonly string[]): boolean {
  if (criterion !== "untestable" && criterion !== "wording") return false;
  const change = criterion === "wording" ? fixingChange(db, root, commit, main) : undefined;
  const rules = docs.filter((id) => /^BR-\d+$/.test(id) && (criterion === "untestable" || change?.rules.includes(id)));
  if (!rules.length) return false;
  const base = `${commit}^`;
  if (change) {
    const acceptance = (ref: string) => {
      const doc = git(root, "show", `${ref}:${change.path}`);
      return doc.ok ? (section(doc.value, ACCEPTANCE_SECTION) ?? "").split("\n") : [];
    };
    const old = new Set(acceptance(base));
    for (const line of acceptance(commit)) {
      if (!old.has(line) && rules.some((id) => hasAcceptanceLine(`${ACCEPTANCE_SECTION}\n${line}`, id))) return true;
    }
  }
  const config = git(root, "show", `${commit}:canon/config.yaml`);
  if (!config.ok) return false;
  let tests: unknown;
  try { tests = parse(config.value)?.tests; } catch { return false; }
  if (!Array.isArray(tests) || !tests.every((item) => typeof item === "string")) return false;
  const touched = touchedRules({ db, root, ranges: [{ base, head: commit }], types: BUILTIN_TYPES, config: { tests } });
  return rules.some((id) => touched.line.has(id) || touched.file.has(id));
}
