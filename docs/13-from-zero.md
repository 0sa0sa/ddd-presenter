# 13. 0 から作るとしたら

2026-12-11 のレビュー（9 領域と全体）と修正をもとに、今の要件のまま 0 から作るときの形と、今の状態からそこへ移る手順を書く。根拠はレビュー報告 `.audit/review/<領域>.md` と修正報告 `.audit/fix/<領域>.md`。指摘は ID（ARCH-n、CORE-n など）で引く。

状態の書き方:

| 印 | 意味 |
|---|---|
| **済** | wave 1 で直し、統合ブランチ `redesign-integration` に入った。main はまだ変えていない |
| **wave 2** | 各修正報告の「Needs other areas」を配線した。共有の契約は `.audit/fix/WAVE2.md`。統合済み |
| **wave 3** | §5 の残りの手順を領域ごとに実装し、統合ブランチ `wave3-integrate` に入れた。分担は `.audit/fix/WAVE3.md`。main はまだ変えていない |
| **決めた（2026-12-11 に持ち主が確認）** | 持ち主の決定待ちの問いに wave 3 が既定の答えを置き、2026-12-11 に持ち主がそのままでよいと確認した。§4 に理由と、変える場合の手順を書く |
| **残り** | まだ手を付けていない。理由は各節に書く |

## 1. 目的と結論

0 から作っても、製品の分け方（DSL → 検査 → 生成、ボード、レビュー、証明）と部品の多くは変えない。変えるのはデータの持ち方と、同じ意味を何か所にも書いている構造で、要点は 4 つある。(1) 構文木とは別に、名前と型を解決した 1 つのモデルを作り、型付きの式と解決済みの型をノードに載せる。今は型付きの式がパス文字列をキーにした副表にあり、利用側が 43 か所でパスを組み立て直している（ARCH-3、CORE-17）。(2) 「どの検査をどの順にどの値で行うか」を 1 つの計画にし、Python 生成・TypeScript 生成・Z3・Lean・プロパティテストがそれを読む。今は別々に書いてあり、ずれた結果、Z3 が「証明」と言った性質を生成コードが破る例が 7 種類見つかった（ARCH-5、VER-1〜7）。(3) パッケージを利用者で分ける。今の core は言語の中心に、ボード・AI・SQL の計画・レビューを合わせた 29 モジュールを再 export している（ARCH-4）。(4) 書く構文を 1 つにする。今は YAML と複数ファイル形式の両方を保守し、Web は YAML しか編集できない（ARCH-7）。どちらを正にするかは持ち主が決める（§4.1）。一方、次の表のものは今の設計が正しく、0 から作っても同じにする。

| 残すもの | 理由（出典） |
|---|---|
| 式言語と型検査器（トークン数と入れ子の上限、型付き `TExpr`、Enum の文脈解決、null の絞り込み） | 1600 件の壊れた入力の fuzz でクラッシュ 0。足すのはエラーコードと絞り込みの範囲だけ（CORE From zero 5） |
| 両構文を同じ生データに組み立て、`readModelData` に渡す境界 | 検査器と生成器が 1 つで済む。11 モデルで IR の往復が一致（SPLIT From zero A） |
| 複数ファイル形式の文法（本物の `.proto`＋`.domain`/`.flow`） | 契約が buf と ConnectRPC でそのまま使える（SPLIT From zero A） |
| Z3 に SMT-LIB の文字列だけを送る。到達可能な状態での絞り込み。反例を質問とシナリオにする流れ | 過小近似の例なし。反例が最も役に立つ出力（VER「What is right」） |
| 生成コードの形: Pydantic `DomainModel`、Zod＋クラス、TanStack のファクトリ、`tenant_id`＋FORCE RLS＋`set_config(…, true)`、凍結した RBAC、RFC 8725 の JWT | psycopg＋PGlite、tsc、eslint、Prettier で確かめた（GP・TS「keep」） |
| `templates/*.txt` の TS ランタイム、出力器の文字列ビルダー | ruff・Prettier と一致する出力を出せている（ARCH §3） |
| サーバーの防御（Host の許可リスト、Origin と JSON のみの CSRF、SameSite=Lax、argon2、`ai_enabled_by`）、追記だけのマイグレーション、楽観排他 | 47 ルートすべてで認証・認可を確かめた（SC「What holds up」） |
| ブラウザも同じ core で検査し、サーバーが保存・生成・証明・AI を持つ分担 | ブラウザと CLI が同じ検査のコードを使う（ARCH §3、WEB「Parts I would keep」） |
| フロー・条件・`flowedit`、アーキテクチャの導出、XML 読み取りの防御、「AI は提案だけ、人が受け入れる」 | DISC「Keep as is」 |
| CLI の原子的な書き込み（バックアップと戻し） | SC From zero 8 |

## 2. 全体の形

### 2.1 パッケージ（利用者で分ける）

```
@ddd/lang       構文（YAML の読み取り、分割形式の字句・構文、ソースマップ）、生データ、
                解析 → Model、診断、式の検査器、編集と印字器、言語サービス（両形式）
@ddd/semantics  Model から導く、ターゲットに依存しない事実: 状態機械、OperationPlan、
                セキュリティのスコープ、テーブルとクエリの計画、ルールの使用、振る舞いの差分、フロー、アーキテクチャ
@ddd/codegen    生成の計画、出力器の枠組み、manifest・plan・lock
  /python, /typescript   ターゲットごとの出力器
@ddd/verify     OperationPlan からの Z3 の符号化。Lean は experimental
@ddd/review     PM への質問、証明の質問、Markdown/Mermaid の描画（純粋。CLI と Web が使う）
@ddd/board      EventStorming のボード、操作、マージ、ワークショップ、draw.io、モデルとの同期、AI のプロンプト
@ddd/cli  @ddd/server  @ddd/web  @ddd/lsp  vscode
fixtures/       共有のサンプルモデル（examples は packages を import しない。逆も同じ）
```

- `lang` は機能のコードを持たない。`board` は `lang`（編集）だけに依存する。
- パッケージをまたぐ相対 import をしない。20 行ほどのスクリプト（`graph.ts` と同じもの）で検査する。
- 今との差: core は src だけで 20,919 行あり、Web だけが使うもの（workshop、sync、drawio、flowedit）、Web とサーバーが使うもの（discovery、facilitator、assist）、生成だけが使うもの（テーブルとクエリの計画、rulecheck）を含む（ARCH-4）。

### 2.2 中心のデータ

生データ → 書いたとおりの木 → 解決済みモデルの 3 段にする。今の `ModelIR` は 2 段目にあたる。

```ts
// 1. 両構文が作る JSON（今の readModelData の入力）。パス → file:line:col のソースマップを持つ
type RawModel = { data: unknown; sourceMap: Map<string, Loc> };

// 2. 書いたとおりの木（今の ModelIR）。文字列とパスのまま。編集とソースマップが使う
type ModelAst = { contexts: ContextAst[]; path: Path /* … */ };

// 3. 解決済みモデル。エラーがあっても全体を作る。生成・検証・レビューはこれだけを読む
type Model = { contexts: Map<ContextId, Context> };
type Context = {
  aggregates: Map<AggregateId, Aggregate>;
  events: Map<EventId, Event>;          // イベントは宣言として 1 回だけ作る（CORE-26）
  useCases: Map<UseCaseId, UseCase>;   // ポートとリポジトリを記録
  /* valueObjects, enums, errors, queries, policies … */
};
type Type =
  | { kind: "prim"; name: PrimitiveName }   // String, Integer, Decimal, UUID, DateTime など
  | { kind: "ref"; target: AggregateId; id: "UUID" | "String" | "Integer" }   // CORE-1, 2
  | { kind: "list"; item: Type } | { kind: "optional"; inner: Type }
  | { kind: "named"; decl: TypeId };
type Field = { name: string; type: Type; required: boolean; constraints: Constraint[]; number?: number; decl: Path };
type Expr = { src: string; typed?: TExpr; decl: Path };   // 式は持ち主のノードに載る（ARCH-3）
type Authorize =                                            // either/or は判別共用体（CORE-18）
  | { kind: "public" } | { kind: "internal" }
  | { kind: "principal"; roles: RoleId[]; permissions: string[]; allowIf?: Expr; crossTenant: boolean };

// 解析が名前を解決するときに記録する。補完・ホバー・定義・名前の変更は両形式でこれだけを読む
type SymbolIndex = {
  decls: Map<SymbolId, { kind: SymbolKind; name: string; context: ContextId; owner?: SymbolId; loc: Loc }>;
  refs: { id: SymbolId; file: string; span: [number, number] }[];
};
type Diagnostic = { code: string; severity: "error" | "warning" | "info"; message: string; path: Path; loc?: Loc };
```

### 2.3 パイプライン

```
files → syntax (yaml | split) → RawModel + SourceMap → read → ModelAst → analyze
      → Model + SymbolIndex + Diagnostic[] → plan(features) → emit(target) → GeneratedFile[]
      → manifest / plan（手編集・古いファイル・破壊的変更） → atomic write
```

- 矢印はどれも純粋な関数で、出力に golden テストを持つ。
- ブラウザは `analyze` まで動かす。サーバーは `plan`・`emit`・`verify` を動かす。
- 形のエラーがあっても `analyze` を止めない。形エラーのあるパスの下の意味の診断だけを抑える（CORE-15）。

### 2.4 生成の構造

