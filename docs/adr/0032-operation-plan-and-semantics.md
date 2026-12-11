# ADR 0032. 検査の順と値の意味を core の 1 か所に置く（`OperationPlan` と `SEMANTICS`）

- 日付: 2026-12-11
- 状態: 採用。[ADR 0029](0029-formal-verification.md) の「`declaredErrors` と Z3 の検査は同じ元から作る」を置き換える
- 元: docs/13 §5 の手順 20（ARCH-5、VER-17、VER-18）

## 背景

Factory と Operation が「どの検査をどの順にどの値で行うか」を、Python の生成、TypeScript の生成、Z3 のエンコーダ、Lean の文、両方のプロパティテストが別々に書いていた。ずれた結果、Z3 が「証明」と言った性質を生成コードが破る例が 7 種類あった（VER-1〜7）。

## 決定

- `operationPlan(ca, ag, member, kind)`（`packages/core/src/operation-plan.ts`）が、Factory と Operation の検査の順と、出しうるエラーを返す。順は、`require` のガード、新しい状態を作る値、フィールドの制約、`construct` の Invariant、`transition` だけの Invariant（Operation のみ）、イベント。`recordPlan(owner, root)` は値オブジェクトとエンティティを作るときの検査。
- `SEMANTICS`（`packages/core/src/semantics.ts`）が値の意味を持つ。文字列の長さはコードポイント、割り切れない商は 28 桁で偶数丸め、`round()` は四捨五入、0 での割り算は `ConstraintViolation`、大文字小文字の変換で 1 文字が最大 3 文字になる。
- 両方の生成器がこの計画を出力し、両方のプロパティテストがそのエラーを宣言し、Z3 のエンコーダと Lean の文が計画から証明の対象を作る。証明の前提の文（`PROOF_ASSUMPTIONS`）も `SEMANTICS` から作る。
- `declaredErrors` はなくなった。

## 退けた案

- 各所の実装を残し、テストで一致を確かめる。ずれは見つかるが、直すたびに 5 か所を変える。

## 結果

- 生成コードはバイト単位で変わらない（796 ファイル）。
- 証明の前提の文の 1 行が変わった（長さの文が古く、UTF-16 で数えうると書いていた）。そのため `@ddd/verify` は 0.1.1 になった。
- `semantics.test.ts` が、TS の decimal.js、Python の既定の decimal の文脈、両方の `divide()` が表どおりに動くことを確かめる。
- `differential.test.ts` が、7 つのモデルで証明できた結果ごと（22 件）に、生成した TypeScript へ fast-check の乱数の呼び出しを当て、その検査で断られないことを確かめる。
