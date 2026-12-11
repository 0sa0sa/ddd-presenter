# ADR 0017. DateTime を Instant（正規化した ISO 文字列）にする

- 日付: 2026-10-03
- 状態: 採用
- 元: docs/09 §17。本文の「§n」は docs/09 の節番号で、[索引](../09-implementation-decisions.md)から ADR を引ける

TypeScript target の DSL `DateTime` を、JavaScript の `Date` から、UTC に正規化したミリ秒付きの ISO 8601 文字列のブランド型 `Instant`（`"2026-01-08T10:00:00.000Z"`）に変えた。Python の出力は変えていない。移行は docs/product/05-generation-and-architecture.md §8 の「移行メモ（DateTime を Instant に）」。

```ts
export const InstantSchema = z
  .union([z.iso.datetime({ offset: true }), z.date()])
  .transform(/* 不正な日時・範囲外は issue、それ以外は new Date(v).toISOString() */)
  .brand<"Instant">();
export type Instant = z.output<typeof InstantSchema>;
```

- **理由**
  - **不変性**: `Date` は可変で凍結もできず、§16 では入力の複製で半分だけ対処し、Aggregate が返す `Date` は可変という制限が残っていた。文字列は不変なので、検証済みの状態を外から変える経路がなくなり、複製も要らない。
  - **値の等しさ**: 正規化した形が1つしかないので `===` が値の等しさ、文字列の大小が時刻の順になる。生成コードから `getTime()` と、`equals`・`plain` の `Date` の分岐が消え、null になりうる DateTime の `==` も `===` で済む。
  - **JSON がそのまま**: 値そのものが JSON の表現なので、イベントも Entity を持たない Aggregate も `JSON.stringify` → スキーマで同じ値に戻る（生成テストで確かめる）。outbox やドキュメントストアに変換なしで置ける。
  - **Zod の入力と出力の対応**: 出力（`z.output`）が入力（`z.input`、文字列か `Date`）にそのまま渡せる。`X.from({...x})` や `#with` の候補状態がスキーマを何度通っても同じ値になる（冪等）。codec（`z.codec`）も不要。
  - **Python との対応**: Pydantic の `AwareDatetime` も JSON では ISO 8601 の文字列（UTC なら `…T10:00:00Z`、ミリ秒が0なら小数部なし）。バイト単位で同じではないが、どちらも UTC の ISO 8601 で互いに読める。
- **範囲**: 年は UTC で 0001〜9999 に限る。`toISOString()` はこの外で `+010000-…` / `-000001-…` のような符号付き6桁の年を書くので、文字列の順が時刻の順でなくなる。0年は Python の `datetime` が表せない（`datetime.min` は1年）ので、範囲を Python に揃えた。入力の文字列は Zod の正規表現で4桁の年に限られるが、オフセットで境界を越えるもの（`0001-01-01T00:30:00+01:00`）と `Date` の入力は変換後の文字列で確かめる。`addDuration` の結果も `instant()` を通すので、範囲を出れば `ConstraintViolation`。
- **代償**
  - `Date` のメソッドは使えない。書式や日付ライブラリには `toDate(i)` で新しい `Date` を渡す。計算は runtime の `addDuration` / `subtractDuration` / `durationBetween`（DSL の Duration はミリ秒の number のまま）。
  - オフセットは保存しない（`+09:00` で入れても `Z` になる）。これは `Date` のときも同じだった。現地時刻を残したいときは別のフィールドにする。
  - 境界での相互運用: ORM や DB ドライバが返す `Date` はリポジトリの境界で `InstantSchema`（`X.from`）を通す。精度はミリ秒（Python はマイクロ秒）のまま。
- **Temporal を使わない理由**: `Temporal.Instant` は Stage 4 だが Safari が未対応で、polyfill への依存を増やしたくない。JSON の表現も結局 ISO 文字列で、文字列のブランド型なら依存なしで同じ性質（不変・値の等しさ・JSON）が得られる。
- **Date（DSL の `Date`）**: 以前から `LocalDate`（ISO の日付文字列のブランド型）。名前を揃えて `localDateSchema` → `LocalDateSchema`、`plusDays` / `minusDays` → `addDays` / `subtractDays` にした。範囲を超える計算は `ConstraintViolation`。
- **生成テスト**: 期待値は正規化した文字列（`expect(String(stored0.expiresAt)).toBe("2026-01-08T10:00:00.000Z")`）。生成器が同じ規則で正規化できない値だけ実行時に `instant("…")` で作る。`FixedClock` は ISO 文字列を受け取る。Entity のフィールドを持たない Aggregate は、保存された状態が JSON から `X.from` で同じ JSON に戻ることを確かめる（`aggregateViaJson`）。Entity を持つ Aggregate は対象外（Entity のフィールドはインスタンスだけを受け付けるスキーマで、JSON から戻すには Entity のスキーマが入力のオブジェクトも受け付ける必要がある。今回は変えていない）。サンプルの `tests/custom/runtime-guarantees.test.ts` が正規化・範囲・順序・期間の計算・JSON 往復を確かめる。
- **検証**: TypeScript target では `Instant`・`InstantSchema`・`LocalDateSchema` を型名に使えない（`reserved-name`。生成コードが runtime から import するため）。
