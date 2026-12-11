/**
 * The diagnostics corpus: every diagnostic of every model the repository has (examples, fixtures, and the models the
 * test suites parse inline), for checking that a refactor of the validator changes none of them.
 *
 *   bun packages/core/scripts/diagnostics-corpus.ts harvest <inputs.jsonl>   run `bun test packages` and keep each model it parses
 *   bun packages/core/scripts/diagnostics-corpus.ts record <inputs.jsonl> <out.json>
 *   bun packages/core/scripts/diagnostics-corpus.ts compare <inputs.jsonl> <out.json>   exit 1 on any difference
 */
import { $ } from "bun";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { validateModelText } from "../src/validate.ts";
import { validateModelFiles } from "../src/split/assemble.ts";
import type { Diagnostic } from "../src/diagnostics.ts";

type Input = { text: string } | { files: Record<string, string> };

const ROOT = join(import.meta.dir, "../../..");
const [mode, inputsFile, outFile] = process.argv.slice(2);

function onDisk(): Input[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name.startsWith(".")) continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith(".ddd.yaml")) found.push(p);
    }
  };
  walk(join(ROOT, "examples"));
  walk(join(ROOT, "packages"));
  return found.sort().map((p) => ({ text: readFileSync(p, "utf8") }));
}

function inputs(): Input[] {
  const seen = new Set<string>();
  const all: Input[] = [];
  const lines = existsSync(inputsFile!) ? readFileSync(inputsFile!, "utf8").split("\n").filter(Boolean) : [];
  for (const x of [...onDisk().map((i) => JSON.stringify(i)), ...lines]) {
    if (seen.has(x)) continue;
    seen.add(x);
    all.push(JSON.parse(x));
  }
  return all;
}

const shape = (d: Diagnostic) => ({
  code: d.code,
  severity: d.severity,
  message: d.message,
  path: d.path,
  file: d.file,
  line: d.line,
  column: d.column,
  element: d.element,
  hint: d.hint,
});

function diagnosticsOf(i: Input): unknown {
  try {
    const r = "text" in i ? validateModelText(i.text) : validateModelFiles(i.files);
    return { ok: r.ok, diagnostics: r.diagnostics.map(shape) };
  } catch (e) {
    return { threw: String(e) };
  }
}

function record(): string[] {
  return inputs().map((i) => JSON.stringify(diagnosticsOf(i)));
}

if (mode === "harvest") {
  rmSync(inputsFile!, { force: true });
  await $`bun test packages --preload ${join(import.meta.dir, "corpus-preload.ts")}`.cwd(ROOT).env({ ...process.env, DDD_CORPUS_OUT: inputsFile! }).nothrow().quiet();
  console.log(`${inputs().length} distinct models in ${relative(process.cwd(), inputsFile!)}`);
} else if (mode === "record") {
  const rows = record();
  writeFileSync(outFile!, rows.join("\n") + "\n");
  console.log(`${rows.length} models, ${rows.reduce((n, r) => n + (JSON.parse(r).diagnostics?.length ?? 0), 0)} diagnostics`);
} else if (mode === "compare") {
  const before = readFileSync(outFile!, "utf8").split("\n").filter(Boolean);
  const now = record();
  const all = inputs();
  let bad = 0;
  for (let i = 0; i < Math.max(before.length, now.length); i++) {
    if (before[i] === now[i]) continue;
    if (bad++ < 5) console.log(`model ${i}: ${JSON.stringify(all[i]).slice(0, 200)}\n  before ${before[i]?.slice(0, 600)}\n  now    ${now[i]?.slice(0, 600)}`);
  }
  console.log(bad ? `${bad} of ${now.length} models differ` : `all ${now.length} models have the same diagnostics`);
  process.exit(bad ? 1 : 0);
} else {
  console.error("usage: diagnostics-corpus.ts harvest|record|compare <inputs.jsonl> [out.json]");
  process.exit(2);
}
