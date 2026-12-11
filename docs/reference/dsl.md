# Model DSL Reference (schema_version 1)

モデルは `*.ddd.yaml` に書く（または §12 の複数ファイル形式: `ddd.yaml` と `.proto` / `.domain` / `.flow` / `.scenarios.yaml`）。構造は [JSON Schema](../../packages/core/schema/model.schema.json) で公開し、意味（参照・型・Rule式・シナリオの完全性）は `ddd validate` が検査する。完全な例は [examples/cleaning-platform/model.ddd.yaml](../../examples/cleaning-platform/model.ddd.yaml)。

## 1. ファイルの骨格

```yaml
schema_version: 1
project: cleaning-platform          # モデルID（マニフェストに記録）
generation:
  package: cleaning_platform        # 生成するパッケージ名（TypeScript では src の下のディレクトリ名）
  src_dir: src                      # 既定 src
  tests_dir: tests                  # 既定 tests
  target: python                    # python（既定）| typescript（§1.1）
  property_tests: true              # 任意。Aggregate のプロパティテスト（Hypothesis / fast-check）を生成する（docs/reference/discovery-and-editing.md §13）
  typescript:                       # target: typescript のときの設定
    test_runner: vitest             # vitest（既定）| bun
    api: { base_path: /api }        # 任意。HTTP API と TanStack Query のクライアントを生成する（§1.2）
security: { roles: [...], ... }     # 任意。認証・認可・レート制限（§10）。書くと Use case / Aggregate に authorize が必要
contexts:
  - name: CleaningStaff             # Bounded context（PascalCase）
    description: ...
    subdomain: core                 # 任意。core（競争力の源）| supporting（支援）| generic（汎用・既製品で済む）
    glossary: [{ term, definition }]
    errors: [...]
    enums: [...]
    value_objects: [...]
    aggregates: [...]
    extension_points: [...]
    use_cases: [...]
    policies: [...]                 # イベント → Use case の反応（§8）
    queries: [...]                  # 読み取り: 一覧・検索・ページング（§10）。PostgreSQL の永続化も生成する
relationships: [...]                # コンテキストマップ（§9）
```

### 1.1 生成の対象（`generation.target`）

| target | 生成物 | テスト |
|---|---|---|
| `python`（既定） | Python 3.11+ / Pydantic v2（`mypy --strict` を通る） | pytest |
| `typescript` | TypeScript（strict・ESM）/ Zod v4 / decimal.js（`tsc --noEmit` を strict・`exactOptionalPropertyTypes` で通る） | `typescript.test_runner`: `vitest`（既定）か `bun`（`bun:test`） |

`ddd generate --target typescript`（`diff` も同じ）はモデルの `target` を一時的に上書きする。`ddd init --target typescript` は TypeScript 用のサンプルを作る。target を切り替えると生成するファイルがすべて変わるので、元の target の生成物は stale になる（生成したままのテストは削除され、ソースは `--prune` で消す）。

TypeScript のとき、生成物は `src/<package>/generated/` に、初回だけ `package.json`・`tsconfig.json`・`.prettierrc.json`・`src/<package>/index.ts` を作る（以後は顧客所有）。型の対応:

| モデル | TypeScript | 備考 |
|---|---|---|
| `String` / `Integer` / `Boolean` | `string` / `number`（`z.number().int()`）/ `boolean` | Integer は ±(2^53 − 1) の安全な整数。外の値は `ConstraintViolation`（[ADR 0039](../adr/0039-safe-integers.md)） |
| `Decimal` | `Decimal`（decimal.js。28桁・偶数丸め） | 入力は文字列・数値・Decimal。JSON では文字列 |
| `UUID` | `UUID`（ブランド付き文字列、小文字に正規化） | Aggregate / Entity の UUID の識別子は `Id<"Order">` |
| `Ref[Order]` | `Id<"Order">` | 別の Aggregate の ID と混ぜると型エラー |
| `DateTime` | `Instant`（UTC に正規化した `"2026-01-08T10:00:00.000Z"` のブランド付き文字列） | 入力はオフセット付きの ISO 8601 文字列か `Date`。`===` / `<` でそのまま比べられ、JSON でもそのまま。年は 0001〜9999。`Date` が要るところは `toDate(i)` |
| `Date` | `LocalDate`（`"2026-01-31"` のブランド付き文字列） | |
| Enum | 文字列リテラルの union と `as const` のオブジェクト（`InvitationStatus.pending`） | |
| Value Object / コマンド / イベント | Zod スキーマと推論型（凍結したオブジェクト。`EmailAddress.create(...)`） | |
| Entity / Aggregate | 不変のクラス（`X.from(...)` で検証して作る） | |
| `List[T]` | `ReadonlyArray<T>` | |
| `required: false` | `T \| null`（既定 null） | |
| Duration（式の中だけ） | ミリ秒の `number`（`days/hours/minutes`） | |

フィールド・引数・操作の名前は camelCase になる（`accepted_at` → `acceptedAt`。`_` の後が数字なら `_` を残す）。Rule・エラーの `code`・`details.rule` はモデルの名前のまま。TypeScript のときだけ、生成コードが同じ名前で使う型名（`Map` `Promise` `Error` `Record` などの JavaScript の組み込み、`Id` `Instant` `LocalDate` `Entity` などのランタイム、`OrderInput` `EmailAddressSchema` `OrderingEvent` などの生成物）をモデルの型名にするとエラー `reserved-name` になる。フィールド名 `constructor` も使えない。`Omit` `ErrorOptions` と、イベントのスキーマ（`<Event>Schema`、`<Context>EventSchema`）と同じ名前の型、`type` という名前のイベントフィールド（イベントの種類 `"<Context>.<Event>"` を入れるため）も同じエラーになる。

命名: 型（Context / Aggregate / Entity / Value Object / Enum / Error / Event / Command）は PascalCase、それ以外（フィールド・ルール・操作・Use case・シナリオ・ポリシー）は snake_case。Pythonの予約語、`model_` で始まる名前、生成器が使う名前（`identity`, `events` など）は使えない。イベントのフィールド名 `event_type`（生成するイベントが必ず持つタグ）と型名 `AnyEvent`（コンテキストのイベントの共用体）も予約されている。

### 1.2 HTTP API と TanStack Query のクライアント（`generation.typescript.api`）

TypeScript target だけのオプトイン。書かなければ何も変わらない（生成物はバイト単位で同じ）。Python target では無視する。

```yaml
generation:
  target: typescript
  typescript:
    api:
      base_path: /api               # 既定 /api。/ で始め、末尾に / を付けない（/api/v1 など）。接頭辞なしは ""
      client: tanstack-query        # 既定・唯一の値（@tanstack/react-query v5.102 以上）
      connect: true                 # 任意（既定 false）。同じ Use case とクエリを Connect プロトコルでも出す（下記）
```

| キー | 値 | 検査 |
|---|---|---|
| `base_path` | `/` で始まり末尾に `/` のないパス（`/api`, `/api/v1`）か `""` | 形が違えば `invalid-value` |
| `client` | `tanstack-query` | ほかの値は `invalid-value` |
| `connect` | `true` / `false` | 真偽値でなければ `invalid-shape` |

**`connect: true`（Connect プロトコル、[ADR 0025](../adr/0025-connect-protocol.md)）:** モデルの protobuf の契約（§12 の `.proto` と同じもの）を `src/<package>/generated/proto/` に書き、その rpc を Connect プロトコル（unary。protobuf JSON とバイナリの両方の codec）で出す。

- `generated/api/connect.ts` の `createConnectHandler(dependencies, options)` は `createApiHandler` と同じ引数を取る。`POST <base_path>/<package>.<Service>/<Method>`（例 `/api/cleaning_staff.v1.CleaningStaffService/IssueInvitation`）に protobuf JSON（`application/json`）またはバイナリ（`application/proto`）を受け、各呼び出しをその rpc の HTTP API のエンドポイントに通す。認証・認可・レート制限・検証は HTTP API と同じになる。応答は要求と同じ codec で返す。
- クエリは副作用のない rpc なので `GET …?encoding=json|proto&message=…` でも呼べる。
- 応答は protobuf JSON。enum は値の名前（`INVITATION_STATUS_PENDING`）、`Integer` は文字列、`DateTime` は Timestamp（RFC 3339）、値オブジェクトは入れ子のメッセージ、省略できるフィールドは値がなければ出さない。
- エラーは Connect のエラーコード（400 → `invalid_argument`、401 → `unauthenticated`、403 → `permission_denied`、404 → `not_found`、409 / 422 → `failed_precondition`（楽観ロックの衝突は `aborted`）、429 → `resource_exhausted`）。ドメインのエラーコードは応答ヘッダー `ddd-error-code` に入る。
- クライアント:
  - 生成する `generated/api/connect-client.ts` の `createConnectClient(options)` は、`createApiClient` と同じ型付きのクライアント（同じメソッド・スキーマ・ドメインのエラーのクラス・TanStack Query のオプション）。通信だけが Connect になる（`binary: true` でバイナリ）。rpc のない呼び出し（集約を識別子で読む `GET …/:id`）は HTTP API のまま。
  - ほかの言語や公式のクライアントは、`generated/proto/` から buf と protoc-gen-es などで作る（`@connectrpc/connect-web` で JSON・バイナリの両方を確かめている）。
- ストリーミングの rpc はモデルにないので生成しない（rpc はすべて unary）。内部用の Use case（`authorize: internal`）は rpc として宣言されるが、エンドポイントがないので `unimplemented` になる。
- テスト `tests/generated/connect.test.ts` も生成する（両方の codec での往復、プロトコルの境界、エラーコード）。Python target は §1.3。

生成するもの（詳細と規約は docs/product/05-generation-and-architecture.md §8、設計の理由は [ADR 0018](../adr/0018-tanstack-query-client.md)）:

- `src/<package>/generated/api/`（共有）: `contract.ts`（全エンドポイント）、`server.ts`（`createApiHandler`、Web 標準の `Request` → `Response`）、`client.ts`（`createApiClient`）、`queries.ts`（`createApiQueries` / `createApiMutations`: 全コンテキストのクエリファクトリと mutationOptions）、`runtime.ts`（モデルに依存しない部分）、`register.ts`（TanStack Query の `Register` に error の型を登録）。
- `src/<package>/generated/<context>/api/`（コンテキストの隣、縦の配置）: `contract.ts`（JSON 形とエンドポイント）、`queries.ts`（`create<Context>Queries` / `create<Context>Mutations`）。カスタムフックと React の Context は生成しない。
- エンドポイント: Use case ごとに `POST <base_path>/<context>/<use-case>`（入力はコマンドのスキーマ、出力は Use case の戻り値。戻り値がなければ 204）、Aggregate ごとに `GET <base_path>/<context>/<aggregate>/:id`（Aggregate の JSON 形）、クエリ（§10）ごとに `GET <base_path>/<context>/queries/<query>?…`（1ページ分の `{ items, nextCursor }`）。パスの名前は kebab-case（`/api/cleaning-staff/accept-invitation`）。クエリは `generated/api/query-runtime.ts` と、Aggregate のクエリファクトリの `infiniteQueryOptions`（キーは `lists()` の下）になる。
- テスト `tests/generated/<context>-api.test.ts`（ネットワークも DOM も使わず、クライアントの `fetch` を生成したハンドラにつなぐ）。
- 依存: 新しく作る `package.json` には `@tanstack/react-query`・`react`（dependencies）と `@types/react`（devDependencies）が入る。既存のプロジェクトの `package.json` は顧客所有なので書き換えない。手で足す（docs/product/05-generation-and-architecture.md §8 の移行メモ）。