計画（ターゲットに依存しない純粋なデータ）を 1 回作り、両ターゲットと Z3 が読む。

```
Model ─┬─ OperationPlan ─────┬─ python/domain, typescript/domain
       │                     ├─ python/properties, typescript/properties（宣言するエラーもここから）
       │                     ├─ verify/encode（Z3）, verify/lean
       │                     └─ review（証明の質問）
       ├─ ServicePlan ──────── 両ターゲットの transport（REST・Connect を同じハンドラの流れで）
       ├─ PersistencePlan ──── sql.ts → 両ターゲットのリポジトリ
       ├─ ScenarioPlan ─────── 両ターゲットの tests（値の選び方、別の principal・tenant）
       └─ GenerationFeatures ─ 両ジェネレーター、architecture、flows（どのファイルを作るか）
```

```ts
type CheckStep = {
  phase: "build" | "field-constraint" | "construct-inv" | "transition-inv" | "event" | "division";
  source: ProofSource;   // どのルール・制約か
  expr: TExpr;
  when?: TExpr;          // 短絡、emit.when、replace_where の該当
  error: ErrorId;
};
type OperationPlan = { owner: AggregateId; op: string; steps: CheckStep[]; assumes: InvariantId[] /* enforcedInvariants */ };

type Procedure = {
  name: string; kind: "useCase" | "read" | "query";
  input: MessageShape;                       // フィールド番号つき（ARCH-1）
  auth: Authorize; rateLimit?: RateLimit;
  errors: Record<ErrorCode, HttpStatus>;     // 宣言外のエラーは 500 と onError
};
type ServicePlan = { context: ContextId; procedures: Procedure[]; transports: ("rest" | "connect")[] };

// 値の意味。生成のランタイムが実装し、エンコーダの事実と PROOF_ASSUMPTIONS はここから作る（VER From zero B）
const SEMANTICS = {
  stringLength: "code-points",
  decimal: { precision: 28, rounding: "half-even" },
  divisionByZero: "ConstraintViolation",
  normalize: { strip: "shorter-or-equal", lower: "may-grow", upper: "may-grow" },
} as const;
```

- 各ターゲットは層ごとの出力器（`domain`、`application`、`tests`、`persistence`、`security`、`transport`）を持つ。出力器は `(Plan, TargetNames)` だけを受け、IR のパスを読まない。
- 予約語と命名はターゲットの `TargetNames` に置く。今は Python の予約語が `core/src/validate.ts` にある。解析は有効なターゲットに予約語を問い合わせる。
- モデルの文字列が出力に入る道は、ターゲットごとの `comment()`・`docstring()`・`str()` と `sql.comment()` だけにする（GP-1〜3）。
- ランタイムは本物のソースファイルにする（TS は今の `templates/*.txt`、Python も `.py` に。GP-16）。機能の切り替えは文字列の差し込みでなく、省略できるフックとコンストラクタの選択肢にする（TS-11）。
- 生成器の版は `package.json` から読み、出力が変わったのに版が同じならテストが落ちる（ARCH-2）。
- 整形は TS が Prettier（§4.3）。Python は `ruff format` を後段に使える（GP-17。優先度は低い）。

### 2.5 Web とサーバー

```ts
// Web: 保存する文書ごとの同期ストア（React の外）
type DocSync<T> = {
  base: { version: number; value: T };   // サーバーが知っている最後の版
  local: T;                               // 利用者が編集しているもの
  status: "clean" | "dirty" | "saving" | "conflict" | "error";
  error?: ApiError;                       // { error, code }
};
// プロジェクトごとに 1 つ。モデル、ボード、図のレイアウトのストアを持つ
type ProjectSession = { model: DocSync<string>; boards: Map<BoardId, DocSync<Board>>; layouts: Map<Level, DocSync<Positions>> };

// サーバー: ボードは項目単位の操作。投票者とコメントの作者はセッションのユーザーで刻む
type BoardOp =
  | { kind: "add" | "edit"; item: Item } | { kind: "move"; id: ItemId; x: number; y: number }
  | { kind: "vote" | "unvote"; id: ItemId } | { kind: "comment"; id: ItemId; text: string }
  | { kind: "connect"; from: ItemId; to: ItemId } | { kind: "remove"; id: ItemId };

// サーバー: 重い派生処理はジョブ。不変な版の結果は保存する
type JobKind = "generates" | "preview" | "proof" | "ai";
// version_artifacts(project_id, version, kind, ok, json)。証明はモデル本文のハッシュでも引く
// 複数ファイル形式を正にするなら、プロジェクトはファイルの対応表 { "ddd.yaml": …, "ordering/v1/ordering.proto": … }
```

- ルートは資源ごとのモジュールで、`deps = { db, config, auth, ai, proofs, cache }` を受け取る。必要な役割は登録時に宣言する（ARCH-12）。
- エラーの本文は `{ error, code }`。Web はコードで日本語の文言を選ぶ（WEB-14）。
- ジョブは鍵つきの single-flight で、種類ごとに並行数と待ちの上限（Z3 は 1、CLI は 2）、締め切り、`AbortSignal` を持つ。失敗はキャッシュしない。
- 図のレイアウトの保存先は 1 つ。ドメイン図はアーキテクチャ図の「ドメイン」段にする（ARCH-9）。

### 2.6 ドキュメント

```
README.md            製品の説明、導入、10 行のクイックスタート、リンク（120 行まで）
docs/product/        01〜08（08 は履歴と明記）
docs/reference/      dsl（前の 10）、generated-code（docs/product/05 §2〜8 と docs/09 §3・§14〜22 を今の状態として統合）、
                     cli、discovery-and-editing（前の 11）、server-ops（§11 のセキュリティと環境変数）
docs/adr/NNNN-*.md   1 ファイル 1 決定（背景、決定、退けた案、結果）。変えるときは新しい ADR から参照する
```

- 前の docs/09 は 900 行の時系列の記録で、今の動作が 4 つのファイルに散っている（ARCH-13）。リファレンスは「今どうなっているか」だけを書く。
- 「確かめた事実」とテストの一覧は文章にせず、テストの名前にする。
- `core/test/docs.test.ts` を reference のすべての DSL のコードブロックに広げる。
- 実行時の動作が docs に依存しないようにする。今は `server/src/ai.ts` が `docs/reference/dsl.md` をシステムプロンプトとして import している（手順 30 の残りではなく、サーバーの側の手順）。

**wave 3（手順 30）**: docs/09 を ADR の索引にし、29 節を `docs/adr/0001〜0029` に 1 節 1 ファイルで移した（本文は変えず、「状態」に後の変更を足した）。wave 3 の決定と既定は ADR 0030〜0037。`docs/reference/` に `generated-code.md`・`cli.md`・`server-ops.md` を新しく書き、README を短くした。`core/test/docs.test.ts` が、README と docs のすべての相対リンクの行き先と、reference のすべてのコードブロック（生成した例からの抜き出しで、バイト単位で一致する）を確かめる。
**wave 3 済（手順 30 の残り）**: docs/10 を `docs/reference/dsl.md`、docs/11 を `docs/reference/discovery-and-editing.md` に、01〜08 を `docs/product/` に `git mv` で移し、文書の相対リンク、コードのコメント、`server/src/ai.ts` の import、テストを新しいパスに直した（65d27f7）。08 の冒頭に履歴と書いた。`dsl.md` と `discovery-and-editing.md` のコードブロックは手で書いた例なので、抜き出しの検査から外す（`dsl.md` §12 は別のテストが確かめる）。生成されるコードのコメントにある `docs/10 §12`（`options.proto`）と `docs/05 §8`（TS の `rate-limit.ts`）は、生成器の版を上げるときに直す。

## 3. 領域ごと

### 3.1 モデルと検査

**0 から**
- `ModelAst` と `Model` を分ける（§2.2）。生成・検証・使用・状態機械は `Model` だけを読み、`exprs`・`fieldTypes` の副表と `formatPath` での引き直しをなくす（CORE-17）。
- 検査はパスの並び（names → types → exprs → steps → scenarios → security → queries）。式のエラーはコードを持ち、「1 つの誤りに 1 つの診断」の抑制は `(code, name)` の集合で決める（CORE-16）。
- either/or は判別共用体にする。`""` の番兵、`roles` と `roleDefs` の二重持ち、パーサーでのテナンシーの型の推論をやめる（CORE-18）。
- 名前の変更は `SymbolIndex` の参照の範囲を書き換える。YAML と分割形式で同じ関数にする。`set/add/remove` は yaml の `Document` のまま、作者のインデントを保つ。

**この実行で（済、24 件。CORE-17・18・26 以外）**
- `Ref` は参照先で比べる。String・Integer の識別子への `Ref` はヒントつきのエラー（CORE-1、2。§4.2）。
- 手順のデータフロー: 保存していない変更を分岐ごとに追う（CORE-3）。`if` の null 確認が枝の中と、`fail`/`return` で終わる枝のあとに効く。ガードの引数にも効く（CORE-4、5）。
- 名前の変更: スカラーのソース文字列をトークン単位で書き換える（折り返し、`allow_if`、`then.emits` の文字列形）。既にある名前への変更は断る（CORE-6〜9）。
- `roles: []` は `empty-authorize` エラー。ありえない日付と 2^53 を超える整数リテラルもエラー（CORE-11〜13）。
- `unknown-key` だけなら意味の検査を続ける（CORE-15 の一部）。`ExprError.kind` で分岐し、メッセージの正規表現をやめた（CORE-16）。
- 4 スペースのファイルを編集しても変わるのは 1 行。差分の表は 4M セルまで（CORE-19）。ボードとの対応は `kind:context:aggregate:name` で取る（CORE-14）。
- `names.ts`、クエリの IR を `ir.ts` へ、テーブルの計画を `sql.ts` へ（CORE-24、25）。

