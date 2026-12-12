# ADR 0025. Connect プロトコル（`generation.typescript.api.connect`）

- 日付: 2026-10-13
- 状態: 一部置き換え。`connect-plan.ts` は `service-plan.ts` になり、Python の Connect も同じ流れ（[ADR 0033](0033-service-plan.md)）
- 元: docs/09 §25。本文の「§n」は docs/09 の節番号で、[索引](../09-implementation-decisions.md)から ADR を引ける

§24 の `.proto` の契約を、生成するサーバーで実際に出せるようにした。設定と動きは docs/reference/dsl.md §1.2 にある。

## 決定

| 決めたこと | 内容 | 理由 |
|---|---|---|
| 実装の形 | Connect プロトコル（unary、JSON の codec）を、生成した HTTP API のハンドラの前段として実装する。rpc ごとに、その Use case / クエリの REST のエンドポイントへ要求を変換し、応答とエラーを変換して返す | 認証・認可・レート制限・入力の検証・エラーの対応を一か所（HTTP API）に保つ。Connect 用に同じ処理を二重に生成しない |
| ライブラリ | 生成するサーバー側は依存なし（`@connectrpc/connect` も `@bufbuild/protobuf` も使わない） | 生成物の依存を増やさない。Connect の unary は JSON の POST と決まった形のエラーで、変換表があれば足りる。プロトコルに合っていることは、公式のクライアントで確かめる（下記） |
| 名前 | パッケージ `<context>.v1`、サービス `<Context>Service`、rpc は Use case のコマンド名・クエリ名の PascalCase、enum の値は接頭辞つきの大文字。`.proto` の書き出しと Connect の生成で同じ関数（core の `proto-names.ts`）を使う | 契約と、それを出すサーバーで名前が食い違わないようにするため |
| JSON の形 | protobuf JSON（protoc の JSON 名、enum は名前、int64 は文字列、Timestamp は RFC 3339、省略された proto3 のフィールドは既定値）。HTTP API の JSON（camelCase、enum は小文字の値、Integer は数）との変換表を生成する | protobuf JSON の規則どおりにすると、公式のクライアント（protobuf-es）がそのまま読める |
| エラー | REST の状態を Connect のコードに対応させる（400 → invalid_argument、409 / 422 → failed_precondition、楽観ロック → aborted、未配線・未知の手続き → unimplemented）。ドメインのエラーコードは `ddd-error-code` ヘッダー | Connect のエラーの details は protobuf の Any が必要で、契約にエラーの型を足すと大きくなる。ヘッダーなら Connect のクライアントで `error.metadata` から読める |
| クロステナントの Use case | request に `tenant_id` を置く（モデルのフィールドではない。`.proto` の読み込みでは入力に数えない） | HTTP API のコマンドも `tenantId` を受け取るので、同じ情報を rpc でも渡せるようにする |
| バイナリの codec | `application/proto`（protobuf の wire format）も受けて返す。field 番号は `.proto` を書く規則（宣言順に 1 から）と同じ計画（generator の `connect-plan.ts`）から出し、Timestamp は `seconds` / `nanos` のメッセージにする | Connect の既定の codec の一つで、公式のクライアントの `useBinaryFormat: true` で使われる。依存を増やさないよう、変換は生成するランタイムに書いた |
| 型付きのクライアント | `createConnectClient` は `createApiClient` に、Connect で送る `fetch` を渡したもの | 型・検証・ドメインのエラーのクラス・TanStack Query のファクトリを二重に生成しない。サーバーは元の HTTP の状態とエラーのコードをヘッダー（`ddd-http-status`・`ddd-error-code`）で、error の details を Connect のエラー本文の `details`（型 `ddd.ErrorDetails`、`value` は details の JSON を base64 にしたもの）で返し、クライアントはそれで REST と同じ応答を作り直す。details はヘッダーに入れない（項目ごとの issue で数十 KB になり、プロキシのヘッダーの上限で 502 になる） |
| Python | `generation.python.connect` で、同じ計画から WSGI アプリ（`generated/connect.py`）を生成する。REST の層を経由せず、Use case とクエリを直接呼ぶ | Python target には HTTP の層がない。WSGI なら依存なしで、どのフレームワークにも載る。認証は既存の `BearerJwtAuthenticator`、レート制限は既存の `RATE_LIMITS` を使う |
| 両言語で同じ形 | 手続き・メッセージ・field 番号・型は、TypeScript と Python の生成器が共有する計画（`connect-plan.ts`）から出す | 同じ契約を両言語が同じ形で出すことを、構造で保証する |

## 確かめたこと

- 生成器のテストで、4 つのモデル（クエリ、エンティティと Decimal、String / Integer の識別子、セキュリティ）を Connect つきで生成し、`tsc --strict`・生成テスト・Prettier・typescript-eslint（strict-type-checked）に通す。Python でも 4 つのモデルを Connect つきで生成し、pytest・mypy `--strict`・ruff（check と format）に通す。
- Python の WSGI アプリを `wsgiref` で実際に起動し、公式の Connect クライアント（TypeScript）から実際の HTTP で呼ぶテストがある（generator の `python-connect.test.ts`）。JSON とバイナリ、POST と GET、エラーのコードと `ddd-error-code` を確かめる。
- Python のサンプル `examples/cleaning-platform` も `generation.python.connect` を有効にした。顧客所有のテスト `tests/custom/test_connect_app.py` が、Use case とクエリを JSON・バイナリ・GET で呼ぶ。
- サンプル `examples/cleaning-platform-ts` は `connect: true` にした。顧客所有のテスト `tests/custom/connect-interop.test.ts` で次のことを確かめている。
  - 公式の Connect クライアント（`@connectrpc/connect-web`、JSON の codec）が、生成した `generated/proto/` を `buf build` で読んだ記述子で、生成したハンドラを呼ぶ。
  - Use case（値オブジェクトと Timestamp）、クエリ（enum と int64、POST と GET、JSON とバイナリ）、エラー（unauthenticated・invalid_argument・failed_precondition と `ddd-error-code`・unimplemented）が正しく往復する。
  - 生成した型付きのクライアント（`createConnectClient`）が、JSON とバイナリで Use case・クエリを呼び、ドメインのエラーをそのクラスで受け取り、集約の読み込みは HTTP API に送る。
- `generated/proto/` は `buf build` / `buf lint` を通る（buf があるときのテスト）。

## 制限

- rpc は unary だけ（モデルにストリーミングの rpc がないため）。Connect の gRPC / gRPC-Web プロトコルは出さない（Connect プロトコルだけ）。
- 集約を識別子で読むエンドポイント（`GET …/:id`）は契約に rpc がないので、Connect では出さない（型付きのクライアントは HTTP API に送る）。
- Python の WSGI アプリは同期（WSGI）。ASGI 版はない。