### 1.3 Connect の WSGI アプリ（Python, `generation.python`）

Python target だけのオプトイン。

```yaml
generation:
  python: { connect: true, base_path: /api }   # base_path の既定は /api（接頭辞なしは ""）
```

| キー | 値 | 検査 |
|---|---|---|
| `connect` | `true` / `false` | 真偽値でなければ `invalid-shape` |
| `base_path` | `/` で始まり末尾に `/` のないパスか `""` | 形が違えば `invalid-value` |

生成するもの（設計の理由は [ADR 0025](../adr/0025-connect-protocol.md)）:

- `src/<package>/generated/proto/`: §1.2 と同じ protobuf の契約。
- `generated/_connect.py`: モデルに依存しない部分。protobuf JSON とバイナリの変換、手続きの表、Connect のエラー、WSGI アプリ。依存は Pydantic と標準ライブラリだけ。
- `generated/connect.py`: `create_connect_app(services, *, authenticate=…, rate_limiter=…, on_error=…, max_body_bytes=1 << 20)`。
  - Use case とクエリを rpc として出す WSGI アプリで、`wsgiref`・gunicorn・Flask・Django に載せられる。
  - `services` は Use case 名・クエリ名から、そのサービス（`execute` を持つもの）への対応。渡さない rpc は `unimplemented` になる。
  - `authenticate` は Authorization ヘッダーの値から principal を作る関数（`BearerJwtAuthenticator(...).authenticate` をそのまま渡せる）。
  - 手続きの順は TypeScript の HTTP API と同じ（生成器 0.3.3 から。[ADR 0040](../adr/0040-python-connect-service-plan-order.md)）。まず IP か全体で数えるレート制限（`RATE_LIMITS`。`public` の rpc ならすべての制限）を当てる。principal の rpc なら、次に認証と現在のテナントを確かめ、そのあと principal かテナントで数える制限を当てる。どれも本文を読む前。
  - `public` の rpc は認証しない（トークンがあっても見ない）。principal の rpc に資格情報がなければ、本文を読む前に `unauthenticated`（401）。テナントの rpc で principal に現在のテナントがなければ `unauthenticated`。
  - 拒否したトークンと、資格情報のない要求は、呼び出し元 IP のバケットを減らさない。トークンの総当たりは、IP か全体で数える制限が認証の前に止める。
  - 401 の `WWW-Authenticate` は、拒否したトークンなら `Bearer error="invalid_token"`、テナントがなければ `error_description="no active tenant"` も付ける（TypeScript と同じ）。
  - Python に REST の層は生成しない（Connect だけ。docs/13 §4.6 の既定）。
  - `max_body_bytes`（既定 1 MiB）を超える本文は読まずに `resource_exhausted`（429）。JSON・UTF-8・base64・`Content-Length` が壊れた要求と、壊れた protobuf のメッセージ（型の合わないワイヤ型、途中で切れたフィールド、64 ビットを超える varint、範囲外の Timestamp、100 段を超える入れ子）は `invalid_argument`（400）で、500 にしない。
  - `tenant_mismatch`（リポジトリが他テナントのデータを拒んだ）はプログラムの誤りなので `internal`（500）にして `on_error` に渡す。
  - 要求は rpc のコマンド（クエリは入力）のモデルで検証する。エラーの対応は TypeScript と同じ。
- テスト `tests/generated/test_connect.py`。

## 2. 型

| 型 | Python | 備考 |
|---|---|---|
| `String` / `Integer` / `Decimal` / `Boolean` | `str` / `Integer` / `Decimal` / `bool` | `Integer` はランタイムの `Annotated[int, AfterValidator]` で、±(2^53 − 1) の外の値を断る（TypeScript と同じ範囲。[ADR 0039](../adr/0039-safe-integers.md)） |
| `UUID` | `uuid.UUID` | |
| `DateTime` | `pydantic.AwareDatetime` | タイムゾーン必須 |
| `Date` | `datetime.date` | |
| Enum / Value Object / Entity の名前 | 生成クラス | Entityは所属Aggregateの中でのみ使える |
| `List[T]` | `tuple[T, ...]` | 不変 |
| `Ref[Aggregate]` | `UUID` | 別Aggregateは直接保持せずIDで参照。参照先の識別子は UUID でなければならない。`Ref[Order]` の位置に `Ref[Customer]` は書けない（素の `UUID` は書ける） |

`required: false` で省略可能（`T | None`, 既定 `None`）。`number: 5` は protobuf のフィールド番号（Connect の binary codec と `generated/proto/` が使う）。書かないフィールドは宣言の順の番号（1, 2, 3 …、cross_tenant の Use case 入力は `tenant_id` の後の 2 から）になる。番号は 1〜536870911（19000〜19999 を除く）で、同じメッセージの中で重ならないこと（`duplicate-field-number`）。使わない番号は生成する `.proto` に `reserved` として書く。クエリのパラメータには書けない。`{ ... }` の中で `List[X]` を書くときは `type: "List[X]"` と引用符で囲む（囲まないと YAML はリストの始まりと読む。診断はその位置と、引用符で囲んだ書き方を示す）。

YAML のアンカーとエイリアス（`&name` / `*name`）は使えるが、展開が合計50回を超えるとエラー `yaml-aliases` になる（巨大な展開でツールを止めないため）。モデルではふつう必要ない。

制約 (`constraints`): `min_length` `max_length` `pattern`（String）、`min` `max`（数値）、`max_digits` `decimal_places`（Decimal）、`min_items` `max_items`（List）。違反は `ConstraintViolation` になる。

## 3. 要素

```yaml
errors:
  - { name: InvitationNotDeliverable, code: invitation_not_deliverable, message: 表示用メッセージ }
enums:
  - { name: InvitationStatus, values: [pending, accepted, revoked] }   # Python: InvitationStatus.PENDING
value_objects:
  - name: EmailAddress
    fields: [{ name: value, type: String, constraints: { max_length: 254 } }]
    normalize: { value: [strip, lower] }     # 制約より先に適用
    invariants: [...]
aggregates:
  - name: CleaningStaffInvitation
    identity: id                              # UUID / String / Integer
    fields: [...]
    entities: [{ name, identity, fields, invariants }]   # 内部Entity
    invariants: [...]
    state_guards: [...]
    factories: [...]
    operations: [...]
    scenarios: [...]
```

### Invariant

```yaml
- name: expiry_after_creation
  expression: expires_at > created_at
  error: InvalidInvitationWindow
  check_on: [construct, transition]          # 既定は両方
```

`construct` を含むInvariantはすべてのインスタンス化（状態遷移の候補状態を含む）で評価される。`transition` だけのものは操作の候補状態に対して評価される。`check_on` は空にできない。Entity と Value Object のInvariantは作られたときにだけ評価されるので、`construct` を含まない `check_on` はエラー（`never-checked`）になる。

違反時のエラーには `details["rule"]` にInvariant名が入る。`construct` を含むInvariantについては、シナリオの値（`given` のAggregate、成功する `construct`、Use caseの入力など）を少しだけ変えて「そのルールだけが最初に破れる」値を探し、見つかれば `tests/generated/test_<context>_invariants.py` にそのオブジェクトを作るテストを生成する（エラーの型と `details["rule"]` の両方を確かめる）。見つからないとき（引数を使う式、Value Objectどうしの比較、制約上破れない式など）はテストを作らず、`ddd rules` では未検証のまま表示する。

### State guard

```yaml
- name: pending_until_expiry
  parameters: [{ name: at, type: DateTime }]
  expression: status == pending and at < expires_at
  error: InvitationNotDeliverable
```

生成コード: `invitation.pending_until_expiry(at).checks() -> bool` と `.assert_holds()`（違反時に `error` を送出）。TypeScript では `invitation.pendingUntilExpiry(at).checks()` と `.assertHolds()`。

### Factory / Operation

```yaml
factories:
  - name: issue
    parameters: [...]
    fields: { id: id, status: pending, created_at: at, ... }   # 必須フィールドをすべて設定
    emits: [{ name: InvitationIssued, fields: [id, email] }]
operations:
  - name: accept
    parameters: [{ name: at, type: DateTime }]   # 内部Entity型の引数は警告（下記）
    require: [pending_until_expiry(at)]      # 操作が自動で assert_holds する
    changes: { status: accepted, accepted_at: at }   # 変更前の状態で評価
    emits:
      - name: InvitationAccepted
        fields: [id, at]                     # 名前: 引数 → 変更後フィールドの順に解決
        # fields: [{ name: x, value: <式> }] で計算値、 when: <式> で条件付き発生
```

操作は `Transition[Aggregate]`（新しいAggregateと発生イベント）を返す。元のインスタンスは変わらない。TypeScript では引数をオブジェクトで渡す（`invitation.accept({ at })`、ファクトリは `CleaningStaffInvitation.issue({ ... })`）。

内部Entity型（`OrderLine`、`List[OrderLine]` など）の引数を持つFactory / Operationは警告 `entity-parameter` になる。Commandの入力は値だけを運び、式でEntityを作ることもできないため、Use caseが渡せるのは読み込んだAggregateがすでに持つEntity（`order.lines` など）だけである。呼び出し側が新しい項目を渡すなら、その値（単純なフィールドかValue Object）を引数にする。そうでなければその操作は手書きコードからだけ呼ぶ。

### 状態の移り変わり（検査）

Aggregate の enum のフィールドで、Factory の `fields` か Operation の `changes` が設定するものを**状態**として扱い、状態の移り変わりを網羅的に調べる（新しい書き方はない）。Factory が設定する値が最初の状態、各 Operation は `require` の State guard が成り立ちうる状態から、`changes` が設定する値へ移る（値が式なら、どの状態にもなりうる）。State guard は状態ごとに評価し、状態のフィールドのほか（ほかのフィールド・引数・時刻）は「わからない」として扱う。成り立たないと決まる状態だけを除く。

| 診断 | 意味 |
|---|---|
| `unreachable-state`（警告） | enum の値なのに、作るときにも、どの操作でもその状態にならない。状態にする操作を足すか、enum から消す |
| `never-enabled-operation`（警告） | 操作の `require` が、たどり着ける状態のどれでも成り立たない（その操作は実行できない） |

Factory のない Aggregate は、どの状態でも外から来うるので、たどり着けるかは調べない。どの状態からどの操作ができるか、終わりの状態（どの操作でも変わらない状態）は `ddd review` の質問（docs/reference/discovery-and-editing.md §11）になる。

状態だけでなく値まで見る検査は `ddd verify`（Z3、docs/reference/discovery-and-editing.md §13）が行う。Factory・Operation ごとに、`require` を満たしたあとで Invariant・制約・組み立てる値オブジェクトに断られることがあるかを、証明か反例（具体的な値）で返す。どんな値でも成功しない操作は警告 `never-succeeds` になる。

## 4. Rule式

| 要素 | 例 |
|---|---|
| フィールド・引数・Value Objectのフィールド | `expires_at`, `at`, `email.value` |
| リテラル | `1`, `-1`, `1.5`, `"text"`, `true`, `null`, `[]`, `[1, 2]` |
| Enum値 | `status == pending`（比較相手がEnumなら裸の名前で可）、`InvitationStatus.pending`（常にEnum値を指す） |
| 比較 | `==` `!=` `<` `<=` `>` `>=`（連鎖比較は不可） |
| 算術 | `+` `-` `*` `/`、単項 `-`、括弧（→ 4.1） |
| 論理 | `and` `or` `not`、括弧 |
| null | `accepted_at != null and accepted_at > at`（null確認のあとは非nullとして扱う。Use case の `if` の条件の null 確認は、その分岐の中と、もう一方の分岐が `fail` / `return` で終わるときはその後の手順にも効く） |
| 時間 | `placed_at + hours(24)`, `at - placed_at < days(7)`（→ 4.2） |
| コレクション | `sum(lines, item.quantity)`, `any(lines, item.line_id == line_id)`（→ 4.3） |
| 値の組み立て | `Money(amount=total, currency="JPY")`, `with(item, quantity=q)`（→ 4.4） |
| 関数 | `is_empty(x)` `length(x)` `contains(list_or_string, item)` `round(x, 桁)` `min(a, b)` `max(a, b)` |

