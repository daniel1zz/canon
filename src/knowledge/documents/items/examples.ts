import { inAChange, workRuleFiles } from "../../domains/business.ts";
import type { Corpus, Rule } from "../model.ts";
import { EXAMPLE_SECTION, section } from "../templates.ts";
import { EXAMPLES_DECLARATION } from "./builtin.ts";
import { readItem, sectionDrafts } from "./read.ts";

/**
 * A rule's numbered examples (BR-2662) and the test names that name one of them, `BR-n#e<k>` (BR-2670).
 */

export interface RuleExamples {
  /** The number of each numbered example, in the order written; a number written twice is here twice. */
  readonly numbers: readonly number[];
  /** Top-level list items without a number: the ones `canon rewrite` would number (BR-2664). */
  readonly unnumbered: number;
}

/** What a rule's `## 例子` holds, read by the built-in declaration (BR-2662). */
export function examplesOf(rule: Rule): RuleExamples {
  const drafts = sectionDrafts(section(rule.body, EXAMPLE_SECTION) ?? "", EXAMPLES_DECLARATION);
  const numbers: number[] = [];
  let unnumbered = 0;
  for (const draft of drafts) {
    const example = readItem(draft, EXAMPLES_DECLARATION).slots["example"];
    if (example !== undefined) numbers.push(Number(example.slice(1)));
    else if (draft.listed) unnumbered++;
  }
  return { numbers, unnumbered };
}

/** Each `BR-n#e<k>` a test name writes: the rule id and the example number (BR-2670). */
export function exampleRefsIn(rulePrefix: string, text: string): { readonly rule: string; readonly example: number }[] {
  // reason: `#e<k>` right after the id, k without a leading 0 and nothing alphanumeric after it, as BR-2662 numbers examples (BR-2670)
  const pattern = new RegExp(`\\b${rulePrefix}-(\\d+)#e([1-9][0-9]*)(?![A-Za-z0-9])`, "g");
  return [...text.matchAll(pattern)].map((m) => ({ rule: `${rulePrefix}-${m[1]}`, example: Number(m[2]) }));
}

export interface ExampleNote {
  readonly path: string;
  readonly message: string;
}

/**
 * BR-2670's notes for the active rules without `untested:` this work added or changed (BR-2431's scope; none in a main
 * checkout or without a base) that have a numbered example: the numbers no running test names (`named` holds
 * `BR-n#e<k>`), unnumbered examples, and numbers canon did not give (above `last_example`, or written twice).
 */
export function exampleNotes(root: string, corpus: Corpus, base: string | undefined, named: ReadonlySet<string>): ExampleNote[] {
  if (base === undefined || !inAChange(root)) return [];
  const touched = workRuleFiles(root, base);
  const out: ExampleNote[] = [];
  for (const doc of corpus.docs) {
    if (doc.kind !== "rule" || doc.status !== "active" || doc.untested !== undefined || !touched.has(doc.path)) continue;
    const { numbers, unnumbered } = examplesOf(doc);
    if (numbers.length === 0) continue;
    const say = (message: string) => out.push({ path: doc.path, message: `${doc.id} ${message} (BR-2670)` });
    const untested = [...new Set(numbers)].sort((a, b) => a - b).filter((k) => !named.has(`${doc.id}#e${k}`));
    if (untested.length > 0) say(`example(s) ${untested.map((k) => `e${k}`).join(", ")}: no running test names them; title a test ${doc.id}#e<k>`);
    if (unnumbered > 0) say(`has ${unnumbered} example(s) without a number: canon rewrite ${doc.id} numbers them`);
    for (const k of [...new Set(numbers)].sort((a, b) => a - b)) {
      if (doc.lastExample === undefined || k > doc.lastExample) say(`example e${k} was not numbered by canon (last_example: ${doc.lastExample ?? "none"}): remove [e${k}] and run canon rewrite ${doc.id}`);
      const times = numbers.filter((n) => n === k).length;
      if (times > 1) say(`example e${k} is written ${times} times: remove the number from all but one and run canon rewrite ${doc.id}`);
    }
  }
  return out;
}
