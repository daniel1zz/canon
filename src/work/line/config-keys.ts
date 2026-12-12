import { configKey, optional } from "../../invocation/key.ts";
import { readLines, type Line } from "./config.ts";

/** canon/config.yaml keys of lines (D-207). */
export const lineKeys = {
  lines: configKey<Line[]>({
    key: "lines",
    doc: "Lines (D-207, BR-2715): long-lived branches other than main, each a mapping {name, paths: [<path patterns, ! excludes>], branch: <default line/<name>>, sync: daily | manual (default daily), domains: [<rule domains the line owns, BR-2722>]}. `canon line list` shows them. None by default.",
    default: [],
    schema: {
      type: ["array", "null"],
      items: {
        type: "object",
        required: ["name", "paths"],
        additionalProperties: false,
        properties: { name: { type: "string" }, branch: { type: "string" }, paths: { type: "array", minItems: 1, items: { type: "string" } }, sync: { enum: ["daily", "manual"] }, domains: { type: "array", items: { type: "string" } } },
      },
      default: [],
    },
    read: readLines,
    flow: {
      steps: ["start.worktree"],
      role: optional("[]（默认）：没有开发线，变更都合入 main"),
    },
    listed: 405,
    checked: 405,
  }),
};
