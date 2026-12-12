# ADR 0041. core を `@ddd/board` と `@ddd/review` に分け、`@ddd/core` の古い再 export は次の版で消す

- 日付: 2026-12-11
- 状態: 採用
- 元: docs/13 §2.1、§5（ARCH-4）

## 背景

`@ddd/core` は DSL の構文解析と検証のほかに、ディスカバリーボード、ワークショップ、draw.io、同期、AI の補助と進行役、レビューの質問、フロー図、振る舞いの差分、クエリの計画まで持っていた。使う側はそれぞれ違う。ボードはサーバーと Web だけ、レビューは CLI と Web だけ、クエリの計画は生成器だけが使う。それでも生成器や言語サーバーは、使わないモジュールまで含んだ core に依存していた。

## 決定

- `@ddd/board`（`packages/board`）に移す。`discovery.ts`、`board-ops.ts`、`assist.ts`、`workshop.ts`、`sync.ts`、`drawio.ts`、`facilitator.ts`。使うのはサーバーと Web。
- `@ddd/review`（`packages/review`）に移す。`review.ts`（レビューの質問）、`proofs.ts`（証明の質問と Markdown）、`flows.ts`（フロー図）、`conditions.ts`、`behavior.ts`（振る舞いの差分）。使うのは CLI と Web。
- `planQuery` と `QueryPlan` は `@ddd/generator` の `query-plan.ts` に移す。
- core に残すもの。証明の報告の型、表の対応（`tableOf`）、クエリの検証、`rulecheck`。検証と `ruleUsage` がこれらを使う。
- リポジトリの中の呼び出しは、すべて新しいパッケージから import する。
- `@ddd/core` は、移した名前を `@deprecated` の再 export として 1 版だけ残す。次の版で消す。
- `scripts/consumers.ts` が、共有ライブラリのモジュールごとに、それを使うパッケージを並べる。`bun run check` は `consumers.ts --check` を走らせる。リポジトリの中のファイルが古い `@ddd/core` の再 export から移した名前を import するか、移したモジュールを 2 つ以上の利用者の組が使うと失敗する。

## 退けた案

- 再 export を残さず、すぐに消す。リポジトリの外で `@ddd/core` から import しているコードが、予告なしに壊れる。
- core を 1 つのまま、サブパスの export（`@ddd/core/board`）で分ける。依存は分かれず、生成器はボードのコードを持ったままになる。

## 結果

- 振る舞いは変わらない。生成コードもバイト単位で同じ。
- 新しい import 先は、ボードの関数なら `@ddd/board`、レビューと証明の質問、フロー図、振る舞いの差分なら `@ddd/review`。
- 次の版で、`packages/core/src/index.ts` の `@deprecated` の 2 つの再 export を消す。そのときまでにリポジトリの外の呼び出しを移す。