**済（wave 2）**: `validateModelText` が `locate` を返す（Web の打鍵ごとの二重解析をなくす）。`project` の制御文字を拒む（GP-1 の core 側）。YAML の名前の変更の前後で検査する LSP・Web 側（CORE-9）。

**wave 3**: 解析が検査済みの式を IR の要素に載せ（`typed`）、利用側はすべてそこから読む。`ContextAnalysis.exprs` は要素から作るビューとして 1 リリースだけ残す。`exprs.get(` の利用は 0（CORE-17、ARCH-3。手順 17）。`AuthorizeIR` を `public | internal | principal` の判別共用体に、シナリオの principal と `then` も判別共用体に。読めない `when.operation` は `""` でなくシナリオごと落とす（CORE-18 の一部）。Use case・シナリオ・アクセスの検査を `steps.ts`・`scenarios.ts`・`access.ts` のパスに分けた（CORE-26）。パーサーはテナンシーの型を書いたまま持ち、テナントの id の型は解析が導く（`tenantIdType`）。`roles` は `tenantRoles` の 1 か所、`generation.typescript` は TS ターゲットだけが必須、`check_on` は空でない組（CORE-18。手順 21）。どれも golden（796 ファイル）と診断のコーパスが変わらないことで確かめた。

**残り**: `unknown-key` 以外の形のエラーは今も意味の検査を止める（要素が落ちて「unknown type」が連鎖するため）。イベントを宣言として 1 回だけ作ること（§2.2）。派生のビュー `ContextAnalysis.exprs` を次のリリースで消すこと。

### 3.2 複数ファイル形式と言語サービス

**0 から**
- 文法と層は変えない（§1）。
- `SymbolIndex` を 1 つ作り、補完・ホバー・定義・名前の変更を両形式で同じ関数にする。今は `language.ts`（1,808 行、YAML）と `split/language.ts` が別の振る舞いをする（SPLIT-15）。分割形式の式はソースの切り出しなので、オフセットはそのまま対応する。
- 構文解析は文とブロックの単位で回復し、1 ファイルに複数のエラーを出し、読めた宣言を残す（SPLIT-12）。
- 書いた `.proto` が契約。フィールド番号と `reserved` をそのまま運び、`generated/proto` に作り直さない（ARCH-1、ARCH-8）。
- YAML への書き戻しは、変わったキーだけを `applyEdits` で書く。ソースを集める関数は core に 1 つ。LSP はファイルごとに内容ハッシュで AST を保持し、`didChangeWatchedFiles` を扱う。

**この実行で（済）**
- 書きかけの `reserved`・`extend` で止まらない（SPLIT-1）。17,034 入力の fuzz でクラッシュも停止も 0。
- 名前の変更: 同名の宣言が 2 つあれば断る（SPLIT-2）。別の Enum の値を変えない（SPLIT-3）。手で整えた YAML を書き直さない（SPLIT-11）。エラーの集合で比べる（SPLIT-14）。
- `applySplitToYaml`: 変わったところだけを YAML に書き戻す。11 モデルで、変えていないファイルはバイト単位で元に戻る（SPLIT-4）。
- `migrate --split` が YAML のコメントを 1 つも落とさない（SPLIT-6）。`collectModelSources` を core に 1 つ（SPLIT-5、C1）。
- 重複の報告、`/* */` の改行、文字列内の改行、Enum 値のつづり、パラメータの説明（SPLIT-7〜10、13）。
- ARCH-1 の暫定: 宣言の位置と違うフィールド番号は `field-number` エラー。書いた契約と生成した契約が黙ってずれることはなくなった。

**済（wave 2）**: `FieldIR.number` と `connect-plan.ts`（今の `service-plan.ts`）の `f.number ?? i + 1`（ARCH-1 の本体）。Web の分割ダイアログを `applySplitToYaml` に、CLI を `collectModelSources` に。

**wave 3**: `symbols.ts` が宣言と参照の索引を作り、`symbol-service.ts` がそれをソースの位置に置く。名前の変更・定義・ホバー・参照を両形式で同じ関数にし、同名の宣言があっても選んだ方だけを変える（SPLIT-2、15、CORE-9。手順 18、[ADR 0037](adr/0037-symbol-index-and-recovering-parsers.md)）。`.proto`・`.domain`・`.flow` の構文解析器は構文エラーのあとも続け、読めた宣言を残す。1 つの `.flow` の構文エラーで、ほかのファイルの意味の診断と状態機械の検査が消えない（SPLIT-12。手順 19）。フィールド・Enum の値・Use case とそのコマンドも参照をたどって名前を変え、短い書き方（`new { id }`、`fields: [status]`）も両方向で保つ。複数ファイル形式の補完も索引の宣言を出し、別に書いた `splitSymbols` は消した（手順 18）。

**残り**: `reserved` の範囲。書いた `.proto` を `generated/proto` にそのまま写すこと（ARCH-8。§4.1 の (c)）。

### 3.3 ディスカバリーボード

**0 から**
- ボードは `Record<id, …>` で持ち、id は構造上一意。クライアントは `BoardOp[]` を送り、サーバーが適用して配る（§2.5）。ボード全体の版番号と 409 のマージをなくす。
- ボードからモデルへは 2 段にする。`planFromBoard(board) → BoardPlan`（幾何とグラフだけ、型つき、スキップの理由つき）と `planToEdits(plan, Model) → EditOp[]`。Use case の骨組み（`useCaseSkeleton`、`invokersOf`）は `assist.ts` と共有する。
- AI の答えは core の 1 つの境界で検査してから使う。提案はモデル全体でなく、名前付きのパスへの `EditOp[]` で受ける。範囲の検査が自明になり、差分も小さい。
- モジュール: `board.ts`、`board-findings.ts`、`workshop.ts`、`board-assist.ts`、`board-render.ts`、`board-drawio.ts`、`model-assist.ts`。
- draw.io は自分が書いたファイルを `ddd_*` 属性で往復し、色の推測はよそのファイルにだけ使う。

**この実行で（済。DISC-1〜14、16〜22。15 と 17 は一部）**
- 反映: テンプレートの判定で書いたコンテキストを消さない。既存の集約のルール付箋を「手で書くもの」に出す。イベントのコンテキストを発行元から取る（DISC-1〜3）。
- 上限のボード（付箋 3000、枠 1000、矢印 10000）で `analyzeBoard` が 7298 ms → 約 115 ms（DISC-10）。
- draw.io: `ddd_*` 属性での往復、id の衝突、くっついていない矢印、範囲外の文字参照（DISC-4〜6、9）。
- AI の答えを `unknown` として読む（`placeSuggestions`、`facilitatorTurn`、`readProposalAnswer`）。付箋の案は 8 枚まで。`proposalScope` が範囲外とセキュリティの変更を返す（DISC-7、11、12、21）。
- 過去形の判定、空き場所の探索、エスケープを 1 つずつに（DISC-8、16、19）。`operationsRunBy` が `StepIR` をたどる（DISC-15 の一部）。
- 投票とコメントはサーバーがセッションのユーザーで検査し、違反は 403（DISC-13。wave 1 は `board-authorship.ts`、wave 3 から `applyBoardOps`）。

**済（wave 2）**: サーバーの `ai.ts` を `readProposalAnswer` に。`/assist/propose` の応答に `scope`、Web は差分の上に出す。ワークショップの判定にモデルを渡す（DISC-18）。パレットを `STICKY_KINDS` から。

**wave 3**: ボードは `BoardOp[]` を `POST /boards/:id/ops` に送って保存する。サーバーが今のボードに当て、投票とコメントの作者をセッションのユーザーで刻む。409 とボードのマージ（`boardMerge.ts`）、ボード全体の `PUT`、`board-authorship.ts` はなくなった（手順 24、[ADR 0030](adr/0030-board-saves-as-operations.md)）。保存の形（ボードの JSON）は変えていない。`boardToModel` は `planFromBoard` と `planToEdits` の合成になり、112 のボードとモデルの組で出力が同じ（DISC-15。手順 25）。インラインの Use case の提案も `useCaseSkeleton` から作る。ボード・ワークショップ・draw.io・同期・assist・facilitator は `@ddd/board` に移った（手順 22）。

**残り**: `boardToSvg` は `@ddd/board` の中でも `workshop.ts` にあり、描画のモジュール（`board-render.ts`）に分けていない。

### 3.4 形式検証

**0 から**
- `OperationPlan` と `SEMANTICS`（§2.4）を core に置き、生成・Z3・Lean・プロパティテストが同じ列と同じ値の意味を読む。
- 上限は正直に出す。リストの項ごとに枠の数を持ち、結果の上限は使ったリストの最小。
- 振る舞いの差分は IR の構造の差分に、式の強弱を Z3 で判定（`old ⇒ new`）したものを加える。
- Lean は隔離した検査器にする。定理ごとのファイル、許可リストの文法、文を `Defs` から言い直す `Check.lean`、サンドボックス。
- 検証はジョブ（Worker、締め切り、`AbortSignal`、モデルのハッシュで引く保存済みの結果）。CLI はプロセス内で動かす。

