# ADR 0038. 証明のフィールドの制約は `SEMANTICS` から作り、制約の種類ごとに漏れなく書く

- 日付: 2026-12-11
- 状態: 採用。[ADR 0029](0029-formal-verification.md) の「文字列の中身（pattern）は見ない」と、制約の一部だけを表す扱いを置き換える
- 元: 2026-12 の再設計のレビュー（wave 3 の soundness）

## 背景

Z3 のエンコーダと Lean の文は、フィールドの制約のうち `max_digits` と `pattern` を落としていた。生成するコードが断る値でも「証明」と報告されることがあった。例は `max_digits: 4` のフィールドへの `Meter.set(12345)`、`pattern` のフィールドへの String の引数。両方のターゲットはこれを `ConstraintViolation` にする。Python はさらに、整数部が `max_digits - decimal_places` 桁を超える値も断る。

## 決定

- Z3 のエンコーダ（`packages/verify/src/encode.ts`）と Lean の文（`packages/verify/src/lean.ts`）は、`Constraints` のすべての種類を `switch` で 1 つずつ書く。`switch` は漏れなく書くので、新しい種類を足すと、ここに書くまでコンパイルが通らない。
- `max_digits` は Pydantic の数え方に従う。規則は `semantics.ts` の `maxDigitsRule` の 1 か所にある。末尾の 0 は数えない。0 は 1 桁。`decimal_places` もあれば、整数部は `max_digits - decimal_places` 桁まで。Z3 と Lean はこの規則から式を作る。TypeScript のランタイムの `fitsMaxDigits` も同じ規則に揃えた（前は 0 を桁と数えず、`decimal_places` を見ていなかった）。
- `pattern` は、正規表現ごとの中身のわからない述語にする。同じ文字列なら同じ結果になる。文字列リテラルだけは、TypeScript の `RegExp` で照合して真か偽かを決める（`matchesPattern`。Zod と Pydantic と同じく、一致する部分があればよい）。Lean には中身のない `Matches` を渡す。
- `pattern` だけを持つフィールドにも義務ができる。制約の文（`constraintText`）に `pattern` を出す。
- Integer の `min`・`max` に小数の境界があれば、整数に丸める（`min` は切り上げ、`max` は切り捨て）。`decimal_places` は 10 のべきを正確に使う。

## 退けた案

- `pattern` を Z3 の正規表現の理論で表す。JavaScript と Python の正規表現の方言を Z3 の形に訳す必要があり、訳し違えれば「証明」が嘘になる。リテラルだけを本物の `RegExp` で決めれば、そのずれがない。
- 足りない制約をテストで見張る。新しい種類を足したときに気づけない。

## 結果

- 証明の報告が変わり、`@ddd/verify` は 0.1.2 になった。問い合わせに `max_digits` と `pattern` が入り、制約の文に `pattern` が出る。結果が変わるのは新しいテスト用のモデル（digits、pattern）だけ。
- 差分のテスト（`differential.test.ts`）は、範囲の決まっていない Integer の引数を ±10^9、Decimal を ±10^15 まで広げ、桁の境目（9999、10000）を定数として混ぜる。直す前のエンコーダでは `Meter.set(-10000)`、`Meter.quote(9999999)`、`Sku.rename("aaa")`、`Sku.reset` で落ちた。
- `cross-target.test.ts` が、同じ値オブジェクトを生成した TypeScript と Python で作り、`max_digits` の判定が一致することを確かめる。
