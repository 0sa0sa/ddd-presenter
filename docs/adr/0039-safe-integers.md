# ADR 0039. Integer は両方のターゲットと証明で ±(2^53 − 1) の安全な整数

- 日付: 2026-12-11
- 状態: 採用。[ADR 0029](0029-formal-verification.md) の「Integer は整数」（範囲のない整数）を置き換える
- 元: 2026-12 の再設計のレビュー（wave 3 の numbers）

## 背景

TypeScript の生成コードは Zod の `int()` を使い、±(2^53 − 1) を超える Integer を断る。Python はどんな `int` でも受け付けた。証明は範囲を仮定していなかった。そのため、`Counter.add` は `total` の `min: 0` を守ると証明されたが、生成した TypeScript は `add(2^53 − 2)` のあとの `add(2)` を断った。`bump`・`record`・`score` のように Integer の値を変える操作には、義務が 1 つもなかった。

## 決定

- `SEMANTICS.integer`（`packages/core/src/semantics.ts`）が Integer の範囲を ±(2^53 − 1) と決める。JavaScript の数はこの範囲の整数を正確に持てる。
- Python のランタイムの `Integer` は `Annotated[int, AfterValidator(...)]` で、範囲の外の値を断る。Pydantic のフィールドの注釈はすべてこれを使う。値オブジェクト、エンティティ、Aggregate、コマンド、クエリの引数と項目、イベント、JSON の列。
- `Field(ge=..., le=...)` ではなく `AfterValidator` にした。Pydantic は最後の `ge` だけを残すので、範囲がフィールド自身の `min` を消してしまう。
- 検査の計画では、Integer を持つフィールド（そのもの、Optional、リストの要素）にはすべて制約の検査が付く。制約の文に「Integer: ±9007199254740991」が加わる。イベントの値の中の計算した Integer にも付く（イベントのスキーマが確かめる）。
- Z3 では、新しい Integer の値は範囲の中にあるとし、フィールドの制約に範囲を含める。
- Lean では、`Valid` と制約の命題が範囲を述べ、Integer の引数ごとに範囲を仮定として持つ。Lean が述べるのは Aggregate 自身の制約だけで、組み立てた値オブジェクトやエンティティの制約は仮定にする（Invariant と同じ扱い）。
- 途中の値の計算は正確とみなす。TypeScript では範囲を超えた途中の値が丸められるが、そこは調べない。証明の前提の文にそう書く。

## 退けた案

- 範囲をなくし、TypeScript で `bigint` を使う。生成コードの型と JSON の形が変わり、利用者のコードが壊れる。
- Python は今のまま無制限にし、証明だけ範囲を仮定する。2 つのターゲットで同じ入力の結果が違ったままになる。

## 結果

- 生成器は 0.3.2、`@ddd/verify` は 0.1.3 になった。Python のモデルの Integer のフィールドは `Integer`（ランタイムから import）で注釈される。TypeScript のランタイムに `fitsMaxDigits` が入った（[ADR 0038](0038-proof-constraints-from-semantics.md)）。
- 利用者に見える違いとして、Python の生成コードは ±(2^53 − 1) の外の Integer を検証エラーにする。前は受け付けた。
- 証明の報告では、Integer のフィールドに制約の義務ができ、引数と状態に Integer の範囲が仮定される。テスト用のモデル `integers` が増えた。
- Python のクエリのページングの `limit` も `Integer` になった（生成器 0.3.3）。生成するページの大きさのテストは `limit=2**53` を断ることを確かめる。