**この実行で（済。VER-1〜19。一部は下の残り）**
- 生成コードと食い違う「証明」7 種を直した（VER-1〜7）。検査を実行順に並べる。エンティティと VO の transition のみの不変条件は仮定しない（`enforcedInvariants`）。リスト引数の枠。28 桁の丸めの過大近似と、0 での割り算の検査。`upper` で長さが増える。TS の `length()` はコードポイントで数える（TS 生成側）。fixtures（entinv、order、sound、len）で反例になることを確かめる。
- 証明の id を SMT-LIB の文から作る（VER-16）。Z3 のエラー応答で失敗にする（VER-14）。大きい上限では証明できたものだけ再検査（VER-13。ordering が 14.8 s → 10.5 s）。
- Lean の証明文で宣言・メタプログラム・`IO` を拒む。`#print axioms` を完全名で読む。Claude Code を `--safe-mode` と最小の環境変数で動かす（VER-8〜10）。
- 振る舞いの差分がクエリの認可・行フィルタ・`rate_limit`、`changes`、factory の値、Enum、`fail` の条件を見る（VER-11）。
- `verifyModel(analysis, { deadlineMs, signal })` と `partial`。サーバーは 1 件ずつ、待ちは 4 件まで、60 s で `timeout`、失敗はキャッシュしない（VER-12、SC-5）。
- `declaredErrors` と `enforcedInvariants` を core に移した。TS 生成は Python 生成を import しない（VER-18 の一部）。

**済（wave 2）**: TS の長さが直ったので、エンコーダの過大近似と Lean の `length()` の除外を戻す。両生成で Decimal の 0 割りを ConstraintViolation に。検査器で、エンティティと VO の `construct` を含まない `check_on` をエラーに。サーバーから `verifyModel` に締め切りを渡す。

**wave 3**: `operationPlan` と `SEMANTICS` を core に置き、両生成・両プロパティテスト・Z3・Lean・証明の前提の文がそれを読む。`declaredErrors` はなくなった（ARCH-5、VER-18。手順 20、[ADR 0032](adr/0032-operation-plan-and-semantics.md)）。証明済みの結果ごとに生成 TS へ fast-check をかける差分テスト（`differential.test.ts`、7 モデルで 22 件。VER-17）。証明の結果を `version_artifacts` に保存し、モデルの本文のハッシュでも引く（手順 23、[ADR 0034](adr/0034-stored-proofs.md)）。証明の報告に `@ddd/verify` の版を刻み、報告が変わったのに版が同じならテストが落ちる。Lean と `--prove` は実験的（[ADR 0036](adr/0036-keep-format-ts-lean-experimental.md)）。Z3 と Lean が `max_digits`（Pydantic と同じ数え方。`SEMANTICS` の `maxDigitsRule`）と `pattern` を符号化する。どちらも制約の種類を網羅して分岐するので、新しい種類は書くまでコンパイルできない（`@ddd/verify` 0.1.2）。Integer は両生成と証明で ±(2^53−1)（`SEMANTICS.integer`。0.1.3、§4.6）。差分テストの数は ±10^9・±10^15 と桁の境目まで届く。

**残り**: Lean のサンドボックスと定理ごとのファイル（VER-8 の 2・3）。式の強弱の判定。

### 3.5 Python 生成

**0 から**
- モデルの文字列の入り口を 1 か所にする（§2.4）。
- Unit of work が接続・トランザクション・リポジトリ・版を持ち、Use case は `unit_of_work` のファクトリを受けて状態を持たない。
- ランタイム（`_runtime.py`、`_persistence.py`、`_connect.py`、`rate_limit.py`、`authentication.py`）は repo の本物の `.py` にし、ruff と mypy で検査する。テナンシーと RLS はコンストラクタの選択肢にする（GP-16）。
- 出力器は計画を描くだけにする。今は 40 以上の関数が TS 側と同名で、中身も重なる（GP-19）。
- 破壊的変更は計画の公開 API の差分で出し、manifest に API を持つ。
- 輸送は計画で選び、Python も TS と同じハンドラの流れ（REST と Connect）にする（ARCH-6）。
- Python の AST と `ruff format` は価値があるが L で、入り口を 1 か所にしたあとは優先度が低い（GP-17）。

**この実行で（済。GP-1〜15、18、20〜22、T1〜T4、TS-6・7、ARCH-2）**
- モデルの文字列でコードや SQL を差し込めない（GP-1〜3。敵対的なモデルを pytest・mypy・ruff の行列に追加）。
- Unit of work（GP-4、5、15）。psycopg＋PGlite で、古いコピーの保存が衝突になることを確かめる（`python-postgres.test.ts`）。利用者への影響: Use case のコンストラクタが `unit_of_work: Callable[[], UnitOfWork]` になる。
- Connect: 不正な入力は 400、本文の上限、認証と rate limit を本文の解読より前に、`tenant_mismatch` は internal（GP-6〜8）。rate limit の LRU（GP-9）。冪等キーとコマンドのハッシュ（GP-10）。`email_verified` が true でないメールを捨てる（GP-11 の一部）。
- 破壊的変更にフィールドと定数を含める（GP-12）。
- 共有の `sql.ts`: カーソルのキーをセッションの設定に依存しない形に、テナントの表の主キーを `(tenant_id, id)` に（TS-6、7）。
- 生成器の版を `package.json` から読み、0.2.0 にし、出力の印のテストを置いた（ARCH-2）。

**済（wave 2）**: 両生成器で同じ補助関数を共有モジュールへ（GP-19、TS-10 の第 1 段）。Python の `TenantMismatch` を `Exception` に。

**wave 3**: Python のランタイムを repo の本物の `.py`（`packages/generator/src/python/templates/`）にし、出力はバイト単位で同じ。`bun run check` が ruff と mypy `--strict` をかける（GP-16。手順 29）。テストとクエリのテストの計画をデータにして両ターゲットで共有した（`test-plan.ts`、`docs.ts`。GP-19、TS-10。手順 16）。Python の Connect が TS と同じく、public の rpc を認証せず、資格情報やテナントのない principal の rpc を本文の前に断る（手順 28、[ADR 0033](adr/0033-service-plan.md)。生成器 0.3.1）。IP と全体の rate limit は認証の前に、principal とテナントの rate limit は認証のあとに数える（`ServicePlan` の順。生成器 0.3.3）。Connect の解読器は壊れた入力をすべて `ConnectInputError` にする。Integer は `±(2^53−1)` の範囲を検査するランタイムの `Integer` 型（生成器 0.3.2、§4.6）。

**残り**: GP-17。GP-11 の残り（DSL の `verified_by`、テナント内で 403 と 404 が存在を漏らす件。§4.6）。Python の REST 層は既定で作らない（§4.6）。

### 3.6 TypeScript 生成

**0 から**
- 出力器は計画（エンドポイント、テーブル、クエリ、テストデータ、説明文）を描くだけにする。今は 23 の関数（181 行）が Python 側とバイト単位で同じで、`otherValue` はすでにずれている（TS-10）。
- HTTP ランタイムは 1 つ。認証と rate limit は省略できるフック、本文はメディアタイプと大きさで制限、宣言したエラーだけを対応表で返し、ほかは 500 と `onError`。
- SQL が値の表し方を持つ（時刻は `to_char`、ほかは `::text`）。
- 整形は Prettier（§4.3）。

**この実行で（済。TS-1〜5、8、11、12、14、VER-7、GP-1 の TS 側。TS-13 は一部）**
- JWKS の障害は 500（TS-1）。`TenantMismatch` は `Error` で 500（TS-2）。rate limit の LRU（TS-3）。JSON 以外は 415、上限超えは 413（TS-4）。`?constructor=` を弾く（TS-5）。Connect のエラーの詳細を本文に（TS-8）。
- `//#if` で関数ごと複製していたランタイムを 1 つにした（TS-11）。
- 例の生成テストは 94 → 99 件、`verify:example:ts` は 113 → 118 件。
- 利用者への影響: `Route.handle` の引数がオブジェクトになる。`TenantMismatch` の基底が `Error` になる。Connect の `ddd-error-details` ヘッダーがなくなる。

**済（wave 2）**: テスト 3 件の更新（`queries.test.ts:185`、`connect.test.ts:35`・`:62`）。`GENERATOR_NAME`/`VERSION` を `output.ts` へ。メモリ内のテナントのリポジトリを `(tenant, id)` で引く。共有の補助モジュール。

**wave 3**: `generationFeatures(model, target)` が HTTP API・JWT を決め、`ServicePlan` が手続きの認証・rate limit・エラーの状態を持つ。TS の出力はバイト単位で同じ（手順 15・28）。テストの計画を Python と共有（TS-10。手順 16）。TS-9 は `format.ts` のままを既定にした（§4.3）。ランタイムの `max_digits` を Pydantic と同じ数え方にした（`fitsMaxDigits`。生成器 0.3.2）。`planQuery` と `QueryPlan` は core から生成器（`query-plan.ts`）に移った（手順 22）。

**残り**: TS-9 を Prettier に替えるかどうか（持ち主の判断）。両ターゲットでほぼ同じだが少し違う出力器の共有（手順 16 の残り）。

### 3.7 サーバーと CLI

