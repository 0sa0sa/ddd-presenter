/**
 * Both generated runtimes implement SEMANTICS (core/src/semantics.ts), the table the proofs are built from. The
 * TypeScript runtime configures decimal.js itself; the Python runtime keeps the decimal module's default context.
 */
import { describe, expect, test } from "bun:test";
import { SEMANTICS } from "@ddd/core";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ROUNDING_CONSTANT } from "../src/shared.ts";
import RUNTIME_PY from "../src/python/templates/_runtime.py" with { type: "text" };
import RUNTIME_TS from "../src/typescript/templates/runtime.ts.txt" with { type: "text" };

const VENV = join(import.meta.dir, "../../../examples/cleaning-platform/.venv/bin/python");
const { precision, quotientRounding } = SEMANTICS.decimal;

describe("the generated runtimes implement SEMANTICS", () => {
  test("TypeScript: decimal.js has the precision and the quotient rounding", () => {
    expect(RUNTIME_TS).toContain(`DecimalJs.clone({ precision: ${precision}, rounding: DecimalJs.${ROUNDING_CONSTANT[quotientRounding]} })`);
  });

  test("both runtimes' divide() raise the division-by-zero error", () => {
    expect(RUNTIME_TS).toMatch(new RegExp(`export function divide\\([^]*?if \\(by\\.isZero\\(\\)\\) throw new ${SEMANTICS.divisionByZero}\\(`));
    expect(RUNTIME_PY).toMatch(new RegExp(`def divide\\([^]*?if divisor == 0:\\s+raise ${SEMANTICS.divisionByZero}\\(`));
    expect(RUNTIME_PY).not.toMatch(/getcontext|localcontext|setcontext/);
  });

  test("both runtimes bound an Integer to the safe integers (Zod's int(), the Python runtime's Integer)", () => {
    expect([SEMANTICS.integer.min, SEMANTICS.integer.max]).toEqual([Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]);
    expect(RUNTIME_PY).toContain(`\n_INTEGER_MAX = ${SEMANTICS.integer.max}\n`);
    expect(RUNTIME_PY).toMatch(/if not -_INTEGER_MAX <= value <= _INTEGER_MAX:/);
  });

  test.skipIf(!existsSync(VENV))("Python: the decimal module's default context has the precision and the quotient rounding", () => {
    const r = Bun.spawnSync([VENV, "-c", "import decimal; c = decimal.getcontext(); print(c.prec, c.rounding)"]);
    expect(r.stdout.toString().trim()).toBe(`${precision} ${ROUNDING_CONSTANT[quotientRounding]}`);
  });
});
