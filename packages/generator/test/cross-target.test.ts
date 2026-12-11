/**
 * The two targets agree on numbers (SEMANTICS in core/src/semantics.ts): the same inputs, built as value objects in
 * the generated TypeScript and the generated Python, are accepted or refused as the table says (one known difference,
 * marked), and the table follows SEMANTICS. Covers `max_digits` (Pydantic's count: trailing zeros do not count, 0 is
 * one digit, the whole part has at most `max_digits - decimal_places` digits) and the Integer range (safe integers,
 * ±(2^53 - 1)).
 */
import { describe, expect, test } from "bun:test";
import { maxDigitsRule, SEMANTICS, validateModelText } from "@ddd/core";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { generate } from "../src/index.ts";
import { TS_API_DEPENDENCIES, TS_DEPENDENCIES, TS_PROPERTY_DEPENDENCIES, TS_SECURITY_DEPENDENCIES } from "../src/typescript/index.ts";
import { installDependencies, run, writeProject } from "./ts-project.ts";

const VENV = join(import.meta.dir, "../../../examples/cleaning-platform/.venv/bin/python");
/** The same dependency cache as typescript.test.ts and differential.test.ts. */
const DEPS = installDependencies({ ...TS_DEPENDENCIES, ...TS_API_DEPENDENCIES, ...TS_SECURITY_DEPENDENCIES, ...TS_PROPERTY_DEPENDENCIES }, "ddd-ts-deps");

const MODEL = (target: "python" | "typescript") => `schema_version: 1
project: crossnum
generation:
  package: crossnum
  target: ${target}
contexts:
  - name: N
    value_objects:
      - name: Max4
        fields:
          - { name: v, type: Decimal, constraints: { max_digits: 4 } }
      - name: Max1
        fields:
          - { name: v, type: Decimal, constraints: { max_digits: 1 } }
      - name: Money62
        fields:
          - { name: v, type: Decimal, constraints: { max_digits: 6, decimal_places: 2 } }
      - name: Fraction44
        fields:
          - { name: v, type: Decimal, constraints: { max_digits: 4, decimal_places: 4 } }
      - name: Whole
        fields:
          - { name: v, type: Integer }
      - name: Count
        fields:
          - { name: v, type: Integer, constraints: { min: 0 } }
      - name: Maybe
        fields:
          - { name: v, type: Integer, required: false }
      - name: Many
        fields:
          - { name: v, type: "List[Integer]" }
`;

const MAX = SEMANTICS.integer.max;
/**
 * [value object, input of its field \`v\` (as JSON: a Decimal as text), accepted]. \`[typescript, python]\` marks the one
 * known difference: with \`max_digits\` equal to \`decimal_places\`, Pydantic accepts a zero written with decimal places
 * (it counts the digits of the value as written and of its normalized form, and a zero normalizes to \`0\`, one whole
 * digit). decimal.js keeps no such form, so TypeScript and the proofs refuse every zero there: stricter, so sound.
 */
const CASES: [string, unknown, boolean | [boolean, boolean]][] = [
  ["Max4", "0", true],
  ["Max4", "9999", true],
  ["Max4", "-9999", true],
  ["Max4", "10000", false],
  ["Max4", "12.34", true],
  ["Max4", "123.45", false],
  ["Max4", "1.2300", true],
  ["Max4", "0.0001", true],
  ["Max4", "0.00001", false],
  ["Max1", "0", true],
  ["Max1", "9", true],
  ["Max1", "0.5", true],
  ["Max1", "10", false],
  ["Money62", "0", true],
  ["Money62", "0.00", true],
  ["Money62", "9999", true],
  ["Money62", "9999.99", true],
  ["Money62", "-9999.99", true],
  ["Money62", "99999", false],
  ["Money62", "-99999", false],
  ["Money62", "10000.5", false],
  ["Money62", "0.01", true],
  ["Money62", "0.001", false],
  ["Fraction44", "0", false],
  ["Fraction44", "0.0", [false, true]],
  ["Fraction44", "0.1234", true],
  ["Fraction44", "-0.5", true],
  ["Fraction44", "1", false],
  ["Whole", 0, true],
  ["Whole", MAX, true],
  ["Whole", -MAX, true],
  ["Whole", MAX + 1, false],
  ["Whole", -(MAX + 1), false],
  ["Whole", 2 ** 60, false],
  ["Count", -1, false],
  ["Count", MAX, true],
  ["Count", MAX + 1, false],
  ["Maybe", null, true],
  ["Maybe", MAX, true],
  ["Maybe", MAX + 1, false],
  ["Many", [1, MAX], true],
  ["Many", [1, MAX + 1], false],
  ["Many", [-(MAX + 1)], false],
];