優先順位（弱い順）: `or` < `and` < `not` < 比較 < `+ -` < `* /` < 単項 `-` < `.`・呼び出し。

使えないもの: 代入、Pythonコード、import、ラムダ、隠れた時計（`now`）、DB・HTTP・ファイル・環境変数。時刻は引数で渡す。

裸の名前はフィールド・引数・入力が優先される。Enum値と同じ名前のフィールドがあると（`status == authorized` で、`authorized: Money` というフィールドもある）、`authorized` はフィールドを指し、型の不一致として報告される。このとき診断はその名前がフィールドに解決されたことを示すので、Enum値は `PaymentStatus.authorized` と書く（フィールド名を変えてもよい）。

Use case の中だけで使えるもの: `clock.now`、`ids.new`、読み込んだAggregateのガード（`invitation.is_open`, `invitation.pending_until_expiry(clock.now)`）、Extension point の呼び出し。

**YAML の書き方の注意**: `{ ... }`（フロー形式）の中では `,` が区切りになるため、引数が2つ以上ある呼び出し（`sum(lines, item.quantity)` など）を含む式はブロック形式で書く（`changes:` の下に `lines: remove_where(...)` と改行して書く）か、全体を引用符で囲む。名前付き引数は `:` ではなく `=` で書く（`Money(amount=1, ...)`。`: ` は YAML の区切りと衝突する）。

### 4.1 算術

| 左 | 演算子 | 右 | 結果 |
|---|---|---|---|
| Integer | `+ - *` | Integer | Integer |
| Integer / Decimal | `+ - *` | Decimal / Integer | Decimal |
| Integer・Decimal | `/` | Integer・Decimal | **常に Decimal**（`7 / 2` は `3.5`。Python では `Decimal(7) / 2` を生成し、float は使わない） |
| Integer・Decimal・Duration | 単項 `-` | | 同じ型 |

- 結果は比較にも、`changes`・ファクトリの `fields`・イベントの `value`・Use case の引数・条件・`let`・`return` にも使える。
- `round(x, 2)` は小数点以下2桁に**四捨五入**（`ROUND_HALF_UP`）した Decimal。桁数は整数のリテラル（0〜28）。金額の端数処理に使う（`decimal_places` の制約があるフィールドに入れる前に丸める）。
- `min(a, b)` / `max(a, b)`: 数値どうし（Integer と Decimal が混ざれば Decimal）、または DateTime・Date・Duration どうし。
- 0 で割ると、生成するコード（Python・TypeScript とも）は `ConstraintViolation` を出す（Z3 の証明も同じに扱う）。業務のエラーとして断りたいなら、0 になりうる値で割る前に Invariant やガードで防ぐ。
- Value Object や String には使えない。`"+" is not defined for Money and Integer` のようなエラーになり、ヒントで数値のフィールド（`price.amount`）と組み立て方（`Money(amount=..., currency=...)`）を示す。
- Use case の `return` が Integer と Decimal の両方を返すときは Decimal として扱う。

### 4.2 時間（Duration）

`days(n)` `hours(n)` `minutes(n)`（n は Integer）で長さ（Duration）を作る。生成コードは `datetime.timedelta`。

| 式 | 結果 |
|---|---|
| `DateTime + Duration`、`Duration + DateTime`、`DateTime - Duration` | DateTime |
| `DateTime - DateTime` | Duration |
| `Date + days(n)`、`Date - days(n)` | Date（Date には `days(...)` を直接書いたときだけ足し引きできる。時間・分は DateTime で） |
| `Date - Date` | Duration |
| `Duration + Duration`、`Duration - Duration`、`Duration * Integer` | Duration |

Duration どうし・結果の DateTime どうしは比較できる（`at - placed_at < hours(24)`, `at <= delivered_at + days(7)`）。

Duration は式の中だけの型で、フィールド・引数・入力の型には書けない。イベントのペイロードと Use case の戻り値にもできない（締め切りの DateTime を渡す）。

### 4.3 コレクション

リストは不変（Python の `tuple`）。変更する関数は新しいリストを返す。2番目以降の引数が「要素ごとの式」になる関数では、`item` が今の要素を指す（ラムダの代わり）。

| 関数 | 結果 | 例 |
|---|---|---|
| `count(list)` / `count(list, 条件)` | Integer | `count(lines) <= 50`, `count(lines, item.line_id == id) == 0` |
| `sum(list)` / `sum(list, 要素の数値)` | Integer / Decimal（/ Duration） | `sum(lines, item.unit_price.amount * item.quantity)` |
| `any(list, 条件)` / `all(list, 条件)` | Boolean | `any(lines, item.line_id == line_id)`（ID で探す） |
| `append(list, 要素)` | 同じリスト型 | `append(lines, OrderLine(...))` |
| `remove(list, 要素)` | 同じリスト型 | 等しい要素を除く（Entity は識別子で比べる） |
| `remove_where(list, 条件)` | 同じリスト型 | `remove_where(lines, item.line_id == line_id)` |
| `replace_where(list, 条件, 新しい要素)` | 同じリスト型 | `replace_where(lines, item.line_id == line_id, with(item, quantity=quantity))` |

- `[]` は空のリスト。型は置き場所から決まる（`List[OrderLine]` のフィールドの `fields`・`changes`、引数、`append([], x)`）。YAML の `lines: []` はそのまま空リストの式として読む。`[a, b]` も書ける（要素は式）。
- `is_empty` `length` `contains` はこれまでどおり使える。
- 入れ子にすると `item` はいちばん内側の要素を指す。同じ名前の引数・変数・フィールド `item` があるところで要素関数を使うとエラー（どちらの意味か曖昧になるため、外側の名前を変える）。
- 生成コードはリスト内包（`any([item_.line_id == line_id for item_ in self.lines])`、`(*self.lines, line)`、`tuple([...])`）。`len` `sum` `min` `max` `any` `all` `tuple` `item_` は Python の名前を隠すので、引数・Use case の変数には使えない。

### 4.4 値の組み立て（Value Object・Entity）

- `Money(amount=total, currency="JPY")`: 型名に名前付き引数（`フィールド=式`）で値を作る。必須フィールドはすべて書く（省略可能なフィールドは省ける）。構築時の制約・Invariant が検査される。Value Object はどこでも作れる。
- Entity は**所属する Aggregate の中**（ファクトリ・操作・ガード・Invariant・イベント）でだけ作れる。Use case からは作れない。「明細を追加する」は、操作が明細のフィールドを引数で受け取り、`changes` で組み立てる:

```yaml
operations:
  - name: add_line
    parameters: [{ name: line_id, type: Integer }, { name: sku, type: String }, { name: quantity, type: Integer }, { name: unit_price, type: Money }]
    require: [is_open, lacks_line(line_id)]
    changes:
      lines: append(lines, OrderLine(line_id=line_id, sku=sku, quantity=quantity, unit_price=unit_price))
```

  Use case は `unit_price: Money(amount=unit_price, currency=order.currency)` のように Value Object を組み立てて渡せる。Use case の式で Entity を組み立てようとすると、この形を勧めるエラーになる。
- `with(entity, field=式, ...)`: 一部のフィールドを変えた Entity のコピー（不変条件を検査する。Python は `_replace(...)`）。識別子のフィールドは変えられない。Value Object には使えない（新しく組み立てる）。Aggregate は作れず（ファクトリを使う）、`with` でも変えられない（操作を使う）。

## 5. Extension point

```yaml
extension_points:
  - name: is_blocked_email
    parameters: [{ name: email, type: EmailAddress }]
    returns: Boolean
    test_default: false          # 生成テストで使うスタブの既定値
```

`Extensions` Protocol が生成され、実装の雛形 `src/<pkg>/extensions/<context>/extensions.py` は初回だけ作られる（以後は上書きしない）。Domain Rule式からは呼べない。

## 6. Use case

```yaml
- name: accept_invitation
  actor: スタッフ候補
  command: AcceptInvitation
  transaction: required            # required | none
  idempotency_key: request_id      # 同じキーの2回目は記録した結果を返す（下記）
  retry: true                      # 呼び出し側が同じコマンドを再送しうる（idempotency_key が必須）
  authorize: { roles: [candidate], allow_if: principal.email == invitation.email.value }   # security を書いたら必須（§10）
  rate_limit: { requests: 5, per: minute, by: principal }                                  # 任意（§10）
  input: [{ name: invitation_id, type: UUID }]
  steps:
    - load: { aggregate: CleaningStaffInvitation, by: invitation_id, as: invitation, not_found: InvitationNotFound }
    - create: { aggregate: X, factory: issue, as: x, args: { id: ids.new, at: clock.now } }
    - invoke: { target: invitation, operation: accept, args: { at: clock.now } }
    - save: invitation
    - publish: SomethingHappened             # すぐに公開
    - publish_after_commit: InvitationAccepted   # コミット成功後に公開
    - if: { condition: invitation.is_open, then: [...], else: [...] }
    - fail: InvitationNotDeliverable
    - let:                                    # 計算した値に名前を付ける（後の手順で使える）
        name: total
        value: sum(order.lines, item.unit_price.amount * item.quantity) - order.discount
    - return: invitation.id
```

`let` の名前は Use case の中で一意（`as` と同じ。別の if の枝どうしでも重ねない）。`if` の枝の中で付けた名前はその枝の中だけで使える。Aggregate には付けられない（`load` / `create` の `as` を使う）。生成コードは型注釈付きの変数（`total: Decimal = ...`）。`command` `emitted` `after_commit` `self` は生成コードが使うので変数名にできない。

検査: 未定義の変数（枝の外からの `let` の参照を含む）、保存されない変更、先に発生していないイベントの公開、到達できない手順、すべての経路で `return` しているか、複数Aggregateを1トランザクションで変更していないか（数えるのは型ではなく変数。同じ型の2つのインスタンスを変更しても警告 `multi-aggregate-transaction` になる）。

**冪等性（`idempotency_key`）:** 入力フィールド（必須の `String` / `UUID` / `Integer` / `Ref[...]`）を指定すると、生成されるUse caseは `IdempotencyStore` Port を受け取る。

- 実行の最初に `str(command.<key>)` で記録を探し、あれば手順を実行せず（保存も公開もせず）記録した結果を返す。
- 成功した実行の結果だけを記録する。`transaction: required` ではコミットの直前、同じトランザクションの中で記録するので、ロールバックされた実行は記録を残さない。失敗した実行は記録されないので、同じキーで再試行すると手順がもう一度動く。
- Adapterは記録をAggregateと同じトランザクションに保存し、`(use_case, key)` を一意にする（同じキーの同時実行の片方がコミットに失敗するように）。テスト用には `testing.py` の `InMemoryIdempotencyStore` がある。
- 生成テストは、成功するシナリオで同じコマンドをもう一度実行し、同じ結果が返り、イベントが増えないことを確かめる。失敗するシナリオでは記録がないことを確かめる。

