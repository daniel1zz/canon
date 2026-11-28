import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineCommand } from "citty";
import { corpusOf, entry, fail, say, workspace, type DomainCommands } from "../../../invocation/command.ts";
import { findDoc } from "../../query/query.ts";
import { refuseOnGuardedMain } from "../guarded.ts";
import { typeNameOf } from "../model.ts";
import { rewriteDocument } from "./rewrite.ts";

/** `canon rewrite <id>` (BR-2664): one document into its type's declared form, when it is touched; never every document at once (D-144). */
const rewrite = defineCommand({
  meta: { description: "Turn one document into its type's declared form: add the markers canon is sure of, list the items a person must mark (commit the file with your change)" },
  args: { id: { type: "positional", required: true, description: "The document, e.g. D-12 or BR-40" } },
  run({ args }) {
    const ws = workspace();
    const { corpus } = corpusOf(ws);
    const doc = findDoc(corpus, String(args.id));
    if (!doc) fail({ code: "not_found", message: `${args.id} does not exist` });
    // reason: a file written in a guarded main checkout could not be committed and would block every landing (BR-2664)
    refuseOnGuardedMain(ws, "rewritten", doc.id);
    const type = corpus.types.find((t) => t.name === typeNameOf(doc));
    const path = join(ws.root, doc.path);
    const file = readFileSync(path, "utf8");
    const done = rewriteDocument(file, type?.name ?? "", type?.items ?? {});
    if (done.text !== file) {
      writeFileSync(path, done.text);
      say(`${doc.id}: converted ${done.converted} item(s) (${doc.path}; commit it with your change)`);
    } else say(`${doc.id}: nothing to convert`);
    for (const l of done.listed) say(`  ${l.section} item ${JSON.stringify([...l.raw].slice(0, 40).join(""))} ${l.reason}`);
    if (done.listed.length > 0) say(`${done.listed.length} item(s) need a person: write their markers by hand`);
  },
});

export const itemCommands: DomainCommands = { commands: [entry("rewrite", 65, rewrite)] };
