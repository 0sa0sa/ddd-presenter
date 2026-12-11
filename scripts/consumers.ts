/**
 * Which packages use each module of the shared libraries (`@ddd/core`, `@ddd/board`, `@ddd/review`), plus the modules
 * ARCH-4 moved into `@ddd/generator`: `bun scripts/consumers.ts [--check]`. A module belongs with the consumers it
 * serves (docs/13 §2.1). Names resolve to the module that declares them, so an import through a barrel counts for the
 * declaring module; a library's own re-exports are not uses.
 *
 * `--check` fails when an in-repo file imports a moved name through the deprecated `@ddd/core` re-exports, or when a
 * moved module is used by more than one consumer group.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const root = join(import.meta.dir, "..");
const packagesDir = join(root, "packages");
const LIBRARIES = ["core", "board", "review"];
/** Modules outside the libraries that ARCH-4 moved there, tracked like library modules. */
const EXTRA = ["generator/src/query-plan.ts"].map((p) => join(packagesDir, p)).filter(existsSync);
/** Packages that run in the same place count as one consumer group. */
const GROUP: Record<string, string> = {
  web: "app", server: "app", cli: "app",
  generator: "generate", verify: "generate",
  lsp: "editor", vscode: "editor",
  core: "lang", board: "board", review: "review",
};
/** Modules moved out of core by ARCH-4, by their new place. */
const MOVED = new Set([
  "board/discovery", "board/board-ops", "board/assist", "board/workshop", "board/sync", "board/drawio", "board/facilitator",
  "review/review", "review/proofs", "review/flows", "review/conditions", "review/behavior",
  "generator/query-plan",
]);

type Module = { pkg: string; file: string; key: string };
type Use = { module: string; consumer: string; file: string; via: string; name: string; src: boolean };

const walk = (dir: string): string[] => {
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return []; }
  return entries.flatMap((e) => {
    if (e === "node_modules" || e === "dist" || e.startsWith(".")) return [];
    const p = join(dir, e);
    return statSync(p).isDirectory() ? walk(p) : /\.tsx?$/.test(e) && !e.endsWith(".d.ts") ? [p] : [];
  });
};
const pkgOf = (file: string) => relative(packagesDir, file).split("/")[0]!;
const isSrc = (file: string) => relative(packagesDir, file).split("/")[1] === "src";
const packages = readdirSync(packagesDir).filter((p) => statSync(join(packagesDir, p)).isDirectory());
const filesOf = (pkg: string) => ["src", "test", "scripts"].flatMap((d) => walk(join(packagesDir, pkg, d)));

