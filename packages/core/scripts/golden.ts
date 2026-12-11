/**
 * Golden output of every model on disk (the examples and the test fixtures): the generated code, the multi-file form,
 * the review questions, the flow diagrams, the state machines, the proof report and the Lean project. A refactor of
 * the analysis must leave all of it byte-identical.
 *
 *   bun packages/core/scripts/golden.ts record <dir>
 *   bun packages/core/scripts/golden.ts compare <dir>   exit 1 on any difference
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { flowsMarkdown, reviewMarkdown, reviewQuestions } from "@ddd/review";
import { splitModelText, stateMachines, validateModelText } from "@ddd/core";
import { generate } from "@ddd/generator";
import { leanProject, verifyModel } from "@ddd/verify";

const ROOT = join(import.meta.dir, "../../..");
const [mode, dir] = process.argv.slice(2);

function models(): string[] {
  const found: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      if (name === "node_modules" || name.startsWith(".")) continue;
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith(".ddd.yaml")) found.push(p);
    }
  };
  walk(join(ROOT, "examples"));
  walk(join(ROOT, "packages"));
  return found.sort();
}

async function outputs(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const file of models()) {
    const label = relative(ROOT, file);
    const text = readFileSync(file, "utf8");
    const r = validateModelText(text);
    if (!r.analysis) throw new Error(`${label} does not analyse`);
    const a = r.analysis;
    const put = (name: string, content: string) => out.set(`${label}/${name}`, content);
    if (r.ok) for (const f of generate(a, text).files) put(`generated/${f.path}`, f.content);
    for (const [p, content] of Object.entries(splitModelText(text).files)) put(`split/${p}`, content);
    put("review.md", reviewMarkdown(a.model.project, reviewQuestions(a), { key: true }));
    put("flows.md", flowsMarkdown(a.model, a));
    put("statemachines.json", JSON.stringify(stateMachines(a), null, 1));
    if (r.ok) {
      const report = await verifyModel(a);
      put("proofs.json", JSON.stringify(report, (k, v: unknown) => (k === "ms" || k === "elapsedMs" || k === "generatedAt" ? undefined : v), 1));
      for (const [p, content] of Object.entries(leanProject(a, report).files)) put(`lean/${p}`, content);
    }
  }
  return out;
}

const now = await outputs();
if (mode === "record") {
  rmSync(dir!, { recursive: true, force: true });
  for (const [p, content] of now) {
    mkdirSync(dirname(join(dir!, p)), { recursive: true });
    writeFileSync(join(dir!, p), content);
  }
  console.log(`${now.size} files recorded`);
} else if (mode === "compare") {
  const before = new Map<string, string>();
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else before.set(relative(dir!, p), readFileSync(p, "utf8"));
    }
  };
  if (existsSync(dir!)) walk(dir!);
  const differ = [...new Set([...before.keys(), ...now.keys()])].filter((p) => before.get(p) !== now.get(p)).sort();
  for (const p of differ.slice(0, 20)) console.log(`differs: ${p}`);
  console.log(differ.length ? `${differ.length} of ${now.size} files differ` : `all ${now.size} files are identical`);
  process.exit(differ.length ? 1 : 0);
} else {
  console.error("usage: golden.ts record|compare <dir>");
  process.exit(2);
}