**0 から**
- ルートは資源ごとのモジュール、重い処理はジョブ、エラーはコードつき（§2.5）。
- AI: プロンプトはファイルか stdin で渡す。プロセスは TERM のあと KILL、出力に上限、運用者の秘密を出力から消す、rate limit はモデルの呼び出しごとに使う。
- 設定は `configFromEnv` 1 つにまとめ、README の表をそこから作るかテストで照合する。
- CLI は宣言的なコマンド表（位置引数、オプション、実行）から解析・ヘルプ・検査を作る。全コマンドが同じモデルの指定（`resolveModel`）を受け、`--format json` を出すか断る。ロックの書き込みもコードと同じ `atomicApply` で行う。

**この実行で（済。SC-1〜23、T1〜T5、DISC-13、VER-12 のサーバー側、ARCH-10 のサーバー分、ARCH-12）**
- `app.ts` を 1,250 行から 84 行にし、10 のルートモジュールと `deps.ts`・`http.ts` に分けた（ARCH-12）。ルート表は消した `/board` の 2 本以外同じ。
- サインインの失敗を「名前＋クライアントのアドレス」で数える。アドレスごとの token bucket。ネットワークに出すと登録は既定で閉じる。セッショントークンはハッシュで保存。名前の規則を 1 つに。`busy_timeout`（SC-2、3、6、8、10）。
- Claude Code が受け取る運用者のメールアドレスを、答えから `[redacted]` にする（SC-1）。システムプロンプトはファイルで渡す（SC-7。91 KB で Linux の 1 引数 128 KiB に近づいていた）。KILL の段階と出力の上限（SC-11）。
- `model_versions.generates` でプレビューの基準を引く（SC-4。393 ms → 58・4・1 ms）。
- CLI のコマンドごとのオプション、`migrate <dir>`、`generate --format json`、`schema_version` の検査、`--write` の削除（SC-12〜17）。

**済（wave 2）**: エラーの本文の `code`（16 の値）。`GET /api/projects/:id/files?version=n`（生成するパスだけ）。`/assist/propose` の `scope`。`verifyModel` へ締め切りを渡す。CSP から Google Fonts を外す。

**wave 3**: `jobs.ts`（鍵つきの single-flight、並行数と待ちの上限、締め切り。AI の呼び出しの制限もここ）と `version_artifacts`（`generates` と `proof`）。`model_versions.generates` 列はこの表に移った（手順 23）。`/layout` と `layouts` 表を消し、マイグレーションで位置をアーキテクチャのレイアウトの `domain` 段に移した（手順 27）。ボード全体の `PUT` を消した（手順 24）。CLI のヘルプが `--lean`/`--prove` を実験的と書く（手順 31）。`bun run check` が `scripts/consumers.ts --check` で、共有のモジュールを使うパッケージの群を確かめる（手順 22）。

**残り**: インライン予測用の小さいプロンプト（SC-24。受け入れ率を実際の利用者で測る必要がある）。Claude Code に OS・シェル・作業ディレクトリが渡る件（SC-1 で消せなかった。消すスイッチは OAuth のサインインも止める）。

### 3.8 Web

**0 から**
- 保存する文書ごとに React の外の同期ストア、プロジェクトごとに 1 つのセッション（§2.5）。コンポーネントは `useSyncExternalStore` で読むだけ。
- API は 401 を 1 か所で扱い、エラーコードで文言を選ぶ。
- `ProjectPage` はシェルとタブの登録表で、タブは遅延読み込み。
- 共通の部品: `Modal`（ネイティブの `<dialog>`）、`Tabs`（ARIA のタブ）、確認と入力のダイアログ。
- 手順の表示は `.flow` の印字器 1 つにする（今の Inspector は `let` を表示しない。ARCH-9、D7）。図のレイアウトの保存先は 1 つ。

**この実行で（済。WEB-1〜13、15〜22、アクセシビリティ）**
- `lib/sync.ts`（`DocSync`）、`lib/projectSession.ts`、`lib/useSync.ts`。保存は single-flight。409 はマージか衝突。再試行は 0・429・5xx だけ。編集中に届いたポーリングの結果は捨てる。アンマウント後も保存が続く。偽の API と偽のタイマーで 26 件のテスト（WEB-1〜4、7、8、12、13、21）。
- `ProjectPage` を `key={route.id}` に（WEB-5）。外からの変更は差分だけを CodeMirror に渡す（WEB-9）。7 つのモーダルを `<dialog>` に、8 つの `prompt`/`confirm` を置き換えた（WEB-10、19）。
- 遅延読み込みで最初のチャンクが 1,716 kB → 255 kB（WEB-15）。
- Google Fonts をやめた。日本語はシステムのフォント（WEB-16、§4.5）。テストも型検査する（WEB-22）。

**済（wave 2）**: ログインの入力で `@`・`+`・100 文字。証明の 429 `busy` と `timeout` の表示。他人の投票を変えた保存の 403。エラーコードを `ApiError` に載せる（WEB-14。1 つのコードが複数の文言を持つため `MESSAGE_JA` は残した）。アーキテクチャ図が `files` を使う。401 のあと別のユーザーがサインインしたら保留中のストアを捨てる。

**wave 3**: 「図」タブをなくし、ドメイン図をアーキテクチャ タブの「ドメイン」段にした。位置はアーキテクチャのレイアウトの 1 つの保存先（ARCH-9。手順 27、[ADR 0031](adr/0031-domain-diagram-as-architecture-level.md)）。ボードは操作で保存し、マージのダイアログが消えた（手順 24）。保存中の編集は保存されたボードの上にやり直す（`DocSync.rebase`）。「新しいボードとして読み込む」のあと、一覧より新しいボードを取り直してから「メイン」に戻る。Inspector は Use case の手順を `.flow` の印字器で表示し（D7。手順 14）、Use case・フィールド・Enum の値の名前を参照ごと変えられる（手順 18）。ボードとレビューは `@ddd/board`・`@ddd/review` から読み、遅延読み込みのページは 66〜254 kB 小さくなった（§4.6）。

**残り**: ファイルの対応表（§4.1 で複数ファイル形式を選んだときだけ）。

## 4. 決めてほしいこと

### 4.1 正とする DSL の形式

**決めた（2026-12-11 に持ち主が確認）**: YAML を正のまま残す（[ADR 0035](adr/0035-yaml-stays-canonical.md)）。手順 26 は、持ち主が複数ファイル形式を選ばない限りすることはない。切り替えの前提だった参照による名前の変更と回復する構文解析器は wave 3 で両形式に入った。

- **今**: YAML。Web は YAML だけを保存し、構造編集（ボードの同期、アーキテクチャの操作、Inspector、レビューの「シナリオとして追加」）はすべて YAML への `applyEdits`。例も 2 つとも YAML。2026-10-13 に選んだ方向は複数ファイル形式（[ADR 0024](adr/0024-multi-file-format.md)）だが、この実行は YAML を正のまま残した。Web が複数ファイルを編集できるまで切り替えられないため。
- **両方を持ち続けるコスト**: DSL の機能ごとに 2 回実装する（YAML の読み取り・スキーマ・補完と、分割形式の字句・構文・出力・言語サービス。`split/*` は 3,784 行）。往復テストは片方にない機能しか見つけない。`generated/proto` が書いた `.proto` と別に作られる（ARCH-8）。
- **切り替えるコスト**（L、3〜4 PR）: (a) サーバーがプロジェクトをファイルの対応表で保存し、今の YAML を 1 ファイルとして包むマイグレーション。(b) Web の編集をファイルごとの `applyEdits`/`flowedit` に。(c) 書いた `.proto` を `generated/proto` にそのまま写す。(d) 例を 1 つ分割形式に。(e) YAML の言語サービスを凍結。前提だった範囲のある名前の変更（`SymbolIndex`）と回復する構文解析器は wave 3 で入った。
- **推奨**: 複数ファイル形式を正にし、YAML は読み込みだけにする。時期は §5 の手順 18・19 のあと（どちらも wave 3 で済）。切り替えないなら、YAML を正とし、分割形式を書き出しと読み込みに下げて `split/language.ts` を凍結するのも一貫する。

### 4.2 String・Integer の識別子への Ref

- **今**: `Ref[X]` は X の識別子が UUID のときだけ書ける。String・Integer の識別子への `Ref` はヒントつきのエラー（CORE-2、この実行で変えた）。前は型検査器が `Ref` を常に UUID と扱い、その `Ref` には値を入れられなかった。`docs/reference/dsl.md` §10.2 は「`Ref[X]` → X の識別子の型」と書く。
- **許すコスト**（M）: 型が参照先の識別子の型を持つ（`types.ts`）。Python と TS の型の対応（`python/support.ts:210,513`、`typescript/types.ts:30,105`、`typescript/values.ts`）を識別子の型に合わせる。テナントの表の主キーは `(tenant_id, id)` になったので（TS-7）、テナントごとの String の id は衝突しない。
- **推奨**: 0 から作るなら許す（§2.2 の `ref` は `id` を持つ）。今は必要なモデルが出るまで拒否のままでよい。

### 4.3 Prettier か format.ts か

**決めた（2026-12-11 に持ち主が確認）**: `format.ts` のまま（[ADR 0036](adr/0036-keep-format-ts-lean-experimental.md)）。

