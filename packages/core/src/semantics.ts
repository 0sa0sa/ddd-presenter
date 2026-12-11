/**
 * What the values of the rule language mean, in one table (docs/13 §2.4). Both generated runtimes implement it, and the
 * proofs (the Z3 encoding, the Lean translation and the assumptions a report states) are built from it, so a proof
 * talks about the code that runs.
 */
import type { NormalizeStep } from "./ir.ts";

export const SEMANTICS = {
  /**
   * The order a factory or an operation runs its checks; the first one that fails is the error raised (see
   * `operationPlan`): the require guards, the values the new state is built from (the value objects and entities
   * they build check themselves), the new state's field constraints, its construct invariants, its transition-only
   * invariants (operations only), then the events (built from the checked new state).
   */
  checkOrder: ["guard", "build", "field-constraint", "construct-invariant", "transition-invariant", "event"],
  /** `length()`, `min_length` and `max_length` count Unicode code points (Python `len`, `[...s].length`, Zod 4). */
  stringLength: "code-points",
  decimal: {
    /** Significant digits of a quotient that does not terminate (Python's default context, decimal.js `precision`). */
    precision: 28,
    /** How such a quotient is rounded. */
    quotientRounding: "half-even",
    /** `round(x, places)`: half away from zero. */
    round: "half-up",
  },
  /** The error a division by zero raises (the runtimes' `divide`). */
  divisionByZero: "ConstraintViolation",
  /**
   * How many code points one code point can become in a normalization step: stripping never makes a string longer,
   * case mapping can (`"ß".upper()` is "SS", `"İ".lower()` is two code points; at most three, Unicode SpecialCasing).
   */
  normalizeGrowth: { strip: 1, lower: 3, upper: 3 } satisfies Record<NormalizeStep, number>,
} as const;

export type CheckPhase = (typeof SEMANTICS.checkOrder)[number];

/** The length of `s` as the rule language counts it. */
export function stringLength(s: string): number {
  return [...s].length;
}

/** The most code points one code point can become after `steps` run in turn. */
export function normalizeGrowth(steps: readonly NormalizeStep[]): number {
  return steps.reduce((n, s) => n * SEMANTICS.normalizeGrowth[s], 1);
}

/**
 * The largest relative error of a rounded quotient, as a fraction `1/d`: half a unit in the last of `precision`
 * significant digits, |q - x/y| <= |x/y| / d.
 */
export function quotientErrorBound(): { num: 1; den: bigint } {
  return { num: 1, den: 2n * 10n ** BigInt(SEMANTICS.decimal.precision - 1) };
}