**`retry: true`:** 呼び出し側（キューの再配信、HTTPクライアントの再送など）が同じコマンドを送り直しうるという宣言。生成コードは再試行のループを持たない。再試行を安全にするのは `idempotency_key` なので、`retry: true` で `idempotency_key` がないとエラー `missing-idempotency-key` になる。

## 7. シナリオ（生成テスト）

Aggregate:

```yaml
scenarios:
  - name: revoked_invitation_cannot_be_revoked_again
    given: { aggregate: { id: "...", status: revoked, ... } }   # 必須フィールドはすべて書く
    when: { operation: revoke, args: {} }       # または construct: {...} / factory: issue, args: {...}
    then: { raises: InvitationAlreadyClosed }  # state: {...} / emits: [...]
```

Use case:

```yaml
scenarios:
  - name: pending_invitation_is_accepted
    given:
      clock: "2026-01-02T10:00:00+00:00"
      ids: ["..."]                               # ids.new が返す値
      aggregates: [{ type: CleaningStaffInvitation, fields: {...} }]
      extensions: { is_blocked_email: true }
      principal: { id: candidate-1, roles: [candidate], claims: { email: staff@example.com } }   # security のとき（§10）。null で未認証
    when: { input: { invitation_id: "..." } }
    then:
      returns: ...
      raises: ...
      state: [{ aggregate: CleaningStaffInvitation, id: "...", fields: { status: accepted } }]
      emits: [{ event: InvitationAccepted, fields: { id: "..." } }]   # 公開されたイベントを順番通りに比較
```

`then` が空のシナリオはエラー（期待結果が曖昧なものを成功扱いしない）。値はフィールドの型で検査される（UUID形式、タイムゾーン付き日時、Enum値など）。

**どのルールを検証したことになるか（`ddd rules`）:** シナリオが書くのは期待するエラーの型だけなので、そのシナリオの経路でそのエラー型を送出しうるものが**そのルールただ一つ**のときだけ、そのルールのテストとして数える。経路とは、`construct` ならそのクラスと中に持てるValue Object / EntityのInvariant、Operation / Factoryなら `require` のガード・Aggregate自身のInvariant・引数のValue ObjectのInvariant、Use caseならすべての `create` / `invoke` の分に加えて `fail` 手順と `load` の `not_found`（指定がなければ `AggregateNotFound`）である。同じエラーを送出しうるものがほかにもあるシナリオは「not counted」として、競合するものと一緒に表示する（通っても、どのルールが働いたのかを示さないため）。ルールごとに専用のエラーを宣言すると、シナリオがそのまま検証として数えられる。これに加えて、上のInvariantの節で述べた導出テストもそのルールのテストとして数える。

`ddd validate --strict` は警告を失敗として扱うのに加えて、どのテストも検証していないルール（`untested-rule`）、何も送出しないエラー（`unused-error`）、どのUse caseからも呼ばれないExtension point（`unused-extension-point`）を警告する（エディタでは表示しない）。

## 8. ポリシー（イベント → Use case）

「〜されたら〜する」という自動の反応。イベントが起きたら、**そのコンテキストの** Use case を実行する。

```yaml
contexts:
  - name: Staffing
    policies:
      - name: register_staff_on_acceptance        # snake_case
        description: 招待が受諾されたらスタッフとして登録する
        when: CleaningStaff.InvitationAccepted     # 同じコンテキストのイベントは裸の名前、別のコンテキストは Context.Event
        run: register_staff                        # このコンテキストの Use case
        args: { invitation_id: event.id, joined_at: event.at }
```

`args` は Use case の入力名 → 値。書けるもの:

| 値 | 例 | 備考 |
|---|---|---|
| イベントのフィールド | `event.id`、`event.email.value` | Value Object のフィールドはたどれる。省略可能なフィールドは省略可能な入力にだけ渡せる |
| 時計・ID | `clock.now`、`ids.new` | 生成されるハンドラが Clock / IdGenerator を受け取る |
| 値 | `"text"`、`1`、`true`、`pending`（入力が Enum のとき） | |

イベントのフィールドを使った計算（`event.total * 2` など）は書けない。計算は Use case の手順（`let`）に書く。イベントを使わない式（`clock.now + days(7)` など）は書ける。

検査:

- `when` のイベント・コンテキスト、`run` の Use case が存在するか（候補つき）。
- 別のコンテキストのイベントを受けるには、`relationships` に `upstream: <イベントのコンテキスト>`、`downstream: <ポリシーのコンテキスト>` の関係があり、その `events` にイベントが載っていること（FR-002）。ないときは追加する YAML をヒントに出す。
- `args` が Use case の必須入力をすべて埋め、存在しない入力・イベントのフィールドを指さず、型が合うこと。
- コンテキストをまたいで渡せるのは値（String / Integer / UUID / DateTime …）だけ。上流の Value Object・Enum はそのまま渡せない（`event.email.value` のようにフィールドを選ぶ）。
- ポリシーの連鎖がループになる（Use case が、自分を起動したイベントを直接または他のポリシー経由で再び公開する）と警告。

生成物（ポリシーがあるコンテキストだけ）:

- `application/policies.py` — ポリシーごとのハンドラ `<Name>Policy`（`handle(event)` がイベントのフィールドから Command を作って Use case を実行する）、Use case に求める最小の Protocol `<UseCase>Runner`、イベント型 → ハンドラの対応 `subscriptions(...)`。イベントバスへの登録に使う。プロセス内なら `_runtime.dispatch(subscriptions(...), events)` で配送できる。
- 下流は上流が生成したイベントクラスをそのまま import する（published language）。
- `tests/generated/test_<context>_policies.py` — ポリシーごとに、Use case の代わりに入力を記録するテストダブルで対応付けを確かめる。`subscriptions()` 経由の配送も確かめる。

## 9. コンテキストマップ（relationships）

トップレベルに、コンテキスト同士の関係とイベント契約を書く。

```yaml
relationships:
  - upstream: CleaningStaff          # イベントを公開する側
    downstream: Staffing             # 受けて反応する側
    pattern: customer_supplier       # 既定 customer_supplier
    events: [InvitationAccepted]     # 下流が受け取ってよい上流のイベント（イベント契約）
    description: 招待の受諾をきっかけに Staffing がスタッフを登録する
```

| pattern | 意味 |
|---|---|
| `customer_supplier` | 上流が下流の要望を聞いてイベント契約を提供する |
| `conformist` | 下流が上流のモデルを翻訳せずに受け入れる |
| `anticorruption_layer` | 下流が翻訳層を置く。生成物: `policies.py` の `<Upstream>Translator` Protocol と、初回だけ作る `extensions/<context>/translators.py`（顧客所有）。ハンドラは args から作った Command を翻訳層に渡し、返った Command で Use case を実行する |
| `open_host_service` | 上流が公開の連携口を提供する |
| `published_language` | 文書化された共有の形で連携する |
| `shared_kernel` | モデルの一部を共有し、合意して変更する |
| `partnership` | 2つのチームが協調して変更・リリースする |
| `separate_ways` | 連携しない。`events` を書くとエラー |

検査: コンテキストとイベントが存在するか、自分自身への関係、同じ上流・下流の組の重複、`separate_ways` にイベント契約。契約に載っているのにどのポリシーも受けていないイベントは情報として示す。生成される各コンテキストの README には、ポリシーの一覧と Mermaid のコンテキストマップが入る。

## 10. クエリ（読み取り: 一覧・trigram 検索・ページング）

Aggregate を1つ読み、絞り込み・検索・並べ替えをして、1ページずつ返す読み取り（CQRS の Query）。書き込み（Use case）とは別に、コンテキストの `queries:` に書く。決定と出典は [ADR 0019](../adr/0019-queries-search-paging.md)、生成物と SQL の契約は docs/product/05-generation-and-architecture.md §9。

```yaml
queries:
  - name: search_invitations                   # snake_case（生成: SearchInvitationsQuery / …Reader / …Item / …Input）
    description: 招待をメールアドレスで探す
    from: CleaningStaffInvitation               # 読む Aggregate
    authorize: { roles: [admin] }               # security を宣言したら必須（§10.5）。public / authenticated / { roles }
    rate_limit: { requests: 30, per: minute }   # 省略で security.rate_limits.default、none で制限なし
    params:                                     # 型付きのパラメータ。required: true でなければ省略可能
      - { name: status, type: InvitationStatus }
      - { name: created_after, type: DateTime }
    where:                                      # フィルタ。省略可能なパラメータが無いとき、そのフィルタは効かない
      - { field: status, op: eq, param: status }
      - { field: created_at, op: gt, param: created_after }
      - { field: status, op: ne, value: revoked }   # リテラルと比べる（いつも効く）
    search: { param: q, fields: [email.value], mode: trigram, min_similarity: 0.3 }
    order_by:
      - relevance                               # 検索のスコア順（trigram の検索中だけ。いつも desc）
      - { field: created_at, direction: desc }  # 識別子（id）は最後の決め手として自動で付く
    page: { size: 20, max_size: 100 }           # 既定 20 / 100。limit は max_size に切り詰める
    returns: [id, email, status, created_at]    # 射影（トップレベルのフィールド）。省略するとすべて
    scenarios: [...]                            # §10.4
```

| キー | 値 | 検査（エラーのコード） |
|---|---|---|
| `name` | snake_case | 重複・Use case / Aggregate と同じ名前（テストのファイル名が重なる）・`policies` `invariants` `api` `persistence` `queries` `testing` `rows` `postgres`（`duplicate-name` / `reserved-name`）。生成するクラス名（`<Name>Query` `Reader` `Item` `Input` `Page` `Params` `ItemSchema` `InputSchema` `ItemJson` `PageJson`）が既存の型と重なると `duplicate-name` |
| `from` | このコンテキストの Aggregate | `unknown-aggregate`（候補つき） |
| `params` | フィールドと同じ形（`name` `type` `required` `constraints`）。型はプリミティブ・Enum・`Ref[...]` | 他の型は `invalid-type`。`cursor` / `limit`（HTTP で使う）と検索パラメータの名前は使えない（`reserved-name` / `duplicate-name`）。どのフィルタにも使われないと警告 `unused-parameter` |
| `where[].field` | フィールドのパス（`status`、`email.value`） | 無いフィールド `unknown-field`。jsonb の列（省略可能な Value Object・List・Entity の中）は `unqueryable-field` |
| `where[].op` | `eq`（既定）`ne` `lt` `lte` `gt` `gte` | 大小比較は String / Integer / Decimal / DateTime / Date だけ（`invalid-operator`） |
| `where[].param` / `value` / `principal` | パラメータ名 / リテラル / principal のメンバー（`id` か宣言したクレーム。§10.5）のどれか1つ | 無いパラメータ `unknown-parameter`、型の不一致 `type-mismatch`（Integer → Decimal は可）、リテラルはシナリオの値と同じ検査。2つ以上は `invalid-shape`、どれもないと `missing-key` |
| `authorize` | `public` / `authenticated` / `{ roles: [...] }`（§10.5） | `security` を宣言したら必須（`missing-authorize`）、宣言していなければ書けない（`security-not-declared`）。`internal` と `allow_if` は `invalid-authorize`、宣言していないロールは `unknown-role` |
| `rate_limit` | `{ requests, per, by }` / `none`（§11 と同じ） | `public` のクエリで `by: principal` は `rate-limit-without-principal` |
| `search.param` | 検索テキストのパラメータ名（既定 `q`。省略可能な String、200 文字まで） | |
| `search.fields` | String のフィールドのパス（Value Object の String のフィールドも可。1つ以上） | String でない・Value Object そのもの `invalid-type`、jsonb の中 `unqueryable-field` |
| `search.mode` | `trigram`（既定。pg_trgm の類似度）`prefix`（大文字小文字を無視した前方一致）`exact`（大文字小文字を無視した一致） | |
| `search.min_similarity` | 0 < x ≤ 1（trigram だけ。既定 0.3） | 範囲外 `invalid-value`。0.3（pg_trgm の既定の `similarity_threshold`）未満は警告 `trigram-threshold-below-default`（`%` と GIN インデックスを使えず全行で similarity を計算する） |
| `order_by[]` | `{ field, direction }`（`asc` 既定 / `desc`）か、フィールド名だけ。`relevance` | 省略可能なフィールド・並べられない型 `invalid-order`（NULL はキーセットに置けない）、jsonb の中 `unqueryable-field`、重複、`relevance` は trigram の検索があるときだけで desc だけ（`invalid-order`）。識別子のあとのキーは警告 `redundant-order` |
| `page` | `size` ≥ 1、`size` ≤ `max_size` ≤ 1000 | `invalid-value` |
| `returns` | トップレベルのフィールド名（重複なし） | `unknown-field` |

