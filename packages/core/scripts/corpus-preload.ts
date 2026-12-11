/**
 * `bun test --preload` hook of diagnostics-corpus.ts: appends every model text and multi-file source set the test
 * run parses to $DDD_CORPUS_OUT (JSON lines), so the corpus holds the models written inline in the tests too.
 */
import { mock } from "bun:test";
import { appendFileSync } from "node:fs";
import { join } from "node:path";

const out = process.env.DDD_CORPUS_OUT;
if (out) {
  const src = join(import.meta.dir, "../src");
  const parse = await import(join(src, "parse.ts"));
  const assemble = await import(join(src, "split/assemble.ts"));
  const parseModel = parse.parseModel;
  const parseModelFiles = assemble.parseModelFiles;
  mock.module(join(src, "parse.ts"), () => ({
    ...parse,
    parseModel: (text: string) => {
      appendFileSync(out, JSON.stringify({ text }) + "\n");
      return parseModel(text);
    },
  }));
  mock.module(join(src, "split/assemble.ts"), () => ({
    ...assemble,
    parseModelFiles: (files: Record<string, string>) => {
      appendFileSync(out, JSON.stringify({ files }) + "\n");
      return parseModelFiles(files);
    },
  }));
}
