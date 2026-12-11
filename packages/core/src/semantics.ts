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
  /**
   * The values an Integer can hold: the safe integers, ±(2^53 - 1) (JavaScript numbers hold them exactly; Zod's `int()`
   * and the Python runtime's `Integer` refuse the others). Every Integer value a target checks (fields, value objects,
   * use case inputs) is refused outside it, so the proofs assume it of arguments and states and check it as part of an
   * Integer field's constraints.
   */
  integer: { min: -(2 ** 53 - 1), max: 2 ** 53 - 1 },
  /** `length()`, `min_length` and `max_length` count Unicode code points (Python `len`, `[...s].length`, Zod 4). */
  stringLength: "code-points",
  decimal: {
    /** Significant digits of a quotient that does not terminate (Python's default context, decimal.js `precision`). */
    precision: 28,
    /** How such a quotient is rounded. */
    quotientRounding: "half-even",
    /** `round(x, places)`: half away from zero. */
    round: "half-up",
    /**
     * `max_digits`, as Pydantic counts (see `maxDigitsRule`): the digits without trailing zeros, zero being one digit;
     * with `decimal_places` too, the whole part has at most `max_digits - decimal_places` digits.
     */
    maxDigits: "pydantic",
  },
  /** `pattern`: the value contains a match (Zod's `regex`, Pydantic's `pattern`); not anchored unless it says so. */
  pattern: "search",
  /** The error a division by zero raises (the runtimes' `divide`). */
  divisionByZero: "ConstraintViolation",
  /**
   * How many code points one code point can become in a normalization step: stripping never makes a string longer,
   * case mapping can (`"ß".upper()` is "SS", `"İ".lower()` is two code points; at most three, Unicode SpecialCasing).
   */
  normalizeGrowth: { strip: 1, lower: 3, upper: 3 } satisfies Record<NormalizeStep, number>,
} as const;

export type CheckPhase = (typeof SEMANTICS.checkOrder)[number];

const LENGTH_JA: Record<(typeof SEMANTICS)["stringLength"], string> = { "code-points": "文字（Unicode のコードポイント）の数" };

/** The proof assumptions, in Japanese (the CLI, the web and the docs show the same list). */
export const PROOF_ASSUMPTIONS = [
  "操作の前の Aggregate は、すべての Invariant とフィールドの制約を満たし、状態のフィールドはたどり着ける値のどれかである（どの手順でそこに来たかは問わない）。",
  "引数と状態の中の値オブジェクト・エンティティは、それ自身の制約と construct の Invariant を満たす（transition だけの Invariant は生成するコードが確かめないので、成り立つとはしない）。",
  `Integer は ±${SEMANTICS.integer.max}（2^53 − 1。両方の生成コードが受け付ける範囲）の整数で、範囲の外の値をフィールドに入れると両方の生成コードが ConstraintViolation にする。計算は正確とする（TypeScript では途中の値がこの範囲を超えると丸められるが、そこは調べない）。Decimal の足し算・引き算・掛け算は正確とし（結果が ${SEMANTICS.decimal.precision} 桁に収まるとする）、割り切れない割り算は生成するコードと同じく ${SEMANTICS.decimal.precision} 桁に丸めた値のどれかとする。割る数が 0 なら ${SEMANTICS.divisionByZero}。decimal_places と max_digits は守る（max_digits は Pydantic の数え方：末尾の 0 は数えず、0 は 1 桁、decimal_places もあれば整数部は max_digits − decimal_places 桁まで）。日時は時刻の数値として扱う。`,
  `文字列は「同じか違うか」と長さだけを見る（前後の空白の除去・大文字小文字の変換の中身は見ない）。pattern は、同じ文字列なら同じ結果とし、中身を照合するのは文字列リテラルだけ（TypeScript の正規表現で照合する）。大文字・小文字への変換は長さが変わりうる（ß → SS）。length()・min_length・max_length は${LENGTH_JA[SEMANTICS.stringLength]}で数える（両方の生成コードと同じ）。`,
  "リストを含む性質は、要素の数に上限を置いて調べる（上限は結果ごとに示す。引数や入れ子のリストも含めて、いちばん少ない枠の数）。上限のない証明ではない。",
  "Use case（読み込み・保存・ほかの Aggregate）・Extension point・時計は対象外。Aggregate の Factory と Operation だけを調べる。",
];

/** The length of `s` as the rule language counts it. */
export function stringLength(s: string): number {
  return [...s].length;
}

/** The most code points one code point can become after `steps` run in turn. */
export function normalizeGrowth(steps: readonly NormalizeStep[]): number {
  return steps.reduce((n, s) => n * SEMANTICS.normalizeGrowth[s], 1);
}

/**
 * `max_digits: n` (with the field's `decimal_places`, if any) as the values it accepts: a value `x` passes exactly when
 * `x = 0` only if `zero`, and for one of the `cases`, `x * 10^places` is a whole number and `|x| < 10^wholeDigits`.
 * A value with `places` decimal places and `w` whole digits (none when `|x| < 1`) has `w + places` digits; Pydantic
 * counts 0 as one digit. With `decimal_places: p`, Pydantic also refuses more than `n - p` whole digits
 * (`decimal_whole_digits`), and `places` runs only to `p` (the field refuses more places anyway); without, to `n`.
 */
export function maxDigitsRule(maxDigits: number, decimalPlaces?: number): { zero: boolean; cases: { places: number; wholeDigits: number }[] } {
  const wholeLimit = decimalPlaces === undefined ? Infinity : Math.max(maxDigits - decimalPlaces, 0);
  const cases = Array.from({ length: Math.min(maxDigits, decimalPlaces ?? Infinity) + 1 }, (_, places) => ({ places, wholeDigits: Math.min(maxDigits - places, wholeLimit) }));
  return { zero: maxDigits >= 1 && wholeLimit >= 1, cases };
}

/** Whether `s` passes `pattern` (`SEMANTICS.pattern`), as the TypeScript target tests it. */
export function matchesPattern(pattern: string, s: string): boolean {
  return new RegExp(pattern).test(s);
}

/**
 * The largest relative error of a rounded quotient, as a fraction `1/d`: half a unit in the last of `precision`
 * significant digits, |q - x/y| <= |x/y| / d.
 */
export function quotientErrorBound(): { num: 1; den: bigint } {
  return { num: 1, den: 2n * 10n ** BigInt(SEMANTICS.decimal.precision - 1) };
}