const tracked = new Map<string, Module>();
for (const file of [...LIBRARIES.flatMap((l) => walk(join(packagesDir, l, "src"))), ...EXTRA]) {
  const pkg = pkgOf(file);
  tracked.set(file, { pkg, file, key: `${pkg}/${relative(join(packagesDir, pkg, "src"), file).replace(/\.tsx?$/, "")}` });
}
const declared = new Map<string, Module>();
for (const mod of tracked.values()) {
  const text = readFileSync(mod.file, "utf8");
  for (const m of text.matchAll(/^export\s+(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm))
    if (!declared.has(m[1]!)) declared.set(m[1]!, mod);
}

const uses: Use[] = [];
const internal = new Map<string, Set<string>>();
const reexports: { file: string; spec: string; names: number }[] = [];
const statement = /(import|export)\s+(?:type\s+)?(\{[^}]*\}|\*\s+as\s+(\w+)|[\w$]+)?\s*(?:,\s*\{[^}]*\})?\s*from\s+"([^"]+)"|import\(\s*"([^"]+)"\s*\)/g;
const namesIn = (list: string) => list.slice(1, -1).split(",").map((s) => s.replace(/^\s*type\s+/, "").trim().split(/\s+as\s+/)[0]!).filter(Boolean);

for (const pkg of packages) {
  for (const file of filesOf(pkg)) {
    const text = readFileSync(file, "utf8");
    const self = tracked.get(file);
    for (const m of text.matchAll(statement)) {
      const spec = m[4] ?? m[5]!;
      const lib = spec.match(/^@ddd\/(core|board|review)$/)?.[1];
      if (lib) {
        if (m[1] === "export" && self) {
          reexports.push({ file: relative(root, file), spec, names: namesIn(m[2]!).length });
          continue;
        }
        let names: string[];
        if (m[5]) names = (text.slice(Math.max(0, m.index! - 200), m.index!).match(/\{([^}]*)\}\s*=\s*await\s*$/)?.[1] ?? "").split(",").map((s) => s.split(":")[0]!.trim()).filter(Boolean);
        else if (m[3]) names = [...text.matchAll(new RegExp(`\\b${m[3]}\\.([A-Za-z_$][\\w$]*)`, "g"))].map((x) => x[1]!);
        else names = m[2]?.startsWith("{") ? namesIn(m[2]) : [];
        for (const name of names) {
          const mod = declared.get(name);
          if (mod) uses.push({ module: mod.key, consumer: pkg, file: relative(root, file), via: lib, name, src: isSrc(file) });
        }
      } else if (spec.startsWith(".")) {
        const target = resolve(dirname(file), spec);
        const mod = tracked.get(target) ?? tracked.get(`${target}.ts`) ?? tracked.get(join(target, "index.ts"));
        if (!mod) continue;
        if (pkg === mod.pkg && (self || isSrc(file))) {
          if (!internal.has(mod.key)) internal.set(mod.key, new Set());
          internal.get(mod.key)!.add(relative(join(packagesDir, pkg, "src"), file).replace(/\.tsx?$/, ""));
        } else if (pkg !== mod.pkg) uses.push({ module: mod.key, consumer: pkg, file: relative(root, file), via: "relative", name: "*", src: isSrc(file) });
      }
    }
  }
}

const rows = [...new Set([...tracked.values()].map((m) => m.key))]
  .filter((k) => !/(^|\/)index$/.test(k))
  .sort()
  .map((key) => {
    const own = uses.filter((u) => u.module === key);
    const consumers = [...new Set(own.filter((u) => u.src).map((u) => u.consumer))].sort();
    const tests = [...new Set(own.filter((u) => !u.src).map((u) => u.consumer))].filter((c) => !consumers.includes(c)).sort();
    const groups = [...new Set(consumers.map((c) => GROUP[c] ?? c))].sort();
    return { key, consumers, tests, groups, internal: [...(internal.get(key) ?? [])].sort() };
  });

const pad = (s: string, n: number) => s.padEnd(n);
console.log(`${pad("module", 26)} ${pad("used by (src)", 34)} ${pad("groups", 26)} ${pad("tests/scripts only", 22)} imported inside its package by`);
for (const r of rows)
  console.log(`${pad(r.key + (MOVED.has(r.key) ? " *" : ""), 26)} ${pad(r.consumers.join(", ") || "-", 34)} ${pad(r.groups.join(", ") || "-", 26)} ${pad(r.tests.join(", ") || "-", 22)} ${r.internal.join(", ") || "-"}`);
console.log("\n* moved out of core by ARCH-4");
for (const r of reexports) console.log(`re-export: ${r.file} re-exports ${r.names} names from ${r.spec}`);

const deprecated = uses.filter((u) => u.via === "core" && !u.module.startsWith("core/"));
const spread = rows.filter((r) => MOVED.has(r.key) && r.groups.length > 1);
for (const u of deprecated) console.log(`moved name imported through @ddd/core: ${u.file}: ${u.name} (declared in ${u.module})`);
for (const r of spread) console.log(`moved module with more than one consumer group: ${r.key} (${r.groups.join(", ")})`);
if (process.argv.includes("--check") && (deprecated.length || spread.length)) process.exit(1);
