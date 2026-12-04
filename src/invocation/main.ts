#!/usr/bin/env bun
import { renderUsage, runCommand } from "citty";
import { EXIT } from "./command.ts";
import { argumentProblem, bindValues, resolve } from "./strict.ts";
import { dirname } from "node:path";
import { CoordDb, isUnwritable, unwritableHint } from "../work/db.ts";
import { main } from "./tree.ts";

/**
 * citty's runMain exits 1 on every error; canon keeps 1 for check refusals, so usage errors exit 2 and
 * unexpected exceptions (bugs) exit 70 (D-4). Help prints usage to stdout and exits 0, before any argument check.
 */
async function run(): Promise<void> {
  // reason: `--title -x` gives the title "-x", not an unknown option -x (BR-2228)
  const raw = bindValues(main, process.argv.slice(2));
  const at = resolve(main, raw);
  // reason: after `--` every word is a positional argument, `--help` included, as citty parses it (BR-2194)
  const options = raw.includes("--") ? raw.slice(0, raw.indexOf("--")) : raw;
  if (options.includes("--help") || options.includes("-h")) {
    // reason: printed with console.log, not citty's runMain: consola is silent under a test runner, so help could not be tested.
    // Its backticks are markup consola would have turned into colour.
    // reason: citty names a command without meta.name after process.argv[1], which is "/$bunfs/root/canon" in the compiled
    // binary and the script path under bun; give it the words that named the command instead (BR-2101).
    const leaf = { ...at.cmd, meta: { ...((at.cmd.meta ?? {}) as object), name: at.path.at(-1) ?? "canon" } };
    const parent = at.path.length > 0 ? { meta: { name: ["canon", ...at.path.slice(0, -1)].join(" ") } } : undefined;
    console.log(`${(await renderUsage(leaf, parent)).replaceAll("`", "")}\n`);
    return;
  }
  // Before anything runs: an argument the command does not declare is a usage error, never ignored (BR-2097).
  const problem = argumentProblem(main, raw);
  if (problem) {
    console.error(`canon: ${problem}`);
    process.exit(EXIT.usage);
  }
  try {
    await runCommand(main, { rawArgs: raw });
  } catch (e) {
    if (e instanceof Error && e.name === "CLIError") {
      console.error(`canon: ${e.message} (see \`${["canon", ...at.path].join(" ")} --help\`)`);
      process.exit(EXIT.usage);
    }
    // reason: a write the sandbox refuses is an environment error with a way out, not a bug (D-181, BR-2022 exit 4)
    if (isUnwritable(e)) {
      const path = CoordDb.pathFor(process.cwd());
      console.error(`canon: ${(e as Error).message}; ${unwritableHint(path.ok ? dirname(path.value) : "<git common dir>/canon")}`);
      process.exit(EXIT.env);
    }
    console.error(`canon: internal error (a bug in canon): ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    process.exit(EXIT.internal);
  }
}

await run();