**パラメータの意味**: 省略可能なパラメータを渡さない（`null`）と、それを使うフィルタは効かない（「すべて」）。NULL のフィールドはどのフィルタにも一致しない（SQL と同じ）。検索テキストは前後の空白を除き、空なら検索しない（`relevance` も効かず、残りのキーで並ぶ）。

**並び順**: 宣言したキーのあとに識別子が付く（向きは最後のキーと同じ）。文字列は `COLLATE "C"`（コードポイント順）で並べる（インメモリのリーダーと同じ順になる）。

### 10.1 ページングとカーソル

ページングはキーセット方式（OFFSET を使わない）: 前のページの最後の行の並び順のキーより後ろを読む。1ページは `{ items, nextCursor }` で、`nextCursor` は最後のページで null。

- 入力は `{ ...params, q?, cursor?, limit? }`。`limit` の既定は `page.size`、`max_size` より大きければ切り詰める（エラーにしない）。1 未満は `ConstraintViolation`。
- カーソルは不透明な URL セーフの文字列（`base64url(JSON) + "." + base64url(HMAC-SHA256)`）。中身はキーと、クエリ名・並び順・検索テキスト・パラメータの指紋。別のパラメータ（検索テキスト）で使う、改ざんする、期限切れ、退役した秘密で署名した — どれも `InvalidCursor`（HTTP 400 `invalid_cursor`）。`limit` は指紋に入らない（ページの大きさは途中で変えてよい）。
- 秘密は `HmacCursorCodec({ secrets: [...] })`（Python は `HmacCursorCodec([...])`）で渡す。32 文字以上。先頭の秘密で署名し、どれでも受け付ける（ローテーション）。`ttlSeconds`（`ttl_seconds`）で有効期限を付けられる（既定は無期限）。
- カーソルは発行した実装（TypeScript か Python）の中でだけ有効。

### 10.2 永続化（PostgreSQL）

クエリを宣言したコンテキストは、すべての Aggregate について PostgreSQL のテーブル・リポジトリを生成する（クエリがないコンテキスト・モデルは何も変わらない）。

| モデル | 列 |
|---|---|
| String / Integer / Decimal / Boolean / UUID / DateTime / Date | `text` / `bigint` / `numeric` / `boolean` / `uuid` / `timestamptz` / `date` |
| Enum | `text` と `CHECK (列 IN (...))` |
| `Ref[X]` | X の識別子の型 |
| 必須の Value Object | フィールドごとの列に展開（`email.value` → `email_value`、入れ子も同様） |
| 省略可能な Value Object・List・Entity | `jsonb`（モデルのフィールド名の JSON） |
| `required: false` | NULL を許す |

テーブルは `<context>.<aggregate>`（PostgreSQL のスキーマがコンテキスト）、主キーは識別子、楽観ロック用の `version bigint`。展開した列名が重なる（`email_value` というフィールドと `email.value`）と `column-clash`、`version` に当たるフィールドは `reserved-name`、63 文字を超える列名は `invalid-name`。

### 10.3 検索のモード

| mode | SQL | インデックス | 並び |
|---|---|---|---|
| `trigram` | `lower(列) % lower(q)`（GIN で絞る）かつ `similarity(lower(列), lower(q)) >= min_similarity`。複数の列は最大の類似度 | `USING gin (lower(列) gin_trgm_ops)` | `relevance` で類似度の高い順 |
| `prefix` | `lower(列) LIKE <q をエスケープ> || '%'` | `(lower(列) text_pattern_ops)` | 宣言した順 |
| `exact` | `lower(列) = lower(q)` | `(lower(列))` | 宣言した順 |

### 10.4 シナリオ（生成テスト）

```yaml
scenarios:
  - name: newest_first_across_pages
    given:
      principal: { roles: [admin] }         # 保護されたクエリを実行する principal（§10.5。省略で authorize.roles を持つ既定の principal）
      aggregates:                           # 保存済みの Aggregate（type は省略時 from）。必須フィールドはすべて
        - fields: { id: "...", email: { value: staff@example.com }, status: pending, created_at: ..., expires_at: ... }
    when: { params: { status: pending, q: staff }, limit: 2, pages: 2 }   # すべて省略可（pages 既定 1）
    then:
      items: ["...", "..."]                 # 読んだ全ページの items を順番通り: 識別子、または一部のフィールド { status: pending }
      next_cursor: absent                   # 最後に読んだページの nextCursor: present | absent
```

`then` には `items` か `next_cursor` の少なくとも一方が要る（`ambiguous-scenario`）。値はフィールドの型で検査する。`returns` に識別子がなければ、items は一部のフィールドで書く。クエリのシナリオは結果を確かめるもので、エラーは書けない（認可のエラーのテストは生成される。§10.5）。

生成されるテスト（`tests/generated/<context>-<query>.test.ts` / `test_<context>_<query>.py`）: シナリオごとのテスト（インメモリのリーダー）、`limit` の切り詰め、2件以上を返すシナリオのデータでのページングの性質（1件ずつのページの連結が1回で読んだ結果と同じ順・重複なし・欠けなし）、改ざんしたカーソルと別のパラメータで使ったカーソルの拒否、保護されたクエリでは認可のテスト（§10.5）。コンテキストごとに `persistence` のテスト（行との往復、楽観ロック、カーソルの署名・ローテーション・期限、trigram の類似度が pg_trgm と同じ）も生成する。

### 10.5 クエリの認可（`security` があるとき）

`security`（§11）を宣言したモデルでは、Use case・Aggregate と同じく**すべてのクエリに `authorize` が要る**（既定は拒否。書かないと `missing-authorize`）。決定の理由は [ADR 0021](../adr/0021-query-authorization.md)。

```yaml
security:
  roles: [admin, staff, candidate]
  principal:
    id: UUID
    claims:
      - { name: company_id, type: UUID, required: false }

queries:
  - name: company_jobs
    from: Job
    authorize: { roles: [admin, staff] }        # ロールの確認は何かを読むより前
    where:
      - { field: company_id, op: eq, principal: company_id }   # 行を呼び出し元の会社に絞る（SQL でもインメモリでも同じ条件）
      - { field: status, op: eq, param: status }
    order_by: [{ field: posted_at, direction: desc }]
    scenarios:
      - name: own_company_only
        given:
          principal: { roles: [staff], claims: { company_id: "00000000-0000-4000-8000-0000000000c1" } }
          aggregates: [...]
        then: { items: [...] }
  - name: my_applications
    from: Application
    authorize: authenticated
    where: [{ field: candidate_id, op: eq, principal: id }]      # principal.id（JWT の sub）で絞る
  - name: open_jobs
    from: Job
    authorize: public                           # principal なし
    rate_limit: { requests: 30, per: minute, by: ip }
```

| `authorize` | 意味 | 生成される `execute` |
|---|---|---|
| `public` | 誰でも | `execute(input)`（今までどおり） |
| `authenticated` | 認証済みなら誰でも | `execute(input, principal)` |
| `{ roles: [...] }` | いずれかのロールを持つ principal | `execute(input, principal)` |

- `internal` は書けない（クエリは読み取りのエンドポイント。プロセス内の処理はリーダーを直接使う）。`allow_if` も書けない（`invalid-authorize`）: 1行ずつの条件はページを切ったあとの行を落とし、キーセットのページングを壊す。行は `where` の `principal:` で絞る。
- **`where: { field, op, principal }`**: `principal` は `id` か宣言したクレーム（`List[String]` と `roles` は不可）。型はフィールドと同じでなければならない（`Ref[X]` は X の識別子の型と比べる。違えば `type-mismatch`、無いメンバーは `unknown-field`）。省略可能なパラメータと違い**いつも効く**（SQL は `列 = $n` で `IS NULL OR` を付けない）。`required: false` のクレームを持たない principal は、何も読む前に `NotAuthorized`（`details: { action, missingClaim }`）。`security` がない・`authorize: public` のクエリでは書けない（`security-not-declared` / `invalid-principal-filter`）。
- **順序**: `authorize(principal, …)`（なければ `Unauthenticated`、ロールがなければ `NotAuthorized`）→ 絞り込みに使うクレームの確認 → 入力の検証 → カーソルの検証 → 読み込み。
- **カーソル**: 保護されたクエリのカーソルの指紋には principal の id と絞り込みの値が入る。別の principal（同じロール・同じ会社でも）が使うと `InvalidCursor`。
- **HTTP**（TypeScript の `typescript.api`）: 契約の `auth` / `rateLimit` と `errors` の `unauthenticated: 401` / `not_authorized: 403`。ハンドラが資格情報のない要求に 401（`WWW-Authenticate: Bearer`）、使い切った制限に 429（`Retry-After`・`RateLimit`）を返し、principal をクエリに渡す。レート制限のポリシー名はクエリ名（`read_<aggregate>` と同じ名前のクエリは `duplicate-name`）。クライアントと `infiniteQueryOptions` の形は変わらない（トークンは `getToken`）。
- **シナリオ**: `given.principal`（`{ id, roles, claims }`）で実行する。省略すると `authorize.roles` を持ち、クレームが既定値（省略可能なものは null）の principal。必要なロールを持たない principal、`null`（未認証）、絞り込みに使うクレームのない principal はエラー（`invalid-scenario`。それらのエラーは生成テストが確かめる）。`public` のクエリの `given.principal` は警告 `unused-principal`。
- **生成テスト**: 未認証で `Unauthenticated`、ロールのない principal で `NotAuthorized`（必要なロール）、絞り込みのクレームのない principal で `NotAuthorized`（`missingClaim`）— どれも読み込むと失敗するリーダーで、何も読む前に拒否されることを確かめる。カーソルを別の principal で使うと `InvalidCursor`。HTTP では 401（challenge 付き）・403・429。

## 11. 認証・認可・レート制限（`security`）

トップレベルの `security` を書くと、Principal（呼び出し元）の型、Use case・Aggregate の読み取り・クエリ（§10.5）の認可、HTTP API の認証とレート制限を生成する（決定の理由と出典は [ADR 0020](../adr/0020-auth-and-rate-limits.md)、生成物とエラーの対応は docs/product/05-generation-and-architecture.md §8）。書かなければ生成物は以前とバイト単位で同じ。

