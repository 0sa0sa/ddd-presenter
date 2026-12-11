# DDD Presenter

DDDの知識を実装の散在した条件分岐にせず、ドメインモデルを中心に設計・検証し、実行可能なコードへ変換するサービス。

Entity / Value Object / Aggregate、名前付きの不変条件（Invariant）と状態ガード（StateGuard）、ユースケースの手順、イベントに反応するポリシーとコンテキストマップ、Given-When-Thenシナリオをひとつの YAML モデルに書くと、次のことができる。

- **検証**: 参照、型、Rule式、Aggregate境界、循環、シナリオの完全性、コンテキストをまたぐ連携のイベント契約（ポリシーとコンテキストマップ）を、位置と修正案つきで診断する。
- **生成**: Python（Pydantic v2）または TypeScript（Zod v4）のドメイン層・アプリケーション層とテスト（pytest / vitest・bun test）を決定的に生成する。生成物は `mypy --strict` / `tsc --strict` を通る。
- **安全な再生成**: 手編集を検知して停止する。削除されたファイルは stale として報告し（生成したままの古い生成テストだけは削除する）、顧客所有の拡張コードは上書きしない。
- **ディスカバリー**: Miro のように自由に付箋を置ける EventStorming のボードで、イベント・コマンド・集約・コンテキストの境界を探る。抜けの指摘、集約とコンテキスト連携の候補を示し、決めた内容を差分を確認してからモデルに反映する（候補は提案のみで、決めるのはチーム）。AI を有効にすると、AI がチャットで問いかけながらワークショップを進める「AI 進行役」も使える。
- **書きやすさ**: YAML でも、キー・型・エラー・イベント・操作・変数・Rule 式のフィールドや Enum 値を補完し、説明の表示・定義へ移動・名前の一括変更ができる（Web のエディタと VS Code 拡張で同じ言語サービス）。
- **Web**: モデルを編集・レビューする（YAML、フォーム、アーキテクチャ図とドメイン図、ルール追跡、シナリオ、生成プレビュー、PM のレビュー、Z3 の証明、履歴、メンバーと権限）。

> **はじめての方へ:** DDD の考え方とこのツールの使い方は [チュートリアル（docs/12）](docs/12-tutorial.md) にまとめています。アプリでは右上の「使い方」から、確認クイズつきの説明と、手順ガイドつきのハンズオンを始められます。

> 実装状況: 要件の Phase 1（ローカル CLI の MVP）と Phase 2（Web 編集・チームレビュー）に加え、ディスカバリーボード、言語サービス（Web・VS Code）、複数ファイル形式、形式検証。生成器は 0.3.4。決定は [ADR の索引（docs/09）](docs/09-implementation-decisions.md)、DSL は [docs/reference/dsl.md](docs/reference/dsl.md)、生成されるコードは [docs/reference/generated-code.md](docs/reference/generated-code.md)。

## クイックスタート

