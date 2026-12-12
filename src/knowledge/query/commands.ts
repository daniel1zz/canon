import { defineCommand } from "citty";
import { docOnLines } from "../../work/line/target.ts";
import { corpusOf, entry, fail, json, must, say, workspace, type DomainCommands } from "../../invocation/command.ts";
import { err, type CanonError } from "../../kernel/result.ts";
import { openNotes, renderNote } from "../review/notes.ts";
import { FINDINGS_HINT, openFindings, renderFinding } from "../review/findings/findings.ts";
import { relatedSections } from "./pick.ts";
import { git } from "../../kernel/git.ts";
import { linksOf } from "../links/start.ts";
import { referenceSection } from "../links/links.ts";
import { amendedBy, contextFor, findDoc, frontMatterText, isIdQuery, plannedMark, rawText, releaseMark, renderContext, renderSearch, search } from "./query.ts";
import { typeNameOf } from "../documents/model.ts";
import { itemsJson } from "../documents/items/report.ts";

/** `canon show`, `search`, `context`: reading the corpus. */

const show = defineCommand({
  meta: { description: "Print a document (rule, decision, change or note) by id" },
  args: { id: { type: "positional", required: true }, json: { type: "boolean", description: "The document and the items its declarations read, as JSON (BR-2550)" } },
  run({ args }) {
    const ws = workspace();
    const { corpus } = corpusOf(ws);
    const doc = findDoc(corpus, args.id);
    if (!doc) {
      // reason: a document only a line's branch has is shown from there, marked with its line (BR-2717, D-207)
      const elsewhere = must(docOnLines(ws.primary, ws.mainline ?? ws.config.main, ws.config.main, String(args.id)));
      if (!elsewhere) fail({ code: "not_found", message: `${args.id} does not exist` });
      if (args.json) return json({ id: String(args.id).toUpperCase(), path: elsewhere.path, line: elsewhere.line.name, raw: elsewhere.text });
      process.stdout.write(`${elsewhere.path}  (line ${elsewhere.line.name})\n\n${elsewhere.text}`);
      return;
    }
    if (args.json) {
      // reason: `--json` is a machine shape: the raw front matter and body stay, so a reader sees the file as written (BR-2550)
      json({ id: doc.id, type: typeNameOf(doc), path: doc.path, front: frontMatterText(ws.root, doc), body: doc.body, items: itemsJson(doc, corpus.types) });
      return;
    }
    // reason: a planned rule is marked so it is not read as implemented (BR-2238, BR-2213)
    process.stdout.write(`${doc.path}${plannedMark(doc) ? `  ${plannedMark(doc).trim()}` : ""}${releaseMark(doc) ? `  ${releaseMark(doc).trim()}` : ""}\n\n${rawText(ws.root, doc)}`);
    for (const d of amendedBy(corpus, doc.id)) say(`partly amended by ${d.id} ${d.title} (${d.path})`); // BR-2140
  },
});

const searchCmd = defineCommand({
  meta: { description: "Search titles, bodies and ids of every document" },
  args: { query: { type: "positional", required: true }, limit: { type: "string", default: "20" }, json: { type: "boolean" } },
  run({ args }) {
    // reason: NaN or 0 would list nothing and report "no match" for a query that has hits (BR-2212, #72)
    if (!/^\d+$/.test(String(args.limit)) || Number(args.limit) <= 0) fail({ code: "invalid", message: `--limit must be a positive integer, got ${JSON.stringify(args.limit)}` });
    const ws = workspace();
    const corpus = corpusOf(ws).corpus;
    const hits = search(corpus, args.query, Number(args.limit));
    const full = hits.filter((h) => h.matched === h.terms).length;
    ws.db.event(ws.actor, "search", null, { query: args.query, results: hits.length, full }); // BR-2134
    if (args.json) return json(hits.map((h) => ({ id: h.doc.id, kind: h.doc.kind, title: h.doc.title, path: h.doc.path, line: h.line, matched: h.matched, terms: h.terms })));
    for (const line of renderSearch(hits, isIdQuery(corpus, args.query))) say(line);
  },
});

const context = defineCommand({
  meta: { description: "Current context for a path, domain or document: domain READMEs, every active rule (by title; --full for the text), related decisions and open changes" },
  args: {
    target: { type: "positional", required: true, description: "Repo path, domain name, or id (C-12, BR-3, D-4)" },
    full: { type: "boolean", description: "Print every rule's full text instead of its title" },
  },
  async run({ args }) {
    const ws = workspace();
    const corpus = corpusOf(ws).corpus;
    // reason: an id that names no document is a typo or a stale reference, unlike a path that may be a new directory (BR-2234)
    if (isIdQuery(corpus, args.target) && !findDoc(corpus, args.target.trim())) fail({ code: "not_found", message: `${args.target} does not exist` });
    const ctx = contextFor(corpus, args.target);
    say(renderContext(ws.root, ctx, { full: Boolean(args.full), target: args.target }));
    // The live rules and decisions most related to the rule or decision asked for, any domain (BR-2387, D-90).
    // With related_pick_command on main, its picks from the fused top 50 come first (BR-2443).
    if (ctx.target && (ctx.target.kind === "rule" || ctx.target.kind === "decision")) {
      const main = git(ws.root, "rev-parse", "--verify", `${ws.config.main}^{commit}`);
      const lines = await relatedSections({ root: ws.root, db: ws.db, actor: ws.actor, main: main.ok ? main.value : err("not_found", `${ws.config.main} does not resolve to a commit`), corpus }, [ctx.target]);
      if (lines.length) say(`${lines.join("\n")}\n`);
    }
    // References both ways, the suspect ones marked (BR-2428); a starting commit that cannot be read is said here and exits 4 at the end.
    let linksFailed: CanonError | undefined;
    if (ctx.target && (ctx.target.kind === "rule" || ctx.target.kind === "decision")) {
      const links = linksOf(ws.root, corpus, ws.config.linksSince);
      if (links.ok) say(referenceSection(corpus, links.value, ctx.target));
      else {
        // reason: a project that has not set links_since yet gets the line, not a failing context; a start that cannot be read exits 4 (BR-2428)
        if (ws.config.linksSince !== undefined) linksFailed = links.error;
        say(`# References\n\ncanon links: ${links.error.message}\n`);
      }
    }
    // Open review notes on what this context covers, shown to whoever is about to change it (BR-2146, D-21).
    const ids = [...(ctx.target && ctx.target.kind !== "change" ? [ctx.target.id] : []), ...ctx.rules.map((r) => r.id), ...ctx.decisions.map((d) => d.id)];
    const notes = openNotes(ws.db, ids);
    if (notes.length) say(`# Open review notes\n\nNot blocking and not changes of their own: handle them when you change the document they name.\n${notes.map((n) => `- ${renderNote(n)}`).join("\n")}\n`);
    // Open review findings attached to what this context covers, each once (BR-2436, D-89).
    const findings = openFindings(ws.db, ids);
    if (findings.length) say(`# Open review findings\n\n${FINDINGS_HINT}\n${findings.map((f) => `- ${renderFinding(f)}`).join("\n")}\n`);
    if (linksFailed) fail(linksFailed);
  },
});

export const queryCommands: DomainCommands = {
  commands: [entry("search", 30, searchCmd), entry("context", 40, context), entry("show", 60, show)],
};