```yaml
security:
  roles: [admin, staff, candidate]          # 宣言したロールだけを authorize.roles / has_role で使える
  principal:
    id: UUID                                # principal.id の型: String（既定。JWT の sub）/ UUID
    claims:                                 # allow_if で principal.<name> として読める
      - { name: company_id, type: UUID, required: false, claim: "https://example.com/company_id" }
      - { name: email, type: String, required: false }
  authentication:
    scheme: bearer_jwt                      # bearer_jwt（既定）| custom（Authenticator を自分で書く）
    issuer: https://auth.example.com/       # 期待する iss（実行時に上書きできる）
    audience: hiring-api                    # 期待する aud（実行時に上書きできる）
    algorithms: [RS256]                     # 既定 [RS256]。none は不可。HS* と公開鍵方式は混ぜない
    roles_claim: roles                      # ロールを読むクレーム（リストか空白区切りの文字列）
    clock_tolerance: 30                     # exp / nbf の許容するずれ（秒。0〜300、既定 30）
  rate_limits:
    default: { requests: 60, per: minute, by: principal }   # rate_limit のないエンドポイントの制限

contexts:
  - name: Hiring
    aggregates:
      - name: Job
        authorize:                          # 識別子で読む（生成する読み取り・GET）ことを許す相手
          roles: [admin, staff]
          allow_if: has_role(principal, admin) or (principal.company_id != null and principal.company_id == company_id)
        rate_limit: none                    # 既定の制限を使わない
    use_cases:
      - name: close_job
        authorize:
          roles: [admin, staff]             # どれか1つを持てばよい（any-of）。省略で認証済みなら誰でも
          allow_if: has_role(principal, admin) or (principal.company_id != null and principal.company_id == job.company_id)
        rate_limit: { requests: 5, per: minute, by: principal }
        input: [{ name: job_id, type: UUID }]
        steps:
          - load: { aggregate: Job, by: job_id, as: job, not_found: JobNotFound }
          - invoke: { target: job, operation: close, args: { at: clock.now } }
          - save: job
      - name: check_job_open
        authorize: public                   # principal なしで誰でも
      - name: record_audit
        authorize: internal                 # ポリシーなど内部からだけ。HTTP に出さない
```

**`authorize` の形**

| 値 | 意味 | 生成される `execute` |
|---|---|---|
| `public` | 誰でも（principal を使わない） | `execute(command)` |
| `internal` | プロセス内（ポリシー・ジョブ）からだけ。HTTP のエンドポイントを作らない。Use case だけ | `execute(command)` |
| `authenticated` | 認証済みの principal なら誰でも | `execute(command, principal)` |
| `{ roles: [...], allow_if: <式> }` | いずれかのロールを持ち（any-of。省略で誰でも）、`allow_if` が成り立つ principal | `execute(command, principal)` |

**既定は拒否**: `security` を書いたら、すべての Use case・Aggregate・クエリ（§10.5）に `authorize` が要る。書かないとエラー `missing-authorize`（実行時にいつも拒否するコードを作るより、誰に許すかをモデルに書かせる）。公開するものは `authorize: public` と明示する。ポリシーが動かす Use case は principal なしで動くので、`authorize: internal`（または `public`）でなければエラー `policy-needs-principal`。

**`allow_if`**: 認可のルール。型付きの式（§4）で、次を読める。

- `principal.id`（`principal.id` の型）、`principal.roles`（`List[String]`）、宣言したクレーム（`required: false` は Optional なので `principal.company_id != null and …` と確かめてから比べる）。
- `has_role(principal, admin)`（`has_role(principal, "admin")` でもよい）。宣言していないロールはエラー。
- Use case では入力と、**先頭に並んだ `load` の変数**（`job.company_id`、ガードの `job.is_open`）。生成コードはロールの確認を最初に（何も読み込む前に）行い、`allow_if` はそれが使う最後の `load` の直後、最初の変更の前に評価する。後の手順（`create`・`let`・`if` の枝・変更の後の `load`）の変数を使うとエラー `authorize-too-late`。
- Aggregate の `allow_if` は、その Aggregate のフィールドを名前だけで読む（Invariant と同じ）。

**`rate_limit`**: `{ requests, per, by }`。`per` は `second` / `minute` / `hour` / `day`、`by` は `principal`（既定）/ `ip` / `global` / `tenant`（呼び出し元のテナントごと。`tenancy` が必要。§11.2）。トークンバケット（容量 `requests`、`per` の間に均等に補充）で、エンドポイントごと・数える単位ごとに1つ。`none` で既定を使わない。`public` のエンドポイントは principal がないので、既定の `by: principal` は IP ごとに数える（明示的な `by: principal` はエラー）。`internal` の `rate_limit` は効かない（警告）。

**予約語**: `security` を書いたモデルでは、入力と変数の `principal`、Extension point の `has_role`、型名 `Principal` `PrincipalInput` `Role` `NotAuthorized` `Unauthenticated` `RateLimit` `RateLimiter` は使えない。

**シナリオ**: Use case のシナリオの `given.principal` が実行する principal（`{ id, roles, claims }`。`null` で未認証）。省略すると、その Use case の `authorize.roles` をすべて持ち、宣言したクレームが既定値（省略可能なものは null）の principal で動く（`allow_if` がクレームを読むなら `given.principal` を書く）。`then.raises` に `NotAuthorized`（ロールがない・`allow_if` が成り立たない）と `Unauthenticated`（`principal: null` のときだけ）を書ける。

```yaml
scenarios:
  - name: staff_of_another_company_cannot_close
    given:
      principal: { id: "00000000-0000-4000-8000-000000000011", roles: [staff], claims: { company_id: "00000000-0000-4000-8000-0000000000c2" } }
      aggregates: [{ type: Job, fields: { ... } }]
    when: { input: { job_id: "..." } }
    then: { raises: NotAuthorized, state: [{ aggregate: Job, id: "...", fields: { status: open } }] }
  - name: anonymous_caller_is_unauthenticated
    given: { principal: null }
    when: { input: { job_id: "..." } }
    then: { raises: Unauthenticated }
```

生成テストは、principal が要る Use case ごとに2つのテストを足す（シナリオが1つ以上あるとき。入力は最初のシナリオのもの）: principal なしで `Unauthenticated`、必要なロールのどれも持たない principal で `NotAuthorized`（`details` に必要なロール）。どちらもリポジトリに触れると失敗するテストダブルを渡し、認可が何よりも先に行われることを確かめる。

検査: 宣言していないロール、`allow_if` の型と使える変数、クレームの型（`String` / `UUID` / `Integer` / `Boolean` / `List[String]`）と名前（`id` / `roles` は組み込み）、`none` の署名アルゴリズム（`insecure-algorithm`）、HS* と公開鍵方式の混在（`mixed-algorithms`）、`clock_tolerance` の範囲、レート制限の単位と数える単位、シナリオの principal の値。


### 11.1 ロールの継承と権限（RBAC、2026-10-12）

`roles` はリスト（平らなロール。今までどおり）か、マップで書く。マップでは各ロールに継承（`inherits`、NIST RBAC1 の階層）と権限（`permissions`）を書ける。決定と出典は [ADR 0022](../adr/0022-multi-tenancy-and-rbac.md)。

```yaml
security:
  roles:
    admin: { inherits: [staff], permissions: [invitation.revoke] }   # admin は staff の権限も持ち、roles: [staff] も満たす
    staff: { permissions: [invitation.issue, invitation.read, invitation.list] }
    candidate: { permissions: [invitation.accept] }

use_cases:
  - name: issue_invitation
    authorize: { permissions: [invitation.issue] }            # 権限（どれか1つ）。roles と書けば any-of
  - name: read_detail
    authorize:
      permissions: [invitation.read]
      allow_if: has_permission(principal, invitation.read) or principal.email == invitation.email.value
```

| キー | 値 | 検査（エラーのコード） |
|---|---|---|
| `roles.<名前>` | snake_case。値は `{ inherits, permissions, description }` か空 | 重複 `duplicate-name` |
| `inherits` | 同じ種類（テナントのロール同士・プラットフォームのロール同士）のロール | 無いロール `unknown-role`、種類をまたぐ `invalid-inheritance`、循環 `inheritance-cycle` |
| `permissions` | ドット区切りの小文字（`resource.action`、例 `invitation.issue`） | 形 `invalid-name`、ロール内の重複 `duplicate-name` |
| `authorize.permissions` | どれかのロールが与える権限 | 無い権限 `unknown-permission`（リスト形式の `roles` には権限がないので必ずこれ） |

- 継承の閉包と権限は**生成時に**解決し、凍結したマップ（`ROLE_INCLUDES` / `ROLE_PERMISSIONS`）になる。`has_role(principal, staff)` は admin でも真。
- `has_permission(principal, invitation.read)`（`"invitation.read"` と引用してもよい）は `allow_if` で使える。操作のスコープのロールで判定する（§11.2）。
- 既定の principal（シナリオ）は、`authorize.roles` のすべてと、各権限を**自分で**与える最初のロール（なければ継承で与える最初のロール）を持つ。生成テストの「権限がない」principal は、要求を満たさないほかのロールを持つ。

### 11.2 マルチテナント（`security.tenancy`）

```yaml
security:
  tenancy:
    claim: org_id            # アクティブなテナントを運ぶ JWT のクレーム（これ以外からテナントは決まらない）
    type: UUID               # String | UUID（省略で同じクレームを読む principal.claims の型、なければ String）
    isolation: row           # row（既定・唯一）: 共有スキーマ + tenant_id 列 + PostgreSQL の行レベルセキュリティ
    rls: on                  # on（既定）| off: 行レベルセキュリティ（多層防御）を生成するか
    platform_roles_claim: platform_roles   # プラットフォームのロールを読むクレーム（既定）
  platform_roles:            # テナントをまたぐロール（運用・サポート）。tenancy が必要
    operator: { permissions: [invitation.read] }
  rate_limits:
    default: { requests: 60, per: minute, by: tenant }   # テナントごとのバケット

aggregates:
  - name: Invitation         # tenancy を書かなければ tenant（行はテナントのもの）
  - name: Country
    tenancy: global          # 全テナントで共有する参照データ（tenant_id なし）

use_cases:
  - name: support_revoke
    authorize: { permissions: [invitation.revoke], cross_tenant: true }   # 入力の tenant_id のテナントで動く
```

**意味**

- テナントは検証したトークンのクレームだけから決まる（`principal.tenant_id`）。トークンの `roles` はそのテナントの中のロールで、クレームのないトークンはテナントのロールを持たない。プラットフォームのロールは `platform_roles_claim` からだけ読む。
- テナントの Aggregate は暗黙の不変フィールド `tenant_id` を持つ（ファクトリが呼び出し元のテナントで作る。入力からは来ない）。イベントも `tenant_id` を運ぶ。リポジトリは `get(tenant, id)` / `save(tenant, aggregate)`: 別テナントの Aggregate は「見つからない」、別テナントへの保存は `TenantMismatch`。
- **スコープ**: テナントの Aggregate に触れる操作は「テナントの中」（テナントのロールだけが数える。テナントのないトークンは `Unauthenticated`、`details.error: "missing_tenant"`、HTTP 401）。`cross_tenant: true` は「入力の `tenant_id` のテナントの中」（プラットフォームのロールだけ。`CrossTenantAudit` に記録してから読む）。共有の Aggregate だけの操作はテナントが要らず、読みは両方のロール、**書き込みはプラットフォームのロールだけ**。
- ポリシーが動かす内部の Use case は、イベントのテナントで動く（`execute(command, context)`）。
- クエリはいつも `tenant_id = 呼び出し元のテナント` で絞り、カーソルはテナントに結び付く。