function files(target: "python" | "typescript") {
  const text = MODEL(target);
  const r = validateModelText(text);
  expect(r.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  return generate(r.analysis!, text).files;
}

const TS_SCRIPT = `
import * as vo from "./src/crossnum/generated/n/domain/value-objects.js";
const cases = JSON.parse(process.argv[2]!) as [string, unknown][];
console.log(JSON.stringify(cases.map(([name, v]) => {
  try {
    (vo as unknown as Record<string, { parse(x: unknown): unknown }>)[name]!.parse({ v });
    return true;
  } catch (error) {
    if (error instanceof Error && error.name === "ConstraintViolation") return false;
    throw error;
  }
})));
`;

const PY_SCRIPT = `
import json, sys
from pydantic import ValidationError
from crossnum.generated._runtime import ConstraintViolation
from crossnum.generated.n.domain import value_objects as vo

def accepted(name, v):
    try:
        getattr(vo, name).model_validate({"v": v})
        return True
    except (ValidationError, ConstraintViolation):
        return False

print(json.dumps([accepted(name, v) for name, v in json.loads(sys.argv[1])]))
`;

function runTypeScript(): boolean[] {
  const dir = writeProject([...files("typescript"), { path: "check.ts", content: TS_SCRIPT }], DEPS.dir!, "ddd-cross-ts-");
  try {
    const r = run(["bun", "check.ts", JSON.stringify(CASES.map(([n, v]) => [n, v]))], dir);
    expect(r.code).toBe(0);
    return JSON.parse(r.out.trim().split("\n").at(-1)!);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runPython(): boolean[] {
  const dir = mkdtempSync(join(tmpdir(), "ddd-cross-py-"));
  try {
    for (const f of [...files("python"), { path: "check.py", content: PY_SCRIPT }]) {
      mkdirSync(dirname(join(dir, f.path)), { recursive: true });
      writeFileSync(join(dir, f.path), f.content);
    }
    const r = run([VENV, "check.py", JSON.stringify(CASES.map(([n, v]) => [n, v]))], dir, { PYTHONPATH: join(dir, "src") });
    expect(r.code).toBe(0);
    return JSON.parse(r.out.trim().split("\n").at(-1)!);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const table = (accepted: boolean[]) => CASES.map(([name, v], i) => `${name}(${JSON.stringify(v)}) ${accepted[i] ? "accepted" : "refused"}`);

/** The field constraints of each value object above, as the table's expectations are checked against SEMANTICS. */
const CONSTRAINTS: Record<string, { maxDigits?: number; decimalPlaces?: number; min?: number }> = {
  Max4: { maxDigits: 4 },
  Max1: { maxDigits: 1 },
  Money62: { maxDigits: 6, decimalPlaces: 2 },
  Fraction44: { maxDigits: 4, decimalPlaces: 4 },
  Count: { min: 0 },
};

/** Whether SEMANTICS accepts \`v\` for the field of \`name\`: \`maxDigitsRule\` for a Decimal, the Integer range for an Integer. */
function semanticsAccepts(name: string, v: unknown): boolean {
  const c = CONSTRAINTS[name] ?? {};
  if (v === null) return true;
  if (Array.isArray(v)) return v.every((x) => semanticsAccepts(name, x));
  if (typeof v === "number") return Math.abs(v) <= SEMANTICS.integer.max && v >= (c.min ?? -Infinity);
  const [, whole, fraction = ""] = /^-?(\d+)(?:\.(\d+))?$/.exec(String(v))!;
  const places = fraction.replace(/0+$/, "").length;
  const units = BigInt(whole + fraction.slice(0, places));
  if (places > (c.decimalPlaces ?? Infinity)) return false;
  const rule = maxDigitsRule(c.maxDigits!, c.decimalPlaces);
  if (units === 0n) return rule.zero;
  return rule.cases.some((r) => places <= r.places && units * 10n ** BigInt(r.places - places) < 10n ** BigInt(r.wholeDigits + r.places));
}

test("the table follows SEMANTICS (maxDigitsRule and the Integer range)", () => {
  expect(CASES.map(([name, v, ok]) => [name, v, typeof ok === "boolean" ? ok : ok[0]])).toEqual(CASES.map(([name, v]) => [name, v, semanticsAccepts(name, v)]));
});

describe.skipIf(!DEPS.dir || !existsSync(VENV))("the generated TypeScript and Python accept the same numbers", () => {
  test("max_digits and the Integer range, at their boundaries", () => {
    const expected = (target: 0 | 1) => table(CASES.map(([, , ok]) => (typeof ok === "boolean" ? ok : ok[target])));
    expect({ typescript: table(runTypeScript()), python: table(runPython()) }).toEqual({ typescript: expected(0), python: expected(1) });
  }, 300_000);
});
