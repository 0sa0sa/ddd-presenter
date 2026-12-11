# 13. 0 から作るとしたら

2026-12-11 のレビュー（9 領域と全体）と修正をもとに、今の要件のまま 0 から作るときの形と、今の状態からそこへ移る手順を書く。根拠はレビュー報告 `.audit/review/<領域>.md` と修正報告 `.audit/fix/<領域>.md`。指摘は ID（ARCH-n、CORE-n など）で引く。

状態の書き方:

| 印 | 意味 |
|---|---|
| **済** | wave 1 で直し、統合ブランチ `redesign-integration` に入った。main はまだ変えていない |
| **wave 2** | 各修正報告の「Needs other areas」を配線した。共有の契約は `.audit/fix/WAVE2.md`。統合済み |
| **残り** | この実行では手を付けない。理由は各節に書く |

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
       │                     ├─ python/properties, typescript/properties（declaredErrors もここから）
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
docs/reference/      dsl（今の 10）、generated-code（docs/05 §2〜8 と docs/09 §3・§14〜22 を今の状態として統合）、
                     cli、web-ui（今の 11）、server-ops（§11 のセキュリティと環境変数）
docs/adr/NNNN-*.md   1 ファイル 1 決定（背景、決定、退けた案、結果）。変えるときは新しい ADR から参照する
```

- 今の docs/09 は 900 行の時系列の記録で、今の動作が 4 つのファイルに散っている（ARCH-13）。リファレンスは「今どうなっているか」だけを書く。
- 「確かめた事実」とテストの一覧は文章にせず、テストの名前にする。
- `core/test/docs.test.ts` を reference のすべての DSL のコードブロックに広げる。
- 実行時の動作が docs に依存しないようにする。今は `server/src/ai.ts` が docs/10 をシステムプロンプトとして import している。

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

**残り**: CORE-17・18・26（どれも L の組み替えで、直接のバグはない）。`unknown-key` 以外の形のエラーは今も意味の検査を止める（要素が落ちて「unknown type」が連鎖するため）。イベントの宣言。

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

**済（wave 2）**: `FieldIR.number` と `connect-plan.ts` の `f.number ?? i + 1`（ARCH-1 の本体）。Web の分割ダイアログを `applySplitToYaml` に、CLI を `collectModelSources` に。

**残り**: `SymbolIndex` と参照による名前の変更（今は同名があれば断る）。回復する構文解析器（今は 1 ファイルの構文エラーが、ほかのファイルの意味の診断も隠す）。`reserved` の範囲。ARCH-8。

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
- 投票とコメントはサーバーがセッションのユーザーで検査し、違反は 403（DISC-13、`board-authorship.ts`）。

**済（wave 2）**: サーバーの `ai.ts` を `readProposalAnswer` に。`/assist/propose` の応答に `scope`、Web は差分の上に出す。ワークショップの判定にモデルを渡す（DISC-18）。パレットを `STICKY_KINDS` から。

**残り**: 項目単位の操作（今もボード全体の JSON と 1 つの版）。`planFromBoard`/`planToEdits` の分割（DISC-15、L）。`boardToSvg` の移動。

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

**残り**: 1 つの `OperationPlan`（L）と `SEMANTICS`。証明済みの結果ごとに生成 TS へ fast-check をかける差分テスト（VER-17 の 2。テストの中で TS プロジェクトを作る仕組みが要る）。Lean のサンドボックスと定理ごとのファイル（VER-8 の 2・3）。式の強弱の判定。証明の結果をモデルのハッシュで引き SQLite に保存する。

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

**残り**: GP-16、GP-17、GP-19 の計画化。GP-11 の残り（DSL の `verified_by`、テナント内で 403 と 404 が存在を漏らす件。§4.6）。Python の REST 層（§4.6）。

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

**残り**: 計画化（TS-10 の本体）、TS-9（§4.3）、`ServicePlan`。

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

**残り**: 汎用の `jobs.ts` と `version_artifacts`（今は生成と証明に別々のキャッシュと制限）。証明のキャッシュをモデルのハッシュで引き保存する。インライン予測用の小さいプロンプト（SC-24。受け入れ率を実際の利用者で測る必要がある）。Claude Code に OS・シェル・作業ディレクトリが渡る件（SC-1 で消せなかった。消すスイッチは OAuth のサインインも止める）。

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

**残り**: ブラウザでの操作確認（この実行では、どの修正担当もブラウザを動かせなかった）。ARCH-9。ファイルの対応表（§4.1）。

## 4. 決めてほしいこと

### 4.1 正とする DSL の形式

- **今**: YAML。Web は YAML だけを保存し、構造編集（ボードの同期、アーキテクチャの操作、Inspector、レビューの「シナリオとして追加」）はすべて YAML への `applyEdits`。例も 2 つとも YAML。2026-10-13 に選んだ方向は複数ファイル形式（docs/09 §24）だが、この実行は YAML を正のまま残した。Web が複数ファイルを編集できるまで切り替えられないため。
- **両方を持ち続けるコスト**: DSL の機能ごとに 2 回実装する（YAML の読み取り・スキーマ・補完と、分割形式の字句・構文・出力・言語サービス。`split/*` は 3,784 行）。往復テストは片方にない機能しか見つけない。`generated/proto` が書いた `.proto` と別に作られる（ARCH-8）。
- **切り替えるコスト**（L、3〜4 PR）: (a) サーバーがプロジェクトをファイルの対応表で保存し、今の YAML を 1 ファイルとして包むマイグレーション。(b) Web の編集をファイルごとの `applyEdits`/`flowedit` に。(c) 書いた `.proto` を `generated/proto` にそのまま写す。(d) 例を 1 つ分割形式に。(e) YAML の言語サービスを凍結。前提として、範囲のある名前の変更（`SymbolIndex`。今は同名があれば断る）と回復する構文解析器が要る。
- **推奨**: 複数ファイル形式を正にし、YAML は読み込みだけにする。時期は §5 の手順 18・19 のあと。切り替えないなら、YAML を正とし、分割形式を書き出しと読み込みに下げて `split/language.ts` を凍結するのも一貫する。

### 4.2 String・Integer の識別子への Ref

- **今**: `Ref[X]` は X の識別子が UUID のときだけ書ける。String・Integer の識別子への `Ref` はヒントつきのエラー（CORE-2、この実行で変えた）。前は型検査器が `Ref` を常に UUID と扱い、その `Ref` には値を入れられなかった。docs/10 §10.2 は「`Ref[X]` → X の識別子の型」と書く。
- **許すコスト**（M）: 型が参照先の識別子の型を持つ（`types.ts`）。Python と TS の型の対応（`python/support.ts:210,513`、`typescript/types.ts:30,105`、`typescript/values.ts`）を識別子の型に合わせる。テナントの表の主キーは `(tenant_id, id)` になったので（TS-7）、テナントごとの String の id は衝突しない。
- **推奨**: 0 から作るなら許す（§2.2 の `ref` は `id` を持つ）。今は必要なモデルが出るまで拒否のままでよい。

### 4.3 Prettier か format.ts か

- **今**: TS 生成は自前の整形 `format.ts`（1,572 行）と、出力器の約 27 の幅の分岐を使う。この実行は残し、理由を docs/09 §16 に書いた（TS-9）。
- **測った理由**: 本物の Prettier 3（`printWidth: 100`）を例の生成 `.ts` 72 ファイルにかけると、冷えた状態で 285 ms、変わるファイルは 0。run suite の `prettier --check` は 15 モデルで通る。今替えても利用者に見える違いはない。
- **替えるコスト**: `generate()` が async になる（CLI、サーバー、生成器のテスト 6 ファイル）。生成器に約 8 MB の依存が増える。**利点**: 約 1,700 行減り、テストしていないモデルでも Prettier と一致する。
- **決めること**: 「生成は同期で依存なし」（docs/09 §16）を要件として残すか。生成を呼ぶのは CLI とサーバーだけで、どちらも async で動く。
- **推奨**: 0 から作るなら Prettier。今は急がず、`prettier --check` に落ちるモデルが出たとき、または生成を async にするときに替える。

### 4.4 Lean と AI による証明の位置づけ（ARCH-14）

- **今**: `verify/src/lean.ts`（503 行）と `prove.ts`（214 行）、`ddd verify --lean/--prove`。Lean のツールチェーンと Claude Code が要る。記録された実行では 6 定理のうち 4 を証明した。この環境では Lean のテストを飛ばし、prover は偽物でしか試していない。
- **この実行で**: 証明文の宣言・メタプログラム・`IO` を拒み、`#print axioms` を完全名で読み、Claude Code を `--safe-mode` で動かす（VER-8〜10）。サンドボックスと定理ごとのファイルは残した。実験的という表示はまだない。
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
| Python にも REST 層を作るか（ARCH-6） | Python は Connect だけ。TS は REST の前に Connect の薄い層。セキュリティの配線が 2 通りある | 両ターゲットに同じ輸送（`ServicePlan`、L）／非対称のまま文書化 |
| メールのクレームの検証を DSL に書けるようにするか（GP-11） | Python は `email_verified` が true でないメールを捨てる | クレームに `verified_by` を書けるようにする／固定の動作のまま |
| テナント内の存在の漏れ（GP-11） | 読み込み後の `allow_if` の拒否は 403、存在しなければ 404 | 読み込み後の拒否を NotFound にする／今のまま |
| `check_on` の `on none`（VER-19） | docs/10 は書けると言い、検査器は空の `check_on` を拒む | 文書と分割形式の出力から消す／検査器で受け付ける |

## 5. 移行計画

各手順は単独で入れられ、`bun test` を緑に保つ。順は価値とコストの比。「済」はこの実行で入れたもの（統合ブランチにあり、main にはまだない）。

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
| 9 | 済 | フィールド番号: 暫定の `field-number` エラー → `FieldIR.number` を `connect-plan.ts` まで → `reserved` | 番号を変えた `.proto` が `generated/proto` と `connect-schema.ts` で同じ番号になる。`fieldno.ts` | M |
| 10 | 済 | 各修正報告の「Needs other areas」の配線（呼び出し側、CSP、ログインの入力、証明の表示、テストの更新）。両例を再生成 | WAVE2.md の既知の 6 件の失敗が消える。`.audit/baseline.sh` の全項目。各報告の再現スクリプト | S×多数 |
| 11 | 済（一部） | エラーの本文の `code`、Web のコード → 文言の表、`files` エンドポイント | エラーの本文がすべて一覧のコードを持つ（`errors.test.ts`）。`MESSAGE_JA` は、1 つのコードが複数の文言を持つので残した。アーキテクチャ図がプレビューを呼ばない | S |
| 12 | 一部済 | 検証の入口（ARCH-11）: `bun run check`（型検査、Web と VS Code のビルド、テスト、両 `verify:example*`）。スキップしたテストを名前で出し、`--strict` でスキップがあれば失敗（済）。CI は `.github/workflows/check.yml`（書いたが、まだ GitHub で走らせていない） | buf のない機械でスキップの一覧が出る。`--strict` で失敗になる | S/M |
| 13 | 済 | ブラウザでの操作確認（同期ストア、`<dialog>`、遅延タブ、ボードの同期） | 済: ログイン（メール形式の名前）、保存の二重押しで PUT 1 回、ボードの自動保存、ボードを離れたあとの通信 0、証明、401 のあとの別ユーザー。409 の衝突ダイアログ（Escape で閉じ、自分の版を v3 として保存）、証明の時間切れの注意、複数ファイル形式の編集が YAML の 3 行だけを変える（コメント 23 個はそのまま）、他人の投票・コメントの保存は 403（API で）。証明の busy（429 のあと 4 秒で頼み直して結果が出る）、YAML を書き直す取り込み（取り込む前にダイアログで警告） | S |
| 14 | 一部済 | 整理（ARCH-10）: `/board` の削除（済）、版の定数を `python/` から出す（済）、core と web のテストが `cli` のサンプルを使わない（済。`sample.ts` は `ddd init` 用に残す）、vscode → lsp の依存（済）、Inspector の手順を `.flow` の印字器で、docs のずれ（ARCH §2 の D5〜D8） | `graph.ts` でパッケージをまたぐ相対 import が 0。outline のテストに `let` | S |
| 15 | 残り | `generationFeatures(model, target)` を 1 つ（ARCH-6 の一部） | `architecture.test.ts` がそのまま通る | S |
| 16 | 第 1 段は済 → 残り | 生成器の共有: 同じ補助関数を共有モジュールへ（wave 2）→ テストとクエリの計画をデータで返す（GP-19、TS-10） | golden がバイト単位で同じ。`dup.ts` で同一の関数が 0 | M |
| 17 | 残り | 式の型をノードに載せる（ARCH-3、CORE-17 の段階版）。`exprs` は 1 リリースだけ派生のビューで残す | golden が同じ。`exprs.get(` の grep が 0 | M |
| 18 | 残り | `SymbolIndex` と 1 つの言語サービス、参照による名前の変更（SPLIT-2、15） | 文脈の違う同名の宣言を、断らずに片方だけ変える。両形式で同じテスト | L |
| 19 | 残り | 回復する構文解析器（SPLIT-12） | 1 つの `.flow` の構文エラーで、ほかのファイルの意味の診断が消えない | M |
| 20 | 残り | `OperationPlan` と `SEMANTICS` を core に置き、両生成・両 `properties.ts`・`encode.ts`・`lean.ts` を移す（ARCH-5、VER-18） | golden が同じ。反例のシナリオと soundness の fixtures が通る。証明済みごとの fast-check の差分テストを足す | M〜L |
| 21 | 残り | IR の判別共用体と、検査をパスに分ける（CORE-18、26） | 型検査。診断のコーパスが変わらない | M |
| 22 | 残り | core を利用者で分ける（ARCH-4）: `@ddd/board`、生成だけの計画を generator へ、`@ddd/review`。1 段だけ再 export を残す | 型検査、全テスト、`vite build` の大きさの差、`consumers.ts` で各モジュールの利用者が 1 群 | M |
| 23 | 残り | `jobs.ts` と `version_artifacts`。証明の結果をモデルのハッシュで引き保存する | 同じ内容の版が同じ証明の結果を使う。プレビューとレビューが保存した結果を読む | M |
| 24 | 残り | ボードを項目単位の操作に（`BoardOp[]`） | 2 人が同時に投票しても 409 にならない。マージのダイアログが消える | M/L |
| 25 | 残り | `planFromBoard`/`planToEdits`（DISC-15） | discovery のテストがそのまま通る。計画のテストを足す | M |
| 26 | 決定待ち | 正とする形式（§4.1）。複数ファイル形式なら (a)〜(e) | 往復テスト、`verify:example*`、分割形式のプロジェクトでのボード同期をブラウザで | L |
| 27 | 残り | ドメイン図をアーキテクチャ図の段にし、`/layout` と `layouts` 表を消す（ARCH-9） | web のテストとブラウザ。位置を移すマイグレーション | M |
| 28 | 決定待ち | `ServicePlan`、Python も同じ輸送の流れ（ARCH-6 の残り、§4.6） | Python の Connect の相互接続テスト（buf あり）と新しい Python REST のテスト | L |
| 29 | 残り | Python のランタイムを本物の `.py` に（GP-16） | repo の CI で ruff と mypy。golden が同じ | M |
| 30 | 残り | docs の組み替え（ARCH-13）: docs/09 を ADR に、`reference/generated-code.md`、README を短く | docs テストを reference のすべてのコードブロックに広げる | M |
| 31 | 決定待ち | Lean と `--prove` の扱い（§4.4）、整形（§4.3） | CLI のヘルプと `check` からの除外。Prettier なら golden が同じ | S〜M |

手順の依存:
- 17 は 18・20・21 を楽にするが、必須ではない。
- 26 は 18・19 のあと。サーバーのファイルの対応表は 23 と同じマイグレーションにまとめられる。
- 20 のあと、エンコーダと Lean の過大近似（文字列の長さ、割り算）は `SEMANTICS` から作り直す。

## 6. この見直しで変わる振る舞い（コミットの前に確かめること）

生成したコードを使う人、モデルを書く人、アプリを使う人から見て変わる点。詳しくは `.audit/fix/*.md`（リポジトリの外の作業記録）。

| 対象 | 変わること |
|---|---|
| 生成器の版 | 0.3.0。既存のプロジェクトは再生成が要る。出力が変わったのに版を上げないと `output-stamp.test.ts` が落ちる（`UPDATE_STAMP=1` で記録） |
| テナントの表 | 主キーが `(tenant_id, id)`。既存の DB には DDL の移行が要る（docs/09 §22） |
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