| 検査 | コード |
|---|---|
| `tenancy` なしの `platform_roles` / `cross_tenant` / `by: tenant` / Aggregate の `tenancy` / シナリオの `tenant`・`platform_roles` | `tenancy-not-declared` |
| `isolation` が `row` 以外、`type` が String / UUID 以外、`rls` が on / off 以外 | `invalid-value` |
| `claim` が `sub`・`roles_claim`・`platform_roles_claim` と同じ | `invalid-value` |
| ロールとプラットフォームのロールの名前の重複 | `duplicate-name` |
| テナントの中の操作にプラットフォームのロール / プラットフォームのロールしか与えない権限 | `platform-role-in-tenant` / `permission-not-granted` |
| `cross_tenant` にテナントのロール / プラットフォームのロールが与えない権限 / ロールも権限もない | `tenant-role-across-tenants` / `permission-not-granted` / `cross-tenant-needs-platform-role` |
| `cross_tenant` を Aggregate・クエリに書く、テナントのデータに触れない Use case に書く | `invalid-authorize` |
| 共有データを保存する操作にテナントのロール・`authenticated` | `global-write-needs-platform-role` |
| テナントの中の Use case が共有データを保存する | `tenant-writes-global` |
| `authorize: public` でテナントのデータに触れる | `tenant-required` |
| 共有の Aggregate がテナントの Aggregate を `Ref` で参照する | `global-references-tenant` |
| 共有データのイベントで、テナントのデータに触れる Use case を動かすポリシー | `policy-without-tenant` |
| 1つのイベントをテナントと共有の両方の Aggregate が出す | `mixed-event-tenancy` |
| `by: tenant` をテナントの中でない操作に書く | `rate-limit-without-tenant` |
| フィールド・入力・ファクトリの引数・イベントのフィールドの `tenant_id`、クレーム名 `tenant_id` / `platform_roles` / `has_permission` | `reserved-name` |

**予約語**（`tenancy` かマップ形式の `roles` があるとき）: 型名 `Permission` `PlatformRole` `Requirement` `TenantId` `TenantPrincipal` `InTenant` `TenantContext` `TenantMismatch` `CrossTenantAudit` `CrossTenantAccess`、Extension point の `has_permission`。

### 11.3 シナリオ（テナントとプラットフォームのロール）

`given.principal` に `tenant`（省略で既定のテスト用テナント `00000000-0000-4000-8000-0000000000a1`、文字列の型なら `tenant-a`。`null` でテナントなし）と `platform_roles` を書ける。`given.aggregates` は既定のテナント（`cross_tenant` の Use case では入力の `tenant_id` のテナント）に置かれる。`cross_tenant` の Use case の `when.input` には `tenant_id` を書く。

```yaml
scenarios:
  - name: another_tenant_sees_no_invitation        # 別テナントの呼び出し元には「見つからない」
    given:
      principal: { roles: [candidate], claims: { email: staff@example.com }, tenant: "00000000-0000-4000-8000-0000000000b2" }
      aggregates: [{ type: Invitation, fields: { ... } }]
    when: { input: { invitation_id: "..." } }
    then: { raises: InvitationNotFound }
  - name: support_revokes_in_the_named_tenant
    given: { principal: { platform_roles: [support], tenant: null }, aggregates: [...] }
    when: { input: { tenant_id: "00000000-0000-4000-8000-0000000000a1", invitation_id: "..." } }
    then: { state: [...] }
```

生成テストは、テナントの中の Use case に「テナントのないトークンは何も読む前に `Unauthenticated`」「最初の成功したシナリオを別テナントで実行すると not found」を、`cross_tenant` の Use case に「テナントのロールだけではテナントをまたげない」を足す。ほかに `rbac.test.ts` / `test_security.py`（権限の解決と継承・スコープごとの判定）、テナントに縛られたリポジトリ・クエリ・カーソル・ポリシー・HTTP（401・403・テナントごとのレート制限）のテストを生成する。

## 12. 複数ファイル形式（`.proto` / `.domain` / `.flow`）

YAML の1ファイルの代わりに、層ごとのファイルにモデルを書ける。読み込むと YAML と同じ内部表現になるので、検証・生成されるコード・`ddd` の各コマンドは同じ（生成テストでも、サンプルのモデルすべてで同じコードになることを確かめている）。決定の経緯は [ADR 0024](../adr/0024-multi-file-format.md)。

| ファイル | 中身 | 層 |
|---|---|---|
| `ddd.yaml` | プロジェクトの設定（`schema_version` `project` `description` `generation` `security` `relationships`）と、コンテキストの一覧 `contexts: [Ordering, Billing]`（この順に並ぶ） | — |
| `<context>/v1/<context>.proto` | データの形と契約: エラー、enum、値オブジェクトと集約のフィールド、Use case とクエリの rpc と入力、認可（権限）、レート制限 | 契約 |
| `<context>.domain` | 集約の規則: 不変条件、状態ガード、ファクトリ、操作、エンティティの不変条件、Extension point、用語集 | ドメイン層 |
| `<context>.flow` | Use case の手順、読み込んだ後の認可、クエリの絞り込み・検索・並び順、ポリシー | アプリケーション層 |
| `<context>.scenarios.yaml` | シナリオ（生成テスト）。中身は YAML 形式の `scenarios:` と同じ | テスト |
| `ddd/v1/options.proto`, `buf.yaml` | `.proto` が使うオプションの定義と buf の設定（`ddd migrate --split` が書く。`buf.yaml` は lint を STANDARD、`ddd/` を lint しない、breaking を WIRE_JSON にする） | — |

`ddd.yaml` のあるディレクトリがモデルの根で、その下のファイルを（`node_modules`・`.` で始まるディレクトリ・`generated` などを除いて）すべて読む。自分の `ddd.yaml` を持つ下のディレクトリは別のプロジェクトなので読まない。`option (ddd.v1.context)` のない `.proto`（ほかのサービスや依存先の proto）はモデルの一部ではないので読まない（ハッシュにも入らない）。`.domain` / `.flow` / `.scenarios.yaml` は1行目の `context <Name>`（YAML は `context:`）で、`.proto` は `option (ddd.v1.context)` でコンテキストを決める。ファイル名と置き場所は自由（`ddd migrate --split` は `.proto` を buf の流儀どおりパッケージのディレクトリ `cleaning_staff/v1/` に置く）。1つのコンテキストに `.proto` は1つ、`.domain` / `.flow` / `.scenarios.yaml` は複数に分けてよい（パスの順に読む）。

### 12.1 説明とコメント

宣言のすぐ上（空行を挟まない）のコメントが、その宣言の説明（YAML の `description`）になる。protobuf と同じ規則。空行を挟んだコメントはただのコメント。

```proto
// 招待先のメールアドレス        ← EmailAddress の説明
message EmailAddress { ... }

// ただのメモ（空行があるので説明ではない）

message Invitation { ... }
```

説明を書く場所は宣言のある1か所だけ。エラー・enum・値オブジェクト・集約・フィールド・Use case とクエリ（rpc）は `.proto`、不変条件・ガード・ファクトリ・操作・Extension point とその引数は `.domain`、ポリシーは `.flow`。引数の説明は、引数を1行に1つずつ書き、その行のすぐ上に `//` で書く。`.domain` の `aggregate X {` と `.flow` の `flow` / `query` の上のコメントは説明にならない（説明は `.proto` 側）。

### 12.2 `.proto`

proto3 そのもの（`buf build` / `buf lint` / `buf breaking` が読める）。モデルの意味は `ddd.v1` のオプションで付ける。

```proto
syntax = "proto3";
package ordering.v1;
import "ddd/v1/options.proto";
import "google/protobuf/timestamp.proto";

option (ddd.v1.context) = { name: "Ordering" subdomain: CORE };

// The order was not found.
message OrderNotFound {
  option (ddd.v1.error) = { code: "order_not_found" message: "No such order" };
}

message OrderClosed {
  option (ddd.v1.error) = { code: "order_closed" message: "The order is closed" };
}

enum OrderStatus {
  ORDER_STATUS_UNSPECIFIED = 0;
  ORDER_STATUS_OPEN = 1;
  ORDER_STATUS_PLACED = 2;
}

// An order
message Order {
  option (ddd.v1.aggregate) = { identity: "id" authorize { authenticated: true } };
  string id = 1 [(ddd.v1.type) = UUID];
  OrderStatus status = 2;
  // When it was placed.
  optional google.protobuf.Timestamp placed_at = 3;
  repeated string tags = 4 [(ddd.v1.rules) = { max_items: 5 }];
}

service OrderingService {
  // Opens an order.
  rpc OpenOrder(OpenOrderRequest) returns (OpenOrderResponse) {
    option (ddd.v1.authorize) = { roles: ["clerk"] };
  }
  rpc PlaceOrder(PlaceOrderRequest) returns (PlaceOrderResponse) {
    option (ddd.v1.use_case) = { actor: "Clerk" };
    option (ddd.v1.authorize) = { roles: ["clerk"] };
    option (ddd.v1.rate_limit) = { requests: 10 per: MINUTE by: PRINCIPAL };
  }
}

message OpenOrderRequest {}
message OpenOrderResponse {
  string result = 1 [(ddd.v1.type) = UUID];
}
message PlaceOrderRequest {
  string order_id = 1 [(ddd.v1.type) = UUID];
  google.protobuf.Timestamp at = 2;
}
message PlaceOrderResponse {
  bool result = 1;
}
```

**宣言**

| モデル | `.proto` |
|---|---|
| エラー | `message` + `option (ddd.v1.error) = { code message }`。フィールドが `details` |
| enum | `enum`。値は `<ENUM名の大文字スネーク>_` を外して小文字にしたもの（`ORDER_STATUS_ON_HOLD` → `on_hold`）。`ddd migrate --split` は値をそのまま大文字にして書く（`x__y` → `ST_X__Y`。Connect のランタイムと同じ綴り）。番号 0 の値は読まない（buf lint が求める `_UNSPECIFIED`）。それ以外の名前は `[(ddd.v1.value) = "x"]` |
| 値オブジェクト | `message` + `option (ddd.v1.value_object) = { normalize { field: "value" steps: [STRIP, LOWER] } }`（`normalize` がなければ `{}`） |
| 集約 | `message` + `option (ddd.v1.aggregate) = { identity: "id" tenancy: TENANCY_GLOBAL authorize { ... } rate_limit { ... } }` |
| エンティティ | 集約の中の入れ子の `message` + `option (ddd.v1.entity) = { identity: "line_id" }` |
| Use case | `service` の `rpc`。rpc 名が `command`、名前は rpc 名のスネークケース（違うときは `(ddd.v1.use_case) = { name: "x" }`）。入力は request のフィールド。`(ddd.v1.use_case)` に `actor` `transaction: NONE` `idempotency_key` `retry: true` |
| クエリ | `rpc` + `option idempotency_level = NO_SIDE_EFFECTS;`。パラメータは request のフィールド（`optional` が省略可、つけないと `required: true`）。検索語（`search` の名前）・`limit`・`cursor` も request に置くが、パラメータには数えない |
| 認可 | `(ddd.v1.authorize) = { public: true }` / `{ internal: true }` / `{ authenticated: true }` / `{ roles: [...] permissions: [...] cross_tenant: true }`。`allow_if` の規則は `.domain` / `.flow` の `authorize` 文 |
| レート制限 | `(ddd.v1.rate_limit) = { requests: 10 per: MINUTE by: TENANT }`、既定から外すのは `{ none: true }` |

