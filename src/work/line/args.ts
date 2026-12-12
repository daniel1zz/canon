import { fail } from "../../invocation/command.ts";
import type { Line } from "./config.ts";

/** The declared lines, for a message: `doomsday, wuxia`, or a sentence saying there are none. */
export const declaredLines = (lines: readonly Line[]): string => (lines.length === 0 ? "none: canon/config.yaml declares no `lines`" : lines.map((l) => l.name).join(", "));

/**
 * The line `raw` names for a new change, checked before anything is allocated or written (BR-2716): undefined when not
 * given; blank is a usage error (exit 2), a name `lines` (read from `where`) does not declare is not found (exit 3).
 */
export function lineArg(raw: unknown, lines: readonly Line[], where: string): Line | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || raw.trim() === "") fail({ code: "invalid", message: "--line takes the name of a line declared under `lines` in canon/config.yaml, such as doomsday (BR-2716)" });
  const name = raw.trim();
  const line = lines.find((l) => l.name === name);
  if (line === undefined) fail({ code: "not_found", message: `--line ${name}: ${where} declares no such line (declared: ${declaredLines(lines)}) (BR-2716)` });
  return line;
}

