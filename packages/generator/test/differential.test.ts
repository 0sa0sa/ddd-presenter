/**
 * "Proven" holds in the generated TypeScript (docs/09 §29, VER-17): for every check Z3 proves can never be the first
 * to fail once a call's guards hold, fast-check runs random factories and operations on the generated aggregates and
 * fails if the code ever refuses a call with that check. A refusal is matched to its check by the error: the class
 * and `details.rule` of an invariant, `details.model` and the issue path of a field constraint, the message of a
 * division by zero. A proof bounded to lists of N elements is only held to calls whose state and arguments have no
 * longer list. The property tests' numbers stay within ±1000; here an Integer or a Decimal without bounds also reaches
 * many digits (max_digits, decimal_places of large values, far bounds), digit boundaries (9999, 10000) included, and an
 * Integer the ends of its range (±(2^53 - 1)).
 */
import { describe, expect, test } from "bun:test";
import { validateModelText, type ContextAnalysis, type ModelIR, type ProofResult } from "@ddd/core";
import { verifyModel } from "@ddd/verify";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { generateTypeScript } from "../src/index.ts";
import { Code, tsString, TsImports } from "../src/typescript/code.ts";
import { TS_API_DEPENDENCIES, TS_DEPENDENCIES, TS_PROPERTY_DEPENDENCIES, TS_SECURITY_DEPENDENCIES } from "../src/typescript/index.ts";
import { TsLayout } from "../src/typescript/layout.ts";
import { aggregateCalls, propertyHelpers } from "../src/typescript/properties.ts";
import { testFile } from "../src/typescript/tests.ts";
import { installDependencies, run, writeProject } from "./ts-project.ts";

const ROOT = join(import.meta.dir, "../../..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const MODELS: [string, string][] = [
  ["order (a value object built for an event, after the state's invariants)", read("packages/verify/test/fixtures/order.ddd.yaml")],
  ["sound (list parameters, 28-digit quotients, division by zero, upper())", read("packages/verify/test/fixtures/sound.ddd.yaml")],
  ["len (length() counts code points)", read("packages/verify/test/fixtures/len.ddd.yaml")],
  ["digits (max_digits, with and without decimal_places)", read("packages/verify/test/fixtures/digits.ddd.yaml")],
  ["pattern (a pattern on parameters, literals and copied values)", read("packages/verify/test/fixtures/pattern.ddd.yaml")],
  ["integers (sums past the Integer range: the state, a list, a value object built for an event)", read("packages/verify/test/fixtures/integers.ddd.yaml")],
  ["ordering (entities, lists, Decimal arithmetic, guards)", read("packages/generator/test/fixtures/ordering.ddd.yaml")],
  ["kitchen-sink (lists, entities, decimals, dates, max_digits)", read("packages/generator/test/fixtures/kitchen-sink.ddd.yaml")],
  ["the example model", read("examples/cleaning-platform/model.ddd.yaml")],
];

/** The same dependency cache as typescript.test.ts. */
const DEPS = installDependencies({ ...TS_DEPENDENCIES, ...TS_API_DEPENDENCIES, ...TS_SECURITY_DEPENDENCIES, ...TS_PROPERTY_DEPENDENCIES }, "ddd-ts-deps");
if (!DEPS.dir) console.warn(`skipping the differential test of the proofs: ${DEPS.reason}`);

/** The model as a TypeScript project tested with bun. */
function asTypeScript(text: string): string {
  const settings = "  target: typescript\n  typescript: { test_runner: bun }\n";
  const t = text.replace(/^ {2}target: \w+\n/m, "").replace(/^ {2}typescript:.*\n(?: {4}.*\n)*/m, "");
  return /^generation:\n/m.test(t) ? t.replace(/^generation:\n/m, `generation:\n${settings}`) : t.replace(/^contexts:/m, `generation:\n${settings}\ncontexts:`);
}

