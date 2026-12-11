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

const LENGTH_JA: Record<(typeof SEMANTICS)["stringLength"], string> = { "code-points": "文字（Unicode のコードポイント）の数" };

/** The proof assumptions, in Japanese (the CLI, the web and the docs show the same list). */
export const PROOF_ASSUMPTIONS = [
  "操作の前の Aggregate は、すべての Invariant とフィールドの制約を満たし、状態のフィールドはたどり着ける値のどれかである（どの手順でそこに来たかは問わない）。",
  "引数と状態の中の値オブジェクト・エンティティは、それ自身の制約と construct の Invariant を満たす（transition だけの Invariant は生成するコードが確かめないので、成り立つとはしない）。",
  `Integer は上限のない整数として扱う。Decimal の足し算・引き算・掛け算は正確とし（結果が ${SEMANTICS.decimal.precision} 桁に収まるとする）、割り切れない割り算は生成するコードと同じく ${SEMANTICS.decimal.precision} 桁に丸めた値のどれかとする。割る数が 0 なら ${SEMANTICS.divisionByZero}。decimal_places は守る。日時は時刻の数値として扱う。`,
  `文字列は「同じか違うか」と長さだけを見る（pattern・前後の空白の除去・大文字小文字の変換の中身は見ない）。大文字・小文字への変換は長さが変わりうる（ß → SS）。length()・min_length・max_length は${LENGTH_JA[SEMANTICS.stringLength]}で数える（両方の生成コードと同じ）。`,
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
 * The largest relative error of a rounded quotient, as a fraction `1/d`: half a unit in the last of `precision`
 * significant digits, |q - x/y| <= |x/y| / d.
 */
export function quotientErrorBound(): { num: 1; den: bigint } {
  return { num: 1, den: 2n * 10n ** BigInt(SEMANTICS.decimal.precision - 1) };
}
