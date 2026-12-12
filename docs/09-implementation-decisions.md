# 09. 実装の決定（ADR の索引）

実装で決めたことは `docs/adr/` に 1 ファイル 1 決定で書く。ADR は書いたあと変えない。決定を変えるときは新しい ADR を書き、古い ADR の「状態」から新しい ADR を指す。

今どう動くかは ADR ではなくリファレンスに書く。DSL は [reference/dsl.md](reference/dsl.md)、生成されるコードは [reference/generated-code.md](reference/generated-code.md)、Web とボードの使い方は [reference/discovery-and-editing.md](reference/discovery-and-editing.md)。

このファイルは以前、時系列の決定の記録だった（29 節）。コードのコメントや古い文書の「docs/09 §n」は、次の表の §n の ADR を指す。ADR 0001〜0029 は元の節の本文をそのまま移し、「状態」に後の変更を足した。ADR 0030 からは 2026-12 の見直しでの決定。

| docs/09 | ADR | 決めたこと | 日付 | 状態 |
|---|---|---|---|---|
| §1 | [ADR 0001](adr/0001-technology.md) | 技術選定 | 2026-09-27 | 採用 |
| §2 | [ADR 0002](adr/0002-dsl-schema-v1.md) | DSL（schema_version: 1）の決定 | 2026-09-27 | 採用 |
| §3 | [ADR 0003](adr/0003-generation-contract.md) | 生成契約の決定 | 2026-09-27 | 採用 |
| §4 | [ADR 0004](adr/0004-web.md) | Web（Phase 2）の決定 | 2026-09-27 | 一部置き換え |
| §5 | [ADR 0005](adr/0005-discovery-board.md) | ディスカバリーボード | 2026-09-27 | 一部置き換え |
| §6 | [ADR 0006](adr/0006-prediction-and-ai-proposals.md) | 予測と AI の提案 | 2026-09-27 | 採用 |
| §7 | [ADR 0007](adr/0007-policies-and-context-map.md) | ポリシーとコンテキストマップ | 2026-09-27 | 採用 |
| §8 | [ADR 0008](adr/0008-workshop-and-board-sync.md) | ワークショップの進行と、ボードとモデルの同期 | 2026-09-28 | 一部置き換え |
| §9 | [ADR 0009](adr/0009-drawio.md) | draw.io の読み込みと書き出し | 2026-09-29 | 採用 |
| §10 | [ADR 0010](adr/0010-qa-fixes-generation-cli.md) | QA 指摘の修正（生成と CLI） | 2026-10-03 | 採用 |
| §11 | [ADR 0011](adr/0011-security-hardening.md) | セキュリティの強化 | 2026-10-03 | 採用 |
| §12 | [ADR 0012](adr/0012-expressions-arithmetic-time-collections.md) | 式の拡張（算術・時間・コレクション） | 2026-10-03 | 採用 |
| §13 | [ADR 0013](adr/0013-data-preservation.md) | データ保全 | 2026-10-03 | 一部置き換え |
| §14 | [ADR 0014](adr/0014-typescript-zod.md) | TypeScript（Zod）の生成 | 2026-10-03 | 採用 |
| §15 | [ADR 0015](adr/0015-python-best-practices.md) | 生成コードのベストプラクティス（Python / Pydantic） | 2026-10-03 | 採用 |
| §16 | [ADR 0016](adr/0016-typescript-best-practices.md) | 生成コードのベストプラクティス（TypeScript / Zod） | 2026-10-03 | 採用 |
| §17 | [ADR 0017](adr/0017-datetime-as-instant.md) | DateTime を Instant（正規化した ISO 文字列）にする | 2026-10-03 | 採用 |
| §18 | [ADR 0018](adr/0018-tanstack-query-client.md) | TanStack Query クライアントの生成（TkDodo のベストプラクティス） | 2026-10-04 | 採用 |
| §19 | [ADR 0019](adr/0019-queries-search-paging.md) | 読み取り: 一覧・trigram 検索・トークン方式のページング | 2026-10-06 | 採用 |
| §20 | [ADR 0020](adr/0020-auth-and-rate-limits.md) | 認証・認可・レート制限の生成 | 2026-10-06 | 採用 |
| §21 | [ADR 0021](adr/0021-query-authorization.md) | クエリの認可 | 2026-10-06 | 採用 |
| §22 | [ADR 0022](adr/0022-multi-tenancy-and-rbac.md) | マルチテナントと RBAC の拡張 | 2026-10-12 | 採用 |
| §23 | [ADR 0023](adr/0023-architecture-diagram.md) | アーキテクチャ図 | 2026-10-12 | 一部置き換え |
| §24 | [ADR 0024](adr/0024-multi-file-format.md) | 複数ファイル形式: `.proto` / `.domain` / `.flow` | 2026-10-13 | 一部置き換え |
| §25 | [ADR 0025](adr/0025-connect-protocol.md) | Connect プロトコル（`generation.typescript.api.connect`） | 2026-10-13 | 一部置き換え |
| §26 | [ADR 0026](adr/0026-ai-facilitator.md) | AI 進行役（ディスカバリーボードのチャット） | 2026-10-14 | 採用 |
| §27 | [ADR 0027](adr/0027-state-check-and-pm-review.md) | 状態の網羅検査とプロダクトマネージャーのレビュー | 2026-10-14 | 採用 |
| §28 | [ADR 0028](adr/0028-flow-diagrams.md) | フロー図のレビューと、図からの `.flow` の編集 | 2026-10-20 | 採用 |
| §29 | [ADR 0029](adr/0029-formal-verification.md) | 形式検証: Z3 の証明と反例、プロパティテスト、Lean の証明、振る舞いの差分 | 2026-10-24 | 一部置き換え |
|  | [ADR 0030](adr/0030-board-saves-as-operations.md) | ボードを項目単位の操作で保存する | 2026-12-11 | 採用 |
|  | [ADR 0031](adr/0031-domain-diagram-as-architecture-level.md) | ドメイン図をアーキテクチャ図の段にする | 2026-12-11 | 採用 |
|  | [ADR 0032](adr/0032-operation-plan-and-semantics.md) | 検査の順と値の意味を core の 1 か所に置く（`OperationPlan` と `SEMANTICS`） | 2026-12-11 | 採用 |
|  | [ADR 0033](adr/0033-service-plan.md) | 生成するものを 1 か所で決め、両ターゲットの輸送を 1 つの計画から作る | 2026-12-11 | 採用 |
|  | [ADR 0034](adr/0034-stored-proofs.md) | 重い処理はジョブにし、証明の結果を版ごとに保存する | 2026-12-11 | 採用 |
|  | [ADR 0035](adr/0035-yaml-stays-canonical.md) | 正とする DSL の形式は YAML のまま（持ち主が確認） | 2026-12-11 | 決めた（持ち主が確認） |
|  | [ADR 0036](adr/0036-keep-format-ts-lean-experimental.md) | TS の整形は `format.ts` のまま、Lean と `--prove` は実験的（持ち主が確認） | 2026-12-11 | 決めた（持ち主が確認） |
|  | [ADR 0037](adr/0037-symbol-index-and-recovering-parsers.md) | 名前の変更は記号の索引で、複数ファイル形式の構文解析は回復する | 2026-12-11 | 採用 |
|  | [ADR 0038](adr/0038-proof-constraints-from-semantics.md) | 証明のフィールドの制約は `SEMANTICS` から作り、制約の種類ごとに漏れなく書く | 2026-12-11 | 採用 |
|  | [ADR 0039](adr/0039-safe-integers.md) | Integer は両方のターゲットと証明で ±(2^53 − 1) の安全な整数 | 2026-12-11 | 採用 |
|  | [ADR 0040](adr/0040-python-connect-service-plan-order.md) | Python の Connect は `ServicePlan` の順に動く（rate limit は認証の前から） | 2026-12-11 | 採用 |
|  | [ADR 0041](adr/0041-split-core-board-review.md) | core を `@ddd/board` と `@ddd/review` に分け、`@ddd/core` の古い再 export は次の版で消す | 2026-12-11 | 採用 |