const HELPERS = `
interface Proven {
  id: string;
  call: string;
  kind: string;
  owner: string;
  name: string;
  error: string;
  bound?: number;
}

/** The longest list in \`x\` (an aggregate with its entities and value objects, or a call's arguments). */
function longestList(x: unknown, seen = new Set<unknown>()): number {
  if (x === null || typeof x !== "object" || x instanceof Decimal || seen.has(x)) return 0;
  seen.add(x);
  return Math.max(Array.isArray(x) ? x.length : 0, ...Object.values(x).map((v) => longestList(v, seen)));
}

function within(bound: number | undefined, ...xs: unknown[]): boolean {
  return bound === undefined || xs.every((x) => longestList(x) <= bound);
}

/** ±10^k and the value one unit of the last place nearer 0, for k up to \`digits\` (in units of the last of \`places\` places). */
function digitEdges(digits: number, places: number): bigint[] {
  return Array.from({ length: digits + 1 }, (_, k) => 10n ** BigInt(k + places)).flatMap((n) => [n, n - 1n, -n, 1n - n]);
}

/**
 * An Integer in [lo, hi]; an end at the property tests' ±1000 reaches ±10^9 instead, and the end of the Integer range
 * on that side (±(2^53 - 1), and one unit nearer 0).
 */
function wideInteger(lo: number, hi: number): fc.Arbitrary<number> {
  const [a, b] = [lo === -1000 ? -1e9 : lo, hi === 1000 ? 1e9 : hi];
  const edges = digitEdges(9, 0).map(Number).filter((n) => n >= a && n <= b);
  const max = Number.MAX_SAFE_INTEGER;
  const far = [...(lo === -1000 ? [-max, 1 - max] : []), ...(hi === 1000 ? [max, max - 1] : [])];
  return fc.oneof(fc.integer({ min: lo, max: hi }), fc.integer({ min: a, max: b }), ...(edges.length ? [fc.constantFrom(...edges)] : []), ...(far.length ? [fc.constantFrom(...far)] : []));
}

/** A Decimal's text with \`places\` places, lo..hi in units of the last place; an end at ±1000 reaches ±10^15 instead. */
function wideDecimal(lo: number, hi: number, places: number): fc.Arbitrary<string> {
  const unit = 10 ** places;
  const a = lo === -1000 * unit ? -(10n ** BigInt(15 + places)) : BigInt(lo);
  const b = hi === 1000 * unit ? 10n ** BigInt(15 + places) : BigInt(hi);
  const edges = digitEdges(15, places).filter((n) => n >= a && n <= b);
  const text = (n: bigint) => {
    const s = (n < 0n ? -n : n).toString().padStart(places + 1, "0");
    return (n < 0n ? "-" : "") + (places ? s.slice(0, -places) + "." + s.slice(-places) : s);
  };
  return fc.oneof(fc.integer({ min: lo, max: hi }).map((n) => BigInt(n)), fc.bigInt({ min: a, max: b }), ...(edges.length ? [fc.constantFrom(...edges)] : [])).map(text);
}

/** Whether \`error\` is the refusal of the check \`p\` stands for. */
function refusedBy(error: unknown, p: Proven): boolean {
  if (!(error instanceof Error) || error.name !== p.error) return false;
  const details = (error as { details?: { rule?: string; model?: string; issues?: readonly { path: string }[] } }).details ?? {};
  if (p.kind === "division") return error.message === "Division by zero";
  if (p.kind === "constraint") return details.model === p.owner && (details.issues ?? []).some((i) => i.path === p.name || i.path.startsWith(p.name + "."));
  return details.rule === p.name;
}
`;

