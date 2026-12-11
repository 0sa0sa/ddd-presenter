# ADR 0036. TS の整形は `format.ts` のまま、Lean と `--prove` は実験的（持ち主が確認）

- 日付: 2026-12-11
- 状態: 決めた（2026-12-11 に持ち主が確認）。持ち主が Prettier や Lean の削除を選べば、新しい ADR で置き換える（docs/13 §4.3、§4.4、§5 の手順 31）
- 元: docs/13 §4.3・§4.4（TS-9、ARCH-14）

## 背景

- TS 生成は自前の整形 `format.ts`（1,572 行）を使う。本物の Prettier 3 を例の生成 `.ts` 72 ファイルにかけても、変わるファイルは 0 だった。替えると `generate()` が async になり、約 8 MB の依存が増える。
- `ddd verify --lean/--prove` は Lean のツールチェーンと Claude Code が要る。記録された実行では 6 定理のうち 4 を証明した。この環境では Lean を動かすテストを飛ばし、prover は偽物でしか試していない。

## 決定

- 整形は `format.ts` のまま。`prettier --check` に落ちるモデルが出たとき、または生成を async にするときに Prettier に替える。
- Lean と `--prove` は実験的。CLI のヘルプにそう書く。`bun run check` は Lean を動かすテストを「想定した飛ばし」として理由つきで出し、`--strict` でもそれだけでは失敗にしない。Lean のない部分（定理の文を作る、証明文を拒む、`#print axioms` の読み取り）のテストは今までどおり走る。
- Z3 の証明、`ddd changes`、プロパティテストは製品の機能のまま。

## 退けた案

- `ddd experimental prove` に移す。CLI の形が変わり、使っている人の手順が壊れる。
- Lean を削除する。持ち主の判断が要る。

## 結果

- 利用者に見える違いは CLI のヘルプの 2 行だけ。
- Lean を動かすには `DDD_LEAN=/path/to/lean` を設定してテストを走らせる。
