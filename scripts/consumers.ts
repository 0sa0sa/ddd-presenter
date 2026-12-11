/**
 * Which packages use each module of the shared libraries (`@ddd/core`, `@ddd/board`, `@ddd/review`): `bun scripts/consumers.ts`.
 * A module belongs in the library whose consumers it shares (docs/13 §2.1, ARCH-4). Names are resolved to the module that
 * declares them, so an import through a re-export counts for the declaring module. `--check` fails when an in-repo file still
 * imports a moved name through the deprecated `@ddd/core` re-export, or when a moved module is used by more than one group.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, dirname, resolve } from "node:path";

const root = join(import.meta.dir, "..");
const LIBRARIES = ["core", "board", "review"] as const;
/** Packages that run in the same place count as one consumer group. */
const GROUPS: Record<string, string> = {
  web: "app", server: "app", cli: "app",
  generator: "generate", verify: "generate",
  lsp: "editor", vscode: "editor",
  core: "lang", board: "board", review: "review",
};
/** Modules moved out of core by ARCH-4, with the package they now live in. */
const MOVED: Record<string, string> = {
  discovery: "board", "board-ops": "board", assist: "board", workshop: "board", sync: "board", drawio: "board", facilitator: "board",
  review: "review", proofs: "review",
  queries: "generator", sql: "generator", rulecheck: "generator",
};

type Module = { pkg: string; file: string; name: string };

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((e) => {
    if (e === "node_modules" || e === "dist" || e.startsWith(".")) return [];
    const p = join(dir, e);
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(e) && !e.endsWith(".d.ts") ? [p] : [];
  });

const packagesDir = join(root, "packages");
const packages = readdirSync(packagesDir).filter((p) => statSync(join(packagesDir, p)).isDirectory());
const filesOf = (pkg: string) => ["src", "test", "scripts"].flatMap((d) => {
  const p = join(packagesDir, pkg, d);
  try { return walk(p); } catch { return []; }
});

const moduleName = (pkg: string, file: string) => relative(join(packagesDir, pkg, "src"), file).replace(/\.tsx?$/, "");

/** Every name a library module declares (values and types). Re-exports are not declarations. */
const declared = new Map<string, Module>();
const libFiles = new Map<string, Module>();
for (const pkg of LIBRARIES) {
  for (const file of filesOf(pkg).filter((f) => f.includes(`/${pkg}/src/`))) {
    const mod = { pkg, file, name: moduleName(pkg, file) };
    libFiles.set(file, mod);
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/^export\s+(?:declare\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm))
      if (!declared.has(m[1]!)) declared.set(m[1]!, mod);
    for (const m of text.matchAll(/^export\s+(?:type\s+)?\{([^}]*)\}\s*;/gm))
      for (const part of m[1]!.split(",")) {
        const [local, alias] = part.replace(/^\s*type\s+/, "").trim().split(/\s+as\s+/);
        if (local && !declared.has(alias ?? local)) declared.set(alias ?? local, mod);
      }
  }
}

type Use = { from: string; consumer: string; file: string; via: string; name: string; src: boolean };
const uses: Use[] = [];
const internal = new Map<string, Set<string>>();
const specifier = /(?:import|export)\s+(type\s+)?(\{[^}]*\}|\*\s+as\s+(\w+)|[\w$]+)?\s*(?:,\s*\{[^}]*\})?\s*from\s+"([^"]+)"|import\(\s*"([^"]+)"\s*\)/g;

for (const pkg of packages) {
  for (const file of filesOf(pkg)) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(specifier)) {
      const spec = m[4] ?? m[5]!;
      const lib = spec.match(/^@ddd\/(core|board|review)$/)?.[1];
      if (lib) {
        let names: string[];
        if (m[5]) {
          const after = text.slice(m.index! - 200, m.index!);
          names = [...(after.match(/\{([^}]*)\}\s*=\s*await\s*$/)?.[1] ?? "").split(",")].map((s) => s.split(":")[0]!.trim()).filter(Boolean);
        } else if (m[3]) {
          names = [...text.matchAll(new RegExp(`\\b${m[3]}\\.([A-Za-z_$][\\w$]*)`, "g"))].map((x) => x[1]!);
        } else names = (m[2]?.startsWith("{") ? m[2].slice(1, -1).split(",") : []).map((s) => s.replace(/^\s*type\s+/, "").trim().split(/\s+as\s+/)[0]!).filter(Boolean);
        for (const name of names) {
          const mod = declared.get(name);
          if (mod) uses.push({ from: `${mod.pkg}/${mod.name}`, consumer: pkg, file: relative(root, file), via: lib, name, src: file.includes(`/${pkg}/src/`) });
        }
      } else if (spec.startsWith(".")) {
        const target = resolve(dirname(file), spec);
        const mod = libFiles.get(target) ?? libFiles.get(target + ".ts") ?? libFiles.get(join(target, "index.ts"));
        const self = libFiles.get(file);
        if (!mod) continue;
        const key = `${mod.pkg}/${mod.name}`;
        if (self && self.pkg === mod.pkg) {
          if (!internal.has(key)) internal.set(key, new Set());
          internal.get(key)!.add(self.name);
        } else if (pkg !== mod.pkg) uses.push({ from: key, consumer: pkg, file: relative(root, file), via: "relative", name: "*", src: file.includes(`/${pkg}/src/`) });
      }
    }
  }
}

const modules = [...new Set([...libFiles.values()].map((m) => `${m.pkg}/${m.name}`))].filter((k) => !/\/(index|split\/index)$/.test(k)).sort();
const rows = modules.map((key) => {
  const own = uses.filter((u) => u.from === key);
  const consumers = [...new Set(own.filter((u) => u.src).map((u) => u.consumer))].sort();
  const tests = [...new Set(own.filter((u) => !u.src).map((u) => u.consumer))].filter((c) => !consumers.includes(c)).sort();
  const groups = [...new Set(consumers.map((c) => GROUPS[c] ?? c))].sort();
  return { key, consumers, tests, groups, internal: [...(internal.get(key) ?? [])].sort() };
});

const pad = (s: string, n: number) => s.padEnd(n);
console.log(`${pad("module", 28)} ${pad("used by (src)", 36)} ${pad("groups", 22)} ${pad("tests/scripts only", 22)} imported inside its library by`);
for (const r of rows)
  console.log(`${pad(r.key, 28)} ${pad(r.consumers.join(", ") || "-", 36)} ${pad(r.groups.join(", ") || "-", 22)} ${pad(r.tests.join(", ") || "-", 22)} ${r.internal.join(", ") || "-"}`);

const deprecated = uses.filter((u) => u.via === "core" && !u.from.startsWith("core/"));
const strayMoved = rows.filter((r) => {
  const base = r.key.split("/").slice(1).join("/");
  return MOVED[base] && r.key.startsWith(`${MOVED[base]}/`) && r.groups.length > 1;
});
if (deprecated.length) {
  console.log(`\n${deprecated.length} import(s) of moved names through the deprecated @ddd/core re-export:`);
  for (const u of deprecated) console.log(`  ${u.file}: ${u.name} (now ${u.from})`);
}
if (process.argv.includes("--check") && (deprecated.length || strayMoved.length)) {
  for (const r of strayMoved) console.log(`moved module with more than one consumer group: ${r.key} (${r.groups.join(", ")})`);
  process.exit(1);
}