- **今**: TS 生成は自前の整形 `format.ts`（1,572 行）と、出力器の約 27 の幅の分岐を使う。この実行は残し、理由を [ADR 0016](adr/0016-typescript-best-practices.md) に書いた（TS-9）。
- **測った理由**: 本物の Prettier 3（`printWidth: 100`）を例の生成 `.ts` 72 ファイルにかけると、冷えた状態で 285 ms、変わるファイルは 0。run suite の `prettier --check` は 15 モデルで通る。今替えても利用者に見える違いはない。
- **替えるコスト**: `generate()` が async になる（CLI、サーバー、生成器のテスト 6 ファイル）。生成器に約 8 MB の依存が増える。**利点**: 約 1,700 行減り、テストしていないモデルでも Prettier と一致する。
- **決めること**: 「生成は同期で依存なし」（[ADR 0016](adr/0016-typescript-best-practices.md)）を要件として残すか。生成を呼ぶのは CLI とサーバーだけで、どちらも async で動く。
- **推奨**: 0 から作るなら Prettier。今は急がず、`prettier --check` に落ちるモデルが出たとき、または生成を async にするときに替える。

### 4.4 Lean と AI による証明の位置づけ（ARCH-14）

**決めた（2026-12-11 に持ち主が確認）**: (a)。CLI のヘルプが `--lean`/`--prove` を実験的と書く。`bun run check` は Lean を動かすテストを「想定した飛ばし（expected skip）」として理由つきで出し、`--strict` でもそれだけでは失敗しない。ほかの飛ばしは今までどおり `--strict` で失敗する（`scripts/check.ts` の `EXPECTED_SKIPS`。[ADR 0036](adr/0036-keep-format-ts-lean-experimental.md)）。

- **今**: `verify/src/lean.ts`（503 行）と `prove.ts`（214 行）、`ddd verify --lean/--prove`。Lean のツールチェーンと Claude Code が要る。記録された実行では 6 定理のうち 4 を証明した。この環境では Lean のテストを飛ばし、prover は偽物でしか試していない。
- **この実行で**: 証明文の宣言・メタプログラム・`IO` を拒み、`#print axioms` を完全名で読み、Claude Code を `--safe-mode` で動かす（VER-8〜10）。サンドボックスと定理ごとのファイルは残した。
- **選択肢**: (a) CLI のヘルプと README で実験的と書き、`check` から外す。(b) `ddd experimental prove` に移す。(c) 削除する。どれでも Z3、`changes`、プロパティテストは残す（テストがあり、製品の価値がある）。
- **推奨**: (a)。

### 4.5 フォントの同梱

- **今**: Google Fonts をやめた（表示のたびに利用者の IP が Google に渡り、閉じた環境では代わりのフォントになるため）。JetBrains Mono の Latin だけを同梱し、日本語の UI はシステムのフォントで表示する。
- **測った数字**: Zen Kaku Gothic New を同梱すると、描画を止める CSS が 499 kB（gzip 210 kB、350 サブセット）、dist が 19 MB になる。
- **選択肢**: (a) システムのフォントのまま。(b) 使う文字だけのサブセットを作って同梱する（ビルドの手順が増える）。(c) Google Fonts に戻す（CSP の例外と外部への送信が戻る）。
- **推奨**: (a)。見た目を揃える必要があれば (b)。

### 4.6 そのほか

| 問い | 今 | 選択肢 |
|---|---|---|
| Python にも REST 層を作るか（ARCH-6） | **決めた（2026-12-11 に持ち主が確認）**: Python は Connect だけ。wave 3 で両ターゲットが `ServicePlan` から認証・rate limit・エラーの状態を読み、rate limit を数える順も同じ（[ADR 0033](adr/0033-service-plan.md)） | Python に REST 層を足す（`ServicePlan` から作れる。M）／今のまま |
| メールのクレームの検証を DSL に書けるようにするか（GP-11） | Python は `email_verified` が true でないメールを捨てる | クレームに `verified_by` を書けるようにする／固定の動作のまま |
| テナント内の存在の漏れ（GP-11） | 読み込み後の `allow_if` の拒否は 403、存在しなければ 404 | 読み込み後の拒否を NotFound にする／今のまま |
| `check_on` の `on none`（VER-19） | `docs/reference/dsl.md` は書けると言い、検査器は空の `check_on` を拒む | 文書と分割形式の出力から消す／検査器で受け付ける |
| Integer の範囲 | **決めた（2026-12-11 に持ち主が確認）**: 両ターゲットとも安全な整数 ±(2^53−1)（`SEMANTICS.integer`）。TS は Zod の `int()`、Python はランタイムの `Integer` 型で範囲外を断る。Z3 と Lean も同じ範囲を仮定する（生成器 0.3.2、`@ddd/verify` 0.1.3） | TS で `bigint` を使い、上限をなくす（Python の `int` はもともと上限がない。証明から範囲の仮定を外す） |
| 認証に失敗した要求と IP のバケット | **決めた（2026-12-11 に持ち主が確認）**: Python も TS と同じく、認証の失敗を IP のバケットに数えない。IP と全体の rate limit は認証の前に、principal とテナントの rate limit は認証のあとに数える（生成器 0.3.3） | 認証の失敗を IP のバケットに数える盾を両ターゲットに足す |
| `@ddd/core` の非推奨の再 export | **決めた（2026-12-11 に持ち主が確認）**: `@ddd/board`・`@ddd/review` に移した名前を、`@ddd/core` から非推奨の再 export として 1 リリース残す | すぐ消す／もっと長く残す |
| Web のバンドルの大きさ | **決めた（2026-12-11 に持ち主が確認）**: パッケージの分割で、JS の合計は 1.5 kB（gzip 後 7.3 kB）増え、遅延読み込みのページはそれぞれ 66〜254 kB 減った。この交換を受け入れる。いつも一緒に読まれるチャンクをまとめる設定も試したが、取り戻せたのは 0.3 kB だけだった（増えた分はチャンクの間の import と export） | `@ddd/*` を 1 つのチャンクにまとめる（全体は戻るが、各ページが要らないコードも読む） |
| `max_digits` と `decimal_places` が等しいときの 0 | **決めた（2026-12-11 に持ち主が確認）**: TS と証明はどの 0 も断る（整数部に 1 桁も使えないため）。Pydantic は `0.0` を受ける。この 1 点だけ両ターゲットが食い違う | Python のランタイムでも 0 を断る／TS と証明で 0 を受ける |

## 5. 移行計画

各手順は単独で入れられ、`bun test` を緑に保つ。順は価値とコストの比。「済」は wave 1・2 で入れたもの（統合ブランチにあり、main にはまだない）。「wave 3 済」は `wave3-integrate` に入れたもの。括弧の中の 7 桁の英数字はそのコミット。