Error・Value Object・Aggregate・Entity と Use case の request のフィールド番号は、書いた番号がそのまま生成される契約（`generated/proto/`、Connect の binary codec）の番号になる（宣言の順と違う番号は YAML の `number` として読む）。フィールドを消して番号を `reserved` で空けてよい（`reserved` 文は読み飛ばし、生成する `.proto` は使わない番号を `reserved` に書く）。同じ番号を 2 つのフィールドに使うとエラー（`duplicate-field-number`）。cross_tenant の Use case の `tenant_id` は 1 番。クエリの request、response、`Item` など、モデルのフィールドでないメッセージは宣言の順に 1, 2, 3 … と振り、違う番号はエラー（`field-number`）になる。

response の `message` は契約（ConnectRPC などで使う形）として書くもので、モデルは読まない（戻り値の型は手順の `return` から決まる）。`ddd migrate --split` は戻り値の型から書く。

**型**

| モデルの型 | `.proto` |
|---|---|
| `String` / `Integer` / `Boolean` | `string` / `int64`（`int32` なども可） / `bool` |
| `UUID` / `Decimal` / `Date` | `string [(ddd.v1.type) = UUID]` / `DECIMAL` / `DATE` |
| `DateTime` | `google.protobuf.Timestamp` |
| `Ref[Order]` | `string [(ddd.v1.ref) = "Order"]` |
| `List[X]` | `repeated X` |
| `required: false` | `optional`（`repeated` は `[(ddd.v1.optional_list) = true]`） |
| 値オブジェクト・enum・エンティティ | その名前（集約の外からエンティティを指すときは `Order.OrderLine`） |
| それ以外（`Optional[String]` など） | `string [(ddd.v1.type_expr) = "Optional[String]"]` |
| `constraints` | `[(ddd.v1.rules) = { min_length: 3 max_length: 254 pattern: "..." }]`（キーは YAML と同じ） |

`double` / `float` / `bytes` にはモデルの型がないのでエラー。`oneof` `map` `stream` も使えない。

### 12.3 `.domain`

```ddd-domain
context Ordering

glossary {
  "Order": "A customer's request for goods"
}

// Whether the customer may order (implemented by hand).
extension credit_ok(customer: String) -> Boolean default true

aggregate Order {
  // Placed orders know when.
  invariant placed_has_time: status != placed or placed_at != null else OrderClosed

  guard is_open: status == open else OrderClosed

  // Opens an order.
  factory open(id: UUID) {
    new { id, status: open, tags: [] }
    emit OrderOpened { id }
  }

  operation place(at: DateTime) requires is_open {
    change { status: placed, placed_at: at }
    emit OrderPlaced { id, at }
  }
}
```

| 文 | 意味（YAML） |
|---|---|
| `invariant <name>: <規則> else <Error> [on construct]` | `invariants`。`on construct` / `on transition` / `on construct, transition`（既定、書かない）が `check_on` |
| `guard <name>[(<引数>)]: <条件> else <Error>` | `state_guards` |
| `factory <name>(<引数>) [requires <ガード>, ...] { new { ... } emit ... }` | `factories`（`new` が `fields`） |
| `operation <name>(<引数>) [requires ...] { change { ... } emit ... }` | `operations`（`change` が `changes`） |
| `emit <Event> { a, b: <式> } [when <条件>]` | `emits`。`a` だけならパラメータかフィールドの値、`b: 式` は計算した値 |
| `new` / `change` の `{ id, status: open }` | `id` だけは `id: id` と同じ |
| `<name>: <型>?` | 省略できる引数（`required: false`） |
| `entity <Name> { invariant ... }` | エンティティの不変条件（集約の中に書く） |
| `value <Name> { invariant ... }` | 値オブジェクトの不変条件 |
| `authorize <規則>` | 集約を識別子で読むときの `allow_if` |
| `extension <name>(<引数>) -> <型> [default <値>]` | `extension_points`（`default` が `test_default`。値は YAML の書き方） |

規則・条件・値はすべて §4 の Rule 式で、YAML に書くのと同じ文字列としてそのまま検査される（`and` / `or` / `not`、enum の値は小文字のまま）。式は行の終わりで終わる。長い式は括弧の中で改行できる。`requires a,` のように `,`（`where` では `and`）で終わる行は、次の行に続く。改行を含む `/* ... */` は行の終わりと同じで、その前の文を終える。式の文字列に改行を入れるときは `"a\nb"` と書く（`ddd migrate --split` も YAML の文字列の改行をこう書く）。

### 12.4 `.flow`

```ddd-flow
context Ordering

flow open_order() {
  let order = Order.open(id: ids.new)
  save order
  return order.id
}

flow place_order(order_id, at) {
  let order = load Order(order_id) else fail OrderNotFound
  if order.status == placed {
    return false
  } else if order.status == open {
    order.place(at: at)
  } else {
    fail OrderClosed
  }
  save order
  publish OrderPlaced after commit
  return true
}
```

| 文 | YAML の手順 |
|---|---|
| `flow <name>(<入力の名前>, ...) { ... }` | Use case の `steps`。括弧の中は rpc の request のフィールド名（型は `.proto`）。過不足はエラー |
| `let x = load Order(<識別子>) [else fail <Error>]` | `load`（`else fail` が `not_found`） |
| `let x = Order.open(id: <式>, ...)` | `create`（`Order` が集約のとき。そうでなければ `let`） |
| `x.place(at: <式>)` | `invoke` |
| `let total = <式>` | `let` |
| `save x` / `publish E` / `publish E after commit` | `save` / `publish` / `publish_after_commit` |
| `if <条件> { ... } else if ... { ... } else { ... }`、`if <条件> fail <Error>` | `if` |
| `fail <Error>` / `return <式>` | `fail` / `return` |
| `authorize <規則>` | `authorize.allow_if`（flow の一番外側に1つ。読み込んだ集約を参照できる） |

クエリとポリシー:

```ddd-flow
query search_invitations(status, created_after) from Invitation {
  where status == :status
  where created_at > :created_after
  where company_id == principal.company_id
  where archived == false
  search q on email.value, name trigram >= 0.4
  order by relevance, created_at desc
  page 20 max 100
  returns id, email, status
}

// Registers the staff member when an invitation is accepted.
policy register_staff_on_acceptance on CleaningStaff.InvitationAccepted {
  run register_staff(invitation_id: event.id, joined_at: event.at)
}
```

YAML のモデルでも、Web の「レビュー」タブ → 「フロー図」で Use case・クエリ・ポリシーを 1 ブロックずつこの書き方で書き換えられる（docs/reference/discovery-and-editing.md §12）。

クエリに `allow_if` の規則（`authorize <規則>`）は書けない（§10.5。行の絞り込みは `where ... principal.<メンバー>`）。`authorize`・`search`・`page`・`returns` は1つのクエリに1回まで、同じ名前の `flow` / `query` を2回書くとその2つ目にエラーが出る。`where` の右辺は `:パラメータ`、`principal.<メンバー>`、リテラル（YAML の書き方）のどれか。`where a == :x and b > :y` と1行にも書ける。`search <パラメータ> on <フィールド>, ... <trigram|prefix|exact> [>= 類似度]`、`order by` の向きは `relevance` が `desc`、それ以外が `asc` のとき省略できる。`page` を書かなければ 20 件・最大 100 件。

### 12.5 シナリオ（`.scenarios.yaml`）

```yaml
context: Ordering
aggregates:
  Order:
    - name: an_open_order_can_be_placed
      given: { aggregate: { id: "00000000-0000-0000-0000-000000000001", status: open, tags: [] } }
      when: { operation: place, args: { at: "2026-01-01T10:00:00+00:00" } }
      then: { state: { status: placed } }
use_cases:
  open_order:
    - name: opens
      given: { ids: ["00000000-0000-0000-0000-0000000000aa"] }
      when: { input: {} }
      then: { returns: "00000000-0000-0000-0000-0000000000aa" }
```

各シナリオの書き方は §7（Use case・集約）と §10（クエリ）と同じ。存在しない集約・Use case・クエリの名前はエラー。

### 12.6 コマンドとエディタ

- `ddd init <dir> --split`: サンプルを複数ファイル形式で作る。
- `ddd migrate model.ddd.yaml --split [--out dir]`: YAML を複数ファイル形式に書き出す（YAML は残す。設定とシナリオの YAML コメントは残り、ほかのコメントは説明と区別された `//` コメントになる。`queries:` のような見出しのキーや入れ子のキー、行末のコメントは、いちばん近い宣言の上に置く）。書いた結果を読み戻して検証してから終わる。
- `ddd validate|diff|generate|rules <dir>`（または `<dir>/ddd.yaml`）: `ddd.yaml` があればそのディレクトリを複数ファイル形式として読む。引数がなく `./model.ddd.yaml` もなければ `./ddd.yaml` を読む。診断はファイル名と行で出る（`ordering.flow:12:7: error [...]`）。
- 生成されたマニフェストの `model_sha256` は、すべてのソースをパスの順につないだものの値。YAML から移ると、生成コードは同じでもマニフェストだけ1回更新される。
- VS Code 拡張機能: `.domain` / `.flow` の色付け、プロジェクト全体の診断（開いていない `.proto` の誤りも、そのファイルに出る）、名前の補完・ホバー・定義へ移動（別のファイルにも飛ぶ）、名前の一括変更（F2。エラー・enum・enum の値・値オブジェクト・集約・エンティティ・イベント・フィールド・ガード・ファクトリ・操作・Extension point・Use case とその Command）、参照の一覧。
  - 名前の変更は宣言への参照をたどって書き換える（[ADR 0037](../adr/0037-symbol-index-and-recovering-parsers.md)）。別のコンテキストや別の集約に同じ名前の宣言があっても、選んだ宣言とその参照だけを変える。enum はその enum の値の接頭辞も変える。enum の値の変更は `.proto` の値のトークンも変える（`STATUS_OPEN` は `open`、または `(ddd.v1.value)` の文字列）。フィールドの変更は、ルール、Factory と操作のキー、identity と normalize、シナリオのデータ、クエリのフィールドと where、ポリシーの引数まで変える。Use case と Command は、Command が Use case の名前の PascalCase なら（複数ファイル形式の既定）一緒に変わる。`.proto` の rpc、Request と Response の名前、`use_case` のオプションも変わる。`new { id }` や `fields: [status]` のような省略した書き方は、変えたあとも省略のまま残る。YAML のファイルは名前の部分だけを書き換える。YAML と複数ファイル形式で同じ規則。
  - 変更しないのは次のとき。新しい名前がそのコンテキストですでに使われている。参照の位置がわからないか、どの宣言を指すか決められない参照がある。変更で新しいエラーが出る。モデルを読めない。
  - 定義へ移動・ホバー・参照も、名前ではなく宣言で引く。
- 構文エラーがあっても読み続ける。各ファイルの構文エラーをすべて出し（1 行に 1 つ、ファイルごとに 100 件まで）、読めた宣言は残す。ほかのファイルの意味の診断（未定義の型など）も出る。構文エラーのあるファイルと、そのファイルを読む節の意味の診断だけは、失われた部分から出たかもしれないので出さない。`ddd validate` と VS Code で同じ。構文エラーのあるファイルも、読めた名前は補完・ホバーに出る。
- Web: モデルのタブの「複数ファイル形式…」で、ファイルごとに見て・編集して（入力のたびに検証）、YAML に変換してモデルに反映できる。ZIP の書き出しと、ZIP・ファイル・フォルダの読み込みもできる。保存されるのは YAML。core の `applySplitToYaml` は、ファイルで変わったところだけを元の YAML に書き込む（コメント・flow スタイル・アンカーはそのまま）。元の YAML がないか、部分的な書き換えでファイルと同じモデルにならないときだけ全体を書き直す（このときコメントは残らない）。
