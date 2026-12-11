/**
 * Every check the repo has, in one command: `bun run check` (add `--strict` to fail on any skipped test).
 * A green `bun test` alone can hide suites that skip when a tool is missing (buf, ruff, the venv, PGlite, Lean), so this
 * prints each skipped test by name. Lockfiles that the example scripts rewrite are put back afterwards.
 */
import { $ } from "bun";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const strict = process.argv.includes("--strict");
const node = join(homedir(), ".local/share/mise/installs/node/26.12.1/bin");
const env = {
  ...process.env,
  PATH: `${node}:${process.env.PATH}`,
  BUF: process.env.BUF ?? join(root, "examples/cleaning-platform-ts/node_modules/.bin/buf"),
};
const lockfiles = ["bun.lockb", "examples/cleaning-platform-ts/bun.lockb"].map((p) => join(root, p));
const kept = lockfiles.map((p) => readFileSync(p));

const junit = join(mkdtempSync(join(tmpdir(), "ddd-check-")), "tests.xml");
// The builds come first: the language-server tests run the VS Code bundle and the server tests serve the built Web UI.
const steps: [string, string[]][] = [
  ["typecheck", ["bun", "run", "typecheck"]],
  ["web build", ["bun", "run", "build:web"]],
  ["vscode build", ["sh", "-c", "cd packages/vscode && bun run build"]],
  ["test", ["bun", "test", "packages", "--reporter=junit", `--reporter-outfile=${junit}`]],
  ["example (Python)", ["bun", "run", "verify:example"]],
  ["Python runtime (ruff, mypy)", ["bun", "scripts/check-python-runtime.ts"]],
  ["example (TypeScript)", ["bun", "run", "verify:example:ts"]],
];

let failed = 0;
const skipped: string[] = [];
for (const [name, cmd] of steps) {
  const started = performance.now();
  const r = await $`${cmd}`.cwd(root).env(env).nothrow().quiet();
  const out = r.stdout.toString() + r.stderr.toString();
  const seconds = ((performance.now() - started) / 1000).toFixed(0);
  if (name === "test") skipped.push(...skippedTests(junit));
  if (r.exitCode === 0) console.log(`PASS ${name} (${seconds} s)`);
  else {
    failed++;
    console.log(`FAIL ${name} (${seconds} s)\n${out.split("\n").filter((l) => /fail|error|✗/i.test(l)).slice(0, 30).join("\n")}`);
  }
}
lockfiles.forEach((p, i) => writeFileSync(p, kept[i]!));
rmSync(join(junit, ".."), { recursive: true, force: true });

if (skipped.length) {
  console.log(`\n${skipped.length} skipped test(s), not checked by this run:`);
  for (const s of skipped) console.log(`  - ${s}`);
}
if (failed) process.exit(1);
if (strict && skipped.length) process.exit(2);

/** `file: name` of each skipped test in bun's JUnit report (bun's console output only counts them). */
function skippedTests(file: string): string[] {
  let xml = "";
  try {
    xml = readFileSync(file, "utf8");
  } catch {
    return ["(no JUnit report: the test run did not finish)"];
  }
  const attr = (tag: string, key: string) => tag.match(new RegExp(`${key}="([^"]*)"`))?.[1] ?? "";
  return [...xml.matchAll(/<testcase ([^>]*?)>\s*<skipped\s*\/>/g)].map((m) => `${attr(m[1]!, "file")}: ${attr(m[1]!, "name")}`);
}