| # | 状態 | 変えること | 確認 | 大きさ |
|---|---|---|---|---|
| 1 | 済 | モデルの文字列の入り口を 1 か所に（GP-1〜3、TS 側も） | 敵対的なモデルで pytest・mypy・ruff が通り、生成した `.ts` がすべて transpile できる | S |
| 2 | 済 | 生成器の版を `package.json` から、0.2.0（ARCH-2） | `output-stamp.test.ts` | S |
| 3 | 済 | サーバーのルートモジュール（ARCH-12） | ルート表の差分が `/board` の 2 本だけ。サーバーのテストが前後で同じ | M |
| 4 | 済 | Web の同期ストアとプロジェクトのセッション（WEB F1） | `sync.test.ts` の 26 件 | M |
| 5 | 済 | Python の Unit of work（GP-15） | `python-postgres.test.ts`（psycopg＋PGlite） | M |
| 6 | 済 | TS の HTTP ランタイムを 1 つに、本文の制限（TS-11、TS-4） | run suite（tsc、テスト、eslint、prettier）が 11 の組み合わせで通る | M |
| 7 | 済 | SQL の値の表し方とテナントの主キー（TS-6、7） | PGlite の DateStyle と 2 テナントのテスト | S |
| 8 | 済 | AI の答えの境界と提案の範囲（DISC-7、11、12） | `facilitator.test.ts`、`assist.test.ts` | S |
| 9 | 済 | フィールド番号: 暫定の `field-number` エラー → `FieldIR.number` を `connect-plan.ts`（今の `service-plan.ts`）まで → `reserved` | 番号を変えた `.proto` が `generated/proto` と `connect-schema.ts` で同じ番号になる。`fieldno.ts` | M |
| 10 | 済 | 各修正報告の「Needs other areas」の配線（呼び出し側、CSP、ログインの入力、証明の表示、テストの更新）。両例を再生成 | WAVE2.md の既知の 6 件の失敗が消える。`.audit/baseline.sh` の全項目。各報告の再現スクリプト | S×多数 |
| 11 | 済（一部） | エラーの本文の `code`、Web のコード → 文言の表、`files` エンドポイント | エラーの本文がすべて一覧のコードを持つ（`errors.test.ts`）。`MESSAGE_JA` は、1 つのコードが複数の文言を持つので残した。アーキテクチャ図がプレビューを呼ばない | S |
| 12 | 一部済 | 検証の入口（ARCH-11）: `bun run check`（型検査、Web と VS Code のビルド、テスト、両 `verify:example*`、wave 3 から Python のランタイムの ruff と mypy）。スキップしたテストを名前で出し、`--strict` で想定外のスキップがあれば失敗（済。Lean は想定した飛ばし、手順 31）。残り: CI は `.github/workflows/check.yml`（書いたが、まだ GitHub で走らせていない） | buf のない機械でスキップの一覧が出る。`--strict` で失敗になる | S/M |
| 13 | 済 | ブラウザでの操作確認（同期ストア、`<dialog>`、遅延タブ、ボードの同期） | 済: ログイン（メール形式の名前）、保存の二重押しで PUT 1 回、ボードの自動保存、ボードを離れたあとの通信 0、証明、401 のあとの別ユーザー。409 の衝突ダイアログ（Escape で閉じ、自分の版を v3 として保存）、証明の時間切れの注意、複数ファイル形式の編集が YAML の 3 行だけを変える（コメント 23 個はそのまま）、他人の投票・コメントの保存は 403（API で）。証明の busy（429 のあと 4 秒で頼み直して結果が出る）、YAML を書き直す取り込み（取り込む前にダイアログで警告） | S |
| 14 | wave 3 済 | 整理（ARCH-10）: `/board` の削除、版の定数を `python/` から出す、core と web のテストが `cli` のサンプルを使わない（`sample.ts` は `ddd init` 用に残す）、vscode → lsp の依存（wave 1・2）。docs のずれ D5・D6・D8（4d01178、c44796e）。Inspector の手順を `.flow` の印字器で表示し、`describeSteps` を消した（D7。3e89698） | `graph.ts` でパッケージをまたぐ相対 import が 0。outline のテストに `let` | S |
| 15 | wave 3 済 | `generationFeatures(model, target)` を 1 つ（ARCH-6 の一部。9acdad3、2e8d5f8） | `architecture.test.ts` がそのまま通る | S |
| 16 | wave 3 済 | 生成器の共有: 同じ補助関数を共有モジュールへ（wave 2）→ テストとクエリの計画をデータで返す（GP-19、TS-10。552aba7、dd736db、aa2dc76、443acd4）→ 残っていたほぼ同じ出力器を計画に寄せる（`policy-plan.ts`、`shared.ts` の `rowTree`・`paramTypes`・`useCaseDeps` など。ee28b43〜8d8270a） | golden がバイト単位で同じ（済。両ターゲットで生成した 1264 ファイルも同じ）。`scripts/near.ts` の類似度が 0.85 を超える組は 0（理由つきの例外 2 つ）。`test/near.test.ts` が `check` で見張る | M |
| 17 | wave 3 済 | 式の型をノードに載せる（ARCH-3、CORE-17 の段階版。12540ba、823b816）。`exprs` は 1 リリースだけ派生のビューで残す | golden が同じ。`exprs.get(` の grep が 0 | M |
| 18 | wave 3 済 | `SymbolIndex` と 1 つの言語サービス、参照による名前の変更（SPLIT-2、15、CORE-9）。型・ガード・Factory・Operation・Extension（759eeee、eac5677）。フィールド・Enum の値・Use case とそのコマンド（ca793e5）。複数ファイル形式の補完も索引から（`splitSymbols` を削除。8d0ff89）。Inspector から Use case・フィールド・Enum の値の名前を変える（1ec3bca） | 文脈の違う同名の宣言を、断らずに片方だけ変える。両形式で同じテスト。両例と生成器の fixtures の 449 の記号が両形式で同じモデルになり、元に戻る | L |
| 19 | wave 3 済 | 回復する構文解析器（SPLIT-12。2cb539f、7ea4f5e、ddd1640、f219b2e） | 1 つの `.flow` の構文エラーで、ほかのファイルの意味の診断が消えない | M |
| 20 | wave 3 済 | `OperationPlan` と `SEMANTICS` を core に置き、両生成・両 `properties.ts`・`encode.ts`・`lean.ts` を移す（ARCH-5、VER-18。66f7c9f、d4ea97a）。差分テスト（VER-17。8ed4ae7）。Z3 と Lean が `max_digits` と `pattern` を符号化する（2c0108f、7ef18a6、2421e98）。Integer の範囲を両生成と証明で同じに（9f023bd、1f38b22、7f9f7a5） | golden が同じ。反例のシナリオと soundness の fixtures が通る。証明済みごとの fast-check の差分テスト。`cross-target.test.ts` で両生成が同じ値を受け、同じ値を断る | M〜L |
| 21 | wave 3 済 | IR の判別共用体と、検査をパスに分ける（CORE-18、26）。`AuthorizeIR`・シナリオの principal と `then`（7840eba、c372040）。`steps.ts`・`scenarios.ts`・`access.ts`（cfa2c8b、4482de7）。テナンシーの型・`roles`・`generation.typescript`・`check_on` が 1 つの意味を持つ（09a9b26） | 型検査。診断のコーパス（1072 モデル）と golden（796 ファイル）が変わらない | M |
| 22 | wave 3 済 | core を利用者で分ける（ARCH-4）: `@ddd/board`、`@ddd/review`、`planQuery` を generator へ（376bc2f）。`scripts/consumers.ts` を `check` で回す（ef519d7、db77554）。`@ddd/core` は移した名前を非推奨の再 export で 1 リリース残す（§4.6） | 型検査、全テスト、`vite build` の大きさの差（各ページは減り、合計の増えは §4 の交換の範囲）、`consumers.ts` で各モジュールの利用者が 1 群 | M |
| 23 | wave 3 済 | `jobs.ts` と `version_artifacts`。証明の結果をモデルのハッシュで引き保存する（3d2b3ee、9aefa3c） | 同じ内容の版が同じ証明の結果を使う。プレビューとレビューが保存した結果を読む | M |
| 24 | wave 3 済 | ボードを項目単位の操作に（`BoardOp[]`。279f2d7、0404603、6eb978c） | 2 人が同時に投票しても 409 にならない。マージのダイアログが消える | M/L |
| 25 | wave 3 済 | `planFromBoard`/`planToEdits`（DISC-15。5d025ea、0788fa2） | discovery のテストがそのまま通る。計画のテストを足す | M |
| 26 | 決めた（2026-12-11 に持ち主が確認） | 正とする形式（§4.1）。既定は YAML のままで、することはない。複数ファイル形式を選ぶなら (a)〜(e) | 往復テスト、`verify:example*`、分割形式のプロジェクトでのボード同期をブラウザで | L |
| 27 | wave 3 済 | ドメイン図をアーキテクチャ図の段にし、`/layout` と `layouts` 表を消す（ARCH-9。621c4de、3d2b3ee） | web のテストとブラウザ。位置を移すマイグレーション | M |
| 28 | wave 3 済。REST は既定で作らない | `ServicePlan`、Python も同じ輸送の流れ（ARCH-6 の残り、§4.6。e0e1a6b）。Python の Connect も IP と全体の rate limit を認証の前に数える（85e6aed、468ccef）。Python は Connect だけ（持ち主が確認） | Python の Connect の相互接続テスト（buf あり）。同じ匿名の要求の連打で TS と Python が同じ順に断る | L |
| 29 | wave 3 済 | Python のランタイムを本物の `.py` に（GP-16。fb095ae、55c5050、493b426） | `bun run check` で ruff と mypy `--strict`。golden が同じ | M |
| 30 | wave 3 済 | docs の組み替え（ARCH-13）: docs/09 を ADR に（48b9d88）、`reference/` の `generated-code`・`cli`・`server-ops`、README を短く、リンクとコードブロックの検査（c44796e）。docs/10・11 を `docs/reference/` の `dsl.md`・`discovery-and-editing.md` に、01〜08 を `docs/product/` に移し、参照をすべて直した（65d27f7） | docs テストを reference のすべてのコードブロックに広げる（済） | M |
| 31 | wave 3 済。決めた（2026-12-11 に持ち主が確認） | Lean と `--prove` の扱い（§4.4）、整形（§4.3）。既定: `format.ts` を残し、Lean と `--prove` は実験的（9212fb7） | CLI のヘルプと `check` からの除外。Prettier なら golden が同じ | S〜M |

手順の依存:
- 17 は 18・20・21 を楽にするが、必須ではない。
- 26 は 18・19 のあと（どちらも wave 3 で入った）。サーバーのファイルの対応表は、23 で入れた `version_artifacts` と同じ流儀のマイグレーションにする。
- 20 のあと、エンコーダと Lean の過大近似（文字列の長さ、割り算）は `SEMANTICS` から作り直す（wave 3 で済）。

## 6. この見直しで変わる振る舞い（コミットの前に確かめること）

生成したコードを使う人、モデルを書く人、アプリを使う人から見て変わる点。詳しくは `.audit/fix/*.md`（リポジトリの外の作業記録）。

