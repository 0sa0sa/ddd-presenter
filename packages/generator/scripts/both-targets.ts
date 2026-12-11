/**
 * Generated code of every model on disk in both targets, whatever target the model names. The core golden script
 * generates each model in its own target only, so a TypeScript-only path of a fixture written for Python (an
 * anticorruption layer, say) would change unseen; a refactor of the shared generator plans must leave this
 * byte-identical too.
 *
 *   bun packages/generator/scripts/both-targets.ts record <dir>
 *   bun packages/generator/scripts/both-targets.ts compare <dir>   exit 1 on any difference
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { validateModelText } from "@ddd/core";
import { generate } from "../src/index.ts";

const ROOT = join(import.meta.dir, "../../..");
const [mode, dir] = process.argv.slice(2);

function files(d: string, keep: (name: string) => boolean, skip = (name: string) => name === "node_modules" || name.startsWith("."), found: string[] = []): string[] {
  for (const name of readdirSync(d)) {
    if (skip(name)) continue;
    const p = join(d, name);
    if (statSync(p).isDirectory()) files(p, keep, skip, found);
    else if (keep(name)) found.push(p);
  }
  return found.sort();
}

const now = new Map<string, string>();
for (const file of [...files(join(ROOT, "examples"), (n) => n.endsWith(".ddd.yaml")), ...files(join(ROOT, "packages"), (n) => n.endsWith(".ddd.yaml"))]) {
  const text = readFileSync(file, "utf8");
  const r = validateModelText(text);
  if (!r.ok || !r.analysis) continue;
  for (const target of ["python", "typescript"] as const) {
    for (const f of generate(r.analysis, text, target).files) now.set(`${relative(ROOT, file)}/${target}/${f.path}`, f.content);
  }
}

if (mode === "record") {
  rmSync(dir!, { recursive: true, force: true });
  for (const [p, content] of now) {
    mkdirSync(dirname(join(dir!, p)), { recursive: true });
    writeFileSync(join(dir!, p), content);
  }
  console.log(`${now.size} files recorded`);
} else if (mode === "compare") {
  const before = new Map(existsSync(dir!) ? files(dir!, () => true, () => false).map((p) => [relative(dir!, p), readFileSync(p, "utf8")] as const) : []);
  const differ = [...new Set([...before.keys(), ...now.keys()])].filter((p) => before.get(p) !== now.get(p)).sort();
  for (const p of differ.slice(0, 20)) console.log(`differs: ${p}`);
  console.log(differ.length ? `${differ.length} of ${now.size} files differ` : `all ${now.size} files are identical`);
  process.exit(differ.length ? 1 : 0);
} else {
  console.error("usage: both-targets.ts record|compare <dir>");
  process.exit(2);
}
