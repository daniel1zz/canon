import { withoutFences } from "./model.ts";
import { CONFIGURABLE_CHECKS, type CheckAction } from "../check/policy.ts";

/**
 * Built-in document templates. canon/ documents are written in Chinese (product.md, "语言"), so the
 * section headings are Chinese. A rule has exactly two sections: the statement and its examples; the
 * examples are what make the boundary decidable (BR-2033), which `canon check` verifies.
 */
export const RULE_SECTION = "## 规则";
export const EXAMPLE_SECTION = "## 例子";
/**
 * A change's lessons (BR-2037, D-23): each lesson found while doing the work and where it went, a mechanism's id,
 * "只靠文字：<reason>" or "待负责人确认是否固化"; "无" when there is none. Not a required section of the change type, so
 * the changes closed before it existed stay valid; `canon work land --finish` requires it of the change it closes.
 */
export const LESSONS_SECTION = "## 教训";

/** Whether the body has a `## 教训` section with a line that is not a template placeholder. */
export function hasLessons(body: string): boolean {
  const text = section(body, LESSONS_SECTION);
  return text !== undefined && text.split("\n").some((l) => l.trim() !== "" && !isPlaceholderLine(l));
}

/**
 * A Markdown list item's marker: `-`, `*`, `+`, `1.` or `1)`, then whitespace. The one definition the placeholder
 * check, a decision's options (BR-2109) and the backlog (BR-2148) all read list items by.
 */
export const LIST_MARKER = /^(?:[-*+]|\d+[.)])\s+/;

/**
 * A line that is still a template placeholder (BR-2035): once the list marker (`-`, `+`, `1.`, `1)`, `- [ ]`), bold
 * markers and separators (`→`, `：`, `:`) are removed, nothing is left but `<...>` fragments. A line with any
 * other text (`金额 <100 元时免运费`) or a fragment in backticks is prose or code, not a placeholder.
 */