必要なもの: [Bun](https://bun.sh) 1.1 以上。生成した Python を動かすには Python 3.11 以上と [uv](https://docs.astral.sh/uv/)（または pip）。生成した TypeScript を動かすには Node.js 20 以上（vitest）または Bun。

```sh
bun install
bun test                 # 全テスト（ツールがなければ、その分は理由を出して skip）
bun run check            # すべての確認を 1 回で: 型検査、Web と VS Code のビルド、全テスト、両 example、
                         # Python のランタイムの ruff と mypy。skip したテストを名前で出す
                         # （--strict なら想定外の skip で失敗。Lean のテストは実験的なので想定した skip）
```

### CLI

```sh
bun run ddd init my-project                    # サンプルモデル my-project/model.ddd.yaml を作る（--target typescript で TS 用）
bun run ddd validate my-project/model.ddd.yaml # 検証（エラーがあれば終了コード 1）
bun run ddd diff my-project/model.ddd.yaml --patch   # 生成したら何が変わるか
bun run ddd generate my-project/model.ddd.yaml       # 生成（ddd.lock を作る）
bun run ddd review my-project/model.ddd.yaml         # プロダクトマネージャー向けの「はい／いいえ」の質問票
bun run ddd verify my-project/model.ddd.yaml         # Z3 で証明: 各操作がどの Invariant・制約に断られうるか
bun run ddd migrate my-project/model.ddd.yaml --split # .proto / .domain / .flow の複数ファイル形式に書き出す
```

コマンドとオプション、終了コードは [docs/reference/cli.md](docs/reference/cli.md)。`ddd verify --lean` と `--prove` は実験的（Lean 4 と Claude Code が要る）。

### サンプルプロジェクトで生成物を動かす

```sh
cd examples/cleaning-platform
uv venv --python 3.12 .venv && uv pip install --python .venv/bin/python "pydantic>=2.6,<3" "pyjwt[crypto]>=2.14" pytest mypy ruff hypothesis
cd ../.. && bun run verify:example      # diff --check → pytest → mypy --strict
bun run verify:example:ts               # TypeScript 版: diff --check → bun install → tsc --noEmit → テスト
```

`examples/cleaning-platform` は生成済みのコード（招待を扱う `CleaningStaff` と、招待の受諾をポリシーで受けてスタッフを登録する下流の `Staffing`）、顧客が書く拡張（`src/cleaning_platform/extensions/`）、手書きテスト（`tests/custom/`）を持つ。golden test は、生成物がバイト単位で再現されることを確かめる。`examples/cleaning-platform-ts` は同じドメインを `generation.target: typescript` で生成したもの。

### TypeScript で生成する

```yaml
generation:
  target: typescript          # python（既定）| typescript
  package: cleaning_platform  # src/<package>/ の下に生成する
  typescript:
    test_runner: vitest       # vitest（既定）| bun
    api: { base_path: /api, client: tanstack-query, connect: true }   # HTTP API・TanStack Query・Connect（オプトイン）
```

HTTP API、TanStack Query のクライアント、Connect、認証・認可・レート制限（`security`）、マルチテナント、クエリと PostgreSQL の使い方は [docs/product/05-generation-and-architecture.md §8・§9](docs/product/05-generation-and-architecture.md) に例がある。生成されるファイルと契約は [docs/reference/generated-code.md](docs/reference/generated-code.md)。Python は `generation.python: { connect: true }` で Connect の WSGI アプリを生成する（REST の層は作らない）。

### VS Code 拡張

```sh
bun run build:vscode
code --install-extension packages/vscode/ddd-presenter-0.1.0.vsix
```

`*.ddd.yaml` と複数ファイル形式（`ddd.yaml` と `.proto` / `.domain` / `.flow`）で、補完・ホバー・定義へ移動・参照・名前の一括変更・診断が使える。名前の変更は宣言への参照をたどる。使い方は [docs/reference/discovery-and-editing.md §2](docs/reference/discovery-and-editing.md)。

### Web

```sh
bun run dev:server       # API（:4870）
bun run dev:web          # http://localhost:5173
bun run build:web && bun run start   # ビルドして 1 プロセスで配信（http://localhost:4870）
```

ディスカバリーボード、YAML エディタ、アーキテクチャ図（ドメイン図を含む）、PM のレビュー、フロー図、Z3 の証明の使い方は [docs/reference/discovery-and-editing.md](docs/reference/discovery-and-editing.md)。チームで動かすときの設定（HTTPS の裏、登録、SSO、AI、環境変数）は [docs/reference/server-ops.md](docs/reference/server-ops.md)。

## 文書

| 文書 | 内容 |
|---|---|
| [product/01](docs/product/01-product-brief.md)〜[08](docs/product/08-roadmap-risks-and-decisions.md) | 要件: 製品の概要、利用者、機能要件、DSL の意味論、生成の設計、非機能要件、事業の検証、ロードマップ（08 は履歴） |
| [09-implementation-decisions.md](docs/09-implementation-decisions.md) | ADR の索引。決定は `docs/adr/` に 1 ファイル 1 決定 |
| [12-tutorial.md](docs/12-tutorial.md) | チュートリアル: DDD の基本から、画面での作成、CLI での生成・テストまで |
| [13-from-zero.md](docs/13-from-zero.md) | 0 から作るとしたら: 目標の設計、直したこと、移行計画の状態、決めてほしいこと |
| [reference/dsl.md](docs/reference/dsl.md) | モデル DSL のリファレンス（YAML と複数ファイル形式） |
| [reference/discovery-and-editing.md](docs/reference/discovery-and-editing.md) | Web とエディタの使い方: ボード、ワークショップ、補完と AI の提案、アーキテクチャ図、レビュー、フロー図、証明 |
| [reference/generated-code.md](docs/reference/generated-code.md) | 生成されるファイル、契約、生成するテスト（今の状態） |
| [reference/cli.md](docs/reference/cli.md) | `ddd` のコマンド、オプション、終了コード |
| [reference/server-ops.md](docs/reference/server-ops.md) | サーバーの起動、セキュアな運用、環境変数 |

## リポジトリ構成

| パッケージ | 役割 |
|---|---|
| `packages/core` | YAML と複数ファイル形式 → IR、Rule 式の型検査、意味検証、記号の索引と言語サービス、構造編集、検査の計画（`OperationPlan`・`SEMANTICS`）、証明の報告の型、diff。ブラウザでも動く |
| `packages/board` | EventStorming のボード、操作、ワークショップ、draw.io、モデルとの同期、ボードからのモデル化、AI 進行役のプロンプト（サーバーと Web が使う） |
| `packages/review` | PM への質問、証明の質問と Markdown、フロー図、振る舞いの差分（CLI と Web が使う） |
| `packages/generator` | Python と TypeScript の生成、クエリの計画、マニフェスト、差分プラン、破壊的変更の検出 |
| `packages/verify` | Z3 の証明と反例、Lean の定理（実験的） |
| `packages/cli` | `ddd` コマンド。原子的な書き込み、lock、手編集の検知 |
| `packages/server` | Hono + bun:sqlite。ワークスペース、権限、モデルの版、プレビュー、ボード、証明のジョブと保存、AI、監査ログ |
| `packages/web` | React + Vite の画面 |
| `packages/lsp` / `packages/vscode` | Language Server と VS Code 拡張 |

同じ `validateModelText` を CLI・サーバー・ブラウザが使う。

## 用語

- **Invariant:** オブジェクトが常に満たす条件。生成された構築・状態変更の境界で検証する。
- **StateGuard:** 特定の操作時点で確認する条件。`checks()` と `assert_holds()`（TypeScript では `assertHolds()`）を提供する（Python の `assert` は予約語なので API 名に使わない）。
- **Model:** ドメイン、ルール、ユースケース、シナリオを表すバージョン管理可能な定義。
- **Generated code:** モデルから再現可能に作られ、手で直接編集しないコード。
- **Extension code:** 顧客が所有する実装。再生成で上書きしない。

## 対象外・既知の制限

- 認証はパスワード（argon2id）か認証プロキシのヘッダー。多要素認証・パスワードの再設定メールはない（SSO が必要なら認証プロキシを前に置く）。インターネットに公開するときは HTTPS と `DDD_SECURE_COOKIES=1` が必要。
- 課金（FR-042）、Git 連携（FR-041）、シミュレーション（FR-022）は Phase 3 以降として未実装。
- 生成対象は Python（Pydantic v2）と TypeScript（Zod v4）。TypeScript 版の違い（日時はミリ秒精度の ISO 文字列 `Instant`、文字列の長さの数え方など）は [ADR 0014](docs/adr/0014-typescript-zod.md)・[ADR 0017](docs/adr/0017-datetime-as-instant.md)。Outbox などの確実なイベント配信は EventPublisher アダプタ側の責務。
- TypeScript の HTTP API（`typescript.api`）は Use case の POST、ID による Aggregate の GET、`queries:` に書いたクエリの GET（キーセットのページング）。それ以外の一覧は生成しない（`queries.<context>.<aggregate>.lists()` のキーを接頭辞に手で書くと、生成したミューテーションの無効化に乗る）。認証・認可・レート制限はモデルに `security` を書いたときだけ生成する（書かなければハンドラの前に置く）。ポリシーが後で別のコンテキストを変える影響（結果整合）は無効化しない（docs/product/05-generation-and-architecture.md §8）。
- 生成する認可はロール（any-of。マップ形式なら継承と権限）と `allow_if`（入力と先頭の `load` だけを読む）。クエリの行は `where` の `principal:`（呼び出し元の id かクレームとの比較）で絞る（行ごとの `allow_if` はない）。トークンの失効・リフレッシュ、複数のエンドポイントをまとめたレート制限はない。インメモリのレート制限のストアは1プロセス用（[ADR 0020](docs/adr/0020-auth-and-rate-limits.md)）。
- マルチテナントは共有スキーマ + `tenant_id` 列（+ RLS）だけ。テナントごとのスキーマ・データベース、テナントの退会（データの削除・エクスポート）、テナントごとの暗号鍵、既存のテーブルにテナントを足すマイグレーションは生成しない。1つのトークンは1つのアクティブなテナントだけを持つ（[ADR 0022](docs/adr/0022-multi-tenancy-and-rbac.md)）。
- Web のフォーム編集は主要な操作（追加・名前変更・式・エラー・削除）に限る。細かい編集は同じ画面の YAML で行う（どちらも同じモデルを編集する）。
- 診断メッセージは英語（CLI と共通）。UI は日本語。