| 対象 | 変わること |
|---|---|
| 生成器の版 | 0.3.0（wave 1・2）、0.3.1・0.3.2・0.3.3・0.3.4（wave 3。下の表）。既存のプロジェクトは再生成が要る。出力が変わったのに版を上げないと `output-stamp.test.ts` が落ちる（`UPDATE_STAMP=1` で記録） |
| テナントの表 | 主キーが `(tenant_id, id)`。既存の DB には DDL の移行が要る（[ADR 0022](adr/0022-multi-tenancy-and-rbac.md)） |
| `TenantMismatch` | 両 target でドメインエラーではなくなった（TS は `Error`、Python は `Exception`）。HTTP は 500、Python Connect は `internal`。TS では `details` を取らない |
| Python の永続化 | Use case はリポジトリではなく Unit of Work の工場を受け取り、呼び出しごとに接続・トランザクション・リポジトリを持つ。冪等キーを別のコマンドに使うと `IdempotencyKeyReused` |
| 割り算 | モデルの `/` は実行時の `divide()` を通り、0 で割ると `ConstraintViolation` |
| 文字列の長さ | TS の `length()` はコードポイントで数える（Python と同じ）。絵文字を含む値で結果が変わる |
| HTTP / Connect | `application/json` でない本文は 415、大きすぎる本文は 413（既定 1 MiB）。Connect のエラーの詳細はヘッダーではなく本文。JWKS に届かないときは 401 ではなく 500 |
| `.proto` のフィールド番号 | モデルの `number`（または手書きの `.proto` の番号）がワイヤー形式に反映され、空いた番号は `reserved` になる |
| モデルの検査（厳しくなった） | エンティティと VO の `check_on` に `construct` がないとエラー（`never-checked`）。`on none` は廃止。String・Integer の ID への `Ref` はエラー。`project` の制御文字はエラー。`authorize: { roles: [] }` はエラー。`Ref[A]` を `Ref[B]` に入れるとエラー |
| サーバー | エラーの本文は `{ error, code }`。古い `/board` の経路は削除。提案の応答に `scope`。他人の投票・コメントを変える保存は 403。証明は 429 `busy`・`timeout`・`partial` を返し、覚えるのは完了した結果だけ。CSP から Google Fonts を外した |
| Web | 日本語の文字はシステムのフォント。下書きはユーザーごとに保存するので、以前の形式の下書きは一度だけ復元の候補に出なくなる。ログイン名に `@`・`+`（100 文字まで） |
| 形式検証 | 「証明」が生成したコードより強いことを言わないよう、チェックの順番・リストの上限・Decimal の丸め・0 割り・大文字小文字の変換で長さが変わることを扱う。Lean 4.35 で `packages/verify` のテスト（31 件）と、`length()` を含む定理の型検査を通した |

wave 3 で変わる点（`wave3-integrate`）:

| 対象 | 変わること |
|---|---|
| ボード（サーバーの API） | ボード全体を置き換える `PUT /api/projects/:id/boards/:boardId` は削除。保存は `POST …/boards/:boardId/ops` に `BoardOp[]`（`add`・`edit`・`remove`・`vote`・`comment`・`uncomment`・`workshop`）。2 人が同時に投票・編集しても 409 にならない。`GET …/boards/:boardId` は署名に使う名前 `user` を返す。保存の形（ボードの JSON）は変えていない（[ADR 0030](adr/0030-board-saves-as-operations.md)） |
| ボード（Web） | マージの案内と「相手の版に戻す」はなくなった。同じ付箋の同じ項目を同時に変えたら後に届いた方が残る。draw.io の「新しいボードとして」は読み込んだボードを開いたままにする |
| ドメイン図 | 「図」タブはなくなり、アーキテクチャ タブの「ドメイン」段になった。`#/p/<id>/diagram` はこの段を開く。サーバーの `/layout` と `layouts` 表は削除。起動時のマイグレーションが保存済みの位置を `architecture_layouts` の `domain` 段の版 1 に移す（[ADR 0031](adr/0031-domain-diagram-as-architecture-level.md)） |
| 証明（サーバー） | 完了した証明の結果を `version_artifacts` に保存し、再起動しても残る。同じ本文の版は（別のプロジェクトでも）保存した結果を使う。`model_versions.generates` 列はこの表に移った（マイグレーションあり）。`@ddd/verify` の版が変わると古い結果は使わない（[ADR 0034](adr/0034-stored-proofs.md)） |
| `@ddd/verify` | 0.1.1。証明の前提の文の長さの 1 行が変わった（UTF-16 で数えうるという古い文を消した）。保存した 0.1.0 の結果は使われず、証明し直す |
| 複数ファイル形式の構文エラー | 構文エラーのあとも読み続け、ファイルごとにすべての構文エラーを出す（100 件まで）。ほかのファイルの意味の診断と状態機械の検査は消えない。`ddd validate`・LSP・Web で同じ |
| 名前の変更 | 両形式で、名前ではなく宣言への参照をたどって変える。別のコンテキストや別の集約に同名の宣言があっても断らず、選んだ方だけを変える。VS Code に「参照の一覧」が増えた（[ADR 0037](adr/0037-symbol-index-and-recovering-parsers.md)）。フィールド・Enum の値・Use case も、規則・シナリオのデータ・クエリ・ポリシーの引数・`.proto` の rpc と Request/Response の名前までたどって変える。Use case のコマンドが Use case の名前の PascalCase なら、どちらを変えても両方が変わる。`new { id }` のような短い書き方は、変えたあと `ident: id` の形になり、戻せば元の形に戻る。YAML のエイリアスで届くデータはアンカーで変える。複数ファイル形式の補完に、コマンドとエラーの詳細のフィールドが出る |
| Python の Connect（生成器 0.3.1） | `public` の rpc は認証しない（前は不正なトークンで `unauthenticated`）。principal の rpc に資格情報がなければ、本文を読む前に `unauthenticated`（前は Use case が `principal=None` で断った）。テナントの rpc で現在のテナントがなければ、テナントがないことを示す `unauthenticated`。資格情報がない要求も IP のバケットからトークンを 1 つ使う（0.3.3 で変わった。下の行）。生成する `test_connect.py` が変わる（[ADR 0033](adr/0033-service-plan.md)） |
| 生成器 0.3.2（TS） | ランタイムの `max_digits` が Pydantic と同じ数え方になった（`fitsMaxDigits`）。前は `max_digits: 6, decimal_places: 2` で 99999 を受け、`max_digits` と `decimal_places` が等しいとどの 0 も受けた。今はどちらも断る（0 については §4.6） |
| 生成器 0.3.2（Python） | ランタイムに `Integer`（±(2^53−1) の外を断る `Annotated[int, AfterValidator]`）。Integer のフィールドはすべて（値オブジェクト、エンティティ、集約、コマンド、クエリの引数と項目、イベント、JSON の列）この型で注釈される。前は Python だけがどんな `int` も受けた |
| 生成器 0.3.3（Python のクエリ） | ページングの `limit` の型が `int` から `Integer` になった。生成した関数の型注釈が変わるので、呼び出し側の型検査には破壊的な変更。`limit=2**53` は断られる |
| 生成器 0.3.3（Python の Connect） | 解読器は 13 種の壊れた入力（不正な UTF-8、フィールドと合わないワイヤー型、途中で切れた固定長、64 ビットを超える varint、protobuf の範囲外の Timestamp、100 段を超える入れ子など）をすべて `ConnectInputError` にする。前は `UnicodeDecodeError`・`ValueError`・`RecursionError` が漏れるか、壊れた値を読んだ。1000 年より前の Timestamp も Linux で 4 桁の年で出す。rate limit は `ServicePlan` の順で数える。IP と全体の rate limit（と public の rpc のすべての rate limit）は認証の前、principal とテナントの rate limit は認証のあと。不正なトークンや資格情報のない要求は、もう IP のバケットのトークンを使わない（§4.6）。生成する `test_connect.py` は順ごとのテストになる |
| 生成器 0.3.4 | 生成する `options.proto` と TS の `rate-limit.ts` のコメントが、移した docs のパス（`docs/reference/dsl.md`、`docs/product/05-…`）を指す。コードの動きは変わらない |
| `@ddd/verify` 0.1.2 | Z3 と Lean が `max_digits` と `pattern` を見る。生成したコードが断る値を「証明」と言わなくなった（例: `max_digits: 4` での `Meter.set(12345)`）。制約の文に `pattern` が出る。結果が変わるのは新しい fixtures（digits、pattern）だけ。版が変わったので、保存した証明の結果は使われず、証明し直す |
| `@ddd/verify` 0.1.3 | Integer の範囲を証明で仮定し、Integer のフィールドに制約の義務が付く。範囲の外に出る操作（例: `Counter.add` を 2^53−2 と 2 で）は証明できなくなる。保存した結果は証明し直す |
| Inspector（Web） | Use case の手順を `.flow` の書き方で表示する（前は独自の番号付けで、`let` を出さなかった）。図の Use case の箱も同じ手順を出す。Use case・フィールド・Enum の値に名前の入力欄があり、Enter で参照ごと変える。断られたら理由を出し、元の名前に戻す |
| パッケージ（ライブラリを import する人） | ボード・ワークショップ・draw.io・同期・assist・facilitator は `@ddd/board`、PM への質問・証明の質問と Markdown・フロー図・条件・振る舞いの差分は `@ddd/review` に移った。`planQuery` と `QueryPlan` は `@ddd/generator` に移った。`@ddd/core` は移した board と review の名前を非推奨の再 export で 1 リリース残す（§4.6）。証明の報告の型、`tableOf`、クエリの検査、rulecheck は core に残る |
| Python のランタイム | 出力はバイト単位で同じ。`bun run check` が ruff と mypy `--strict` をかける |
| CLI | `ddd verify --lean/--prove` のヘルプに「実験的」。`bun run check --strict` は Lean のテストの飛ばしだけでは失敗しない |
| 内部の名前（利用者には見えない） | `scripts/consumers.ts` を `bun run check` で回す。`connect-plan.ts` は `service-plan.ts`。`generatesHttpApi` は `generationFeatures(model, target)`。`declaredErrors` は `operationPlan`。`board-authorship.ts`・`boardMerge.ts` は削除。docs/09 は ADR の索引（`docs/adr/`） |