/** One test per proven result of the context: random calls never refused by its check. */
function differentialFile(model: ModelIR, ca: ContextAnalysis, proven: ProofResult[]): { path: string; content: string } | undefined {
  const L = new TsLayout(model, ca);
  const module = L.testModule("differential");
  const imp = new TsImports(module);
  imp.namespace("fast-check", "fc");
  imp.value(L.runtime, "Decimal");
  const c = new Code();
  for (const ag of ca.ir.aggregates) {
    const mine = proven.filter((r) => r.context === ca.ir.name && r.aggregate === ag.name);
    if (!mine.length || !ag.factories.length) continue;
    const { steps, cases } = aggregateCalls(L, ag, imp);
    c.line();
    c.block(`describe(${tsString(ag.name)}, () =>`, () => {
      c.line(`const steps = fc.array(fc.oneof(${steps.join(", ")}), { maxLength: 30, size: "medium" });`);
      c.open("const refusals = (p: Proven) =>", () => {
        c.open("fc.property(steps, (run) => {", () => {
          if (ag.operations.length) c.line(`let aggregate: ${ag.name} | undefined;`);
          c.block("for (const step of run)", () => {
            c.line(`const before: unknown = ${ag.operations.length ? "aggregate" : "undefined"};`);
            c.line("try {");
            c.indent(() =>
              c.block("switch (step.kind)", () => {
                for (const cs of cases) {
                  c.line(`case ${tsString(cs.name)}:`);
                  c.indent(() => cs.lines.forEach((l) => c.line(l)));
                }
              }),
            );
            c.line("} catch (error) {");
            c.indent(() => {
              c.block("if (step.kind === p.call && refusedBy(error, p) && within(p.bound, before, step.args))", () => {
                c.line("throw new Error(`${p.call} was refused by ${p.id}, which Z3 proved: ${String(error)}`, { cause: error });");
              });
            });
            c.line("}");
          });
        }, "});");
      }, "");
      const rows = mine.map((r) => ({ id: r.id, call: r.name, kind: r.source.kind, owner: r.source.owner, name: r.source.name, error: r.source.error, ...(r.bound !== undefined ? { bound: r.bound } : {}) }));
      c.line(`const proven: Proven[] = ${JSON.stringify(rows, null, 2).replace(/\n/g, "\n  ")};`);
      c.line("for (const p of proven) test(p.id, () => fc.assert(refusals(p), { numRuns: 200 }));");
    }, ");");
  }
  const body = widen(c.toString());
  if (!body.trim()) return undefined;
  const all = new Code();
  all.line(HELPERS.replace(/\n$/, ""));
  return testFile(L, module, "Differential test of the proofs: no call is refused by a check Z3 proved.", imp, propertyHelpers(body).toString() + all.toString() + body);
}

/** The property tests' number arbitraries (`fc.integer` within ±1000 by default) as `wideInteger` and `wideDecimal`. */
function widen(code: string): string {
  return code
    .replace(/fc\.integer\(\{ min: (-?\d+), max: (-?\d+) \}\)\.map\(\(n\) => \(n \/ \d+\)\.toFixed\((\d+)\)\)/g, "wideDecimal($1, $2, $3)")
    .replace(/fc\.integer\(\{ min: (-?\d+), max: (-?\d+) \}\)/g, "wideInteger($1, $2)");
}

/** The generated project of `source` with one differential test file per context; `edit` changes generated files first. */
async function differentialRun(source: string, edit: (f: { path: string; content: string }) => string = (f) => f.content) {
  const text = asTypeScript(source);
  const r = validateModelText(text);
  expect(r.ok).toBe(true);
  const a = r.analysis!;
  const report = await verifyModel(a, { traceDepth: 0 });
  // A factory's `initial` result is about the next operation, not a refusal of the factory.
  const proven = report.results.filter((x) => x.outcome === "proven" && x.source.kind !== "initial");
  const tests = [...a.contexts.values()].flatMap((ca) => differentialFile(a.model, ca, proven) ?? []);
  const code = generateTypeScript(a, text).files.map((f) => ({ path: f.path, content: edit(f) }));
  const dir = writeProject([...code, ...tests], DEPS.dir!, "ddd-ts-differential-");
  try {
    return { proven, ...run(["bun", "test", ...tests.map((f) => `./${f.path}`)], dir) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.skipIf(!DEPS.dir)("the generated TypeScript never refuses a call with a check Z3 proved (fast-check)", () => {
  test.each(MODELS)("%s", async (_label, source) => {
    const { proven, code, out } = await differentialRun(source);
    expect(proven.length).toBeGreaterThan(0);
    expect(out).toMatch(/\b0 fail/);
    expect(out).toMatch(new RegExp(`\\b${proven.length} pass`));
    expect(code).toBe(0);
  }, 600_000);

  test("a check the code runs earlier than the plan says is caught", async () => {
    // Box.go builds Small(v=k) for its event before checking n <= 10: go(11) now fails on Small.v, which Z3 proved.
    const before = "const aggregate = this.#with({ n: k, s: Small.create({ v: 0 }) });";
    const { code, out } = await differentialRun(MODELS[0]![1], (f) => (f.content.includes(before) ? f.content.replace(before, `Small.create({ v: k });\n    ${before}`) : f.content));
    expect(out).toMatch(/proof:O\.Box\.go\.constraint\.Small\.v/);
    expect(out).toMatch(/\b1 fail/);
    expect(code).not.toBe(0);
  }, 600_000);
});