export function isPlaceholderLine(line: string): boolean {
  const start = line.trimStart();
  const item = start.replace(LIST_MARKER, "");
  const rest = (item === start ? item : item.replace(/^\[[ xX]\]\s+/, ""))
    .replace(/\*\*/g, "")
    // reason: the decision template's `来源：<…> “<…>”` line is a placeholder until filled (BR-2035, BR-2037)
    .replace(/^来源[：:]/, "")
    .replace(/[“”]/g, " ")
    .replace(/[→：:]/g, " ")
    .trim();
  return /^(?:<[^<>`\n]+>\s*)+$/.test(rest);
}

/** Whether any line outside fenced code blocks is a placeholder line. */
export function hasPlaceholderLine(markdown: string): boolean {
  return withoutFences(markdown).split("\n").some(isPlaceholderLine);
}

/**
 * The initial body of a new document (BR-2037, BR-2055): the project's `canon/templates/<type>.md` when it
 * exists, otherwise the built-in template; a declared type without a template file starts empty.
 */
export function templateFor(type: string, projectTemplates: Readonly<Record<string, string>> = {}, sections: readonly string[] = [], lessons: CheckAction = CONFIGURABLE_CHECKS.lessons): string {
  const own = projectTemplates[type];
  if (own !== undefined) return own;
  switch (type) {
    case "rule":
      return [
        RULE_SECTION,
        "",
        // reason: restating another rule is the most frequent blocking review finding; the template says so where the rule is written (BR-2037, BR-2405)
        "<在什么条件下，产品必须怎样。只写一个能单独测试的行为：出现第二个能单独测试的结果，就拆成另一条规则。别的规则已经写过的条件和结果不再写一遍，只写“按 BR-x”加几个字说明指哪一点。>",
        "",
        EXAMPLE_SECTION,
        "",
        "- <边界上的具体输入或状态> → <必须出现的结果>",
        "- <边界另一侧的具体输入或状态> → <必须出现的结果>",
        "",
      ].join("\n");
    case "decision":
      return "## 背景\n\n<为什么需要做这个决定，有哪些事实和数据。>\n\n## 方案\n\n1. <[采用] 或 [否决]> <方案一>：<理由>\n   - 来源：<网址或仓库里的文件路径> “<原文摘录，至少 8 个字符>”\n2. <[采用] 或 [否决]> <方案二>：<理由>\n   - 来源：<网址或仓库里的文件路径> “<原文摘录，至少 8 个字符>”\n\n## 决定\n\n<决定了什么。具体行为写在规则里，这里只写规则编号，不重写它们的条件和结果。>\n\n## 后果\n\n<带来哪些变化、代价和后续工作。>\n";
    case "change":
      // reason: with policies.checks.lessons off nothing asks for ## 教训, and its placeholder line would only be refused as unfilled (BR-2161, #399)
      return `## 为什么\n\n<要解决什么问题。>\n\n## 要改什么\n\n<具体改动，以及会新增或修改哪些规则。>\n\n## 陷阱和假设\n\n<新会话接手时最容易踩的坑，以及这个变更依赖的假设；没有就删掉这一节。>\n${lessons === "off" ? "" : `\n${LESSONS_SECTION}\n\n<每条一行：对流程或工具的认识 → 由哪条规则、检查或命令保证（编号），或“只靠文字：原因”，或“待负责人确认是否固化”。本变更为自己的功能或修复写的规则、测试和检查不是教训。没有就写“无”。>\n`}`;
    case "release":
      return "## 目标\n\n<这个版本要达到什么结果，一两句话。>\n\n## 用户\n\n<谁用这个版本，用来做什么。>\n\n## 范围\n\n<这个版本交付什么；标着本版本的规则（release: 本编号）是它的行为部分，可以引用故事地图的行。>\n\n## 不做\n\n<这个版本明确不做什么；标着本版本的规则不许做这里排除的事。>\n\n## 成功标准\n\n<每条一个列表项，以编号开头：- S1 <能检验的结果>；验收方式等说明写在列表外。>\n\n## 故事地图切片\n\n<这个版本在故事地图上的那一片：线上方的行各变成一条标着本版本的规则。>\n";
    case "quality":
      return "## 门槛\n\n<一句能判通过或不通过的话：在什么条件下、量什么、多少算过。>\n\n## 来源\n\n- <对标的哪个产品、实测的数字或录像、哪条用户评价，写明出处>\n";
    default:
      // A declared type without a template file starts from its required sections (BR-2093).
      return sections.map((s) => `## ${s}\n\n<${s}>\n`).join("\n");
  }
}

export function domainReadme(name: string, description: string): string {
  // reason: a new domain states its businesses from the start; a rule must name one of them (BR-2430, D-96)
  return `# ${name}\n\n${description || "<这个领域管什么、不管什么。>"}\n\n## 术语\n\n- **<术语>**：<在这个领域里的含义>\n\n## 业务\n\n- **<业务名>**：<这个业务管什么>\n`;
}

/** Each `## ` heading that `text` holds more than once outside fenced code, with the 1-based line of every copy (BR-2596). */
export function duplicateHeadings(text: string): { heading: string; lines: number[] }[] {
  const seen = new Map<string, number[]>();
  let fenced = false;
  text.split("\n").forEach((l, i) => {
    if (/^\s*(```|~~~)/.test(l)) fenced = !fenced;
    else if (!fenced && /^##\s/.test(l)) seen.set(l.trim(), [...(seen.get(l.trim()) ?? []), i + 1]);
  });
  return [...seen].filter(([, lines]) => lines.length > 1).map(([heading, lines]) => ({ heading, lines }));
}

/** The lines of a duplicated heading, said once: `67 and 79`, `3, 9 and 12`. */
export function linesSaid(lines: readonly number[]): string {
  return lines.length < 2 ? `${lines[0] ?? ""}` : `${lines.slice(0, -1).join(", ")} and ${lines[lines.length - 1]}`;
}

/** The text of one `## ` section of a rule body, or undefined when the section is absent. */
export function section(body: string, heading: string): string | undefined {
  const lines = body.split("\n");
  const start = lines.findIndex((l) => l.trim() === heading);
  if (start < 0) return undefined;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^##\s/.test(l));
  return (end < 0 ? rest : rest.slice(0, end)).join("\n");
}
