# 09. Implementation Decisions (v0.1)

要件（01〜08）の未決事項・構文案に対し、初期実装で採用した決定を記録する。変更する場合はこの表を更新する。

## 1. 技術選定

| 項目 | 決定 | 理由 |
|---|---|---|
| 実装範囲 | Phase 1（CLI MVP）+ Phase 2（Web編集・チームレビュー） | 利用者指定 |
| ツール本体 | TypeScript / Bun（workspace, `bun test`, `bun:sqlite`） | WebとCLIで同一パーサ・検証・生成を共有する（FR-030/FR-034） |
| Web | Bun + Hono API、React + Vite SPA、SQLite | ローカル完結で動作確認できる。後でクラウドへ移行可能 |
| 認証 | パスワード（Bun.password / argon2id）＋セッションCookie。ローカルの初回だけユーザー名のみの簡易ログイン、認証プロキシのヘッダーも可（§11） | 当初は利用者指定で簡易ログインのみ。2026-10-03 に強化。認可（テナント分離・Owner/Editor/Viewer）は本実装する |
| 生成Python | Python 3.11+、Pydantic v2 profile、mypy公式サポート、pytest | 利用者指定 / docs/05 |
| 生成TypeScript | TypeScript（strict・ESM）、Zod v4、decimal.js、vitest または bun test（§14） | 利用者指定（2026-10-03） |
| 状態変更 | 不変オブジェクトの置換。操作は `Transition[T]`（新Aggregate + Events）を返す | 候補状態を作りInvariant通過時のみ確定する意味論と一致 |

## 2. DSL（schema_version: 1）の決定

- **Use Case手順は構造化オブジェクト**: `load / invoke / save / publish / publish_after_commit / if / let / fail / return`。文字列ミニ文法を使わない。
- **Scenarioは構造化**: `given`（clock・既存Aggregateの全必須フィールド）、`when`（use case入力 / operation引数 / construct）、`then`（`state`・`emits`・`raises`）。機械検証できない`then`は検証エラー（FR-021）。
- **Enum値の文脈解決**: `status == pending` のように、比較相手・代入先がEnum型の場合は裸の識別子をEnum値として解決する。`InvitationStatus.pending`も可。
- **Invariant評価**: `check_on` に `construct` を含むものは全インスタンス化（遷移候補含む）で評価する。`transition` のみのものは操作の候補状態に対して明示評価する。
- **StateGuard適用**: 操作の `require:` に書いたGuardは操作が自動適用する。それ以外は呼び出し側（Use Caseの `if` 等）が明示的に使う。
- **ExtensionPoint**: 型付き宣言からProtocolを生成し、実装は顧客の `extensions/` に置く。Use Caseの分岐条件からのみ参照でき、Domain Rule式からは参照できない（信頼レベル分離）。
- **時計・ID**: `clock.now`・`ids.new` はUse Case手順内でだけ使えるPort参照。Domain式から暗黙に参照できない。

## 3. 生成契約の決定

- 出力（docs/05の案からの差分を含む）:
  - `src/<package>/generated/_runtime.py` — 基底クラス（DomainError / ValueObject / Entity / AggregateRoot / DomainEvent / Transition / StateGuard）。Pydantic v2 + 標準ライブラリのみ。
  - `src/<package>/generated/adapters.py` — `SystemClock`（aware UTC）と `RandomIds` の参照実装。
  - `src/<package>/generated/<context>/domain/{errors,enums,value_objects,entities,aggregates,events,commands,rules}.py`。docs/05の `invariants.py` は置かない: Invariant / StateGuard は対象クラスのメソッドとして生成し、`rules.py` はルールのカタログ（追跡用）とする。
  - `src/<package>/generated/<context>/application/{ports,use_cases}.py`、`testing.py`（In-memoryのPort実装）、`README.md`（ルール・適用箇所・テストの対応表）。
  - `tests/generated/test_<context>_<aggregate|use_case>.py` — シナリオから生成したpytest。`test_<context>_invariants.py` — シナリオの値から導いた違反値でInvariantを確かめるpytest（§10）。
  - `src/<package>/extensions/<context>/extensions.py` — 初回のみ作る雛形（以後は顧客所有で上書きしない）。
  - `src/<package>/generated/model_manifest.json` — モデルhash・generator版・生成ファイルのsha256・prune待ちのstaleファイル。
- 決定性: 生成物・マニフェストに時刻を含めない。マニフェストはモデルhash・generator版・各ファイルsha256。
- 手編集検知: ディスク上のhashがマニフェストと異なる生成ファイルがあれば停止し差分を表示（`--force`で上書き）。
- 削除: モデルから消えたファイルはstaleとして報告し、`--prune`指定時のみ削除。例外は生成したままの `tests/generated/` のテストで、`generate` が削除する（§10）。
- 原子性: 一時ディレクトリへ全出力→バックアップ付き入替。失敗時は復元。
- `ddd.lock`: generator版とschema版を固定。不一致なら `--update-lock` なしでは生成しない。

## 4. Web（Phase 2）の決定

- モデル本文（YAML）と図レイアウトは別テーブルに保存（意味とレイアウトの分離）。
- モデル保存は楽観的排他（`version`）。競合時は409で上書きしない。
- 全Workspace配下リソースはメンバーシップ検証を通す。他テナントIDは404。
- 監査ログ: メンバー変更、権限変更、削除、エクスポート。
- Web上の生成はレビュー用プレビュー（ファイル一覧・内容・差分）とダウンロードに限る。

## 5. ディスカバリーボード（2026-09-27 追加）

- 記法は EventStorming に合わせる（ドメインイベント・コマンド・アクター・ポリシー・集約・リードモデル・外部システム・ホットスポット・ルール・メモ、フレーム＝コンテキスト候補、矢印）。参加者が既存の知識を持ち込めるようにし、独自記法を作らない。
- 付箋がどのコンテキストに属するかは配置（付箋の中心がフレーム内か）で決める。親子関係は持たない（Miroと同じ自由配置）。
- 集約・コンテキストの候補は**提案のみ**。ツールが分割や所属を確定しない（FR-012、プロダクト原則6）。
- 付箋のラベルは自由文（日本語可）、モデルの識別子は付箋ごとの `codeName`（英字）。自動の翻字はしない。
- ボードからモデルへの反映は、既存要素を変えずに不足分だけを追加し、差分を確認してから適用する。ルール付箋は式を推測せず、Aggregateの説明に TODO として残す。
- ボードはモデルと別に保存し（版番号による楽観排他）、ボードの編集がモデルの意味を直接変えることはない。

## 6. 予測と AI の提案（2026-09-27 追加）

- 予測は「ローカル（構造から決まる続き）」を常に先に出し、AI の予測は届いたら置き換える。AI がなくても Tab で書き進める体験が成り立つようにする。
- AI は Claude（公式 SDK `@anthropic-ai/sdk`、既定モデル `claude-opus-5`、`DDD_AI_MODEL` / `DDD_AI_INLINE_MODEL` で変更）。API キーはサーバーだけが持ち、ブラウザから Anthropic に直接送らない。DSL リファレンス（docs/10）をシステムプロンプトに入れ、プロンプトキャッシュで再送のコストを抑える。
- AI の呼び出し先は差し替えられる（`Completer`）。Claude API のほか、サーバーのマシンにあるローカルの Claude Code（`claude -p`）と Codex CLI（`codex exec`）を使える。API キーがなくても、手元のサブスクリプションで予測と提案を試せるようにするため。プロンプトと検証は共通で、どの AI でも同じ確認を通る。
- ローカル CLI はエージェントの能力を使わない。ツール・MCP・フック・ユーザー設定を無効にし、空の一時ディレクトリで起動する（モデルの YAML に紛れた指示で、サーバーのファイルやコマンドに触れさせないため）。空の値は `--tools=` の形で渡す（別の引数の `""` はプロセス起動時に落ち、次のオプションを値として取り込んでしまう）。
- ワークスペースのオーナーが使う AI を選ぶ（`workspaces.ai_provider`、変更は監査ログ `ai.provider`）。選んだ AI がサーバーから消えたら、最初に見つかった AI を使う。
- FR-035 に従い、AI はワークスペース単位で既定オフ。オーナーだけが切り替えられ、監査ログに残す。オフのときは何も外部に送らない。
- 予測・提案は検証してから見せる。予測はエラーを増やすものを捨て、提案は検証エラーがあれば一度だけ修正させ、残ったエラーは適用前に表示する。
- 提案は差分として見せ、事実・推測・質問を分けて書かせる。確定するまでモデルは変わらない（プロダクト原則6：ツールが勝手に決めない）。
- 提案の応答（`POST /api/projects/:id/assist/propose`）には `scope: { outside, sensitive }` を付ける（core の `proposalScope`）。`outside` は対象のコンテキスト・集約の外で変わった場所、`sensitive` はアクセスを決める場所（`security`・`authorize`・`tenancy`・`rate_limit`）の変更。差分に埋もれて見落とされないよう、差分とは別に出すため。AI の答えは core の `readProposalAnswer`・`placeSuggestions`・`facilitatorTurn` で読み、型で決めつけない（`yaml` が文字列でない答えは提案なしにする）。
- 構造編集で YAML を書き直すとき、書式だけが変わる行（`{ name: x }` と `{name: x}` など）は元の行を残し、差分を最小にする。

## 7. ポリシーとコンテキストマップ（2026-09-27 追加）

- **ポリシーはコンテキストの要素**（`contexts[].policies`）。`when` はイベント（同じコンテキストなら `Event`、別のコンテキストなら `Context.Event`）、`run` は**自分のコンテキストの** Use case。別のコンテキストの Use case を直接呼ぶ書き方は作らない（コンテキストをまたぐのはイベントだけ）。
- **コンテキストマップはトップレベル**（`relationships`）。上流・下流・パターン（既定 `customer_supplier`）・イベント契約 `events` を書く。別のコンテキストのイベントを受けるポリシーは、上流＝イベントのコンテキスト・下流＝ポリシーのコンテキストの関係の `events` にそのイベントが載っていなければエラー（FR-002「Contextを越える参照には明示的な境界型またはイベント契約を使う」）。`separate_ways` はイベント契約を持てない。
- **args は写像だけ**: `event.<field>`（Value Object のフィールドをたどれる）・`clock.now`・`ids.new`・値。イベントのフィールドで計算する式は書かない（計算が必要なら Use case の手順に書く）。コンテキストをまたいで渡せるのは値だけで、上流の Value Object・Enum は渡せない（型名が同じでも別のクラスのため）。
- **生成**: ポリシーがあるコンテキストに `application/policies.py`（ハンドラ `<Name>Policy`、Use case に求める最小の Protocol `<UseCase>Runner`、`subscriptions()`）と `tests/generated/test_<context>_policies.py` を作る。下流は上流が生成したイベントクラスを `events as <upstream>_events` の別名で import する（published language。名前の衝突を避ける）。共通の `_runtime.py` に `EventHandler` とプロセス内配送用の `dispatch()` を加えた。確実な配送（Outbox 等）はこれまでどおりアダプタの責務。
- **Anticorruption layer**: 既存の拡張の仕組み（初回だけ作り、以後は上書きしない `extensions/`）に合わせ、`extensions/<context>/translators.py` に翻訳層の雛形（`From<Upstream>`）を作る。ハンドラは args から作った Command と上流のイベントを翻訳層に渡し、返った Command で Use case を実行する。生成テストは Command をそのまま返す `PassThrough<Upstream>Translator` を使う。雛形は再生成しないので、あとから ACL のポリシーを増やしたときは雛形にメソッドを足す（足りなければ mypy の `_conforms_*` で分かる。Extension point と同じ扱い）。
- **ポリシーのテスト**: 期待値の曖昧さを避けるため、イベントのサンプル値から Command の各フィールドを具体値で比べる。上流の Value Object は `model_construct` で作り、上流の制約に左右されない（テストの対象は対応付け）。下流の入力に厳しい制約（pattern 等）があると、サンプル値がそれに合わず失敗することがある（既知の制限）。
- **検査の追加**: ループ（Use case が自分を起動したイベントを直接・他のポリシー経由で再び公開する）は警告、どのポリシーも受けていない契約イベントは情報。診断メッセージはこれまでどおり英語（CLI と共通）、補完・ホバー・ボードの文言は日本語。
- **ボードからの反映**: 「イベント → ポリシー → コマンド」を、コマンドのコンテキストのポリシー（`run` はそのコマンドの Use case、`when` はイベント。コンテキストが違えば `Context.Event`）にする。コンテキストが違えば関係（既定 `customer_supplier`）を追加するか、既存の関係の `events` にイベントを足す。Use case の必須入力は、同じ名前のイベントのフィールド、または `<集約>_id ← event.id` で埋められるときだけ反映し、埋められなければ理由を示して手で書くものに回す。ポリシーの名前は付箋のコード名（snake_case）、なければ `<command>_on_<event>`。反映は追加だけで、既存の要素は変えない。

## 8. ワークショップの進行と、ボードとモデルの同期（2026-09-28 追加）

- ワークショップの段階は EventStorming の流れ（Big Picture → 時系列 → プロセス → 設計 → 境界）に合わせる。段階・タイマー・1人の票数はボードの JSON（`workshop`）に置き、同じボードを見る全員が同じ状態を見る。チェックは付箋の並びから自動で判定し、進行を止めない（次の段階へはいつでも進める）。
- 投票・コメント・解決済み・ピボタル・レーン・サブドメインはボードのデータとして保存する（モデルの意味は変えない）。複数人が同時に投票したときの扱いは §13 の3方向マージに置き換えた（同じ付箋への票とコメントは両方の分を合わせる）。
- モデル → ボードは、付箋のモデルでの名前（`codeName`）で結び付ける。名前が見つからない付箋は、結び付いていない同じ種類の要素を候補として示し、勝手には付け替えない。型の名前の一括変更（F2・詳細）は、モデルを保存したときだけボードに伝える（保存されなかった変更でボードが食い違わないように）。
- モデルの要素をボードに置くときは、コンテキストの枠の中に「コマンド → 集約」と「コマンド → イベント」の矢印で並べる（`boardToModel` が読む形と同じにし、往復しても変わらないようにする）。
- サブドメインの分類はモデルにも持つ（コンテキストの任意キー `subdomain`）。ボードからの反映は分類のないコンテキストにだけ入れ、違いは「モデル」タブで示してどちらに合わせるかを選ばせる。ポリシーも付箋の名前で結び付け、モデル → ボードでは「イベント → ポリシー → コマンド」の並びで置く。
- ボードはプロジェクトに複数持てる（`project_boards`、既存のボードは「メイン」に移す）。旧 API（`/board`）は削除した（Web は `/boards/:id` を使う）。
- 画像はブラウザで描画した画面ではなく、ボードのデータから SVG を作る（依存を増やさず、どの環境でも同じ結果になるように）。PNG はその SVG を canvas に描いて作る。

## 9. draw.io の読み込みと書き出し（2026-09-29 追加）

- draw.io のファイルは DOM を使わない小さな XML 読み取りで読む（ブラウザ・サーバー・テストで同じコードを使うため）。圧縮ページは fflate で展開する（core の依存に追加）。
- 図形の種類は、形で決まるもの（人型・コンテナ・画像）を先に決め、残りを塗りの色で決める。色の推測は、このツールの配色（往復で変わらないように最優先）→ draw.io の標準色 → よく使われる EventStorming の色の順に近いものを選ぶ。黄色はアクターと集約で共通なので大きさで分ける。色が手がかりにならない図は文字（過去形・辞書形・疑問）で推測する。
- 推測は必ずダイアログで見せ、色ごとに変えられるようにする（チームごとに色の決まりが違うため）。読み込みはボードに付箋を足すだけで、モデルは変えない。

## 10. QA 指摘の修正（生成と CLI, 2026-10-03）

- **長いルールの折り返し（重大）:** 100文字を超える行の折り返しが、条件をくくる括弧にも末尾カンマを付けていたため、長いInvariantが `if not ( <式>, ):`（1要素のタプル、常に真）になり、ルールが一度も働かなかった。末尾カンマは「すでに2つ以上の要素を持つ括弧（引数・タプル・リスト）」と「もともと末尾カンマのある括弧」にだけ付ける。1要素の括弧（条件のくくり、1引数、ジェネレータ式）は `or` / `and` の前で改行し、括弧の外にある長い真偽値（`if` / `return` / `holds=` など）は括弧でくくってから同じように折り返す。docstring・コメント・長い文字列リテラルも折り返し、生成コードは1行100文字以内に収まる。回帰テストは3重にした: TypeScript 側で「条件がタプルでない」ことを確かめる検査、生成物を Python の `ast` で読んで同じことを確かめる検査、長いInvariant・ガード・`when`・Use case条件を破るシナリオを持つ fixture（`long-rules.ddd.yaml`）を pytest で実行する検査。
- **違反値の導出テスト:** さらに、シナリオの値から「そのルールだけが最初に破れる」値を探し（参照するフィールドを1〜2個、null・別のEnum値・空リスト・同じ型の別フィールドの値・式中のリテラル±1などに変える。各フィールドの制約は守る）、見つかったInvariantにはオブジェクトを作って `details["rule"]` まで確かめるテストを生成する（`core/src/rulecheck.ts`）。導けないルールにテストを作ったふりはしない。探索は1ルールあたり400候補までで、エディタの打鍵ごとの再計算でも数ミリ秒で終わる。
- **ルールの検証の数え方:** 以前は「同じエラー型を送出するシナリオ」をすべてそのルールのテストとして数えていた。シナリオの経路でそのエラー型を送出しうるものがそのルールだけのときに限って数え、ほかにもあれば「not counted」として競合するものと一緒に示す。経路の見積もりは多めに取る（取りこぼすと誤って数えるため）。サンプルの2つのInvariantは同じエラーを共有しているので、`invitation_window_must_be_positive` はどちらのテストにも数えず、両方とも導出テストで検証される。
- **`ddd validate --strict`:** 警告を失敗にするのに加えて、`untested-rule`・`unused-error`・`unused-extension-point` を出す。エディタ（LSP・Web）には出さない（作りかけのモデルで常に出てしまうため）。
- **YAML の例外:** `yaml` ライブラリがエイリアスの展開しすぎで投げる `ReferenceError` を捕まえず、CLI がスタックトレース付きで終了コード3を返していた。`parseModel` で yaml ライブラリの例外をすべて診断（`yaml-aliases` / `yaml-syntax`、位置とパス付き）に変える。CLI は内部エラーでもスタックトレースを `DDD_DEBUG=1` のときだけ出す。
- **1トランザクションで複数の集約:** 型ではなく変数を数える（同じ型の2つのインスタンスの変更も一貫性の境界2つ）。if の両方の枝で別の変数を変える場合も合わせて数える既存の扱いは変えない。
- **古い生成テスト:** Use caseを消すと、そのテスト（消えたクラスをimportする）が残り、`generate` は0で終わるのに pytest が ImportError で失敗していた。`tests/generated/` の生成テストは、生成したときのままなら `generate` が削除する。手で編集してあれば何も書かずに止まり（終了コード1）、`--prune --force` を案内する。生成したソース（`policies.py` など）は従来どおり `--prune` のときだけ削除する（顧客コードがimportしているかもしれないため）。`ddd diff --check` の案内も実際に直る方法に合わせた（手編集の衝突 → 移すか `--force`、古いソース → `--prune`、手編集した古いファイル → `--prune --force`）。
- **`idempotency_key` / `retry`:** docstring に書くだけだった。`idempotency_key` は `IdempotencyStore` Port で実装する（成功した結果だけを、コミット前に同じトランザクションで記録し、同じキーでは手順を実行せずに記録を返す）。`retry: true` は呼び出し側が再送しうるという宣言とし、再試行ループは生成しない。安全にするのはキーなので、キーなしの `retry: true` はエラーにした（従来は警告）。キーは必須の String / UUID / Integer / Ref の入力に限る（`str()` で安定した文字列になるもの）。
- **診断の改善:** Entity型の引数を持つ操作に警告 `entity-parameter`（Use caseからは読み込んだ集約が持つEntityしか渡せない）。Enum値と同じ名前のフィールドがあるときの型エラーは、名前がフィールドに解決されたことと `Enum.value` の書き方を示す（この書き方はもともと使え、生成もEnum値になる）。`{ ... }` の中の引用符のない `[` は、その位置のパスと「引用符で囲んだ書き方」を示し、パーサが位置を見失って出す後続のエラーは出さない。型が解決できなかったフィールドや引数を使う箇所では「Unknown name」「has no field」を重ねて出さない。

## 11. セキュリティの強化（2026-10-03）

セキュリティ・QA レビューの指摘への対応。方針は「ひとりでローカルに使うときは今までどおり手間なく、ネットワークに出したら安全側」。

- **待ち受け**: 既定は `127.0.0.1`。`DDD_HOST`（`HOST`）で変えられ、loopback 以外なら起動時に警告する。zsh はシェル変数 `HOST` を持つので `DDD_HOST` を優先する。
- **アカウント**: パスワードは Bun.password（argon2id）でハッシュ化して `users.password_hash` に保存（マイグレーション 6）。8〜200 文字。存在しないユーザーでも固定のハッシュで照合して応答時間をそろえ、同じユーザー名と接続元アドレスの組への失敗が 15 分に 10 回を超えたら 429（2026-12 の監査で、ユーザー名だけで数えていたため他人が 10 回間違えると本人も締め出されていたのを直した。アカウント全体の上限 100 回は別に残す）。接続元アドレスごとに `/login` と `/register` の回数も制限する（トークンバケット、毎分 30・まとめて 30）。アドレスはソケットの相手で、`DDD_TRUST_PROXY=1` のときだけ `X-Forwarded-For` の最後の値（自分のプロキシが付けたもの）を使う。登録は loopback で待ち受けるときだけ既定で開き、それ以外は `DDD_REGISTRATION=open` を設定するまで閉じる（そのときは `bun run admin set-password` でアカウントを作る）。ユーザー名の規則は登録・ログイン・管理コマンド・認証プロキシで共通（英数字と `_ . @ + -`、100 文字まで。以前は管理コマンドで作ったメールアドレスの名前でログインできなかった）。パスワードを変えると、その操作をしたセッション以外は終了する。
- **簡易ログインの規則**: `DDD_DEV_LOGIN=1` なら常に有効、`0` なら常に無効。未設定なら「このマシンだけから届く」かつ「パスワード付きアカウントが 1 つもない」ときだけ有効。「このマシンだけから届く」は、loopback で待ち受け、`DDD_ALLOWED_HOSTS` に loopback 以外の名前がなく（あれば同じマシンのリバースプロキシがネットワークから中継している）、`DDD_TRUSTED_USER_HEADER` も未設定で、さらに要求に `X-Forwarded-For`・`X-Forwarded-Host`・`X-Real-IP`・`Forwarded` が付いていないこと（`Host` を書き換えるプロキシ越しでも簡易ログインを使わせない）。初回起動は今までどおり名前だけで入れ、誰かがパスワードを設定・登録した時点で自動的に無効になる。パスワードのない既存ユーザーは、簡易ログインが有効な間に入ってメニューからパスワードを設定すれば、自分のアカウントとして引き継げる（現在のパスワードは不要）。簡易ログインが無効になったあとにパスワードのないユーザーが残った場合は、`bun run admin set-password <名前>` で設定するか、一時的に `DDD_DEV_LOGIN=1` で起動する。パスワードを持つアカウントは、簡易ログインが有効でも名前だけでは入れない。
- **既存のセッション**: マイグレーション 6 で旧方式（名前だけ）のセッションをすべて消し、全員に新しい規則でログインし直してもらう。
- **認証プロキシ**: `DDD_TRUSTED_USER_HEADER` を設定したときだけ、そのヘッダーの値（英数字と `_ . @ + -`、100 文字まで）をユーザー名として信頼し、初めての名前ならアカウントを作る。プロキシがクライアントからの同名ヘッダーを消し、サーバーにはプロキシ経由でしか届かないことが前提（起動時に注意を出す）。
- **ユーザー一覧**: `GET /api/users` はログイン必須にし、簡易ログイン中は全員、それ以外は同じワークスペースの人だけを返す。ログイン画面は公開の `GET /api/auth/config`（簡易ログインの有無・登録の可否・プロキシ認証の有無、簡易ログイン中だけパスワードのないユーザー名）を使う。
- **セッション**: 期限切れはログインのたびと 1 時間ごとに消す（`sessions(expires_at)` に索引）。`POST /api/logout-all` で自分のセッションをすべて終了する（メニューの「すべての端末からログアウト」）。トークンは 32 バイトの乱数で、データベースには SHA-256 だけを保存する（マイグレーション 10 で平文のセッションを消した）。SQLite は `busy_timeout = 5000` で開き、サーバーの動作中に `bun run admin` を実行しても "database is locked" にならない。
- **DNS リバインディングと CSRF**: すべての要求で `Host` を許可リスト（`localhost`・`127.0.0.1`・`[::1]`・`DDD_ALLOWED_HOSTS`・具体的な `DDD_HOST`）と照合し、ほかは 421。更新系の API は、`Origin` があれば `Host` と一致すること（`Origin: null` や解釈できない値は 403。以前は 500 になっていた）、セッション Cookie かプロキシのヘッダーがあるのに `Origin` がなければ 403、本文があれば `Content-Type: application/json` 必須（HTML フォームは送れない。違えば 415）。Cookie を持たないクライアントには `Origin` を求めない。
- **セキュリティヘッダー**: すべての応答に CSP（`script-src 'self'`。Vite のビルドはインライン script を出さない。CodeMirror が実行時に `<style>` を入れるため `style-src` に `'unsafe-inline'`。フォントは Web のビルドに同梱するので `style-src`・`font-src` はこのオリジン（と `data:`）だけで、ほかのオリジンを許可しない。書き出しのため `img-src data: blob:`、`frame-ancestors 'none'`）、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer` を付ける。`bun run start` はソースマップ（`*.map`）を配信しない（`DDD_SERVE_SOURCEMAPS=1` で配信）。静的ファイルの不正なパス（壊れた `%` エスケープ・NUL）は 400、dist の外は返さない。
- **本文の上限**: Bun の `maxRequestBodySize` を 4 MB にし、各 API は JSON を解析する前に大きさを確かめる（通常 64 KB、モデルを含む要求 約 1.25 MB、ボード 2 MB、レイアウト 1 MB）。レイアウトは 5000 件まで、値は `{x, y}` の数値だけを残す。ボードの保存と付箋の提案（`assist/board`）は同じ上限（2 MB・付箋 3000・枠 1000・矢印 10000）。
- **エラー応答**: サーバーのエラーはすべて `{ error, code }`（必要なら `diagnostics`・`current_version`・`retry_after` などを足す）。`error` は英語の説明で、画面は `code` で分岐して日本語にする（文言を解析しない）。`code` は `not_logged_in`・`invalid_credentials`・`locked_out`・`forbidden`・`not_found`・`conflict`・`board_limit`・`board_count_limit`・`model_too_large`・`body_too_large`・`rate_limited`・`busy`・`ai_disabled`・`invalid_request`・`invalid_model`・`internal` のどれか（`packages/server/src/http.ts` の `ERROR_CODES`。`fail()` は型でこの一覧に縛られ、テストがすべての経路を確かめる）。
- **式の深さ**: 式の字句が 2000 を超えるか、括弧・`not`・引数の入れ子が 64 段を超えたら普通の診断（`invalid-expression`）にする（30 万段の括弧で RangeError になっていた）。式の言語の拡張と衝突しないよう、変更は `expr.ts` の深さカウンタと字句数の確認だけにした。サーバーは検証を例外で落とさない包みで呼び、検証できないモデルは保存しない。プレビューは保存済みの版が生成で失敗しても 500 にせず、版ごとの生成結果をメモリにキャッシュする（版は変わらないので古くならない。最大 64 件）。アーキテクチャ図がコードの場所を引くための `GET /api/projects/:id/files?version=n` は `{ version, paths }`（生成されるファイルのパスだけ。内容・差分・前の版の生成はしない）を返す。
- **生成先のパス**: `generation.src_dir` / `tests_dir` は `^[A-Za-z0-9_.-]+$` の区切りだけ（絶対パス・ドライブ文字・`~`・空・`.`・`..` は不可。`.` 単独は可）。ZIP を作るときもサーバー側で各エントリ名を同じ規則で確かめ、外れたものは入れない。
- **付箋の提案の計算量**: 空き場所の探索を、付箋を格子に振り分けて近くだけ調べ、ふさいでいる付箋の先まで 40px 単位で一気に進む方式にした（位置は以前の 1 歩ずつの探索と同じ）。12 件そろったら打ち切る。3000 枚が一列に並んでも 100 ms 未満（以前は 1000 枚で 10 秒超）。
- **draw.io の読み取り**: XML の読み取りを `indexOf` で前に進むだけの方式にした（閉じていないコメント・`<?`・CDATA・タグで二乗になっていた）。入れ子は 256 段まで、走査は再帰しない。入力は 20 MB まで、圧縮ページの展開は 1 ファイル合計 20 MB まで（fflate のストリーム展開で途中で止める）。ページあたりのセルは 50000 まで。補完の末尾一致の正規表現は値の末尾 256 文字だけに使う（40 KB の値で 0.9 秒かかっていた）。
- **AI の費用**: AI をオンにできるのはサーバーの運用者が許可した人だけ（`DDD_AI_ADMINS` のユーザー、または `DDD_AI_WORKSPACES` のワークスペースのオーナー）。どちらも未設定なら、このマシンだけから届くとき（簡易ログインと同じ判定。プロキシ経由の要求ではオンにできない）は最初に作られたユーザー、それ以外では誰も（ひとりで使うときは今までどおり自分でオンにできる）。オンにした人を `workspaces.ai_enabled_by` に記録し（マイグレーション 7。既にオンのワークスペースは最初のオーナーで埋める）、使うたびにその人がまだ許可されているかを確かめる。メンバーであることでは許可しない（オーナーは本人の同意なしに誰でもメンバーに追加できるため）。1 人あたりの呼び出しはトークンバケット（既定 毎分 30・まとめて 10、超えたら 429 と `Retry-After`）、ローカル CLI の待ち行列は 8 件まで（あふれたら 429）。`context`・`aggregate` は 200 文字、`instruction` は 2000 文字（ボードは 500）を超えたら 413（以前は黙って切り詰めていた）。
- **CLI の環境**: 子プロセスにはサーバーの環境をそのまま渡さず、PATH・HOME・USER・ロケール・TMPDIR・プロキシと CA の設定、その CLI の認証情報（Claude Code: `ANTHROPIC_*`・`CLAUDE_CODE_OAUTH_TOKEN`・`CLAUDE_CONFIG_DIR`・Bedrock/Vertex の変数、Codex: `OPENAI_API_KEY`・`OPENAI_BASE_URL`・`CODEX_HOME`）と `DDD_AI_PASS_ENV` に書いた名前だけを渡す。Codex は `--ignore-user-config --ignore-rules` で起動し、`~/.codex/config.toml`（MCP サーバー・プロファイル・通知フック）と execpolicy の規則を読まない。認証は `CODEX_HOME`（既定 `~/.codex`）のまま使える（codex-cli 0.160 で確認。`-c mcp_servers={}` は既存の定義と合成されて消せないため使わない）。独自のモデルプロバイダを config.toml に書いている場合は `DDD_CODEX_USER_CONFIG=1`。Claude Code はこれまでどおり `--strict-mcp-config --setting-sources= --tools=`。システムプロンプトは引数ではなくファイル（`--system-prompt-file`）で渡す（DSL の説明だけで約 90 KB あり、Linux の 1 引数の上限 128 KiB に近づいていた）。Claude Code はログイン中のアカウントのメールアドレスとマシンの情報をどのフラグでもモデルに渡す（2.1.341 で確認。`--bare` は止めるが OAuth のログインを使えない）ため、起動時に `claude auth status --json` でアドレスを読み、`DDD_AI_REDACT` の文字列とあわせて AI の答えから消す。CLI の子プロセスは、時間切れと中断で TERM、5 秒後に KILL を送り、出力は 1 本あたり 8 MB で打ち切る（TERM を無視する CLI や出力を握った孫プロセスで実行枠が戻らなくなっていた）。ワークスペースの AI がオンのとき、AI の提供元を変えられるのも AI をオンにできる人だけ（以前は別のオーナーが別の契約に切り替えられた）。
- **残る制限**: 多要素認証・パスワード再設定メールはない。失敗回数の制限とレート制限はプロセス内のメモリで数える（再起動で戻る。複数プロセス構成は想定しない）。`Host` の照合はプロキシが `Host` を保つことが前提。

## 12. 式の拡張（算術・時間・コレクション, 2026-10-03）

EC の試行（明細つきの注文・Money・返金・期限）で、合計・明細の追加削除・期限の判定が式で書けず、検査されない Extension point に逃げていた。式の言語を次のように広げた（詳細は docs/10 の 4.1〜4.4 と 6）。

- **算術**: `+ - * /`・単項 `-`・括弧。Integer どうしの `+ - *` は Integer、Decimal が混ざれば Decimal。**`/` は常に Decimal**（`Decimal(a) / b` を生成）。整数の切り捨て除算や float は作らない（金額で誤差・切り捨てを起こさないため）。端数は `round(x, 桁)`（`ROUND_HALF_UP`、桁はリテラル）で明示的に丸める。0 除算は実行時の例外で、ガード・Invariant で防ぐ（式の中で 0 除算を Domain Error に変える仕組みは作らない）。
- **型エラーの診断**: Value Object・String・optional・単位の違う時間の演算は、理由と書き直し方をヒントに出す（`Money` なら数値のフィールドと `Money(amount=..., currency=...)`）。
- **時間**: `days/hours/minutes(n: Integer)` で Duration（`timedelta`）を作り、DateTime・Date と足し引き・比較する。Duration は式の中だけの型にした（フィールド・入力・イベント・戻り値に置けない）。宣言できる型にすると、シナリオの値の書き方（ISO 8601 の期間）やコンテキストをまたぐ扱いまで決める必要があり、試行の用途（締め切りの判定）には不要だったため。Date には `days(...)` を直接書いたときだけ足し引きできる（`timedelta(hours=…)` を Date に足すと Python は時間を黙って捨てるため）。
- **コレクション**: ラムダは入れず、要素ごとの引数の中で予約名 `item` が要素を指す形にした（`any(lines, item.line_id == id)`）。型検査は「要素の型で `item` を束縛して式を検査する」だけで済み、ラムダの構文・変数名の衝突・クロージャを持ち込まない。関数は試行で必要だったものに絞った: `count` `sum` `any` `all` `append` `remove` `remove_where` `replace_where`。`find`（見つからないと null）は、式の中の null の絞り込みが式ひとつの範囲でしか効かないため入れず、存在確認は `any`、合計は `sum` で書く。
- **生成**: リストは従来どおり tuple。コレクション関数は生成器式ではなくリスト内包で出す（長い行を引数ごとに折り返したとき、`any(<生成器式>,)` は構文エラーになるため）。ループ変数は `item_`（DSL の `item` と同名の引数があっても Python 側で衝突しない）。Integer を Decimal の場所に渡すところ（引数・タプル・`min/max`・戻り値・Pydantic の構築）は `Decimal(...)` で明示し、mypy --strict を通す。
- **行の折り返しの修正（最小限）**: 1要素のグループ括弧（`if not (…)`・`holds=(…)`）を折り返すと末尾に `,` が付いてタプルになり、Invariant が常に成り立つ（検査が消える）不具合があった。式が長くなって起きやすくなったため、呼び出しでも元々のタプルでもない1要素の括弧には `,` を付けないようにした（layout.ts、別の作業で全体の修正が入る予定）。
- **値の組み立て**: `Type(field=値, ...)`。名前付き引数は `=`（YAML の `: ` と衝突しないように）。Value Object はどこでも、Entity は所属 Aggregate の中だけで作れる。「明細の追加」は、Use case が Entity を作って渡すのではなく、**操作が明細のフィールドを引数で受け取り `changes` で組み立てる**形を推奨とした（Entity を境界の外で作らせない。Use case で作ろうとすると、この形を勧めるエラーになる）。Entity の一部の変更は `with(item, quantity=q)`（`_replace` で不変条件を再検査、識別子は変えられない）。
- **Use case の `let`**: `- let: { name, value }` で計算した値に名前を付ける。スコープは `as` と同じ（if の枝の中の名前は枝の中だけ）。名前は Use case 全体で一意にした（枝ごとに型の違う同名の変数ができると、生成する型注釈付きの Python 変数が mypy で衝突するため）。Aggregate には付けられない（保存漏れの検査が `as` の変数を追っているため）。
- **YAML**: `lines: []` は YAML ではリストになるので、式の位置のリストはリスト式として読む（`[]` に引用符が要らない）。フロー形式 `{ ... }` の中では `,` が区切りになるため、引数が2つ以上ある呼び出しはブロック形式で書く（docs/10 に明記）。
- **予約名**: 組み込み関数名は Extension point の名前にできない。`len` `sum` `min` `max` `any` `all` `tuple` `item_` は引数・Use case の変数にできない（生成コードの Python 組み込みを隠すため）。`command` `emitted` `after_commit` `self` は Use case の変数にできない。
- **テスト**: 生成器のフィクスチャ `packages/generator/test/fixtures/ordering.ddd.yaml`（注文・明細・Money・割引・期限・返金）を追加し、生成した Python が pytest と mypy --strict を通ることを確かめる。
- **既知の制限**: 集約シナリオの `then.state` で Entity のリストを比べると識別子だけで比べる（数量の変更はイベントのペイロードなどで確かめる）。Web の手順の一覧（packages/web）はまだ `let` を表示しない。

## 13. データ保全（2026-10-03 追加）

- ボードの衝突（409）は利用者に二択を迫らず、前回保存した版を基準にした3方向マージで解決する。要素は id ごとに「変えた側を採る」、両方が同じ要素を違う内容に変えたときだけ自分の版を残して知らせる。投票は人ごとの票の増減、コメントは id の集合として合わせる。マージ結果が相手の版と違えば（自分の変更が残っていれば）すぐ保存し直す。
- ボードの保存は、通信の失敗・429・5xx のときだけ指数的に間隔を空けて再試行し（2秒〜30秒、6回まで）、失敗をツールバーに表示する。401・403・413・400 などは再試行しない（やり直しても通らない）。アンマウント時は自動保存を待たずに保存し、未保存のままページを離れるときはブラウザの確認を出す。
- 保存・取得・マージは React の外の1つの仕組み（`packages/web/src/lib/sync.ts` の `DocSync`）にまとめ、モデル・ボード・図の配置・アーキテクチャ図の配置が同じものを使う。以前は3つの画面がそれぞれ保存・ポーリング・マージを手で書いていて、描画のときにしか更新されない ref を共有していたため、アンマウント後の 409 の無限再試行、ポーリングが取得中の編集を上書きする、自分の保存どうしの衝突、Ctrl+S 連打での偽の衝突が起きた。`DocSync` は、サーバーの最新の版（`base`）と画面の内容（`local`）を自分で持ち、保存は同時に1つだけ（保存中の編集は終わってから続けて送る）、409 はマージ（ボード・配置）か利用者への確認（モデル）、ポーリングは取得中に編集や保存が始まったら結果を捨てる、最後の画面が離れたらポーリングを止めて未保存分をすぐ保存する。プロジェクトごとの `ProjectSession`（`projectSession.ts`）がページを閉じるまでこれらを持つので、画面を離れても、ログインし直しても未保存の変更は残る（明示的にログアウトしたときは捨てる）。テストは偽の API と偽のタイマーで振る舞いを確かめる（`packages/web/test/sync.test.ts`）。
- 401 はどの API 呼び出しでも `ddd:unauthorized` イベントを出し、App がログイン画面に戻す。
- モデルの未保存の変更は `localStorage`（`ddd.draft.<プロジェクト>`）に元の版番号と一緒に残し、次に開いたときに復元を提案する。元の版より新しい版がある場合は、元の版番号で保存させて通常の衝突確認（差分）に回す（画面に出す版番号はサーバーの最新のまま。保存のときだけ元の版番号を使う）。保存が成功するか、編集が保存済みの内容と同じに戻ったら消す。

## 14. TypeScript（Zod）の生成（2026-10-03）

同じモデルから TypeScript のドメイン層・アプリケーション層とテストを生成する（docs/05 §8、DSL は docs/10 §1.1）。Python の出力と生成物は変えていない（golden test でバイト単位に確認）。

- **選び方**: `generation.target: python | typescript`（既定 python）と `generation.typescript.test_runner: vitest | bun`（既定 vitest）。値は parse で検査し（`invalid-value`）、JSON Schema・補完・ホバーにも入れた。CLI は `generate` / `diff` がモデルの target を使い、`--target` で一時的に上書きできる。`ddd init --target typescript` は TypeScript 用のサンプル（`examples/cleaning-platform-ts/model.ddd.yaml`）を作る。サーバーのプレビューと ZIP はモデルの target で生成する（`generate()` に置き換えただけで、上限などは変えていない）。target を切り替えると前の target の生成物は stale になる（マニフェストの場所は同じ）。
- **配置**: `src/<package>/generated/` の下に `runtime.ts`（共通の基底・スキーマ・ポート）、`adapters.ts`、`testing.ts`（共通のテストダブル）、`index.ts`（runtime とコンテキストごとの名前空間）、`<context>/domain/*.ts`・`application/*.ts`・`testing.ts`・`index.ts`・`README.md`。ファイル名とディレクトリは kebab-case（`cleaning-staff/domain/value-objects.ts`）、import は `.js` 付きの相対パス（NodeNext でも bundler でも解決できる）。生成テストは `tests/generated/<context>-<name>.test.ts`（plan.ts の stale テスト削除がそのまま働く）。初回だけ `package.json`・`tsconfig.json`・`src/<package>/index.ts`・`extensions/<context>/{extensions,translators}.ts` を作る。ヘッダー・マニフェスト・`ddd.lock`・手編集の検知は Python と同じ。plan.ts に変えたのは破壊的変更の検出だけ（`.ts` の export とクラスの公開メンバーの引数を比べる）。
- **型の表現**: Value Object・コマンド・イベントは Zod スキーマと推論型（凍結したただのオブジェクト）。構造で比べる値なのでクラスにしない。Entity・Aggregate はクラス（`readonly`・`Object.freeze`・private コンストラクタ）。識別子で比べる、操作とガードをメソッドとして持つ、`instanceof` で Entity を見分けられる（`equals` と `remove` が識別子で比べるため）ことが理由。構築は `X.from(input)`（スキーマで検証してから construct の Invariant）。名前を `from` にしたのは、Python の予約語なのでモデルの操作・ファクトリ名（`create` など）と決してぶつからないため。Value Object は利用者の名前を持たないので `create` / `parse` にした。Entity のフィールドは `X.schema`（インスタンスだけを受け付ける。作るのは `X.from`）。
- **値の型**: Decimal は decimal.js（`Decimal.clone({ precision: 28, rounding: ROUND_HALF_EVEN })` で Python の既定の decimal と同じ精度・丸め。`round()` は `ROUND_HALF_UP`）。入力は文字列・数値・Decimal、`max_digits`・`decimal_places` は Pydantic と同じく末尾の0を数えない。UUID は `z.guid()` で検査し小文字に正規化したブランド付き文字列。`z.uuid()` は RFC 9562 の version / variant まで検査し、モデルの検証と Python の `uuid.UUID` が受け付ける `00000000-0000-0000-0000-000000000001` のような値を拒むため使わない。`Ref[X]` と Aggregate / Entity の UUID の識別子は `Id<"X">`（UUID のサブタイプ。UUID から渡すところは生成コードが `as Id<"X">` を書く）。DateTime は `Instant`（UTC に正規化したミリ秒付きの ISO 8601 文字列 `2026-01-08T10:00:00.000Z` のブランド付き文字列。入力は `z.iso.datetime({ offset: true })` の文字列か `Date`。2026-10-03 に `Date` から変更, §17）、Date は `LocalDate`（ISO の日付文字列のブランド付き文字列）。どちらも文字列のまま `===` と `<` で比べられる。Duration はミリ秒の number。Integer は `z.number().int()`（安全な整数の範囲）。
- **式**: 演算子は型で出し分ける。Decimal の算術・比較は decimal.js のメソッド（`a.plus(b)`、`a.lt(b)`。Integer は `new Decimal(x)`。`/` はランタイムの `divide(a, b)` で、`Integer / Integer` も Decimal、0 で割ると ConstraintViolation）、DateTime・Date は正規化した文字列なので `===` / `<` などでそのまま比べ（§17）、時間の計算は runtime の `addDuration` / `subtractDuration` / `durationBetween` / `addDays` など、Value Object・リスト・null になりうる Decimal・異なる Aggregate の ID の `==` は runtime の `equals`（Entity は識別子で比べる）。JavaScript の `!` は比較より強く結びつくので `not` は常に括弧でくくる（`!(a === b)`）。コレクション関数は `item` を引数にするコールバック（`xs.some((item) => …)`、`sumDecimals(xs, (item) => …)`）。null 確認で絞り込んだ省略可能なフィールドをコールバックの中で使うときは `!` を付ける（TypeScript はクロージャに絞り込みを持ち込まないため）。
- **名前**: フィールド・引数・メソッドは camelCase（`_` の後が英字なら大文字にし、それ以外の `_` は残すので、2つのモデル名が同じ名前になることはない）。予約語や生成コードが同じスコープで使う名前（`args` `aggregate` `events` `days` `equals` など）と同じ引数・変数には `_` を付ける。生成コードが同じモジュールで使う型名（`Map` `Promise` `Error` `Record`、`Id` `Instant` `LocalDate` `Entity`、`OrderInput` `EmailAddressSchema` `OrderingEvent` など）とフィールド名 `constructor` は、target が typescript のときだけ `reserved-name` にした（2026-10-03 に `Omit` `ErrorOptions`、`<Event>Schema` `<Ctx>EventSchema`、イベントフィールド `type` を追加。§16。`Instant` `InstantSchema` `LocalDateSchema` を追加。§17）。Python の命名規則（予約語など）は target によらず適用する（target を切り替えても同じモデルが通るように）。
- **非同期とポート**: Use case は `async execute(command)`。Repository・UnitOfWork・EventPublisher・IdempotencyStore・Extension point は `Awaitable<T>`（同期でも Promise でも実装できる。テストの In-memory 実装は同期）。Clock と IdGenerator は同期。共通のポートは runtime.ts で一度だけ定義し、各コンテキストの ports.ts から再エクスポートする。コンストラクタは必要なポートだけを `deps` オブジェクトで受け取る（Python のキーワード専用引数と同じ規則）。
- **イベント**（2026-10-03 に strict スキーマ・`parse`・判別共用体を追加。§16）: `type` を `"<Context>.<Event>"` にした。`subscriptions()` と `dispatch()` は `type` で引くので、2つのコンテキストが同じ名前のイベントを持っても1つのバスで混ざらない（Python はクラスで引くので問題にならなかった）。イベントは `X.create(payload)` で作り（Zod で検証して凍結）、`X.is(event)` が型ガード。
- **エラー**: Domain Error ごとにクラス（`code`・既定メッセージ・型付きの `details`）。モデルの `details` は省略可能なプロパティとして型になる（生成コードが送出するときは `rule` / `guard` と識別子だけを入れるため）。
- **生成テスト**: シナリオ・導出した違反値・冪等性・ポリシーは Python と同じ内容。テスト名はシナリオ名（導出テストは `invariant_<owner>_<rule>`）。README の「Tested by」もこの名前で書く。期待値の比較は `plain(...)`（Decimal は正規化した文字列、日時は ISO 文字列、Entity は識別子）。ブランド付きの値は `expect(String(x)).toBe(...)`（`bun:test` の `toBe` は実際の値の型で引数を型付けするため）。シナリオの値はスキーマの入力としてそのまま書く（`X.from({ placedAt: "2026-…", total: "12.50" })`）。
- **整形**（2026-10-03 に Prettier の出力と一致させる方式へ置き換えた。演算子は行末、引数リストの末尾カンマなど。§16）: 1行100文字以内（1つの名前だけの import / export 行は除く）。折り返しは括弧の中だけ。`return` / `throw` の直後や `=>` の前では改行しない（自動セミコロン挿入で `return` が `undefined` を返すなど、Python のタプル化と同じ種類の「ルールが黙って消える」不具合になるため）。長い真偽値は `return (` のように開き括弧を同じ行に置いてから演算子の前で折る。1つのオブジェクト引数は `f({` … `})` とくっつける。
- **生成器のテスト**（`packages/generator/test/typescript.test.ts`）: 式の出力の単体テスト、TypeScript の例の golden test と決定性、plan（手編集・stale・破壊的変更）、検証と補完。「生成した TypeScript が実際に動く」テストは、zod・decimal.js・typescript・vitest・型定義を依存の版の hash ごとの一時ディレクトリに一度だけ `bun install` し、サンプル・kitchen-sink・context-map・ordering・long-rules を `test_runner: bun` で生成して `tsc` と `bun test` を通す（速いので）。サンプルは vitest でも実行する。さらに Invariant の `throw` をすべて無効にして導出テストを実行し、すべて失敗することを確かめる（検査が消えたらテストが気づく）。インストールできなければ理由を表示して skip する（`DDD_SKIP_TS_RUN=1` で明示的に skip）。
- **両ターゲットで共有する部分**（2026-12）: 言語に依らない部分（生成テストのサンプル値と「別の値」、要件・手順・関係の説明文、依存順の並べ替え、認可の判定）は `packages/generator/src/shared.ts` に置き、各ターゲットは結果を自分の構文で書くだけにした。以前は同じ関数を両方にコピーしていて食い違い、Python の「別のパラメータでカーソルを使い回す」テストがシナリオと同じ日時・UUID を渡すことがあった。
- **例**: `examples/cleaning-platform-ts/`（同じドメイン、生成物・顧客の拡張・手書きテストを含む）と `bun run verify:example:ts`（`diff --check` → `bun install` → `tsc --noEmit` → vitest）。ルートの `bunfig.toml` で `bun test` の対象を `packages/` に限った（例の生成テストは各例のランナーと依存で動かす）。
- **既知の制限・Python との違い**: DateTime の精度はミリ秒（Python はマイクロ秒。細かい桁は切り捨てる）で、年は UTC で 0001〜9999（§17）。文字列の長さ（`min_length` / `max_length` / `length()`）は Python・Z3 の証明と同じくコードポイントで数える（Zod 4 の文字列の `min` / `max` はコードポイント。`length()` は `[...s].length` と生成する。2026-12 までは `s.length` で UTF-16 の単位を数え、絵文字2つが長さ4になって証明済みの不変条件と食い違っていた）。`pattern` は JavaScript の正規表現として解釈する（どちらも部分一致）。モデルの `/` は両ターゲットともランタイムの `divide()` で Decimal として割り、割る数が 0 なら `ConstraintViolation`（Z3 の証明と同じ扱い。以前は TypeScript が Infinity・NaN になって比較を素通りし、Python は宣言していない `DivisionByZero` を出していた）。Decimal は末尾の0を付けずに文字列にする（`"2.5"`。値としては等しい）。Python の lax モードのような型の変換（`"1"` を Integer にする）はしない。破壊的変更の検出は行単位の簡易な解析で、型の変更までは見ない。Web の生成プレビューは TypeScript のファイルもそのまま表示する（Python と同じく構文の色付けはない）。scaffold の `package.json` は `typescript@^7`（このリポジトリと同じ版）を指定する。

## 15. 生成コードのベストプラクティス（Python / Pydantic, 2026-10-03）

生成する Python（`packages/generator/src/python/**`）を、公式ドキュメントと識者の推奨に照らして監査した。対象は例（`examples/cleaning-platform`）と生成器のテスト用モデル（kitchen-sink・context-map・ordering・long-rules・ボードから反映したモデル）の出力。表の「**従う**」はすべて実装した。互換性への影響と移行の手順は docs/05 §4.1。

### 監査結果

| ベストプラクティス | 出典 | 変更前の生成コード | 判定 |
|---|---|---|---|
| `model_copy(update=...)` は検証しないので、信頼できないデータを渡さない | [Pydantic API: `model_copy`](https://pydantic.dev/docs/validation/latest/api/pydantic/base_model/)（"the data is not validated before creating the new model"） | 生成コード自身の遷移は `_replace`（`model_validate`）で検証していた。しかし公開 API の `model_copy(update=...)` では Invariant・制約・正規化を飛ばせた（受諾済みなのに `accepted_at` がない招待や、不正なメールアドレスを作れることを確認） | **従う**: `DomainModel.model_copy` を上書きし、`update` があれば新しいインスタンスと同じく検証する（Pydantic 2.10 以上の `copy.replace` も同じ経路）。検証しないのは `model_construct` だけ（逃げ道として文書化） |
| `frozen=True`・`extra="forbid"`・`validate_default` | [Pydantic: Models](https://pydantic.dev/docs/validation/latest/concepts/models/)、[Fowler: ValueObject](https://martinfowler.com/bliki/ValueObject.html)（"Value objects should be immutable"） | 設定済み。リストは `tuple` | 既に OK |
| `validate_assignment` / `revalidate_instances` | [Pydantic: Models](https://pydantic.dev/docs/validation/latest/concepts/models/) | 未設定 | 従わない: frozen なので代入はできず、新しい状態は必ず検証を通る（上の行）。入れ子のインスタンスを再検証しても、毎回コストがかかるだけ |
| strict モード | [Pydantic: Strict mode](https://pydantic.dev/docs/validation/latest/concepts/strict_mode/)、[Colvin: Pydantic V2 Plan](https://pydantic.dev/articles/pydantic-v2) | lax（`"123"` → int、ISO 文字列 → datetime） | 従わない（理由は下） |
| after の model_validator はインスタンスメソッド、before / wrap は classmethod | [Pydantic: Validators](https://pydantic.dev/docs/validation/latest/concepts/validators/) | そのとおり | 既に OK |
| 制約は `Field(...)` で書く（`constr` / `conint` は使わない） | [Pydantic: Fields](https://pydantic.dev/docs/validation/latest/concepts/fields/) | `x: str = Field(min_length=...)` | 既に OK（`Annotated[...]` 形式も意味は同じ。差分が増えるだけなので変えない） |
| Decimal は `max_digits` / `decimal_places`、日時は `AwareDatetime`、float は使わない | [Pydantic: Standard library types](https://pydantic.dev/docs/validation/latest/api/standard_library_types/) | そのとおり（`Integer / Integer` も Decimal） | 既に OK |
| 例外の連鎖を残す（`raise ... from exc`） | [Python tutorial: Exception chaining](https://docs.python.org/3/tutorial/errors.html#exception-chaining) | `ConstraintViolation` を `from None` で送出し、`ValidationError` の traceback を捨てていた | **従う**: `from exc`。`details["errors"]` は `errors(include_url=False)` |
| 共用体はタグ（discriminator）付きにする | [Pydantic: Unions](https://pydantic.dev/docs/validation/latest/concepts/unions/)、[Pydantic: Performance](https://pydantic.dev/docs/validation/latest/concepts/performance/) | イベントにタグがなく、保存したイベント（outbox など）からクラスを復元できなかった | **従う**: 各イベントに `event_type: Literal["<Context>.<Event>"]`（TypeScript の `type` と同じ値。イベントのフィールド名 `event_type` と型名 `AnyEvent` はモデルの検証で `reserved-name` にした）を持たせ、events.py に `AnyEvent`（タグ付き共用体）と `parse_event()` を置く。タグなしの共用体はここでは正しく動かない。生成コードは制約違反を `ConstraintViolation`（`ValueError` ではない）として送出するので、Pydantic は最初の候補で止まってしまう |
| `TypeAdapter` は一度だけ作る | [Pydantic: Performance](https://pydantic.dev/docs/validation/latest/concepts/performance/) | — | **従う**（`_EVENTS: Final[TypeAdapter[AnyEvent]]` をモジュールに1つ） |
| `str` を混ぜた Enum ではなく `StrEnum`（3.11+） | [Python: enum.StrEnum](https://docs.python.org/3/library/enum.html#enum.StrEnum)、[ruff UP042](https://docs.astral.sh/ruff/rules/replace-str-enum/)、[Wojcik: Python 3.11 str Enum breaking change](https://tomwojcik.com/posts/2023-01-02/python-311-str-enum-breaking-change/) | `class X(str, Enum)` | **従う**: `str(member)` と f-string が値そのものになる（3.11 で `format()` の結果が変わった問題も避けられる） |
| `datetime.UTC`（3.11+） | [Python: datetime.UTC](https://docs.python.org/3/library/datetime.html#datetime.UTC)、[ruff UP017](https://docs.astral.sh/ruff/rules/datetime-timezone-utc/) | `timezone.utc` | **従う** |
| 定数に `Final`、型の別名に `TypeAlias` | [typing spec: Final](https://typing.python.org/en/latest/spec/qualifiers.html#final)、[typing: Best practices](https://typing.python.org/en/latest/reference/best_practices.html) | `ALL_ERRORS` と `RULES` は注釈なし、`EventHandler = Callable[...]` | **従う** |
| PEP 695 の型引数と `type` 文 | [PEP 695](https://peps.python.org/pep-0695/) | `TypeVar` + `Generic` | 従わない: 対象は Python 3.11+（docs/05 §4）。3.11 の保守は 2027-10 まで続く |
| Pydantic が要らない値は `@dataclass(frozen=True, slots=True)` | [Python: dataclasses](https://docs.python.org/3/library/dataclasses.html)、[cosmicpython ch.8](https://www.cosmicpython.com/book/chapter_08_events_and_message_bus.html) | `Transition`・`StateGuard`・`Rule`・`RecordedResult` は frozen の dataclass（slots なし） | **従う**（`slots=True`） |
| ポートは `Protocol`、引数は `collections.abc` の抽象型 | [typing: Best practices](https://typing.python.org/en/latest/reference/best_practices.html)、[Hynek: Subclassing in Python Redux](https://hynek.me/articles/python-subclassing-redux/) | Protocol と `Sequence` / `Mapping` | 既に OK。policy の `event_type` だけ注釈がなかったので `ClassVar[type[X]]` を付けた |
| 公開する名前を `__all__` で示す | [typing spec: Import conventions](https://typing.python.org/en/latest/spec/distributing.html#import-conventions) | なし | **従う**: 生成モジュールごとに `__all__`（ruff RUF022 の順）。テストと顧客所有の雛形には付けない |
| パッケージに `py.typed` を置く | [typing: Libraries](https://typing.python.org/en/latest/guides/libraries.html)、[PEP 561](https://peps.python.org/pep-0561/) | なし | **従う**: `src/<package>/py.typed` を雛形（顧客所有、初回だけ作る）にした |
| mypy は `--strict` と Pydantic プラグイン（`init_typed` / `init_forbid_extra`） | [Pydantic: mypy](https://pydantic.dev/docs/validation/latest/integrations/dev-tools/mypy/) | strict のみ | **従う**: 例の `pyproject.toml` に設定した。生成器のテストは全モデルをこの設定で検査する |
| ポートは同期か非同期か | 公式の指針なし（参考: [Seemann: Functional architecture is Ports and Adapters](https://blog.ploeh.dk/2016/03/18/functional-architecture-is-ports-and-adapters/)） | 同期の Protocol | 従わない（理由は下） |
| 予期された業務上の拒否は、例外でなく結果の値で返す | [Wlaschin: Against Railway-Oriented Programming](https://fsharpforfunandprofit.com/posts/against-railway-oriented-programming/) | Domain Error を送出 | 従わない（理由は下） |
| テストダブルはモックでなくフェイク（契約を守る実装）にする | [cosmicpython ch.3](https://www.cosmicpython.com/book/chapter_03_abstractions.html)、[Seemann: Fakes are Test Doubles with contracts](https://blog.ploeh.dk/2023/11/13/fakes-are-test-doubles-with-contracts/)、[Hynek: "Don't Mock What You Don't Own" in 5 Minutes](https://hynek.me/articles/what-to-mock-in-5-mins/) | `testing.py` の In-memory 実装（UoW と連動する） | 既に OK |
| 1トランザクションで変える Aggregate は1つ、他の Aggregate は識別子で参照し、イベントはコミット後に公開する | [Vernon: Effective Aggregate Design](https://www.dddcommunity.org/library/vernon_2011/)、[Fowler: DDD_Aggregate](https://martinfowler.com/bliki/DDD_Aggregate.html) | `Ref<…>` は UUID、`publish_after_commit` | 既に OK |
| pytest: 例外は型だけでなく内容まで確かめる。`== True` ではなく `is True` | [pytest: assert](https://docs.pytest.org/en/stable/how-to/assert.html)、[ruff E712](https://docs.astral.sh/ruff/rules/true-false-comparison/) | `details["rule"]` まで確かめていた。戻り値は `== True` | **従う**（`is True` / `is False` / `is None`） |
| ruff の lint と format を通る | [ruff: rules](https://docs.astral.sh/ruff/rules/)、[ruff: formatter](https://docs.astral.sh/ruff/formatter/) | ruff check で 49 件（F401 未使用の import、I001 import の順、RET501 `return None`、SIM201/208 の否定、C419 any/all のリスト、RET505、E712、UP017/042）、ruff format で 32 ファイルに差分 | **従う**（次節） |

### ruff に合わせた出力

- **規則**: 例の `pyproject.toml` に書いた。`target-version = "py311"`、`line-length = 100`、`select = E, W, F, I, UP, B, SIM, C4, PIE, RET, PT, RUF`。モデルの文章は日本語が多いので `RUF001`〜`RUF003`（全角の句読点）は除外した。
- **テスト**: 生成器のテスト `generated Python is ruff-clean` は、ruff が見つかれば（例の venv、PATH、`uvx` の順に探す）全モデルの出力に `ruff check` と `ruff format --check` をかける。見つからなければ skip する。
- **import と式**:
  - import は ruff の isort と同じ順にした。モジュール名は大文字小文字を区別せずに並べ、名前は CONSTANT → Class → その他の順。
  - 否定は最も簡単な形にする。`not a == b` は `a != b`、`not is_empty(x)` は `len(x) != 0`、`not x == null` は `x is not None`、比較の否定は `not (a <= b)`。
  - `any` / `all` は短絡するジェネレータ式にした。
  - `_check_transition_invariants` の本体が空のときは docstring だけを書く。
  - `if` の分岐が `return` / `raise` で終わるときは `else:` を書かない。
- **折り返し**（ruff format、つまり Black スタイルと同じ規則）:
  - 文の値は、最も結合の弱い演算子の前で折る。その演算子が1つだけで、最初の項が括弧で始まる（または最後の項が括弧で終わる）なら、その括弧を開く。それ以外は値全体を括弧でくくる。
  - 代入は値だけを折り、注釈は折らない。
  - 1行に括弧が複数あれば、「次の括弧まで収まらない最初の括弧」を開く。関数定義は引数の括弧を開く。
  - 内包表記は `for` / `if` の前で折る。
  - 1行に収まらない docstring は、閉じ引用符が単独の行に残るように2行にする。
  - 文字列に `"` があって `'` がなければ単一引用符を使う。
  - 条件をタプルにしない規則（§10）は変えていない。

### 意図的に従わない項目

- **strict モード**: 生成モデルは JSON やデータベースの行からも作られる（`parse_event(event.model_dump(mode="json"))`、Repository での復元）。strict は Python の入力について、`tuple` にリストを、`UUID` / `datetime` / Enum に文字列を受け付けない（確認済み）。境界ごとに変換を書かせることになるので採らない。型の取り違えは、mypy の `init_typed` で静的に見つける。
- **PEP 695**: 上の表のとおり、対象が 3.11+ だから。最低版を 3.12 に上げるときに切り替える。
- **非同期のポート**: Python の生成物は同期の `Protocol` のまま（TypeScript は `Awaitable`）。非同期にすると Use case・テストダブル・生成テストがすべて `async` になる破壊的変更で、同期のアプリには余計な負担になる。必要になったら生成の選択肢として足す。
- **Result 型**: 業務上の拒否も Domain Error として送出する。Python の慣習（cosmicpython も例外を使う）と、HTTP などへの変換を1か所にまとめられることを優先した。ただし cosmicpython の指摘どおり、同じ事実をイベントと例外の両方で表すことはしない（イベントは遷移の結果だけ）。
- **`validate_call` による操作の引数の検証**: 引数は候補状態を作るとき（`_replace`）に検証されるので、二重になる。naive な datetime を渡すとガードの比較で `TypeError` になりうるが、Clock ポートの契約（aware な datetime を返す）で防ぐ。

### 識者の見解と生成器の選択

- **ドメインに Pydantic を使うか**:
  - 反対の立場: Hynek Schlawack（[attrs: Why not…](https://www.attrs.org/en/latest/why.html)）は「信頼できるデータベースから読むたびに再検証が要るのか」「Web API の形がドメインの設計を左右してよいのか」と問い、Pydantic は Command に使い、ドメインは attrs / dataclass で書くべきだとする（ORM のモデルについても、使いたい API を持つ自前のモデルを先に書けと勧める: [Know Your Models](https://hynek.me/articles/know-your-models/)）。cosmicpython（[Appendix: Validation](https://www.cosmicpython.com/book/appendix_validation.html)）もドメインは素の Python で書き、構文の検証は境界で行う。
  - 賛成の根拠: Alexis King（[Parse, don't validate](https://lexi-lambda.github.io/blog/2019/11/05/parse-don-t-validate/)）と Scott Wlaschin（[Making illegal states unrepresentable](https://fsharpforfunandprofit.com/posts/designing-with-types-making-illegal-states-unrepresentable/)）は、不正な状態を作れない型を求める。
  - 生成器の選択: Pydantic のモデルをドメインに使い続ける。生成器はモデルから決定的にコードを作るので、手書きの境界変換に頼らず、構築・検証・コピーのどの経路でも不正な状態を作れないことを保証したい。
  - 懸念への対処: 再検証のコストは、frozen と `revalidate_instances="never"`（入れ子のインスタンスを再検証しない）で抑える。API の形が設計に及ぼす影響は、生成物を DTO として扱わないことで避ける（ドメインのフィールドはモデルが決め、Web 層は別に変換する）。今回の `model_copy` の修正は、この選択の前提（どの経路でも検証される）を守るためのもの。
- **状態を型で分けるか**: Wlaschin は状態ごとに別の型（タグ付き共用体）を勧める。生成器は、モデルの DSL の書き方に合わせて状態を Enum・Invariant・State guard で表す。Invariant はすべての構築で評価されるので、不正な状態を作れない点は同じ。足りないのは型による網羅性の検査だけ。
- **イベント**: Fowler（[Domain Event](https://martinfowler.com/eaaDev/DomainEvent.html)）と cosmicpython は不変のイベントを勧める（生成物は frozen）。cosmicpython はイベントを Aggregate の `events` リストに溜めるが、生成器では操作が `Transition`（新しい状態とイベント）を返す純粋な形にした。Seemann の「ポートは I/O、中心は純粋な関数」と同じ考え方。

## 16. 生成コードのベストプラクティス（TypeScript / Zod, 2026-10-03）

生成した TypeScript（サンプルと `packages/generator/test/fixtures/*.ddd.yaml`）を、公式ドキュメントと著名なエンジニアの推奨に照らしてファイルごとに見直した。判定は「採用」（今回変えた）・「済」（もともと従っていた）・「不採用」（理由つきで従わない）。生成 API の破壊的変更と移行は docs/05 §8 の「移行メモ（2026-10-03）」。

### 確認した方針と判定

| 方針 | 出典 | 生成コード（前 → 後） | 判定 |
|---|---|---|---|
| 生成物は Prettier 済みにする（整形は lint でなく formatter に任せる） | [Prettier Options](https://prettier.io/docs/options), [Rationale](https://prettier.io/docs/rationale), [typescript-eslint: What about formatting?](https://typescript-eslint.io/users/what-about-formatting) | 独自の折り返し（演算子が行頭、`f(\n  args: {…}\n)` など）で、どのモデルでも `prettier --check` が数十ファイル失敗 → Prettier の印字アルゴリズムを移植した `format.ts` で100文字を超える行を印字し直す。`.prettierrc.json`（`printWidth: 100`）を scaffold する | 採用 |
| typescript-eslint の strict-type-checked で警告ゼロ | [typescript-eslint Shared Configs](https://typescript-eslint.io/users/configs) と各ルール（[unbound-method](https://typescript-eslint.io/rules/unbound-method) [restrict-plus-operands](https://typescript-eslint.io/rules/restrict-plus-operands) [restrict-template-expressions](https://typescript-eslint.io/rules/restrict-template-expressions) [no-confusing-void-expression](https://typescript-eslint.io/rules/no-confusing-void-expression) [no-empty-object-type](https://typescript-eslint.io/rules/no-empty-object-type) [no-extraneous-class](https://typescript-eslint.io/rules/no-extraneous-class) [await-thenable](https://typescript-eslint.io/rules/await-thenable) [require-await](https://typescript-eslint.io/rules/require-await) [no-unnecessary-type-conversion](https://typescript-eslint.io/rules/no-unnecessary-type-conversion)） | 1モデルあたり10〜19件 → 0件。`events.filter(X.is)`（unbound）→ `is` をアロー関数のプロパティに、`"…" + n` → テンプレートと `String(n)`、`!!(…)` → `not` の否定はそのまま条件に、空の `interface Extensions {}` と空の `StubExtensions` → 出さない、テストの同期ダブルへの `await` → 外す、`await` のない `async` → 同期の `#run` | 採用（`argsIgnorePattern: "^_"` だけ足す。下記） |
| `z.strictObject` で未知のキーを拒む | [Zod 4 changelog](https://zod.dev/v4/changelog) | Value Object・コマンド・イベント・Aggregate の props はすべて `z.strictObject` | 済 |
| `.readonly()` で解析結果を凍結する | [Zod API: readonly](https://zod.dev/api#readonly) | Value Object・コマンドは `.readonly()`、イベントは `Object.freeze` → イベントも `.readonly()` のスキーマに | 採用（イベント） |
| `z.output` / `z.input` を使い分ける（transform があると `z.infer` は出力型だけ） | [Zod API: transforms](https://zod.dev/api#transforms) | 型は `z.output`、入力は `z.input` | 済 |
| ブランドは Zod の `.brand<…>()`、手書きの型より Zod に任せる | [Zod API: branded types](https://zod.dev/api#branded-types), [Pocock: Four Essential TypeScript Patterns](https://www.totaltypescript.com/four-essential-typescript-patterns), Vanderkam『Effective TypeScript』第2版 Item 64 | UUID・LocalDate は `.brand<"UUID">()`。`Id<A>` は `UUID & z.$brand<A>`（Zod のブランドと同じ交差型）。`idSchema(owner)` は `.brand<A>()` を使いたいが、ジェネリックな `A` では TypeScript が型を解決できないためキャストを1回残す（説明文に owner を入れた） | 済（一部不採用: キャスト） |
| transform で失敗を伝えるときは `ctx.issues.push` と `z.NEVER`、transform 自体は throw しない | [Zod API: transforms](https://zod.dev/api#transforms)（"Transform functions should never throw"）, `.superRefine` は非推奨で `.check` | Decimal の検査は `ctx.addIssue` → `ctx.issues.push({ code: "custom", message, input })` | 採用 |
| ↑ ただし Value Object の Invariant は transform の中で宣言したドメインエラーを throw する | 同上 | `MoneyFields.transform(checkMoney)` が `InvalidOrder` を投げる | 不採用（入れ子の Value Object の Invariant も宣言したエラークラスで届く必要がある。issue にすると `ConstraintViolation` に変わり `details.rule` が失われる。代わりに `z.encode` / codec は使えない） |
| エラーメッセージの指定は `error` パラメータ、v3 の `.format()` / `.flatten()` は使わない | [Zod 4 changelog](https://zod.dev/v4/changelog), [Error formatting](https://zod.dev/error-formatting) | `z.custom(fn, "Expected a decimal")`（文字列の短縮形）。`.format/.flatten` は不使用 | 済 |
| 失敗の整形は `z.prettifyError` / `z.treeifyError` | [Error formatting](https://zod.dev/error-formatting) | `ConstraintViolation` は1行のメッセージと `details.issues`（path・message）→ issue の `code` を追加し、ZodError を `cause` に入れる | 一部採用（複数行で記号付きの `prettifyError` はログ・API の1行メッセージに向かないので使わない。構造化した情報は `details.issues` と `cause`） |
| UUID は `z.uuid()`（RFC 9562 の version / variant まで検査） | [Zod 4 changelog](https://zod.dev/v4/changelog) | `z.guid()` | 不採用（§14 のとおり、モデルの検証と Python が受け付ける `00000000-0000-0000-0000-000000000001` を拒むため） |
| 日時は `z.iso.datetime`、型変換は `z.coerce` より明示的なスキーマ | [Zod API: ISO datetimes](https://zod.dev/api#iso-datetimes) | `z.iso.datetime({ offset: true })` と `z.date()` の union。`z.coerce` は不使用（`"1"` を Integer にしない方針, §14）。出力は `Date` から正規化した ISO 文字列 `Instant` に（§17） | 済（出力は §17 で変更） |
| Date の往復は codec（`z.codec`, Zod 4.1） | [Codecs](https://zod.dev/codecs) | 入力は `Date` と ISO 文字列の両方を受ける → §17 で出力自体を JSON の形（正規化した ISO 文字列 `Instant`）にしたので、往復に変換が要らない | 不採用（§17 で不要に。codec は入力を1つの型に決め、transform を含むスキーマでは `z.encode` も動かない） |
| イベントは判別共用体で、外から来たイベントも厳密に解析する | [Zod API: discriminated unions](https://zod.dev/api#discriminated-unions), [Wlaschin: Making illegal states unrepresentable](https://fsharpforfunandprofit.com/posts/designing-with-types-making-illegal-states-unrepresentable/), [King: Parse, don't validate](https://lexi-lambda.github.io/blog/2019/11/05/parse-don-t-validate/) | `type` で区別する union 型だけで、`X.create(payload)` しかない → `type: z.literal(…)` を含むイベント全体の strict スキーマ、`X.parse(unknown)`、コンテキストごとの `<Ctx>EventSchema = z.discriminatedUnion("type", […])` と `parse<Ctx>Event`。生成テストが発生したイベントの JSON 往復（`viaJson`）を確かめる | 採用 |
| 列挙は TypeScript の `enum` でなく `as const` オブジェクト + `z.enum(obj)` | [Pocock: Why I don't like enums](https://www.totaltypescript.com/why-i-dont-like-typescript-enums), Vanderkam Item 72, [Zod 4 changelog](https://zod.dev/v4/changelog)（`z.nativeEnum` は非推奨） | `as const` + `z.enum(InvitationStatus)` | 済 |
| 型を広げずに検査するには `satisfies` | [TS 4.9](https://devblogs.microsoft.com/typescript/announcing-typescript-4-9/), [Pocock: satisfies](https://www.totaltypescript.com/clarifying-the-satisfies-operator) | `RULES: ReadonlyArray<Rule>` → `[…] as const satisfies ReadonlyArray<Rule>`。イベントの companion は `as const satisfies EventType<X, XInput>`（runtime の `EventType` は使われていなかった） | 採用 |
| strict な tsconfig（`noUncheckedIndexedAccess` `exactOptionalPropertyTypes` `verbatimModuleSyntax` `isolatedModules` `noImplicitOverride` など）、Node の型除去に合わせた `erasableSyntaxOnly` | [Pocock: TSConfig Cheat Sheet](https://www.totaltypescript.com/tsconfig-cheat-sheet), [Pocock: erasableSyntaxOnly](https://www.totaltypescript.com/erasable-syntax-only), [TS 5.8](https://devblogs.microsoft.com/typescript/announcing-typescript-5-8/), [TS 5.0](https://devblogs.microsoft.com/typescript/announcing-typescript-5-0/), [TSConfig reference](https://www.typescriptlang.org/tsconfig/) | 前者は済。`noUnusedParameters` `noImplicitReturns` `erasableSyntaxOnly` を scaffold に追加（生成コードに enum・namespace・パラメータプロパティはない） | 採用（追加分） |
| ESM / NodeNext では相対 import に `.js`、型だけの import は `import type` | [TS 5.0](https://devblogs.microsoft.com/typescript/announcing-typescript-5-0/)（verbatimModuleSyntax） | `.js` 付きの相対パス、`import type` / `type` 修飾 | 済 |
| `isolatedDeclarations` | [TS 5.5](https://devblogs.microsoft.com/typescript/announcing-typescript-5-5/) | 未設定 | 不採用（.d.ts を並列生成する用途向け。生成物はライブラリとして配布しない） |
| 実行時にも隠れる `#private`、`override` | [Pocock: classes](https://www.totaltypescript.com/books/total-typescript-essentials/classes) | Use case の依存・Aggregate の内部メソッドは `#`、コンストラクタだけ `private`（`#` のコンストラクタはない）、`override` 付き | 済 |
| エラーに ES2022 の `cause` | [MDN: Error cause](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Error/cause) | `DomainError(details, message)` → `(details, message, options?: ErrorOptions)`。生成するエラーと `ConstraintViolation` / `AggregateNotFound` も同じ。`ConstraintViolation` は ZodError を `cause` に持つ | 採用 |
| `Error.captureStackTrace` | [MDN](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Error/captureStackTrace) | 不使用（`class … extends Error` でスタックは正しく取れる） | 不採用（非標準で、利点がない） |
| catch した値は `unknown` | [TSConfig: useUnknownInCatchVariables](https://www.typescriptlang.org/tsconfig/#useUnknownInCatchVariables)（strict に含まれる） | `catch (error) { rollback; throw error; }` は unknown のまま投げ直す | 済 |
| 不変性: Value Object は不変、Aggregate はルートを通してだけ変える | [Fowler: ValueObject](https://martinfowler.com/bliki/ValueObject.html), [Fowler: DDD_Aggregate](https://martinfowler.com/bliki/DDD_Aggregate.html), [Vernon: Effective Aggregate Design](https://www.dddcommunity.org/library/vernon_2011/), [MDN: Object.freeze](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Object/freeze) | Aggregate は `readonly` + `Object.freeze`、配列は `.readonly()`、状態の変更は必ず `X.from` を通る（スキーマ・正規化・Invariant を再評価）。`Object.freeze` は浅い | 済 |
| Date は可変（MDN は Date を legacy とし Temporal を勧める） | [MDN: Date](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Date), [TC39 Temporal](https://github.com/tc39/proposal-temporal) | 呼び出し側の `Date` をそのまま保持していた（後から `setTime` すると検証済みの状態が変わる）→ 入力の `Date` を複製する → §17 で DateTime を不変の `Instant`（正規化した ISO 文字列）にし、`Date` は入力で受けて文字列にするだけになった。複製も、Aggregate が返す値の可変性という制限もなくなった | 採用（§17。Temporal は Stage 4 だが Safari が未対応で、文字列なら依存なしでどこでも動くため見送り） |
| お金は decimal.js、独立したコンストラクタで精度と丸めを固定、JSON は文字列 | [decimal.js API](https://mikemcl.github.io/decimal.js/) | `Decimal.clone({ precision: 28, rounding: ROUND_HALF_EVEN })`、`toJSON()` は文字列で往復できる | 済 |
| ポートは非同期を前提に Promise を返す | — | `Awaitable<T>`（同期・非同期どちらの実装も可） | 不採用（テストのインメモリ実装を同期のまま使えるようにするため。`await` は両方に正しく働き、`await-thenable` も union を受け付ける） |
| テストは `expect(fn).toThrow(Class)`（`toThrowError` は非推奨の別名）、`test.each` | [Vitest expect](https://vitest.dev/api/expect.html), [Vitest test.each](https://vitest.dev/api/#test-each), [Bun test](https://bun.com/docs/test/writing-tests) | `expectThrows(fn, Class)` が型付きのエラーを返し `details.rule` まで確かめる。`toThrowError` は不使用 | 済（helper は vitest と bun:test の両方で同じに動き、`toThrow` では取れないエラーの中身を型付きで検査できる） |
| zod/mini | [zod/mini](https://zod.dev/packages/mini)（"you should probably use regular Zod"） | 通常の zod | 不採用（サーバー側のドメインコードでバンドルサイズは問題にならない） |
| 文字列は二重引用符、ただしエスケープが少ない方の引用符 | [Prettier Rationale](https://prettier.io/docs/rationale) | `"currency != \"JPY\""` → `'currency != "JPY"'` | 採用 |

### 専門家の見解が分かれる点と、生成器の選択

- **Result 型か例外か**: Wlaschin（[Railway Oriented Programming](https://fsharpforfunandprofit.com/rop/)、ただし [Against ROP](https://fsharpforfunandprofit.com/posts/against-railway-oriented-programming/) で「業務上想定された失敗には Result、fail fast や相互運用には例外」）、Stemmler（[Functional error handling](https://khalilstemmler.com/articles/enterprise-typescript-nodejs/functional-error-handling/)）、[Effect の Expected errors / defects](https://effect.website/docs/error-management/two-error-types/)、[neverthrow](https://github.com/supermacro/neverthrow) は想定内の業務エラーを Result で返すことを勧める。一方 Stemmler 自身の [Value Object の記事](https://khalilstemmler.com/articles/typescript-value-object/) は例外を投げる。生成器は例外のままにした。モデルが宣言するエラーは `code` と型付きの `details` を持つクラスで、これが型付きの失敗の経路になる。投げずに確かめたいときは `StateGuard.checks()` を使える。UnitOfWork の rollback は例外を合図にしており、Python の出力とも揃う。Result が欲しい利用者は `execute` を包むアダプタを書ける。
- **Aggregate をクラスにするか、ただのデータと関数にするか**: Zod と Pocock の流儀はただのデータ寄り、Stemmler はクラス。生成器は §14 のとおり、識別子で比べる Entity / Aggregate だけクラス（`instanceof` で Entity を見分ける `equals`、操作とガードをメソッドに持つ）、構造で比べる Value Object・コマンド・イベントは凍結したただのオブジェクトにしている。今回の見直しでも変えない。
- **ブランド**: Pocock と Vanderkam（Item 64）はブランドで「検証済み」を型に残すことを勧め、Zod のブランドは型だけの印（実行時には何もしない）。生成器はスキーマを通った値だけがブランドを持つようにしている（`uuid()` / `id()` / スキーマ）。Use case が UUID を別の Aggregate の識別子として渡す箇所だけ `as Id<"X">` を書く。

### 整形と lint の保証の範囲

- `format.ts` は Prettier 3 の印字器（`printDocToString` / `fits` / `propagateBreaks`）と、生成コードが使う構文の印字規則（引数の最後の展開、メンバーチェーン、二項演算の連鎖、アロー関数、代入のレイアウト、シグネチャ、型エイリアス、括弧の要否）を移植したもの。生成器は同期・依存なしの純関数のままにしたいので Prettier 自体は呼ばない（Prettier の API は非同期）。100文字に収まる行は emitter が最初から Prettier の形で書き、収まらない行だけを印字し直す。東アジアの文字は Prettier と同じく2桁に数える。
- 2026-12 に本物の Prettier（`prettier/standalone`）へ置き換えるかを測った。例の72ファイルで Prettier 3 は1ファイルも変えない（出力はすでにバイト単位で一致）。置き換えると `generate()` が非同期になり、CLI・サーバーと生成器の6つのテストファイルの呼び出しがすべて変わり、生成器が Prettier（約 8 MB）に依存する。利用者に見える差がないので `format.ts` を残し、run suite の `prettier --check`（15モデル）を一致の保証にする。テンプレートの行（`templates/*.txt`）は `format.ts` を通らない。
- 保証は「実行テストの7モデル（サンプル・kitchen-sink・context-map・ordering・long-rules・ボードから反映したモデル・提案シナリオ付きサンプル）で本物の `prettier --check` が通る」ことで、任意のモデルで一致することまでは証明していない（ずれたら生成テストのように run suite のモデルを足して直す）。README の表は Prettier が列を揃えるが、生成物の Markdown は対象外にした。
- lint は typescript-eslint の strict-type-checked に、未使用の引数を `_` で示す一般的な設定（`argsIgnorePattern: "^_"`、TypeScript の `noUnusedParameters` と同じ約束）だけを足して実行する。`_command`（どの手順もコマンドを読まない Use case）と `_event`（イベントから何も取らないポリシー）のため。typescript-eslint は TypeScript 7 の API（7.1 まで未提供, [TS 7.0](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/)）を使えないので、run suite は TypeScript ~6.0 を別のキャッシュに入れて lint する。
- 生成テストの JSON 往復は Entity を含まないイベントと、Entity のフィールドを持たない Aggregate だけ（Entity のフィールドはインスタンスだけを受け付けるスキーマなので JSON から戻せない）。Aggregate は §17 で `X.from(JSON.parse(JSON.stringify(x)))` で戻せるようになったので、シナリオで保存された Aggregate を確かめる。Entity を含む Aggregate の永続化の形は Repository のアダプタの責務のまま。

## 17. DateTime を Instant（正規化した ISO 文字列）にする（2026-10-03）

TypeScript target の DSL `DateTime` を、JavaScript の `Date` から、UTC に正規化したミリ秒付きの ISO 8601 文字列のブランド型 `Instant`（`"2026-01-08T10:00:00.000Z"`）に変えた。Python の出力は変えていない。移行は docs/05 §8 の「移行メモ（DateTime を Instant に）」。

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

## 18. TanStack Query クライアントの生成（TkDodo のベストプラクティス, 2026-10-04）

TypeScript target に、オプトインの HTTP API を足した（`generation.typescript.api: { base_path, client: tanstack-query }`。DSL は docs/10 §1.2、契約とエラーの対応・無効化の規則は docs/05 §8）。生成器はこれまで HTTP 層を出していなかったので、クライアントだけでは動かない。そこで、使える最小の一続きを生成する: フレームワーク非依存の契約（Zod）、Web 標準のサーバーハンドラ、型付きのクライアント、TanStack Query v5（`@tanstack/react-query`）のクエリファクトリと mutation options、そしてそれらを DOM なしで通しで確かめるテスト。設定がなければ出力はバイト単位で以前と同じで、Python target は変えていない。

クライアントの形は TanStack Query のメンテナー Dominik Dorfmeister（TkDodo）のブログと公式ドキュメント（v5.104.1 の型定義でも確認した）に合わせた。

**2026-10-06 の見直し**: 最初の版は Aggregate ごとにキーのファクトリ（`<aggregate>Keys`）と queryOptions のファクトリ（`<aggregate>Queries.detail(api, id)`）を分け、キーは位置で並べた配列、`hooks.ts` に薄いカスタムフックを置いていた。TkDodo の最近の記事（下の表の 2024〜2026 年のもの）はそれぞれに反するので、キーと queryOptions を1つのオブジェクトにまとめ（`create<Context>Queries(api).<aggregate>`）、キーをオブジェクト1つの配列にし、フックと React の Context をやめ、コンテキストごとのファイルをコンテキストの隣に移した（移行メモは docs/05 §8）。

### 採用した規則

| 規則 | 出典 | 生成コードでの適用 |
|---|---|---|
| キーとクエリ関数を分けたのは誤りだった。キーと `queryOptions` を1つのファクトリオブジェクトにまとめる（`all()` / `lists()` / `details()` はキーだけ、`list(f)` / `detail(id)` は `queryOptions`） | [The Query Options API](https://tkdodo.eu/blog/the-query-options-api)（2024-01、"Separating QueryKey from QueryFunction was a mistake"） | Aggregate ごとに `{ all, lists, details, detail, detailOrSkip }` の1つのオブジェクト。`create<Context>Queries(api)` が `{ <aggregate>: … }` を、`createApiQueries(api)` が全コンテキストを返す。使い方は `useQuery(queries.cleaningStaff.cleaningStaffInvitation.detail(id))`。以前の `<aggregate>Keys` と `<aggregate>Queries` の2つは廃止 |
| クエリキーは汎用 → 具体の階層にし、どの段でも無効化できるようにする | [Effective React Query Keys](https://tkdodo.eu/blog/effective-react-query-keys) | `all()` ⊃ `lists()` / `details()` ⊃ `detail(id).queryKey`。`scope` がコンテキスト、`entity` が Aggregate なので、別のコンテキストの同名の Aggregate と衝突しない |
| キーはオブジェクトを「ちょうど1つ」持つ配列にする。queryFn はキーから名前で値を取り出す。オブジェクトには順序がないので、フィルタはどの組み合わせでも部分一致する | [Leveraging the Query Function Context](https://tkdodo.eu/blog/leveraging-the-query-function-context)（"all keys are arrays with exactly one object"） | `[{ scope: "cleaning-staff", entity: "cleaning-staff-invitation", kind: "detail", id }]`。`queryFn: ({ queryKey: [{ id }], signal }) => …`。`[{ scope }]` でコンテキスト全体、`all()` で Aggregate 全体、`detail(id).queryKey` でその ID だけ。`mutationKey` も `[{ scope, useCase }]`。生成テストが部分一致（ほかの ID・ほかの scope に当たらないこと）を確かめる |
| カスタムフックは正しい抽象ではない（コンポーネントの中でしか使えない、ロジックではなく設定を共有するだけ、`useQuery` と `useSuspenseQuery` の選択を固定する）。`queryOptions` を抽象にし、設定できないままにして、追加の options は呼び出し側で合成する | [Creating Query Abstractions](https://tkdodo.eu/blog/creating-query-abstractions)（2026-02、"The best abstractions are not configurable"） | `hooks.ts`（`use<Aggregate>` / `use<UseCase>`）と `react.ts`（`ApiClientContext` / `useApiClient`）を廃止。ファクトリは options の引数を取らない。調整は `useQuery({ ...queries.x.y.detail(id), select, throwOnError })`、Suspense は `useSuspenseQuery(queries.x.y.detail(id))`、ミューテーションは `useMutation(mutations.x.y)` |
| 一緒に変わるコードは一緒に置く。技術の層ではなく機能・ドメインで縦に分ける | [The Vertical Codebase](https://tkdodo.eu/blog/the-vertical-codebase)（2026-04、"Code that changes together should live together"） | コンテキストの契約とファクトリを `generated/<context>/api/{contract,queries}.ts` に置く（ドメインの `domain/`・`application/` の隣）。コンテキストをまたぐもの（runtime・全体の contract・server・client・register・全体の queries）だけを `generated/api/` に残す。コンテキストの `index.ts` は `api/` を再 export しない（バックエンドが TanStack Query を読み込まない） |
| ルートの loader は同じ `queryOptions` でキャッシュを満たすだけにし（fire-and-forget）、データはコンポーネントで `useSuspenseQuery` / `useQuery` から読む。observer をコンポーネントに置かないとクエリが inactive になる | [TanStack Router and Query](https://tkdodo.eu/blog/tan-stack-router-and-query)（2026-05、"Always use a Query"） | ファクトリは React の外でも使える普通の関数なので、loader・SSR・テストで同じものを使う。文書（README・docs/05 §8）は loader の `queryClient.query({ ...queries.x.y.detail(id), staleTime: "static" })` とコンポーネントの `useSuspenseQuery(queries.x.y.detail(id))` を示す |
| loader とコンポーネントの options は 100% 一致していなければならない（ずれるとウォーターフォールになる）。options を1か所で作る | [Reliable Query Prefetching with TanStack Router](https://tkdodo.eu/blog/reliable-query-prefetching-with-tanstack-router)（2026-08） | options の作り方はファクトリの1か所だけで、loader とコンポーネントは同じ `queries.x.y.detail(id)` を呼ぶ。リクエストごとのクライアントなら、記事のとおりルーターの context に `createApiQueries(api)` を入れる |
| queryFn が使う変数はすべてキーに入れる | [Practical React Query](https://tkdodo.eu/blog/practical-react-query) | queryFn は ID をキーから取るので、キーにない値は使いようがない。UUID の id はスキーマと同じく小文字にする（大文字の id とミューテーションの入力が同じキャッシュを指す）。String の識別子は大文字小文字を区別するのでそのまま、Integer は数値のまま |
| QueryFunctionContext の `signal` を fetch に渡す | [Leveraging the Query Function Context](https://tkdodo.eu/blog/leveraging-the-query-function-context) | `queryFn: ({ queryKey: [{ id }], signal }) => api.<ctx>.aggregates.<agg>(id, { signal })`。クライアントは中断をそのまま投げ直す（TanStack Query がキャンセルとして扱う） |
| ジェネリクスを手で渡さず、fetcher の戻り値の型から推論させる | [React Query and TypeScript](https://tkdodo.eu/blog/react-query-and-type-script) | 生成コードに `useQuery<T>` はない。クライアントの戻り値は契約の出力スキーマの `z.output` |
| 実行時に Zod で検証し、契約違反をクエリのエラーにする | [Type-safe React Query](https://tkdodo.eu/blog/type-safe-react-query) | クライアントはレスポンスを出力スキーマ（GET は Aggregate の JSON 形 `XJson`）で `safeParse` し、合わなければ `ApiError("invalid_response")` で reject する。入力も送る前にコマンドのスキーマで検証する |
| fetch は 4xx / 5xx で reject しないので、自分で投げる | [React Query Error Handling](https://tkdodo.eu/blog/react-query-error-handling) | エラーのレスポンスは `code` から生成した Domain Error のクラス（`InvitationNotFound` など）、それ以外は `ApiError(status, code)` にして reject する |
| 既定のエラー型を `Register` で登録する | [TanStack Query: TypeScript（Registering a global Error）](https://tanstack.com/query/latest/docs/framework/react/typescript) | `api/register.ts` が `declare module "@tanstack/react-query" { interface Register { defaultError: DomainError \| ApiError } }`。import を持つモジュールなので、パッケージの型を置き換えずに拡張する |
| `skipToken` で型安全に無効化する（`enabled` と `!` を使わない）。ただし useSuspenseQuery と `refetch()` では使えない | [TanStack Query: Disabling Queries](https://tanstack.com/query/latest/docs/framework/react/guides/disabling-queries) | `detail(id: string)`（useSuspenseQuery・loader・`queryClient.query` 用、skipToken なし）と `detailOrSkip(id: string \| undefined)`（`id === undefined ? skipToken : …`、useQuery 用）を分ける。1つの `detail(id \| undefined)` にすると、`queryFn` の型に `SkipToken` が入り、useSuspenseQuery（`UseSuspenseQueryOptions` は `SkipToken` を除く）と `queryClient.query` に渡せない（5.104.1 の型で確認）。無効の間のキーは `id: undefined` で、ハッシュでは `details()` と同じ（`details()` 自体はクエリにしない） |
| ミューテーションの変数は1つのオブジェクト | [Mastering Mutations in React Query](https://tkdodo.eu/blog/mastering-mutations-in-react-query) | `mutationFn: (input: <Command>Input) => …`（フォームの値のままの入力型） |
| `onSuccess` から無効化の Promise を返し、再取得が終わるまでミューテーションを pending にする | [Mastering Mutations in React Query](https://tkdodo.eu/blog/mastering-mutations-in-react-query)、[Invalidations from Mutations](https://tanstack.com/query/latest/docs/framework/react/guides/invalidations-from-mutations) | `onSuccess: (_data, input, _result, context) => context.client.invalidateQueries({ queryKey: queries.<aggregate>.detail(input.<id>).queryKey })`（複数なら `Promise.all`）。キーは同じファクトリオブジェクトから取る。`context.client`（v5.89 以降）なので `useQueryClient` を引数に取らない |
| 無効化は `useMutation`（options）のコールバックに、UI の反応は `mutate` のコールバックに書く（`mutate` 側はアンマウント後に呼ばれない） | [Mastering Mutations in React Query](https://tkdodo.eu/blog/mastering-mutations-in-react-query) | 無効化は `mutationOptions` の `onSuccess` に生成し、文書で `mutate(input, { onSuccess })` を案内する |
| 何が変わったかに合わせて無効化する（取りこぼすより広めに） | [Automatic Query Invalidation after Mutations](https://tkdodo.eu/blog/automatic-query-invalidation-after-mutations) | モデルの手順から決める: load して save した Aggregate は `detail(input.<id>).queryKey` と `lists()`（`by` が計算値か省略可能な入力なら `details()`）、create して save した Aggregate は `lists()`。保存しない Use case は無効化しない |
| `mutationKey` をファクトリで付ける | [TanStack Query: mutationOptions](https://tanstack.com/query/latest/docs/framework/react/reference/mutationOptions) | `mutationKey: [{ scope: "<context>", useCase: "<use-case>" }]`（`useMutationState` / `useIsMutating` で名前で絞れる） |
| v5 で消えたクエリのコールバック（`onSuccess` / `onError` / `onSettled`）を使わない | [Breaking React Query's API on purpose](https://tkdodo.eu/blog/breaking-react-querys-api-on-purpose) | queryOptions にはキーと queryFn だけ（生成器のテストで確かめる） |
| サーバーの状態をローカルの状態に複製しない。`setQueryData` を状態管理に使わない | [Practical React Query](https://tkdodo.eu/blog/practical-react-query) | ミューテーションの結果を `setQueryData` で書き込まない（Use case の戻り値は ID や真偽値で、検証済みの新しい状態ではない） |
| 結果を rest 分割代入しない（追跡するプロパティが増えて再描画が増える） | [React Query Render Optimizations](https://tkdodo.eu/blog/react-query-render-optimizations) | 生成コードはフックの結果に触れない（フックを生成しない）。README の例は `const { data, error } = useQuery(…)` と使うものだけを取り出す |
| 状態の確認はデータを先に（`data` があれば表示し、背景の再取得の失敗で消さない） | [Status Checks in React Query](https://tkdodo.eu/blog/status-checks-in-react-query) | README の例が `if (data) … if (error) …` の順。`isLoading` での分岐を勧めない |
| loader・SSR・テストでも同じ options を使う | [Seeding the Query Cache](https://tkdodo.eu/blog/seeding-the-query-cache)、[TanStack Query: QueryClient](https://tanstack.com/query/latest/docs/reference/QueryClient) | 生成テストは `queryClient.query(queries.<context>.<aggregate>.detail(id))`。`fetchQuery` / `ensureQueryData` は 5.104 で非推奨（typescript-eslint の `no-deprecated` に当たる）なので使わない。TkDodo のルーターの記事の `ensureQueryData(options)` は、非推奨の注記どおり `queryClient.query({ ...options, staleTime: "static" })` と書く |
| テストでは再試行を切る。コンポーネントなしで動かせる | [Testing React Query](https://tkdodo.eu/blog/testing-react-query) | 生成テストは `new QueryClient({ defaultOptions: { queries: { retry: false } } })` と `new MutationObserver(queryClient, mutations.<context>.<useCase>).mutate(input)` を使い、DOM を使わない |

### 意図して採用しなかった規則

| 規則 | 出典 | 理由 |
|---|---|---|
| 楽観的更新 | [Mastering Mutations in React Query](https://tkdodo.eu/blog/mastering-mutations-in-react-query)（多用しすぎと注意している） | 新しい状態はサーバーの Invariant とガードを通って初めて決まる。クライアントで推測すると、ドメインが拒否する状態を一瞬見せる。キーがファクトリにあるので、必要な画面だけ手で足せる |
| `MutationCache` のグローバルな `onSuccess` で無効化する（`meta.invalidates` など） | [Automatic Query Invalidation after Mutations](https://tkdodo.eu/blog/automatic-query-invalidation-after-mutations) | 無効化するキーが変数に依存する（`detail(input.invitationId)`）ので、静的な `meta` では表せない。`QueryClient` はアプリのものなので、生成器がグローバルな方針を押し付けない。ミューテーションごとの `onSuccess` なら、モデルから求めた正確なキーを返して待てる。アプリが全体の無効化を足すのは自由（`mutationKey` で絞れる） |
| 生成した options に `select`・`staleTime`・`gcTime`・`retry`・`throwOnError` を入れる | [Practical React Query](https://tkdodo.eu/blog/practical-react-query)、[Creating Query Abstractions](https://tkdodo.eu/blog/creating-query-abstractions) | アプリの方針（`QueryClient` の `defaultOptions` か呼び出し側の spread）。`select` を焼き込むと DataTag と `getQueryData` の型が合わなくなる |
| 一覧から詳細の `initialData` / `placeholderData` を作る | [Seeding the Query Cache](https://tkdodo.eu/blog/seeding-the-query-cache)、[Placeholder and Initial Data in React Query](https://tkdodo.eu/blog/placeholder-and-initial-data-in-react-query) | 一覧のクエリを生成しない（DSL にクエリがない）。作っても一覧の項目が詳細の JSON 形と同じとは限らない |
| ルーターのコード（`createFileRoute` の loader、Route Context への options の配置）を生成する | [TanStack Router and Query](https://tkdodo.eu/blog/tan-stack-router-and-query)、[Reliable Query Prefetching with TanStack Router](https://tkdodo.eu/blog/reliable-query-prefetching-with-tanstack-router) | ルートの構成と URL はアプリのもので、モデルからは決まらない（ルーターも TanStack Router とは限らない）。生成するのはルーターがそのまま使える options まで。文書に loader の書き方を示す |
| `api` をモジュールの単一インスタンスにして、ファクトリを `export const todoQueries = { … }` のような定数にする | [The Query Options API](https://tkdodo.eu/blog/the-query-options-api) | SSR（リクエストごとの Cookie）とテスト（ハンドラにつなぐ `fetch`）で別のクライアントが要る。そのため `create…(api)` で作り、アプリが `export const queries = createApiQueries(api)` と1回書く（定数として使う形は記事と同じ） |
| React 以外（Vue・Solid など）のアダプタや SWR | — | `client` の値は `tanstack-query` だけ。生成コードは React の API を呼ばないが、`queryOptions` は `@tanstack/react-query` から import する（`@tanstack/query-core` は `queryOptions` を export せず、アプリが直接依存していないことが多い）。クライアント（`client.ts`）と契約は TanStack Query にも依存しないので、ほかのアダプタは後から足せる |

### 決定したこと

- **ファイルの分け方**（2026-10-06 に縦の配置へ変更）: 共有は `generated/api/{runtime,contract,server,client,register,queries}.ts`、コンテキストごとに `generated/<context>/api/{contract,queries}.ts`。コンテキストをまたぐものをコンテキストのディレクトリに入れると、どれか1つのコンテキストに属するように見えてしまうので、共有の6つは `generated/api/` に残した（`generated/` の直下に置くとドメインの runtime・testing・adapters と混ざる）。名前空間でコンテキストを分けるので、同名の Aggregate / Use case が別のコンテキストにあっても衝突しない。`generated/index.ts` とコンテキストの `index.ts` は `api/` を再 export しない（ドメインだけを使うバックエンドに TanStack Query を持ち込まない）。別の入口（`package.json` の `exports`）は生成しない（`package.json` は顧客所有）。モデルに依存しない部分（ハンドラ・トランスポート・エラーの復元）は `templates/api-runtime.ts.txt` に手書きして Prettier で整形済みにし、モデルから作る部分は短い宣言（エンドポイントの表、キー、options）だけにした。
- **API クライアントの渡し方**（2026-10-06 に変更）: ファクトリを作る関数が `api` を受け取る（`create<Context>Queries(api)`、全体は `createApiQueries(api)`）。以前は options ごとに `api` を第1引数に取り（`<aggregate>Queries.detail(api, id)`）、フックが `ApiClientContext` から取っていた。作る関数にしたので、呼び出しは `queries.x.y.detail(id)` と記事の形のまま、SSR とテストは自分のクライアントで作れる。React の Context が要らなくなり、生成コードから React の API がなくなった。`api` はキーに入れない（1つの QueryClient に1つの API クライアント、という前提を文書にした）。ミューテーションは `create<Context>Mutations(api)` の中で同じ `create<Context>Queries(api)` を作り、そのキーで無効化する（キーは `api` に依存しないので、別のインスタンスでも同じキーになる）。
- **名前**: `queries.<context>.<aggregate>.<member>` と `mutations.<context>.<useCase>`。コンテキストと Aggregate の名前を両方書くのは長いが、別のコンテキストに同名の Aggregate があっても曖昧にならず、契約（`api.<context>.aggregates.<aggregate>`）と同じ並びになる。キーのオブジェクトのフィールドは記事の `scope` / `entity` に、段を表す `kind`（`"list"` / `"detail"`）と `id` を足した。ミューテーションは `scope` / `useCase`。
- **Aggregate の JSON 形**: クライアントのキャッシュに入れるのはクラスのインスタンスではなく、検証済みのただのオブジェクト（`XJson`）。Entity のスキーマはインスタンスしか受け付けない（§17）ので、Entity も `<Entity>Json` のオブジェクトにする。構造共有（`replaceEqualDeep`）と dehydrate が素直に働く。Invariant はサーバーの責務なので評価しない。Decimal は decimal.js のインスタンスに戻るので、dehydrate すると文字列になる（ハイドレーション後に再検証はしない）。
- **エラーとステータス**: 400 制約違反、404 見つからない（load の `not_found` と GET）、409 状態のガード（`require`）、422 そのほかのルール、500 予期しない例外（内容を返さない）。409 と 422 を分けたのは、409 が「いまの状態では」（再読み込みすれば変わりうる）、422 が「この入力では」を表すため。4xx の本文は `{ code, message, details }`（`details` はルール名・識別子・宣言した詳細・制約違反の指摘）。runtime は `details` を内部の診断データとしているが、フォームの指摘や分岐に要るので 4xx では返し、500 では返さない。
- **公開範囲**: ハンドラは渡された Use case / リポジトリだけを公開する（省略は 404）。ポリシーが動かすシステム用の Use case を誤って公開しないため。認証・認可は生成しない（ホストのミドルウェアの責務）。→ 2026-10-06 に `security` で生成できるようにした（§20）。
- **依存の版**: `@tanstack/react-query` は `^5.102.0`（`mutationOptions` 5.82、`context.client` 5.89、`queryClient.query` 5.102）。新しいプロジェクトの scaffold だけに入れ、既存の `package.json` は顧客所有なので手で足す（docs/05 §8 の移行メモ）。非公開のアプリのパッケージなので `react` も dependencies に入れた（ライブラリとして配布するなら peerDependencies に移す）。
- **整形器（format.ts）**: アロー関数の引数の空白を保つようにした（`({ signal })`、`(id: string | undefined)` が `({signal})` / `string|undefined` に詰められていた）。既存の出力は変わらない（golden で確認）。長い `Pick<…>` と `connect({ … })` は Prettier の折り返しを生成側で書く。
- **実行テストの落とし穴**: bun の `test.each` は、行の値より宣言した引数が多いと最後の引数を `done` コールバックとみなし、呼ばれるまで待つ（300秒でタイムアウト）。実行テストの表は全行に3つ目の値（API を有効にするか）を書く。
- **生成テスト**（`tests/generated/<context>-api.test.ts`）: クライアントの `fetch` を生成したハンドラにつなぎ、アプリと同じく `createApiQueries(api)` / `createApiMutations(api)` を作って、インメモリのテストダブルで通しで動かす。オブジェクトのキーとその部分一致（`detail(id).queryKey` はその ID だけ、`details()` は一覧を除くすべての detail、`all()` はすべて、別の `scope` には当たらない）、検証済みのデータ、404 / 409 / 422 の Domain Error のクラスとステータス、ミューテーションがちょうど規則どおりのキーを無効化し、ほかを無効化しないこと（`getQueryState(key)?.isInvalidated`。observer がないクエリは inactive なので、再取得せずに印だけ付く）を確かめる。vitest と bun test のどちらでも型が通るように、スパイや runner 固有の API を使わない。生成器の実行テストは sample・context-map・ordering・identities のモデルで API を有効にし、tsc・テスト・Prettier・typescript-eslint（strict-type-checked）を通す。テストのプローブは型の付いていないキー（`[{ ...queries.x.y.details()[0], id }]`、同じハッシュ）で置く（`detail(id).queryKey` は DataTag で値の型が Aggregate の JSON 形に決まるので、`null` を置けない）。
- **既存のプロジェクトの移行**: 古い `generated/api/<context>/*.ts` と `generated/api/react.ts` は、ほかの生成ファイルと同じく stale として残り（生成テスト以外は自動では消さない）、`ddd generate --prune` で消える。残っている間も古いファイル同士の import は解決するので型検査は通る（例のプロジェクトで確かめた）。生成器のテストが、古い配置のマニフェストからの計画（stale・`module removed` の破壊的変更・`--prune` 後のマニフェスト）を確かめる。
- **整形器**: Prettier は三項演算子の枝を `align(2)` で字下げする。枝のアロー関数の本体が折り返すと、その分だけ深くなる（`: ({ signal }) =>` の次の行）。format.ts をそれに合わせた（既存の生成物は変わらない）。

### 制限

- **一覧のクエリ**（2026-10-06 に解消）: §19 で DSL に `queries:` を足し、`infiniteQueryOptions`（キーは `[{ …, kind: "list", query, params }]` で `lists()` の下）、`GET <base>/<context>/queries/<query>?…` の契約、リーダーのポートを生成するようになった。モデルにない一覧は、これまでどおり `[{ ...queries.<context>.<aggregate>.lists()[0], filters }]` と手で書けば無効化に乗る。
- **ポリシー経由の変更は無効化しない**: コミット後に別のコンテキストで起きる変更は結果整合で、ミューテーションの完了時にはまだ起きていないことがある。
- **Entity を入力に持つコマンド**: Entity のスキーマはインスタンスしか受け付けないので、JSON から組み立てられない（今のモデルには例がない）。
- **認証・レート制限・CORS** はホストの責務。本文は生成したハンドラが読むので、ハンドラが `application/json` だけを受け（415）、`maxBodyBytes`（既定 1 MiB）で大きさを制限する（413。2026-12 に追加。以前は `request.text()` で何でも読み、`text/plain` のフォームが Use case まで届き、数十 MB の本文でメモリを使い切った）。

## 19. 読み取り: 一覧・trigram 検索・トークン方式のページング（2026-10-06）

一覧・検索・ページングを DSL（コンテキストの `queries:`、docs/10 §10）から両 target に生成するようにした。読み取りは書き込み（Use case）と分けた Query（CQRS）で、1つの Aggregate を読み、型付きのパラメータで絞り込み、pg_trgm の trigram で検索し、OFFSET を使わないキーセット方式で1ページずつ返す。次のページは不透明な署名付きトークン（カーソル）で指す。生成物と SQL の契約は docs/05 §9。

動かすために永続化まで生成する: PostgreSQL の望ましいスキーマ（`sql/<context>.sql`）、生成したリポジトリのポートの PostgreSQL 実装（楽観ロック）、クエリのリーダー（キーセットと trigram の SQL）、同じ意味論のインメモリのリーダー（テスト用）。SQL は共通の生成器（`packages/generator/src/sql.ts`）が作り、TypeScript と Python は同じ文を埋め込む（Python はプレースホルダを `%(pN)s` にしただけ。生成器のテストが両方の文の一致を確かめる）。TypeScript の生成物は PGlite（WebAssembly の PostgreSQL 18 と pg_trgm）で実際に動かして確かめる。

### 採用した設計と出典

| 項目 | 決定 | 理由・出典 |
|---|---|---|
| ページング | キーセット（シーク）方式。前のページの最後の行の並び順のキーより後ろを `LIMIT n + 1` で読む（1行多く読んで次があるかを知る）。OFFSET は使わない | OFFSET は飛ばす行も計算するので深いページほど遅く、ページの間に行が増減すると重複・欠けが起きる（[PostgreSQL: LIMIT and OFFSET](https://www.postgresql.org/docs/current/queries-limit.html)、[Markus Winand: We need tool support for keyset pagination / No Offset](https://use-the-index-luke.com/no-offset)、[Use The Index, Luke: Fetching the next page](https://use-the-index-luke.com/sql/partial-results/fetch-next-page)） |
| 一意な並び | 宣言したキーのあとに識別子を必ず足す（向きは最後のキーと同じ）。並び順のフィールドは必須（NULL なし）に限る | キーが一意でないと同じ値の行の境界でページが重複・欠ける（Winand）。NULL は比較で真にならず、キーセットの条件から外れる |
| 複数列の条件 | 向きがそろえば行値の比較 `(a, b, id) < ($1, $2, $3)`、混ざれば `(a > $1) OR (a = $1 AND b < $2) OR …` に展開 | 行値の比較は辞書式で、btree の1回のシークで使える（[PostgreSQL: Row Constructor Comparison](https://www.postgresql.org/docs/current/functions-comparisons.html#ROW-WISE-COMPARISON)、Winand の「行値」）。向きが混ざると行値では表せない。PGlite で混在の展開も並び順のインデックスで Sort なしに読めることを確かめた |
| インデックス | 並び順（relevance を除くキー）に合わせた btree の複合インデックス `(列 COLLATE "C" DESC, …, id DESC)` を DDL に出す | ORDER BY とキーセットの条件を1つのインデックスで満たす（[PostgreSQL: Indexes and ORDER BY](https://www.postgresql.org/docs/current/indexes-ordering.html)） |
| 文字列の順 | `COLLATE "C"`（コードポイント順）で並べ、比べ、インデックスを作る | 照合順序に依存しない決定的な順で、インメモリのリーダー（JavaScript / Python でコードポイント比較）と完全に一致させられる。ロケールの順が要る画面は、クエリとインデックスの照合順序を一緒に変える（[PostgreSQL: Collation Support](https://www.postgresql.org/docs/current/collation.html)） |
| trigram の検索 | `lower(列) % lower(q)`（GIN `gin_trgm_ops` で絞る）かつ `similarity(lower(列), lower(q)) >= min_similarity`（決め手）。複数の列は最大の類似度。スコアは `CROSS JOIN LATERAL` で1回だけ計算する | インデックスが使えるのは `%` などの演算子だけで、`similarity()` の関数呼び出しは使えない（[PostgreSQL: pg_trgm — Index Support](https://www.postgresql.org/docs/current/pgtrgm.html#PGTRGM-INDEX)）。`%` は GUC の `pg_trgm.similarity_threshold`（既定 0.3）と比べるので、明示の閾値で結果を決め、`%` は閾値が 0.3 以上のときだけ出す（下の「確かめた事実」） |
| relevance のキー | DB が計算した float4 の類似度をそのまま並び順のキーにする。SELECT では `float8` の text（float4 の値を正確に表す）、次のページでは `$n::real` に戻す。インメモリでは float4 の割り算を再現（`Math.fround` / `struct.pack('f')`） | 丸めた値をキーにすると、DB の並びとキーの順がずれて境界で重複・欠けが起きうる。float4 → float8 は正確で、`extra_float_digits` が 0 でも float8 の15桁から float4 に一意に戻る。`count / (len1 + len2 - count)` を float4 で割る pg_trgm の計算は、倍精度で割って float4 に丸めても同じ（二重丸めは 53 ≥ 2·24 + 2 で無害） |
| カーソルの形 | `base64url(JSON {v, keys, fp, exp?}) + "." + base64url(HMAC-SHA256)`。不透明・URL セーフ。秘密は配列で受け、先頭で署名・どれでも検証（ローテーション）。期限は任意 | Slack と Stripe はどちらも不透明なカーソル（Slack の `next_cursor`、Stripe の `starting_after` = 最後のオブジェクトの ID）で、ページの境界をサーバーが決める（[Slack: Pagination](https://docs.slack.dev/apis/web-api/pagination)、[Slack Engineering: Evolving API Pagination at Slack](https://slack.engineering/evolving-api-pagination-at-slack/)、[Stripe: Pagination](https://docs.stripe.com/api/pagination)）。キーセットの値を渡すので改ざんされると任意の位置から読めてしまう — 署名して防ぐ（[RFC 2104 HMAC](https://www.rfc-editor.org/rfc/rfc2104)、[RFC 4648 §5 base64url](https://www.rfc-editor.org/rfc/rfc4648#section-5)）。比較は定数時間 |
| 指紋 | カーソルにクエリ名・有効な並び順・検索テキスト・パラメータ（正規 JSON）の SHA-256 を入れ、違えば `InvalidCursor`（HTTP 400 `invalid_cursor`）。`limit` は入れない | 別の条件でカーソルを使うと、エラーにならずに間違ったページが返る。ページの大きさは途中で変えてもキーセットは正しい |
| 省略可能なパラメータ | 渡さなければそのフィルタは効かない。SQL は `($n::t IS NULL OR 列 = $n)`。検索だけは文を分ける（検索あり・なし × 最初・次で4つ） | フィルタの組み合わせごとに文を作ると数が爆発する。検索の条件を `IS NULL OR` に入れると汎用の計画で trigram のインデックスが使えないので、そこだけ分けた |
| ドライバとの境界 | プレースホルダはすべて明示的なキャスト付き。SELECT は日時・日付・numeric・キーを text で返す。TypeScript は `{ query(text, values): Promise<{ rows }> }`、Python は psycopg 3 の同期 `Connection` の形 | node-postgres は値を型なしで送り、`int8` を文字列、`timestamptz` をミリ秒の `Date` で返す。PGlite は `int8` を bigint / number、`date` を `Date` で返す（下の「確かめた事実」）。text にそろえればドライバの違いとマイクロ秒の欠けをなくせる（[node-postgres: Pool](https://node-postgres.com/apis/pool)、[psycopg 3: Connection](https://www.psycopg.org/psycopg3/docs/api/connections.html)、[PGlite](https://pglite.dev/)） |
| 楽観ロック | Aggregate に版を持たせず、リポジトリ（作業単位ごと）が読んだ版を識別子ごとに覚える。`UPDATE … WHERE id = $1 AND version = $n RETURNING version` / `INSERT … ON CONFLICT DO NOTHING RETURNING version` で、行が返らなければ `ConcurrencyConflict`（HTTP 409） | ドメインの不変性と生成済みのクラスを変えずに済む（Fowler の Optimistic Offline Lock の「セッションが版を覚える」形、[Martin Fowler: Optimistic Offline Lock](https://martinfowler.com/eaaCatalog/optimisticOfflineLock.html)）。`RETURNING` で判定すれば `rowCount` を返さないクライアントでも動く |
| 行の形 | 必須の Value Object は列に展開（`email_value`）、省略可能な Value Object・List・Entity は jsonb（モデルのフィールド名） | 検索・絞り込み・並べ替えに使うのはスカラーなので列にする（関数インデックスも素直に張れる）。省略可能な Value Object は全列 NULL と「中身がすべて NULL」の区別がつかないので jsonb。jsonb のキーをモデルの名前にそろえ、両 target が同じテーブルを読み書きできるようにした |
| スキーマ | 冪等な望ましいスキーマ（`CREATE … IF NOT EXISTS`）を生成し、マイグレーションは生成しない | 生成器は「あるべき姿」しか知らず、既存のデータの移し方（列の分割・既定値の埋め方）はモデルから決まらない。差分ツールに望ましいスキーマを渡すのが安全 |
| TanStack Query | クエリは読む Aggregate のファクトリに `infiniteQueryOptions` で入る。キーは `[{ scope, entity, kind: "list", query, params }]`、`queryFn` はキーからパラメータを読み、`initialPageParam: null`、`getNextPageParam: (lastPage) => lastPage.nextCursor` | §18 の規則（オブジェクト1つのキー、queryFn の変数はすべてキーに、フックを生成しない）をそのまま当てた。キーが `lists()` の下なので、その Aggregate を保存するミューテーションの既存の無効化が当たる（[TanStack Query: Infinite Queries](https://tanstack.com/query/latest/docs/framework/react/guides/infinite-queries)、[TkDodo: Effective React Query Keys](https://tkdodo.eu/blog/effective-react-query-keys)） |
| 認可の余地 | Query はアプリケーションサービス（`<Query>Query.execute`）で、リーダーはポート | `authorize:` は Use case と同じく `execute` の入口に付けた（§21。リーダーには呼び出し元の絞り込みの値が `request.scope` で届く） |

### 確かめた事実（PGlite 0.5 = PostgreSQL 18.3 で実測）

- `show_trgm('staff@example.com')` は `{"  c","  e","  s"," co"," ex"," st",aff,amp,com,exa,"ff ","le ",mpl,"om ",ple,sta,taf,xam}`: 英数字以外（`@`・`.`・`-`・`_`）は単語の区切りで、単語ごとに前に空白2つ・後ろに1つ。非 ASCII の文字（é, ü, ß, 日本語）も単語に入り、そのトリグラムはハッシュになる（集合としては同じに数えられる）。`lower('ÜÉ')` は `üé`。インメモリの実装は「小文字にして `[\p{L}\p{N}]+` を単語とする」で一致させ、生成テストがこの値で確かめる。
- `similarity()` の型は `real`。`'abc' % 'abd'`（類似度 0.33333334）は閾値を同じ値にすると真: `%` は「閾値以上」。`similarity(...) >= 0.3` は `real >= double precision` として比べられる。
- `similarity(x, NULL)` は NULL、`GREATEST` は NULL を無視する。空文字列との類似度は 0。
- `EXPLAIN` で、`(lower(display_name) % lower($1) OR lower(email_value) % lower($1))` は2つの GIN インデックスの BitmapOr になる（LATERAL のスコアは引き上げられる）。`($1 IS NULL OR …)` もパラメータの値が分かる計画では簡約されてインデックスを使う。
- `ORDER BY joined_at` は、SELECT に `to_char(joined_at …) AS joined_at` があると**出力列（text）で**並べる（PostgreSQL は ORDER BY の素の名前を先に出力列から探す）。生成する ORDER BY は列をテーブル名で修飾する。修飾後は並び順のインデックスで Sort なしに読む。
- PGlite の照合順序は `C`、エンコーディングは UTF8。`int8` は値によって number / bigint、`timestamptz` と `date` は `Date` で返る。

### 意図して採用しなかったもの

| 案 | 理由 |
|---|---|
| `where:` を Rule 式で書く | 式の任意の形を SQL とインメモリと両言語に翻訳し、さらに「省略可能なパラメータなら条件を外す」意味を与えるのは大きく、型検査も難しい。フィールド・演算子・パラメータ（またはリテラル）の宣言的なリストにした（`in` や OR は今は書けない） |
| `set_limit()` / `SET pg_trgm.similarity_threshold` で閾値を合わせる | セッション単位の設定で、プールした接続では別の要求に漏れる。`SET LOCAL` はトランザクションが要り、1文の `query(text, values)` では送れない。明示の `similarity() >=` を決め手にし、`%` は閾値が既定以上のときの絞り込みにだけ使う |
| スコアを丸めて（`round(similarity, 4)`）キーにする | 丸めた値と DB の並び（丸める前の値）の順が一致しない場合があり、境界で重複・欠けが起きる |
| カーソルの暗号化（AES-GCM など） | キーは並び順の値で秘密ではない。必要なのは改ざん防止で、署名で足りる。並び順に秘密の値を使うモデルは避ける（docs/05 §9） |
| 言語をまたいで使えるカーソル | パラメータの正規化（Decimal・日時の文字列の形、プロパティ名）が言語で違う。同じサービスの中で発行・検証するのが普通なので、発行した実装の中でだけ有効とした |
| OFFSET・総件数（`count(*)`）を返す | OFFSET は上の理由で使わない。総件数は大きなテーブルで全件を数えるので、無限スクロールのページングには返さない（Slack / Stripe も `has_more` / `next_cursor` だけ） |
| 永続化を常に生成する（クエリがなくても） | クエリのないモデルの生成物をバイト単位で変えないため。PostgreSQL のリポジトリだけが欲しいコンテキストは、今はクエリを1つ宣言する（下の「制限」） |
| GiST の trigram インデックスと `<->` での並べ替え | KNN（上位 n 件）は速いが、閾値つきの絞り込みとキーセットの組み合わせでは GIN の `%` が素直。読み取りが多い用途で GIN を既定にした（docs/05 §9 の助言） |

### 制限

- 永続化（DDL・リポジトリ・リーダー）はクエリを宣言したコンテキストだけ。
- カーソルは発行した実装（TypeScript / Python）の中でだけ有効。
- `where` は等値と大小比較の AND だけ（`in`・OR・リストのパラメータ・部分文字列はない）。prefix / exact の検索に relevance はない。
- trigram と非 ASCII: 単語の区切りと `lower()` はデータベースのロケールに従う。日本語のように分かち書きしない言語には向かない（pg_bigm や全文検索を検討）。インメモリの実装は Unicode の文字・数字を単語とする。
- `%` の絞り込みは `pg_trgm.similarity_threshold` が `min_similarity` 以下であることに依存する（既定のままなら正しい。DDL のコメントに明記）。
- マイグレーションは生成しない（望ましいスキーマだけ）。
- psycopg の準備済みの文（5回目から）は汎用の計画になりうる（docs/05 §9 の注意）。

## 20. 認証・認可・レート制限の生成（2026-10-06）

モデルに `security` を足すと、生成コードに認証・認可・レート制限が入る（DSL は docs/10 §11、生成物・契約・エラーの対応・ヘッダーは docs/05 §8「認証・認可・レート制限」）。DDD Presenter のサーバー自身の認証（packages/server、§11）とは別物で、こちらは**生成される顧客のコード**の機能。`security` を書かなければ、Python・TypeScript・HTTP API のどの生成物もバイト単位で以前と同じ（全フィクスチャで、変更前の生成器の出力と比べて確かめた）。

### 参照した資料と、生成コードでの適用

| 資料 | 要点 | 適用 |
|---|---|---|
| [OWASP Authorization Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html) | 既定で拒否（deny by default）。すべてのリクエストで権限を確かめる。最小権限。ロールだけでなく、属性・関係による（ABAC / ReBAC）確認を優先する。失敗は安全側に倒す | `security` を書いたら `authorize` のない Use case / Aggregate はエラー（`missing-authorize`）。公開は `authorize: public` と明示する。ロール（any-of）に加えて、principal の属性と読み込んだ Aggregate の関係を見る `allow_if`。`internal` は HTTP のエンドポイント自体を作らない |
| [OWASP ASVS 4.0.3 V4 Access Control](https://owasp.org/www-project-application-security-verification-standard/)（V4.1.1 信頼できるサービス層で強制する、V4.1.3 最小権限、V4.1.5 失敗時は安全側、V4.2.1 IDOR の防止） | 認可はクライアントやルーターではなくサーバーのサービス層で行う。オブジェクト単位の認可（直接参照による他人のデータの読み書きを防ぐ） | 認可はアプリケーション層（Use case の `execute` と生成した読み取りのアクセス）にあり、HTTP ハンドラを経由しない呼び出し（ジョブ・別のフレームワーク）でも迂回できない。Aggregate の GET はリポジトリを直接読まず、`read<Aggregate>(repository, id, principal)` を通る（`allow_if` がオブジェクト単位の確認） |
| [RFC 6750 Bearer Token Usage](https://www.rfc-editor.org/rfc/rfc6750) | `Authorization: Bearer <token>`（§2.1）。保護されたリソースへの資格情報のない要求には `WWW-Authenticate: Bearer`、不正なトークンには `error="invalid_token"` を付けて 401（§3、§3.1）。権限不足は 403 | 生成したハンドラはそのとおりの 401 を返す（資格情報なしは `Bearer` だけ、不正なトークンは `Bearer error="invalid_token"`）。`NotAuthorized` は 403。トークンの取り出しは §2.1 の b64token の形だけを受け付ける。クライアントは `getToken` の値を `Authorization: Bearer` で送る |
| [RFC 7519 JSON Web Token](https://www.rfc-editor.org/rfc/rfc7519) | `iss` / `sub` / `aud` / `exp` / `nbf` の意味。`aud` は受け手が自分を指していなければ拒否する。`exp` / `nbf` には小さな leeway を認めてよい | `sub` を `principal.id`、モデルの `roles_claim` をロールにする。`iss`・`aud` は必ず確かめ、`exp` と `sub` を必須にする。`clock_tolerance`（既定 30 秒、最大 300 秒）を jose の `clockTolerance` / PyJWT の `leeway` に渡す |
| [RFC 8725 JWT Best Current Practices](https://www.rfc-editor.org/rfc/rfc8725) | アルゴリズムを許可リストで決める（§3.1）。`none` を受け付けない。鍵の種類とアルゴリズムを結び付け、公開鍵を HMAC の秘密として使わせない（アルゴリズム混同）。`iss` と `aud` を検証する（§3.8、§3.9）。暗号ライブラリの既定に頼らない | DSL の `algorithms` が許可リストで、`none` はエラー（`insecure-algorithm`）、HS* と公開鍵方式の混在もエラー（`mixed-algorithms`）。検証は常にその一覧を明示して渡す。生成テストは、`alg: none` の手作りのトークンと、公開鍵のバイト列を HMAC の秘密にして HS256 で署名したトークンが拒否されることを確かめる（両方の target） |
| [jose](https://github.com/panva/jose)（TypeScript）・[PyJWT](https://pyjwt.readthedocs.io/)（Python） | 広く使われ、型があり、`algorithms`・`issuer`・`audience`・`clockTolerance` / `leeway`・必須クレーム・JWKS（キャッシュ付き）に対応する | 検証を自前で書かない。jose の `jwtVerify(token, getKey, { algorithms, issuer, audience, clockTolerance, requiredClaims })`、PyJWT の `jwt.decode(token, key, algorithms=..., audience=..., issuer=..., leeway=..., options={"require": [...]})` と `PyJWKClient`。JWKS の取得の失敗は呼び出し側の誤りではないので 401 にしない（500） |
| [IETF draft-ietf-httpapi-ratelimit-headers](https://datatracker.ietf.org/doc/draft-ietf-httpapi-ratelimit-headers/)（draft-11, 2026-05） | `RateLimit-Policy: "name";q=<quota>;w=<window>` と `RateLimit: "name";r=<remaining>;t=<seconds>`（Structured Fields）。成功の応答にも付けてよい。`Retry-After` と両方あれば `Retry-After` が優先 | 制限のあるエンドポイントの応答すべてに2つのヘッダーを付ける。ポリシー名は Use case 名か `read_<aggregate>`、`q` は `requests`、`w` は窓の秒数、`r` は残りの整数のトークン、`t` は許可なら満杯に戻るまで・拒否なら次のトークンまでの秒数（`Retry-After` と一致させる） |
| [RFC 6585 §4（429 Too Many Requests）](https://www.rfc-editor.org/rfc/rfc6585#section-4)・[RFC 9110 §10.2.3（Retry-After）](https://www.rfc-editor.org/rfc/rfc9110#section-10.2.3) | 使い切ったら 429。`Retry-After` は秒数か HTTP の日付 | 429 と `Retry-After`（秒）。クライアントは秒数と日付の両方を読み、`RateLimitedError.retryAfter` にする |
| トークンバケット: [Token bucket（Wikipedia）](https://en.wikipedia.org/wiki/Token_bucket)、[Stripe: Scaling your API with rate limiters](https://stripe.com/blog/rate-limiters)、[Cloudflare: How we built rate limiting capable of scaling to millions of domains](https://blog.cloudflare.com/counting-things-a-lot-of-different-things/)、[Upstash Ratelimit（token bucket）](https://upstash.com/docs/redis/sdks/ratelimit-ts/algorithms) | 容量の分だけの瞬間的な集中を許し、平均の速さを一定にする。状態は「残りのトークンと最後の更新時刻」の2つだけなので、共有のストアで原子的に更新しやすい（Redis の Lua） | 容量 `requests`、`per` の間に均等に補充。計算は純粋関数 `takeToken` / `take_token` に分け、ストアのポート（`RateLimitStore.consume(key, policy, now)`、キーごとに原子的）の実装がそれを呼ぶ。インメモリの実装を生成し、Redis / Upstash / Durable Object の書き方を docs/05 に書く |
| [TanStack Query: Query Retries](https://tanstack.com/query/latest/docs/framework/react/guides/query-retries)、[TkDodo: React Query Error Handling](https://tkdodo.eu/blog/react-query-error-handling)、§18 | `retry` / `retryDelay` は関数で決められる。既定の再試行は 4xx でも行う。options の既定はアプリの `QueryClient` に書き、生成した queryOptions に焼き込まない（§18） | `apiRetry` / `apiRetryDelay` を生成し、`new QueryClient({ defaultOptions: { queries: { retry: apiRetry, retryDelay: apiRetryDelay } } })` と案内する。4xx（Domain Error・401・403・404）は再試行せず、429 は `Retry-After` を待ち（最大60秒）、通信の失敗と 5xx は TanStack Query と同じ指数バックオフで最大3回 |

### 決定したこと

- **既定は拒否、ただし実行時ではなく検証で**: `authorize` のない Use case / Aggregate は「実行時にいつも拒否するコード」を生成するのではなく、検証のエラー（`missing-authorize`）にした。いつも拒否する Use case は使い道がなく、黙って作られると「なぜ 403 なのか」が後で分かる。誰に許すかを1つずつモデルに書かせれば、レビューでエンドポイントごとの方針が見える（OWASP の「すべてのエンドポイントで明示する」）。公開は `authorize: public`。
- **`authorize` の形**: `public` / `internal` / `authenticated` / `{ roles, allow_if }`。`roles` は any-of（どれか1つ）。all-of が要るなら `allow_if: has_role(principal, a) and has_role(principal, b)`。`internal` はポリシー（イベントの反応）とジョブのためで、principal を取らず、HTTP のエンドポイントを作らない。ポリシーは principal なしで動くので、principal が要る Use case をポリシーが動かすとエラー（`policy-needs-principal`）。「システムの principal」を作ってロールを与える案は採らなかった（トークンにそのロールが入れば HTTP からも使えてしまう）。
- **principal の渡し方**: `execute(command, principal)` の引数1つ（コンテキストオブジェクトではない）。Use case が読むのは principal だけで、型で渡し忘れを防げ、`public` / `internal` の Use case の形が変わらない。型は `Principal | null`（Python は `Principal | None`）で、`null` なら `Unauthenticated`。HTTP 層が先に 401 を返すので通常は届かないが、ジョブや別のフレームワークから呼ぶときも Use case だけで安全になる（シナリオで `principal: null` を試せる）。
- **認可の順序と迂回できないこと**: ロールの確認は `execute` の最初の文（冪等性の記録の参照・トランザクション・どの `load` よりも前）なので、ロールのない呼び出し元にはデータがあるかどうかも伝わらない。`allow_if` は「先頭に並んだ `load` の変数」と入力だけを読める（`load` は読むだけで何も変えない）。生成コードは `allow_if` を、それが使う最後の先頭の `load` の直後、最初の `create` / `invoke` の前に置く。DSL がそれより後の変数を使わせないので（`authorize-too-late`）、「認可の前に変更が起きる経路」は生成されない。生成テストは、リポジトリに触れると失敗するテストダブルを渡し、ロールのない principal と principal なしの呼び出しがリポジトリに触れる前に拒否されることを Use case ごとに確かめる。
- **`allow_if` の型**: 式の検査器に principal を加えた（`principal.id` は宣言した `String` / `UUID`、`principal.roles` は `List[String]`、宣言したクレームは宣言した型で、省略可能なら Optional）。`has_role(principal, admin)` は宣言したロールだけを受け付ける（綴りの誤りが検証で分かる）。`"admin" in principal.roles` の構文は足さなかった（式の言語に `in` がなく、`contains(principal.roles, "admin")` で書けるが、ロール名の検査ができない）。Optional のクレームは他の Optional のフィールドと同じく `principal.company_id != null and …` で絞り込める。
- **principal の id の型**: 課題の例（`principal.id == invitation.candidate_id`）は UUID のフィールドと比べるが、JWT の `sub` は文字列。型の違う比較を黙って許すのではなく、`security.principal.id: UUID` を宣言できるようにした（既定は String）。そのため `principal` は、課題の例のクレームの一覧ではなく `{ id, claims }` のオブジェクトにした。
- **クレームの型**: 全コンテキストで共有するので、コンテキストの型（Enum・Value Object）は使えない。`String` / `UUID` / `Integer` / `Boolean` / `List[String]`。JWT のクレーム名は `claim:` で別名にできる（名前空間付きのクレーム `https://example.com/company_id` など）。宣言していないロールは捨てる（ほかのアプリ向けのロールがトークンにあっても拒否しない）。必須のクレームがないトークンは不正なトークン。
- **Aggregate の読み取り**: GET はこれまで誰でも任意の Aggregate を読めた。`security` があれば Aggregate にも `authorize`（`public` / `authenticated` / `{ roles, allow_if }`。`allow_if` はフィールドを名前で読む）が必須。`internal` は認めない（読ませたくないなら `roles: [admin]`）。読み取りのアクセス関数を生成し、ハンドラはそれを通す（ロール → 読み込み → `allow_if`）。
- **NotAuthorized と存在の漏えい**: `allow_if` が読み込んだ Aggregate を見るとき、ない ID は `not_found`（404）、ある ID は `NotAuthorized`（403）になり、存在が分かる。OWASP は 404 にそろえる方法も挙げるが、ロールの段階で外部の呼び出し元を落とすこと、Use case の `not_found` がモデルの業務エラーであることから、ステータスは変えなかった。404 にそろえたいアプリは、ハンドラの前後で `not_authorized` を 404 に置き換える。
- **エラーの詳細**: `NotAuthorized` の `details` は `{ action, requiredRoles }` か `{ action, rule: "allow_if" }` だけで、比べた値（会社の ID、メールアドレス）は入れない。
- **冪等性キーは principal ごと**: 認可を記録の参照より前に置いても、キーが共有なら別の principal が同じキーで記録した結果を受け取れてしまう。Stripe の冪等性キーがアカウントごとであるのに倣い、principal が要る Use case では `"<principal.id>:<key>"` にした。
- **HTTP の流れ**: `by: ip` / `global` の制限 → 認証 → `by: principal` の制限 → 認可（Use case）。IP の制限を認証より前に置くのは、総当たりや JWKS の取得の負荷から認証器も守るため。principal の制限は認証の後でしか数えられない。`public` のエンドポイントでは認証しない（トークンがあっても検証しない）ので、既定の `by: principal` は IP で数える（明示的な `by: principal` はエラー）。
- **クライアントの IP**: 既定では分からないものとし、`by: ip` のリクエストは1つのバケットを共有する（安全側。全員が制限される）。`X-Forwarded-For` は既定では読まない（誰でも偽れる）。`clientIp` で、信頼できるプロキシのヘッダーかサーバーの接続情報（Bun の `server.requestIP`）を渡す。
- **認証器のポート**: `Authenticator<P> = (request) => Promise<P | null>`。資格情報がなければ `null`、不正なら `Unauthenticated`（`details.error: "invalid_token"`）を投げる（401 の challenge を分けるため、`null` と例外を区別した）。`scheme: bearer_jwt` を第一級として JWT の認証器を生成し、セッションの Cookie・API キー・mTLS は `scheme: custom` で自分の認証器を書く（Principal のスキーマで検証できる）。
- **ファイルの分け方とバイト同一性**: `security` のない出力を変えないため、モデルに依存しない新しい部分（レート制限・JWT の認証器）は別のテンプレートにし、既存の `api-runtime.ts.txt` には `//#if security` … `//#else` … `//#endif` の区間を置いた（生成器が使わない区間と目印の行を消す）。1つのテンプレートなので、エンドポイントの型・ハンドラ・クライアントの変更が2か所に分かれない。両方の版を Prettier で整形済みにし、生成器のテストが目印が残らないことを確かめる。
- **Python**: HTTP 層を生成しないので、フレームワークに依存しない部品だけを生成した（`RateLimiter` と `RateLimitStore` の Protocol、インメモリのストア、`RATE_LIMITS`、PyJWT の `BearerJwtAuthenticator`）。PyJWT は型が付いていて、許可リスト・必須クレーム・leeway・JWKS に対応するので、自前の検証ではなくそれを使った（依存に `pyjwt[crypto]` が増える）。FastAPI / Starlette での組み込み方を docs/05 に書いた。
- **クライアントのエラー型の名前**: 課題は `UnauthenticatedError` / `ForbiddenError` を挙げたが、401 / 403 は既存の方針（エラーの応答は `code` から Domain Error のクラスに戻す）に合わせて、サーバーと同じ `Unauthenticated` / `NotAuthorized` のクラスで reject する（`instanceof` が両側で同じ）。429 はドメインのエラーではないので `RateLimitedError`（`ApiError` のサブクラス、`retryAfter`）。
- **`queries:`（Read model）への拡張**: `authorize` と `rate_limit` は Use case と Aggregate で同じ形（`AuthorizeIR` / `RateLimitIR`、`readAccess` に相当する関数、契約の `auth` / `rateLimit`）なので、クエリの宣言にも同じキーを置いた。ロールは読み込む前。行の絞り込みは1件ごとの `allow_if` ではなく `where` の条件にした（§21）。

### 制限

- ロールは平らなリストで、継承（admin ⊃ staff）はない。必要なら `roles: [admin, staff]` と並べる（2026-10-12: マップ形式の `roles` で継承と権限を宣言できるようになった。§22）。
- `allow_if` で読めるのは入力と先頭の `load` だけ。途中の計算（`let`）や複数の Aggregate の関係を使う認可は、`if` + `fail` の手順で書く（その場合は認可より前に動く手順があることになるので、読み込むだけにする）。
- 一覧（クエリ）の行の認可は `where` の `principal:`（呼び出し元の id かクレームとの比較）だけで、任意の式はない（§21）。
- レート制限はエンドポイントごとで、複数のエンドポイントをまとめた「API 全体で1分に600回」は生成しない（ハンドラの前のミドルウェアで足す）。`InMemoryRateLimitStore` は1プロセス用で、複数のインスタンスでは共有のストアを実装する必要がある。
- トークンの失効（ログアウト、`jti` の拒否リスト）とリフレッシュは扱わない（短い `exp` と ID プロバイダーに任せる）。CORS もホストの責務のまま（本文の種類と大きさは §18 のとおりハンドラが確かめる）。
- 既存のモデルに `security` を足すと、`execute` の引数が増える（破壊的変更。`ddd diff` が示す）。

## 21. クエリの認可（2026-10-06）

§19 の読み取り（`queries:`）と §20 の `security` は並行して作り、統合した時点ではクエリに `authorize` がなく、`security` を宣言したモデルでもクエリのエンドポイントは principal なしで誰でも読めた（Use case と Aggregate には既定で拒否を課していたのに、一覧だけが穴になっていた）。クエリにも同じ決まりを当てはめた。DSL は docs/10 §10.5、契約は docs/05 §8・§9。

### 決定したこと

- **既定は拒否をクエリにも**: `security` を書いたら、すべてのクエリに `authorize` が要る（`missing-authorize`、§20 と同じ理由。公開する一覧は `authorize: public` と明示する）。`security` がなければ `authorize` / `rate_limit` / `principal:` / `given.principal` はエラー（`security-not-declared`）。
- **`authorize` の形**: `public` / `authenticated` / `{ roles }`。`internal` は採らなかった: クエリは HTTP の読み取りのために宣言するもので、プロセス内のジョブはリーダー（ポート）を直接使えばよい。エンドポイントを持たないクエリは、ロールの確認も契約も意味がない。
- **ロールは何かを読む前**: `execute` の最初の文が `authorize(principal, "<query>", roles)`。入力の検証より前なので、ロールのない呼び出し元には、入力が正しいかどうかもデータがあるかどうかも伝わらない（OWASP の「すべての要求で、失敗は安全側に」、ASVS V4.1.1 のサービス層での強制）。生成テストは、読むと失敗するリーダーを渡して確かめる（Use case のリポジトリのテストダブルと同じ方法）。
- **行の認可は 1件ごとの `allow_if` ではなく `where` の条件**: 一覧で `allow_if` を1件ずつ評価すると、(1) SQL が `LIMIT n + 1` で切ったページから行を落とすので、ページが短くなり、空のページに `nextCursor` が付くことがある（キーセットの「次がある」の判定が壊れる）、(2) 埋めるために読み続けると、1回の要求で読む行数に上限がなくなる、(3) 落とした行の数やカーソルの進み方から、見えない行の存在が推測できる。行の制限は DB が絞り込む条件にすれば、ページの大きさ・並び・インデックスはそのまま正しい（OWASP Authorization Cheat Sheet の「関係・属性による確認」を、データの取得の条件として行う。ASVS V4.2.1 の IDOR 対策）。そこで宣言的な `where` に値の出どころ `principal:` を足した: `{ field: company_id, op: eq, principal: company_id }`。値は `principal.id` か宣言したクレーム（スカラー）で、フィールドの型と照合する（`Ref[X]` は X の識別子の型）。SQL とインメモリのリーダーは同じ条件を同じ意味論で評価する（PGlite で一致を確かめた）。
- **呼び出し元での絞り込みはいつも効く**: 省略可能なパラメータは「渡さなければ条件を外す」（`$n IS NULL OR …`）が、呼び出し元での絞り込みにそれを当てはめると、値のない principal に全行が見える。SQL は `列 = $n` だけを出し（NULL なら1行も一致しない）、インメモリのリーダーも値がなければ一致させない。
- **クレームがないとき**: `required: false` のクレームで絞るクエリに、そのクレームを持たない principal が来たら `NotAuthorized`（`details: { action, missingClaim }`）にした。空の結果を返す案もあったが、「会社に属していない呼び出し元」は多くの場合トークンの発行側の設定ミスで、空の一覧は「データがない」と区別がつかず気づけない。403 なら原因が分かり、行も読まない（ロールの確認と同じく読み込みの前）。必須のクレームと `principal.id` は Principal のスキーマが保証するので確かめない。
- **カーソルを principal に結び付ける**: 保護されたクエリの指紋に principal の id と絞り込みの値を入れた（`QueryScope`）。キーセットの値は署名されているので改ざんはできないが、漏れたカーソル（ログ、共有した URL）を別の利用者が使うと、同じ条件のページを続けて読めてしまう。絞り込みの値だけでは同じ会社の別の人を区別できないので id も入れた。別の principal は `InvalidCursor`（400）で、最初のページからやり直す。`public` のクエリは principal がないので、今までどおり。
- **`execute(input, principal)`**: Use case と同じく引数1つ（§20）。`public` のクエリの `execute(input)` は変えない（HTTP のルートの型 `Runs<I, P>` に引数の少ない関数として入る）。保護されたクエリでは `input` の既定値 `{}` をやめた（TypeScript では既定値のある引数のあとに必須の引数を置けないため。Python も同じ形にそろえた）。
- **HTTP**: クエリのルートも `Route<D, P>`（統合で型が食い違い、`bun run verify:example:ts` が失敗していた原因）。認証・レート制限・401 / 429・RateLimit ヘッダーはハンドラが `auth` / `rateLimit` から一か所で行うので、クエリのルートは契約にその2つを持ち、principal を渡すだけにした。レート制限のポリシー名（とバケットのキー）はクエリ名で、`read_<aggregate>` と同じ名前のクエリはバケットを共有してしまうのでエラー（`duplicate-name`）。クライアントはエラーの `code` から `Unauthenticated` / `NotAuthorized` に戻し、429 は `RateLimitedError`（既存の仕組みのまま）。`infiniteQueryOptions` の形は変えない（トークンは `getToken`）。
- **シナリオ**: クエリのシナリオに `given.principal` を足した（既定は Use case と同じく `authorize.roles` を持つ principal）。クエリのシナリオに `then.raises` はないので、そのクエリを実行できない principal（ロールがない、未認証、絞り込みのクレームがない）はシナリオのエラー（`invalid-scenario`）にし、その拒否は生成テストが確かめる。
- **インデックス**: 等値の `principal:` の列を並び順のインデックスの先頭に置く（`(company_id, posted_at DESC, id DESC)`）。省略可能なパラメータの列と違い必ず条件に入るので、先頭の列として常に使える。PGlite の `EXPLAIN` で、Sort なしにそのインデックスを読むことを確かめた。
- **バイト同一性**: `security` のないモデルの生成物は変えない。`persistence.ts` のテンプレートにも `//#if security` の区間を置き（§20 の方法）、Python の `_persistence.py` は同じ分岐を生成器の中に持つ。クエリのない `security` のモデルも変わらない（全フィクスチャで、変更前の生成器の出力と比べて確かめた）。

### 制限

- 行の絞り込みは「フィールド 演算子 principal のメンバー」の AND だけ。「管理者は全社、スタッフは自社」のようにロールで条件を変えるには、クエリを2つ宣言する（`all_jobs` は `roles: [admin]`、`company_jobs` は `roles: [staff]` と `principal: company_id`）。リストのクレーム（`List[String]`、`roles`）との `in` もない。
- クエリのシナリオで認可のエラーを書けない（生成テストが拒否を確かめる）。
- カーソルは principal の id に結び付くので、同じ利用者でも id が変わる（ID プロバイダーの移行など）と使えなくなる（最初のページからやり直せば済む）。


## 22. マルチテナントと RBAC の拡張（2026-10-12）

§20 の `security` に、マルチテナント（`security.tenancy`）と RBAC の拡張（権限・ロールの継承・テナントをまたぐプラットフォームのロール）を足した。DSL は docs/10 §11.1〜§11.3、生成物と契約は docs/05 §8「マルチテナントと権限」・§9。`tenancy` を書かず、ロールをこれまでのリストで書いたモデルの生成物は、Python・TypeScript・HTTP API・SQL のどれもバイト単位で以前と同じ（全フィクスチャで、変更前の生成器の出力と比べて確かめた）。

```yaml
security:
  tenancy: { claim: org_id, type: UUID, isolation: row, rls: on }
  roles:
    admin: { inherits: [staff], permissions: [invitation.revoke] }
    staff: { permissions: [invitation.issue, invitation.read, invitation.list] }
    candidate: { permissions: [invitation.accept] }
  platform_roles:
    operator: { permissions: [invitation.read] }
```

### 参照した資料と、生成コードでの適用

| 資料 | 要点 | 適用 |
|---|---|---|
| [OWASP Multi-Tenant Application Security Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Multi_Tenant_Security_Cheat_Sheet.html) | ヘッダーやパラメータのテナント ID は「選ぶための値」にすぎず、検証した ID と結び付ける。RLS を有効にして強制し、テナントの設定がなければ閉じる（fail closed）。通常の要求は superuser でも BYPASSRLS でもないロールで動かす。テナントの文脈はトランザクションごとに設定し（トランザクションローカルな設定）、プールした接続で別の要求に漏らさない。テナントをまたぐ拒否を、アプリと同じロール・同じ接続の使い方で試す | テナントは検証済みの JWT のクレームだけから決まる（`principalFromClaims` / `principal_from_claims`）。HTTP のパスのテナントは比べるだけ（違えば 403）。DDL は `ENABLE` と `FORCE ROW LEVEL SECURITY`、ポリシーは `NULLIF(current_setting('app.tenant_id', true), '')` で設定がなければ1行も見えず書けない。`set_config(..., true)` をトランザクションの中で設定する。PGlite の生成器のテストは `CREATE ROLE app NOLOGIN` / `SET ROLE app` で確かめる |
| [OWASP Authorization Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html) | 既定で拒否、最小権限、すべての要求で確かめる | 権限は宣言したものだけ（ロールが与えない権限を `authorize` に書くとエラー）。プラットフォームのロールはテナントの中の操作では効かず、テナントをまたぐ明示的な Use case（`cross_tenant: true`）でだけ効く。共有データ（`tenancy: global`）を変えられるのもプラットフォームのロールだけ |
| [PostgreSQL: Row Security Policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)・[CREATE POLICY](https://www.postgresql.org/docs/current/sql-createpolicy.html)・[ALTER TABLE](https://www.postgresql.org/docs/current/sql-altertable.html) | superuser と BYPASSRLS のロールはいつも RLS を迂回し、テーブルの所有者も通常は迂回する（`FORCE ROW LEVEL SECURITY` で所有者にも効く）。ポリシーがなければ既定で拒否。`USING` は見える行を絞り（合わない行は黙って除かれる）、`WITH CHECK` は新しい行を確かめ、合わなければエラー | `tenant_isolation` ポリシーを `USING` と `WITH CHECK` の両方に同じ式で付ける（別テナントの行の UPDATE は0行、別テナントへの INSERT・行の移動はエラー。PGlite で実測）。アプリは所有者ではない BYPASSRLS なしのロールで接続することを DDL のコメントと docs/05 に書いた |
| [PostgreSQL: set_config](https://www.postgresql.org/docs/current/functions-admin.html#FUNCTIONS-ADMIN-SET) | `is_local = true` の値は現在のトランザクションの間だけ効く（`SET LOCAL` と同じ） | リポジトリとリーダーは `SELECT set_config('app.tenant_id', $1, true)` で設定する。コミット・ロールバックで消えるので、プールの次の要求に持ち越されない |
| [AWS: SaaS Tenant Isolation Strategies](https://docs.aws.amazon.com/whitepapers/latest/saas-tenant-isolation-strategies/saas-tenant-isolation-strategies.html)・[AWS Well-Architected SaaS Lens](https://docs.aws.amazon.com/wellarchitected/latest/saas-lens/saas-lens.html) | 分離の型（silo = テナントごとの資源、pool = 共有の資源をテナントの文脈で分ける、bridge = 混在）。共有するほど費用と運用は軽く、分離はアプリとポリシーの責任になる。ノイジーネイバー（1テナントの負荷が他を巻き込む）への対策 | 既定は pool（`isolation: row`: 共有スキーマ + `tenant_id` + RLS）。レート制限に `by: tenant` を足し、既定の制限もテナントごとにできる |
| [Auth0 Organizations: Work with Tokens and Organizations](https://auth0.com/docs/manage-users/organizations/using-tokens)（Clerk Organizations も同じ考え方: アクティブな組織をトークンのクレームで渡す） | 組織は `org_id` クレームで渡る。API は `iss` を確かめ、`org_id` が既知の値であることを確かめ、データの読み書きを `org_id` で絞る | `tenancy.claim`（例の既定 `org_id`）。トークンのロールは「アクティブな組織の中のロール」と解釈し、`org_id` のないトークンはテナントのロールを持たない（`roles: []`）。テナント ID の型（UUID）に合わなければ不正なトークン（401） |
| [NIST: Role Based Access Control](https://csrc.nist.gov/projects/role-based-access-control)（ANSI/INCITS 359）・[Sandhu, Ferraiolo, Kuhn: The NIST Model for Role-Based Access Control](https://csrc.nist.gov/CSRC/media/Publications/conference-paper/2000/07/26/the-nist-model-for-role-based-access-control-towards-a-unified-/documents/sandhu-ferraiolo-kuhn-00.pdf) | RBAC0（ユーザー・ロール・権限）、RBAC1（ロールの階層: 上位のロールは下位のロールの権限を継承する半順序）、RBAC2（制約: 職務分掌など）、RBAC3（両方） | RBAC0 + RBAC1 を生成する。`inherits` の閉包と権限の集合を**生成時に**計算して凍結したマップにする（`ROLE_INCLUDES` / `ROLE_PERMISSIONS`）。循環は検証のエラー（半順序でなくなる）。RBAC2 の制約は生成しない（制限） |
| [Supabase: Row Level Security](https://supabase.com/docs/guides/database/postgres/row-level-security) | クライアント（anon / authenticated のロール）が DB に直接つながる構成では、RLS が唯一の認可の層。ポリシーの列に索引を張り、`auth.uid()` のような関数は `(select …)` で包んで行ごとに呼ばない | 生成コードでは RLS は**多層防御**で、主の制御はアプリケーション層（認可・テナントに縛られたリポジトリ・どの文にも付く `tenant_id = $n`）。ポリシーは1つの等値比較だけ、`tenant_id` が先頭の索引がある |

### 決定したこと

- **分離の型は `row`（pool）を既定かつ唯一に**: 共有スキーマの各テーブルに `tenant_id` を持たせる。テナントの数が多い SaaS で、スキーマやデータベースをテナントごとに作る（silo / bridge）より運用・マイグレーション・接続数が軽く、生成器が出す DDL・SQL・リーダーがテナント数によらず同じになる。`isolation` のキーは将来の `schema` のために残した（今は `row` 以外はエラー）。
- **テナントはトークンからだけ**: `Principal.tenantId` / `tenant_id` は検証済みトークンのクレームだけから作る。入力・パス・ヘッダーのテナントは使わない（HTTP の `tenantOf` はパスのテナントを**比べる**だけで、違えば 403 `not_authorized`・`details.error: "tenant_mismatch"`）。`tenant_id` は入力・フィールド・イベントのフィールド・ファクトリの引数で予約語（`reserved-name`）。
- **テナントのロールはアクティブなテナントの中だけ**: トークンの `roles` は「`org_id` の組織の中のロール」。`org_id` のないトークンはテナントのロールを持たない。テナントの操作に principal があってもテナントがなければ `Unauthenticated`（`details.error: "missing_tenant"`、HTTP 401・`WWW-Authenticate: Bearer error="invalid_token", error_description="no active tenant"`）。403 ではなく 401 にしたのは、呼び出し元が「組織を選んでトークンを取り直す」べき状況で、権限の不足ではないから（RFC 6750 の invalid_token は「ほかの理由で無効」を含む）。
- **プラットフォームのロールは別のクレーム・別の名前**: `platform_roles` は `tenancy.platform_roles_claim`（既定 `platform_roles`）からだけ読み、テナントのロールと同じ名前は禁止（`duplicate-name`）、互いに継承できない（`invalid-inheritance`: テナントの admin が運用者を継承すると、テナントの利用者がテナントをまたげてしまう）。
- **スコープの規則**（core の `useCaseScope` / `aggregateScope`。検証と生成の両方が同じ関数を使う）:
  - テナントのデータに触れる操作（テナントの Aggregate を load / create / save、テナントの Aggregate の GET・クエリ）は「テナントの中」: テナントのロールだけが数え、テナントが要る。そこにプラットフォームのロールを書くと `platform-role-in-tenant`、プラットフォームのロールしか与えない権限は `permission-not-granted`。
  - `cross_tenant: true` は「入力の `tenant_id` で名指ししたテナントの中」: プラットフォームのロールだけが数える（テナントのロールは `tenant-role-across-tenants`）。Use case だけ（Aggregate・クエリには書けない）。
  - 共有データ（`tenancy: global`）だけの操作はテナントが要らず、読みは両方のロールが数える。**書き込みはプラットフォームのロールだけ**（`global-write-needs-platform-role`）: どのテナントの管理者も全テナントの参照データを変えられてしまうため。テナントの中の Use case が共有データを保存するのも禁止（`tenant-writes-global`）。
  - `authorize: public` でテナントのデータに触れるとエラー（`tenant-required`: principal がなければテナントもない）。ポリシーが動かす内部の Use case はテナントの文脈を受け取る。共有データのイベントからテナントのデータに触れる Use case を動かすポリシーは `policy-without-tenant`。
  - 共有の Aggregate がテナントの Aggregate を `Ref` で参照するとエラー（`global-references-tenant`）。テナントの Aggregate 同士の `Ref` は同じテナントを指すことを実行時に保証する: 参照先はテナントに縛られたリポジトリで読むので、別テナントの ID は「見つからない」になる。
- **権限の判定**: `authorize: { permissions: [...] }`（`roles` と any-of、`allow_if` も書ける）。ロールの閉包と権限は生成時に解決して凍結したマップにし、実行時はマップを引くだけ（設定ファイルやデータベースから読まない: 権限はモデルとコードレビューで決まる）。`has_role` は継承を見る（admin は `has_role(staff)` を満たす: RBAC1 の「上位のロールは下位のロールでもある」）。`has_permission(principal, invitation.read)` は操作のスコープのロールで判定する（テナントの中ならテナントのロール、cross_tenant ならプラットフォームのロール、共有データならどちらか）。リスト形式の `roles` は継承も権限もない平らなロールとして今までどおり（権限を書くと `unknown-permission`）。
- **リポジトリはテナントを毎回の引数に**（`get(tenant, id)` / `save(tenant, aggregate)`）。「作業単位ごとにテナントを持たせて作る」方式と比べた: 生成する Use case は依存をコンストラクタで受け取って使い回すので、テナントを構築時に縛ると、DI の配線の誤り（シングルトンのリポジトリ）が黙って別テナントのデータを読む事故になる。毎回の引数なら型が渡し忘れを防ぎ、古いテナントが残る状態がない。Use case は `authorizeInTenant` が保証した `principal.tenantId`（cross_tenant ではコマンドの `tenantId`、内部の Use case では `context.tenantId`）だけを渡す。`get` は別テナントの行に null（存在を漏らさない: `not_found` / 404）、`save` は集約の `tenantId` が違えば `TenantMismatch`（プログラムの誤りなので `DomainError` ではなく `Error` を継ぐ。Python では `Exception`。HTTP では 500、Connect では `internal` で `onError` に渡る。以前は `DomainError` だったため 422 とメッセージがクライアントに返っていた）。インメモリのリポジトリも同じ意味論で、テーブルと同じく (テナント, ID) をキーにするので、別テナントが同じ ID を使える。
- **Aggregate とイベントのテナント**: テナントの Aggregate は暗黙の不変フィールド `tenantId` / `tenant_id` を持つ。ファクトリが Use case のテナントで作り、操作の `#with` / `_replace` の型から外して変えられないようにした。テナントの Aggregate が出すイベントは `tenantId` を運び、ポリシーはイベントのテナントで内部の Use case を動かす（`execute(command, { tenantId: event.tenantId })`）。1つのイベントをテナントと共有の両方の Aggregate が出すとエラー（`mixed-event-tenancy`）。
- **冪等性キー**: テナントの中なら `"<tenant>:<principal>:<key>"`、cross_tenant ならコマンドのテナント、内部の Use case なら `"<tenant>:<key>"`。同じキーでも別テナントなら別の要求。
- **クエリ**: テナントの Aggregate のクエリはいつも `tenant_id = $n` を WHERE の先頭に置く（省略可能なパラメータの `IS NULL OR` は付けない）。カーソルの指紋に `QueryScope.tenant` を入れ、別テナントでは `InvalidCursor`。インメモリのリーダーも同じ条件（テナントのない要求は1行も返さない）。並び順のインデックスは `tenant_id` が先頭。
- **主の制御は文の `tenant_id`、RLS は多層防御**: 生成するすべての文（SELECT・INSERT・UPDATE の WHERE・クエリ）が `tenant_id` で絞る。RLS（`rls: on`、既定）は、手書きの SQL・誤った配線・将来の不具合に対する二重の鍵。所有者・superuser の接続では RLS が効かなくても、文の条件で分離は保たれる（PGlite の `rls: off` のテストで確かめる）。
- **`rls: on | off`**: `off` では DDL に `ENABLE` / `FORCE` / ポリシーを出さず、リポジトリとリーダーは `set_config` を呼ばない（トランザクションの要件もない）。文の `tenant_id` の条件は同じ。`off` を選ぶのは、アプリのロールを所有者でも BYPASSRLS でもないロールにできない環境（一部のマネージド DB・ORM のマイグレーション用ロールで接続する構成など: そこでは RLS は効かず、`set_config` の要件だけが残る）や、RLS の運用・性能を自分で設計する場合。
- **cross_tenant と RLS**: プラットフォームの操作も「名指しした1つのテナントの中」で動く。リポジトリは `app.tenant_id` を対象のテナントにするので、RLS を迂回するロール（BYPASSRLS）や別のポリシーは要らない。全テナントをまたいで一覧する機能は生成しない（制限。必要なら BYPASSRLS の専用ロールと専用の接続で、監査付きの手書きのジョブにする）。アクセスは `CrossTenantAudit.record({ action, principal, tenantId })` に、認可の直後・何かを読む前に記録する（記録が失敗すれば Use case も失敗する）。
- **HTTP**: 契約の `auth` にテナントの操作は `tenant: true`、権限は `permissions` を記録する。ハンドラは認証の後、テナントの操作でテナントがなければ 401、`tenantOf` がパスのテナントを返して違えば 403、`by: tenant` の制限はテナントごとのバケット（既定の `by: tenant` は、テナントのない操作では principal、principal のない公開の操作では IP で数える）。テナントの Aggregate の GET は必ず読み取りのアクセス関数を通る（`tenantReadRoute`）。クライアントは型が増えるだけ（Aggregate の JSON 形に `tenantId` は出さない: 呼び出し元自身のテナントなので）。
- **PostgreSQL のスキーマ**: 主キーは `(tenant_id, id)`（テナントごとの検索と、手で足す同じテナントへの複合外部キー `REFERENCES … (tenant_id, id)` のため。Ref は今も外部キーにしない）。INSERT は `ON CONFLICT (tenant_id, id) DO NOTHING`。以前は `id` だけが主キーで、別テナントが使っている ID の INSERT が衝突した（`ConcurrencyConflict` で ID の存在が別テナントに漏れ、その ID を先に使えば他のテナントの作成を妨げられた）。2026-12 に変えた: 既存のテーブルは `ALTER TABLE <表> DROP CONSTRAINT <表>_pkey, DROP CONSTRAINT <表>_tenant_id_id_key, ADD PRIMARY KEY (tenant_id, id)` で移す（`CREATE TABLE IF NOT EXISTS` は既存の表を変えない）。`tenant_id` は INSERT で入れ、UPDATE では変えない。

### RLS の落とし穴と、生成器の避け方

| 落とし穴 | 生成器の避け方 |
|---|---|
| superuser・BYPASSRLS のロール、テーブルの所有者は RLS を迂回する | `FORCE ROW LEVEL SECURITY` で所有者にも効かせる。DDL のコメントと docs/05 で「所有者ではない、BYPASSRLS なしのアプリ用ロールで接続する」と案内（マイグレーションは別のロール）。それでも迂回された場合に備えて、文の `tenant_id` が主の制御 |
| セッション変数がプールした接続に残り、次の要求に漏れる | `set_config('app.tenant_id', $1, true)`（`SET LOCAL` と同じ）をトランザクションの中で設定。リーダーは各ページを自分のトランザクションで読み（`SqlTransactions`、PGlite はそのまま、node-postgres は `poolTransactions(pool)`、psycopg は `connection.transaction()`）、リポジトリは作業単位のトランザクションの接続で文の前に毎回設定する |
| テナントの設定がないと、黙って空の結果になる（または `''::uuid` のエラー） | ポリシーは `NULLIF(current_setting('app.tenant_id', true), '')` で、設定がなければ1行も見えず、書き込みは `WITH CHECK` のエラー（閉じる側に倒れる）。さらにリポジトリは最初の呼び出しで `current_setting` を読み返し、トランザクションの外（autocommit）で設定が消えていれば**明示的なエラー**にする（「何も見つからない」と区別できるように）。生成テストがこれを確かめる |
| 行ごとのコスト（ポリシーの関数・副問い合わせ） | ポリシーは1つの等値比較だけ（`current_setting` は文ごとに1回の定数として扱われる）。`tenant_id` が先頭のインデックス（並び順のインデックス、主キー `(tenant_id, id)`）がある |
| RLS だけを認可の層にする（Supabase のようにクライアントが DB に直接つながる構成） | 生成コードでは RLS は二重の鍵で、認可（ロール・権限・`allow_if`）とテナントの分離はアプリケーション層で先に行う。RLS の誤設定がそのまま情報漏えいにならない |

### 確かめた事実（PGlite 0.5.8 = PostgreSQL 18.3）

- `CREATE ROLE app NOLOGIN`、`GRANT USAGE ON SCHEMA …`、`GRANT SELECT, INSERT, UPDATE ON ALL TABLES …`、`SET ROLE app` が使える。superuser（PGlite の既定の `postgres`）は `FORCE` でも RLS を迂回する。
- `app` のロールで、テナントを設定しない `SELECT count(*)` は0行。`db.transaction()` の中で `set_config(..., true)` の後の `SELECT * FROM hiring.invitation`（WHERE なし）は自テナントの行だけ。トランザクションの後は `current_setting` が `''` に戻り、また0行。autocommit の `set_config(..., true)` は次の文に残らない。
- 別テナントの `tenant_id` での INSERT は `new row violates row-level security policy`、別テナントの行の UPDATE は0行、自テナントの行を別テナントに移す UPDATE もエラー。`ON CONFLICT (id) DO NOTHING` は別テナントの同じ ID と衝突して行を返さない（→ `ConcurrencyConflict`）。
- `EXPLAIN`（2万行・50テナント）: 検索なしの一覧は `(tenant_id, created_at DESC, id DESC)` のインデックスを Sort なしで読む。trigram の検索は、テナントの条件が十分に絞るので主キー `(tenant_id, id)` のインデックスで1テナントの行に絞ってから類似度で選ぶ（GIN は使わない）。1テナントが非常に大きいなら、`btree_gin` 拡張（PGlite にもある）で `USING gin (tenant_id, lower(列) gin_trgm_ops)` を手で足すとよい（生成はしない: 拡張を作る権限が要るため）。

### 意図して採用しなかったもの

| 案 | 理由 |
|---|---|
| スキーマ・データベースをテナントごとに（silo / bridge） | テナントの数だけマイグレーションと接続が増え、生成する SQL と読み手がテナントの解決に依存する。将来の `isolation: schema` のためにキーだけ残した |
| リポジトリをテナントに縛って構築する | 上の「リポジトリはテナントを毎回の引数に」の理由（配線の誤りで黙って漏れる） |
| RLS だけで分離する（文に `tenant_id` を書かない） | 所有者・superuser の接続、`set_config` を忘れた経路、RLS を無効にした環境で、分離がなくなる。二重にした |
| プラットフォームのロールをテナントの中の操作でも効かせる | 運用者が任意のテナントで普通の操作をでき、監査の記録も残らない。テナントをまたぐ操作は `cross_tenant` で明示させ、記録を必須にした |
| 権限を実行時の設定（データベース・ファイル）から読む | 権限の変更がレビューもテストも通らずに本番の認可を変える。モデルに書き、生成時に解決した凍結したマップにした（ロールと権限の対応を運用で変えたいなら、ロールを ID プロバイダーで割り当てる） |
| 一覧で全テナントを読むプラットフォームのクエリ | RLS を迂回するロールが要り、ページングと指紋もテナントをまたぐ。手書きの監査付きのジョブに任せた |

### 制限

- `isolation: row` だけ（スキーマ・データベースのテナントごとの分離は生成しない）。
- テナントの退会（データの削除）・エクスポート、テナントごとの暗号鍵（envelope encryption）、テナントごとのクォータ・設定、テナントの移行（行の付け替え）は生成しない。
- RBAC2（職務分掌などの制約）はない。権限はロールの和集合で、否定の権限もない。
- `cross_tenant` は Use case だけで、1つの名指ししたテナントの中だけ。全テナントの一覧はない。
- `Ref` は外部キーにならない（同じテナントであることはテナントに縛られた読み込みで保証する）。
- テナントの中の Use case で `transaction: none` のものは、`rls: on` ならリポジトリの接続がトランザクションの中にある必要がある（そうでなければ明示的なエラー）。Python では UnitOfWork が常にトランザクションを開くので満たされる（`none` は save のたびに `commit()` する）。

## 23. アーキテクチャ図（2026-10-12）

「アーキテクチャ全体を図にし、図として管理し、図から操作できるようにする」ために、検証済みのモデルから C4 風の3レベルのアーキテクチャを導く層（`packages/core/src/architecture.ts`）を足し、それを生成する文書（`ARCHITECTURE.md`、docs/05 §10）と Web の「アーキテクチャ」タブ（docs/11 §9）の両方で使う。図はモデルから導くだけで、図だけの情報（意味）は持たない。持つのは配置（座標）だけ。

### 参照した資料と、適用

| 資料 | 要点 | 適用 |
|---|---|---|
| [The C4 model](https://c4model.com)（Simon Brown） | 抽象のレベルを分けて描く: System context（人と外部システムから見た全体）→ Container（別々に動く・配置する単位とその間の通信）→ Component（コンテナの中の部品）→ Code。要素には名前・種類・技術・説明を書き、線には「何をするか」と技術（プロトコル）を書く。表記（形や色）は自由だが凡例を付ける | L1 はコンテキスト（DDD の境界づけられたコンテキストを「システム」の内側の大きな部品として描く）・利用者・プラットフォームロール・外部システム。L2 は生成器が実際に作るもの（Web クライアント・HTTP API・Security・アプリケーションとドメイン・イベント配信・PostgreSQL・ID プロバイダ）で、線に `HTTPS JSON, Bearer JWT`・`SQL, tenant_id filter + RLS`・`JWKS (HTTPS)`・`in-process events` を書く。L3 はコンテキストごとの集約・Use case・クエリ・ポリシー・ポート・アダプタ。どの要素にも種類・技術・説明・バッジがある |
| Simon Brown「[Diagrams as code 2.0](https://dev.to/simonbrown/diagrams-as-code-2-0-82k)」・[Structurizr](https://docs.structurizr.com/) | 図ごとに描くのではなく、1つのモデルから複数のビューを導く（model-based diagramming）。同じ要素がビューごとに食い違わない。自動レイアウトと手動の配置を分けて持つ | 1つのモデル（DSL の YAML）から3レベルのビューを導く。要素 ID はビューをまたいで同じ（`ext:<Context>.<name>` は L1・L2・L3 で同じ ID）。配置はレベルごとに別に保存し、意味は持たない |
| [Mermaid: Flowcharts](https://mermaid.js.org/syntax/flowchart.html)・[Mermaid: C4 Diagrams](https://mermaid.js.org/syntax/c4.html)・[GitHub: Creating diagrams](https://docs.github.com/en/get-started/writing-on-github/working-with-advanced-formatting/creating-diagrams) | GitHub・GitLab・多くのエディタが Markdown の `mermaid` コードブロックを図にする。C4 の構文（`C4Context` など）は「実験的」と明記され、配置を制御しにくい。flowchart は `subgraph`・`classDef`・形（円柱・六角形など）・ラベル付きの線（`-->|"…"|`）が安定して使える。`end` などの語はノード ID に使えない。ラベルの `"` は `#quot;` のような実体参照にする | `ARCHITECTURE.md` は flowchart で書き、C4 の配色を `classDef` で、グループを `subgraph` で表す。ノード ID は `n_` で始まる `[A-Za-z0-9_]`、ラベルはいつも引用符で囲む。テストで Mermaid の構造（subgraph と end の釣り合い・ID の形・線の両端が宣言済み・引用符の対）を全フィクスチャで確かめる |

### 決めたこと

| 論点 | 決定 | 理由 |
|---|---|---|
| どこで導くか | core の純粋関数 `deriveArchitecture(model, analysis?, { lang, target })`。解析（`Analysis`）があれば Use case が使うポート（Clock・IdGenerator・拡張ポイント）をそこから取り、なければ IR の式から同じ結果を出す | Web はエラーのある編集中に「最後に正しく読めたモデル」を表示する（解析がない）。CLI・生成器・Web が同じ関数を使い、ずれない |
| 生成器とのずれ | L2 の条件は生成器と同じ判定（`generatesHttpApi`・`generatesJwt`・`queries:` の有無・ポリシーの有無）。生成器のテストが、全フィクスチャ・両ターゲット・API の有無で、コンテナと実際に生成されるファイルを突き合わせる | 図が「生成されないもの」を描くと、図を信じて設計を誤る |
| 文書の置き場所 | `generated/ARCHITECTURE.md`（コンテキストの README の隣、マニフェストで hash 管理） | リポジトリ直下や `docs/` に置くと、顧客のファイルと衝突し、古い生成物の扱い（stale・prune）も別になる。生成物の規約（手編集の検出・`diff --check`）にそのまま乗る |
| 図の形式 | Mermaid の flowchart（C4 の構文ではなく） | 上の資料のとおり C4 の構文は実験的で、GitHub の表示が崩れやすい。flowchart なら追加の道具なしにレビューの画面で読める |
| 要素の ID | 名前から作る安定 ID（`ctx:`・`ctr:`・`cmp:<Context>/<kind>:<name>`・`person:`・`role:`・`ext:`）。日本語の説明（`lang: "ja"`）でも ID は同じ | 配置の保存・テストの期待値・Mermaid の ID が、説明の言語や順序で変わらない。名前を変えると配置は失われる（下の制限） |
| 自動レイアウト | 自前の小さな層状レイアウト（DFS で閉路を切り、最長路で層に分け、重心法で並べ、6個を超える層は折り返す）。保存した配置があれば、それを使い、新しい要素だけを保存済みの要素の下に並べる | dagre / elkjs は依存とロックファイルが増える。要素は数十個までなので、単純な方法で重ならない配置になる（テストで重なりがないことを確かめる）。「実装する」の線（アダプタ → ポート）は逆向きに数え、アダプタをポートの下に置く |
| 配置の保存 | `/api/projects/:id/architecture-layout`（プロジェクト × レベルの行、レベルごとの版番号で楽観的排他、閲覧者は 403、別テナントは 404、5000 位置・1 MB まで） | 2人が別のレベルを並べ替えても衝突しない。衝突したら、相手の配置に自分の動かした分を重ねて保存し直す（座標だけなので、黙って上書きしても意味は失われない） |
| 図からの操作 | すべて `applyEdits`（YAML の構造的な編集）にし、適用後に検証して**新しいエラーが出る変更は適用しない**（検証器の診断をそのまま見せる）。変更は未保存の編集で、保存は通常どおり。タブの「元に戻す」は、そのタブで行った操作を、その後にモデルが編集されていなければ戻す | 図がモデルを壊せないこと。YAML エディタの取り消し履歴はタブをまたがない（エディタはモデルのタブでだけ作られる）ため、操作ごとの小さな履歴を持つ |
| セキュリティを足す操作 | 最小の構成（ロール1つ・Bearer JWT）を入れ、`authorize` のない Use case・集約・クエリに `authenticated`（ポリシーが実行する Use case は `internal`）を付ける | `security` を宣言すると既定で拒否になり、`authorize` がない要素はエラーになる。全部に付けて初めて正しいモデルになる。絞り込みは YAML で行う前提の「足場」 |
| 外部システム | 拡張ポイント（顧客が実装する関数）として足す | DSL で外部とのつながりを表すのは拡張ポイントと腐敗防止層の Translator だけ。生成器が雛形を作り、上書きしない |

### 意図して採用しなかったもの

| 案 | 理由 |
|---|---|
| 図の上で集約や Use case を直接作る | 集約や Use case は不変条件・手順・シナリオがないと正しいモデルにならない。既存のフォーム（Inspector）と YAML に任せ、図はコンテキスト・関係・生成とセキュリティの設定・外部システムに絞った |
| Structurizr DSL / PlantUML の C4 を出力する | 追加の道具（サーバー・Java）が要る。Mermaid は GitHub でそのまま読め、draw.io / SVG / PNG の書き出しも Web にある |
| 配置をモデル（YAML）に書く | 座標の変更がモデルの差分とレビューを汚す（図のタブと同じく、配置は意味を持たないので別に保存する） |
| L4（コード） | 生成されたコードそのもの（生成プレビューへのリンクで足りる） |

### 制限

- 要素や関係の名前を変えると、そのレベルの保存した配置は失われ、自動配置に戻る（ID が名前から作られるため）。
- コンテキスト同士の線は、L1 で関係（`relationships`）だけを描く。モデルに書かれていない依存（共有の DB など）は描けない。
- 外部システムは拡張ポイントとしてだけ表す（拡張ポイントの説明を外部システムの説明として使う）。メッセージブローカーや実際のデプロイ（コンテナ・クラウドのサービス）は、生成しないので描かない。
- 図の上でできる操作は、コンテキストの追加、関係の追加・編集・削除、サブドメイン、生成ターゲット、HTTP API、セキュリティの足場、`tenancy.rls`、既定のレート制限、外部システム（拡張ポイント）の追加。
- 生成されるファイルへのリンクは、保存済みの版から生成したもの（未保存の変更は反映されない）。

## 24. 複数ファイル形式: `.proto` / `.domain` / `.flow`（2026-10-13）

YAML の DSL は、手で書く部分が読みにくい。主な原因は次のとおり。

- 手順（`steps`）が入れ子の YAML になる。
- 規則がキーの値の文字列に埋もれる。
- フィールドが `{ name, type }` の羅列になる。
- シナリオが本体に混ざる。

API は ConnectRPC を使う想定で、契約は `.proto` で管理したい。そこで、YAML と同じモデルを層ごとのファイルにも書けるようにした。書き方は docs/10 §12 にある。

### 決定

| 決めたこと | 内容 | 理由 |
|---|---|---|
| 分け方 | `.proto`（データの形と契約）、`.domain`（集約の規則）、`.flow`（Use case の手順・クエリ・ポリシー）、`.scenarios.yaml`、`ddd.yaml`（設定とコンテキストの一覧） | 層（契約・ドメイン層・アプリケーション層・テスト）と生成されるコードの置き場所を1対1にするため。集約の規則は「流れ」ではないので `.flow` から外した |
| 比べた案 | A: proto に似た独自構文の1ファイル（`.proto` は生成物）。B: 本物の `.proto` と別のファイル（採用） | 利用者の選択。B は契約が buf と ConnectRPC でそのまま使える本物の `.proto` になる。A の利点（短さ）は、振る舞いを `.domain` / `.flow` に出すことでほぼ得られる |
| 手順の構文 | 波かっこのブロック。インデント・文章風・日本語のキーワードは採らない | 比較ページで見比べた利用者の判断。ブロックの範囲が明確で、貼り付けや整形で崩れにくい |
| `save` / `publish` | 今までどおり明示する | 自動にすると「保存されない変更」「発生していないイベントの公開」の検査の意味が変わる |
| シナリオ | YAML のまま別ファイルに置く | テストデータは YAML の方が書きやすい。本体の行数も大きく減る |
| 同じ内部表現 | 新しい形式は YAML と同じ形のデータに組み立て、YAML と同じ読み込み（`readModelData`）に渡す。ソースマップでモデルのパスをファイル・行・列に戻す | 検証・生成・言語サービスを2つ持たない。どちらで書いても同じ診断・同じコードになることを、サンプル 11 モデルのテストで確かめている（内部表現、診断、Python / TypeScript の生成物） |
| 規則と式 | 文字列のまま既存の Rule 式の検査器に渡す。CEL（protovalidate の式）にはしない | 同じ意味を保証するため。`and` / `or` と小文字の enum 値も YAML と同じ |
| buf | `ddd migrate --split` の出力は `buf build` と `buf lint`（STANDARD）を通る（buf 1.47.2 で、サンプル 11 モデルすべてを確認するテストがある。buf がない環境では飛ばす）。`.proto` はパッケージのディレクトリ（`cleaning_staff/v1/`）に置き、オプションの定義 `ddd/` は lint から外す | 契約が本物の `.proto` であることを、道具で確かめられる形にするため |
| `.proto` の読み込み | 自前のパーサーで、モデルが使う proto3 の範囲だけを読む。`oneof` `map` `stream` などは分かりやすいエラーにする。`option (ddd.v1.context)` のない `.proto` は読まない（ハッシュにも数えない） | buf / protoc はこの環境になく、Web（ブラウザ）でも読みたい。オプションの定義（`ddd/v1/options.proto`）と `buf.yaml` を一緒に書き出すので、buf でも読める |
| 名前の対応 | rpc 名のスネークケースが flow / query の名前。enum の値は接頭辞を外して小文字にしたもの。0 番の値は読まない。戻せない名前はオプション（`(ddd.v1.use_case).name`、`(ddd.v1.value)`）で明示 | protobuf と buf lint の慣習（`ORDER_STATUS_OPEN`、`_UNSPECIFIED = 0`）に合わせつつ、モデルの名前を失わない |
| 説明 | 宣言のすぐ上のコメント（空行なし）が説明。説明を書く場所は1か所 | protobuf の慣習と同じ。説明が2か所にあると食い違う |
| flow の引数 | `flow place_order(order_id, at)` と request のフィールド名を並べ、`.proto` と照合する（型は `.proto` だけ） | `.flow` を読むだけで入力が分かるようにしつつ、型の定義を1か所に保つ |
| `create` か `let` か | `let x = Name.member(...)` は `Name` が集約なら `create`、それ以外は `let` | 書き方を増やさずに、YAML の手順と1対1にするため |
| オプションの検査 | 知らない `ddd.v1` オプションと、入れ子を含むオプションの知らないフィールドはエラー（YAML の `unknown-key` と同じ） | 綴りの誤りが黙って無視されると、`authorize { permisions: [...] }` が「認証済みなら誰でも」に変わるなど、権限が広がる |
| 構文の誤りがあるとき | ファイルをまたぐ照合（rpc と flow の対応、シナリオの持ち主など）を出さない | 読めなかったファイルにある宣言を「ない」と報告すると、誤りが連鎖して本当の原因が埋もれる |
| 生成物の `model_sha256` | すべてのソースをパスの順につないだものの値 | どのファイルを変えても「別のモデルから生成した」と分かるようにするため。YAML から移ると、生成物はマニフェストだけ1回更新される |
| Web エディタ | 保存するのは YAML のまま。「複数ファイル形式…」のダイアログでファイルごとに編集でき（入力のたびに検証）、YAML に変換してモデルに反映する。ZIP の書き出し・読み込みもできる | Web の操作（ボードの反映、アーキテクチャ図、同期パネル、Inspector）はすべて YAML の構造的な編集（`applyEdits`）なので、保存の形式は1つに保つ |
| 名前の一括変更（LSP） | エラー・enum・値オブジェクト・集約・エンティティ・イベントと、ガード・ファクトリ・操作・Extension point を、すべてのファイルで字句（識別子のトークン、`.proto` の型名の文字列、YAML の参照するキー）単位で書き換える。結果を検証し、新しいエラーが出るなら変更しない。フィールドと enum の値は対象外 | フィールド名や enum の値は別の要素と同じ名前になりやすく、字句の置き換えでは取り違える |

### 意図して採用しなかったもの

| 案 | 理由 |
|---|---|
| すべてを `.proto` のオプションで書く | 不変条件や手順がオプションの中の文字列になり、YAML より読みにくい（比較ページで確認した） |
| 手順を Python / TypeScript で直接書く | 1つのモデルから両方の言語を生成できなくなり、シナリオからのテスト生成や静的な検査もできなくなる |
| 読み込み側で `.proto` の response を読む | 戻り値の型は手順の `return` から決まる。response は契約の記述として書き出すだけにした |

### 制限

- `.proto` の契約は、TypeScript target の `connect: true` で Connect プロトコルとして出す（§25）。HTTP API（REST）の JSON は今までどおりで、protobuf JSON とは別の形（enum の値、`Integer` が数）のまま。
- response のメッセージは読まないので、`return` と食い違っても検査しない。
- LSP: 補完は名前とキーワードだけ（式の型に応じた補完はない）。フィールドと enum の値は一括変更できない。開いていないファイルがディスクで変わったときは、どれかのファイルを開くか編集するまで再検証しない。
- Web で複数ファイル形式を編集して反映すると、`.proto` / `.domain` / `.flow` の説明でないコメントは失われる（保存は YAML のため）。
- YAML のコメントは、設定とシナリオでは同じ場所に残る。`.proto` / `.domain` / `.flow` では、近くの宣言の上に、説明と区別された `//` コメントとして残る。
- `ddd migrate --split` はフィールド番号を 1 から振る（YAML の `number` があればそれ）。その後の番号の互換性は `buf breaking` で検査する前提。`.proto` で書いた番号は IR（`FieldIR.number`）に載り、生成する `.proto` と Connect の codec も同じ番号を使う。

## 25. Connect プロトコル（`generation.typescript.api.connect`, 2026-10-13）

§24 の `.proto` の契約を、生成するサーバーで実際に出せるようにした。設定と動きは docs/10 §1.2 にある。

### 決定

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

### 確かめたこと

- 生成器のテストで、4 つのモデル（クエリ、エンティティと Decimal、String / Integer の識別子、セキュリティ）を Connect つきで生成し、`tsc --strict`・生成テスト・Prettier・typescript-eslint（strict-type-checked）に通す。Python でも 4 つのモデルを Connect つきで生成し、pytest・mypy `--strict`・ruff（check と format）に通す。
- Python の WSGI アプリを `wsgiref` で実際に起動し、公式の Connect クライアント（TypeScript）から実際の HTTP で呼ぶテストがある（generator の `python-connect.test.ts`）。JSON とバイナリ、POST と GET、エラーのコードと `ddd-error-code` を確かめる。
- Python のサンプル `examples/cleaning-platform` も `generation.python.connect` を有効にした。顧客所有のテスト `tests/custom/test_connect_app.py` が、Use case とクエリを JSON・バイナリ・GET で呼ぶ。
- サンプル `examples/cleaning-platform-ts` は `connect: true` にした。顧客所有のテスト `tests/custom/connect-interop.test.ts` で次のことを確かめている。
  - 公式の Connect クライアント（`@connectrpc/connect-web`、JSON の codec）が、生成した `generated/proto/` を `buf build` で読んだ記述子で、生成したハンドラを呼ぶ。
  - Use case（値オブジェクトと Timestamp）、クエリ（enum と int64、POST と GET、JSON とバイナリ）、エラー（unauthenticated・invalid_argument・failed_precondition と `ddd-error-code`・unimplemented）が正しく往復する。
  - 生成した型付きのクライアント（`createConnectClient`）が、JSON とバイナリで Use case・クエリを呼び、ドメインのエラーをそのクラスで受け取り、集約の読み込みは HTTP API に送る。
- `generated/proto/` は `buf build` / `buf lint` を通る（buf があるときのテスト）。

### 制限

- rpc は unary だけ（モデルにストリーミングの rpc がないため）。Connect の gRPC / gRPC-Web プロトコルは出さない（Connect プロトコルだけ）。
- 集約を識別子で読むエンドポイント（`GET …/:id`）は契約に rpc がないので、Connect では出さない（型付きのクライアントは HTTP API に送る）。
- Python の WSGI アプリは同期（WSGI）。ASGI 版はない。

## 26. AI 進行役（ディスカバリーボードのチャット, 2026-10-14）

EventStorming のワークショップを、AI がチャットで進行する（docs/11 §4「AI 進行役」）。

### 決定

| 決めたこと | 内容 | 理由 |
|---|---|---|
| 何を根拠に進行するか | 毎回、いまの段階（`WORKSHOP_PHASES` の目的・問いかけ・使う付箋）、その段階の自動のチェックの結果（済んだか・該当する付箋）、ボードのヒント（`analyzeBoard`）、ボードの内容を渡す（core の `facilitatorBrief`） | 自由な雑談ではなく、「進行」タブと同じ段階とチェックに沿って、足りない所を尋ねる進行役にするため。段階とチェックは決定的に計算でき、AI に判断させる必要がない |
| AI ができること | 返答の文、付箋の案（最大8枚）、次の段階の提案、話題の付箋、返答の候補（最大4つ）を構造化した JSON で返す。ボードは変えない | 「候補は提案であり、決めるのはチーム」（§1）と同じ。付箋の追加と段階の切り替えは、人がボタンを押したときだけ |
| 付箋の案の検証と配置 | サーバーが core の `placeSuggestions` で、AI の JSON を型で決めつけずに読む。配列でない答え・オブジェクトでない案・未知の種類（`constructor` などの名前も含む）・未知の付箋への配置・空の文を落とし、9枚目からも落とす（`MAX_SUGGESTIONS` = 8）。隣の付箋（または同じ返答の前の案）の横に、空いている場所を探して置く。`near_item_id` が空なら時系列の右端に置く。ボードの「AI に付箋を提案してもらう」（docs/11 §3）も同じ関数を使う | 空のボードから始められるようにし、「アクター → コマンド → イベント」の連なりを一度に提案できるようにする。案を受け入れると、続く案の矢印が新しい付箋につながる（`retargetGhosts`） |
| 会話の保存先 | ブラウザの localStorage に、ボードごとに最新80件。毎回の要求で会話を送る | ボードの JSON に入れると、保存の上限・同時編集のマージ・正規化に会話が混ざる。共有に必要な段階とタイマーはすでにボードにある。チームで使うときは進行役の画面を共有する |
| システムプロンプト | 進行役だけは DSL リファレンス（docs/10）を渡さず、短い専用のもの（`FACILITATOR_SYSTEM`）にする | 進行には DSL が要らない。実際に試すと、リファレンスの例（清掃スタッフの招待）に引っぱられて、返答の候補に関係のない業務が出た。入力が短くなり返答も速くなる |
| モデルと速さ | 提案と同じモデル（予測用の速いモデルではない）、effort は low | 問いかけの質には大きなモデルが要る。対話なので、深く考えさせて待たせるより短く返すことを優先する |
| 上限 | 1回の会話は80件・1件6000字・新しいメッセージ2000字まで。AI のレート制限・待ち行列は他の AI 呼び出しと共通 | 1回の要求の大きさと費用を抑える |

### 確かめたこと

- サーバーのテストで、AI がオフなら 403、上限を超えると 413、未知の付箋への配置・未知の種類・いまと同じ段階・未知の段階が落ちることを確かめる。進行役に段階・チェック・会話・新しいメッセージが渡ることも確かめる。
- プロンプトのテストで、会話が user / assistant の交互になること（同じ側の連続はまとめ、最初が進行役なら開始の行を足す）、ボードと段階が最後のメッセージに入ることを確かめる。
- core のテストで配置（空のボード・連なり・場所の重なり）を、web のテストで連なった案をまとめて追加したときの矢印を確かめる。

### 制限

- 会話はほかの人の画面に出ない（ブラウザごと）。
- 進行役は付箋の位置を細かく整えない（時系列の並べ替えは人が行う）。

## 27. 状態の網羅検査とプロダクトマネージャーのレビュー（2026-10-14）

仕様を詰める段階で、形式手法の言語（TLA+・Alloy・Quint）を新しく覚えなくても、いまの DSL から「どの手順でも壊れないか」「業務として正しいか」を確かめられるようにする。

### 決定

| 決めたこと | 内容 | 理由 |
|---|---|---|
| 状態の取り出し方 | Aggregate の enum のフィールドで、Factory か Operation が設定するものを状態とする。DSL に状態機械の書き方は足さない | 状態はすでに enum・Factory・`changes`・`require` に書かれている。書き方を足すと二重の定義になり、ずれる |
| ガードの評価 | 状態ごとに 3 値（成り立つ・成り立たない・わからない）で評価する。状態のフィールドだけを知っていて、ほかのフィールド・引数・時刻はわからないとする。「成り立たない」と決まる状態だけを除く | シナリオの値の評価（`evaluateOnValues`）は、無いフィールドを null として読む。そのまま使うと `accepted_at != null` が偽に決まり、たどり着ける状態を誤って消す |
| 警告にするもの | たどり着けない状態（`unreachable-state`）と実行できない操作（`never-enabled-operation`）だけ。終わりの状態や、どの状態でもできる操作は警告にしない | 終わりの状態（受諾済み・取り消し済み）は普通にある。どの状態でもできる操作が正しいかは業務で決まるので、PM への質問にする |
| テスト用モデル | 警告が出た 3 つ（`queries`・`security`・`secure-queries`）に、その状態にする操作を足した | どれもシナリオやクエリにその状態が出てくるのに、なる手順がなかった（本当の抜け） |
| PM への質問の作り方 | モデルから決定的に作る（AI は使わない）。文ごとにモデルの答え（はい・いいえ・モデルにない）、根拠、違うときの直し方、YAML の場所を持つ | 同じモデルからは同じ質問が出て、回答をあとから照らし合わせられる。答えが違えば、どこをどう直すかまで示せる |
| モデルにないことの質問 | 組織の親子関係・データの削除・複数の組織への所属は、モデルが答えられない（`undefined`）質問として出す。「はい」でモデルに足すものとして数える | 平らなテナントには組織の階層の置き場所がない。「組織長は配下の組織を見られるか」のような問いは、モデルにない前提を見つけるためにある |
| 文の向き | 「はい」が正しい文と「いいえ」が正しい文を混ぜる（例: 別の組織の招待を見られる → いいえ） | 全部に「はい」と答えて終わらないようにする |
| モデルの答えを隠す | 質問票と画面は、既定でモデルの答えを見せない | 先に見せると、それに引っぱられる（アンカリング） |
| 回答の保存 | サーバーの `review_answers`（プロジェクト・質問 ID ごと。答え・メモ・答えたときの文・答えた人・日時）。編集者と所有者が答え、閲覧者は見る | PM の最終判断をチームで共有し、あとから誰が決めたかをたどれるようにする。モデル（YAML）とは別に持つので、版を増やさない |
| 質問の ID | 分類と要素の名前から作る（`access:staff:CleaningStaff.revoke_invitation`） | ほかの所を編集しても回答が残る。名前を変えた要素は別の質問になる（前の回答は「使われなくなった回答」として見える） |
| 推測する参照 | `<aggregate>_id` という名前の UUID は、その Aggregate を指すものとして質問する（根拠に「名前から推測」と書く） | 別の Aggregate を ID で指す書き方が多く、`Ref[...]` だけでは関係の質問が抜ける |

### 確かめたこと

- core のテストで、状態の取り出し（サンプルの招待: 最初は pending、受諾と取り消しは pending のときだけ、受諾済み・取り消し済みは終わり）、ほかのフィールドを「わからない」とする評価、両立しない複数のガード、引数から来る状態、Factory のない Aggregate を確かめる。
- core のテストで、サンプルとテスト用モデルの質問とモデルの答えを確かめる。たとえば、別の組織の招待は見られない（いいえ）、staff は取り消せない（いいえ）、候補者は自分宛てのときだけ受諾できる、`ordering` ではキャンセル済みの注文も配達済みにできる（`deliver` に require がない。PM に確かめる発見）、`count(lines) <= 50` は明細の上限、`not is_empty(lines)` は明細が 1 つ以上。
- CLI のテストで、質問票・`--key`・`--template`・`--answers`（違う答えで終了コード 1、知らない ID と yes / no 以外は警告）を確かめる。サーバーのテストで、保存・変更・取り消し、入力の検査、閲覧者の 403、別のワークスペースの 404、プロジェクトの削除で回答も消えることを確かめる。
- ブラウザで、回答・直すものの表示・絞り込み・モデルの答えの表示・メモ・再読み込み後も残ること・「モデルで見る」で YAML の該当行に移ることを確かめた。

### 制限

- ガードの評価は、状態のフィールドと enum の値の `==` / `!=`（と and / or / not）だけを見る。数や時刻の条件は「わからない」とし、その操作は「できうる」として扱う。
- 状態を変える手段は Operation だけとみなす（手書きのコードやデータの移行で変わる状態は見ない）。
- 質問の文は日本語だけ。`description` がない要素は名前で出る（説明を書くほど読みやすくなる）。
- 一意かどうかの質問は、名前が email・code・number・slug・username・login のフィールドだけに出す。

## 28. フロー図のレビューと、図からの `.flow` の編集（2026-10-20）

`.flow` の手順を人が読める図にし、プロダクトマネージャーなどに「この流れで合っているか」を確かめてもらう。図の上で手順を直せるようにする。

### 決定

| 決めたこと | 内容 | 理由 |
|---|---|---|
| 図の種類 | Use case とクエリはシーケンス図、イベントのつながりはフローチャート | 手順は「誰が誰に何を頼み、どこで止まるか」の順番が要点で、シーケンス図がそのまま表す。イベントの連鎖は順番より「何が何を起こすか」なので、つながりの図にする |
| 図の列（どこで何をするか） | アーキテクチャのコンテナ（docs/09 §23）と同じ条件で決める（API の有無、セキュリティ、PostgreSQL、イベント配信、ほかのコンテキスト）。手で配置を書く場所は足さない | 生成されるものと図が一致する。配置を自由に書けるようにすると、生成物と違う図が描ける |
| 止まる所 | `load` の not_found、`authorize` のロールと `allow_if`、Operation・Factory の `require` のガード、保存の競合（楽観的ロック）、`fail` を、条件つきの枠と ✕ の矢印で描く | レビューで一番見落としやすいのは「どこで止まるか」。モデルが知っている止まり方はすべて出す |
| 条件の言葉 | PM の質問（§27）と同じ言い換え（null の確かめを省く、読み込んだ変数を集約の名前で呼ぶ）。言い換えられない式はそのまま出す。言い換えは `conditions.ts` に分けて、質問と図で共有する | 質問と図で同じ条件が違う言葉にならないようにする |
| 描き方 | Web は自前の SVG（列と行の配置、文字幅は CJK を 2 倍で見積もる）。Markdown と CLI は Mermaid | Web に Mermaid を入れると 1 MB を超える。自前なら色・フォント・ダークモードを画面とそろえられ、外へ何も読み込まない。Mermaid はほかのツールに貼るための形式として出す |
| 図への回答 | 質問の分類 `flows` に、図ごとの質問として入れる。ID に図の中身の指紋（FNV-1a、YAML の場所は含めない）を付ける（`flow:CleaningStaff.accept_invitation:3fa9c2d1`） | 回答の保存・直すもの・使われなくなった回答の仕組みをそのまま使える。図が変わったら、前の「はい」は見ていない図への答えなので、新しい質問にする |
| 編集の単位 | `.flow` の 1 ブロック（flow・query・policy）。`.flow` の文法で書き、複数ファイル形式の読み込み（`validateModelFiles`）で読み戻す | 手順の書き方を 2 つ作らない。読み戻しを `.flow` ファイルと同じ道にすると、意味も誤りの出し方も同じになる |
| YAML への書き戻し | ブロックが決めるキーだけ、意味が変わったものだけを `applyEdits` で書く。変わらない値は元の書き方（`return: true`、キーの順番、省略された既定値）を残す | YAML のコメントや並びを壊さない。空白を変えただけの適用で YAML が変わらない |
| 名前と入力 | ブロックの名前・種類・入力の名前は変えられない | 名前は質問や回答の ID、入力は `.proto` の request に結び付いている。名前の変更は F2（名前の一括変更）で行う |
| 編集と回答の関係 | 図と編集は編集中のモデルから、回答は保存したモデルの図にだけ | 保存していない図に答えると、ほかの人が見られない図への回答になる |

### 確かめたこと

- core のテストで、参加者の並び、手順の順番と止まる所、ポリシーだけが動かす Use case、分岐、クエリの条件の言葉、イベントのつながり（コンテキストをまたぐ、反応のないイベント）、Mermaid の文を確かめる。
- core のテストで、ブロックの書き換えを確かめる。
  - すべてのテスト用モデルのすべてのブロックで、空白だけ変えて適用すると YAML が変わらない。
  - 手順を足すと、足した行だけが YAML に増える。
  - ポリシーの引数とクエリのページ数を変えられる。
  - 書き方の誤り・知らない変数はブロックの中の行で返り、名前の変更とブロック 2 つは断られる。
- すべてのテスト用モデルとサンプルの図 55 枚の Mermaid を、Mermaid 11.4.1 の `parse` で読めることを確かめた（`;` `#` `"` を含む文字も）。
- ブラウザで次を確かめた。
  - イベントのつながり図とシーケンス図の表示。
  - 「図で見る」での移動。
  - フローの書き換えで、誤り（行の印と「3 行目: Unknown domain error … Did you mean …」）、適用、図の描き直しが動くこと。
  - 保存前は回答できないこと、保存後に回答でき、回答が保存されること。
  - ポリシーを図から開けること。

### 制限

- 図は手順をそのまま描く。集約の中の Invariant（いつも成り立つ条件）は、どこで破れるかを図に出さない（§27 の質問で確かめる）。
- 拡張ポイント（外部システム）への問い合わせは、ガードや式の中にあるため図の列にならない。
- 図の配置は自動だけで、手で動かせない（アーキテクチャ図と違う）。

## 29. 形式検証: Z3 の証明と反例、プロパティテスト、Lean の証明、振る舞いの差分（2026-10-24）

Anthropic の「LLM-Scaled Formal Verification」（2026-10）の考え方を、この生成器の規模に合わせて取り入れる。記事は、既存のテスト（fuzz テスト）を仕様にして「どの入力でも落ちない」を Rocq で証明し、Claude が証明を書き、証明器が確かめ、人は定理の文と前提だけを見る、という分担をとる。抜け道（定理を通すためにプログラムを変える）を見張り、「検証済み」が「バグがない」ではないことを前提として書き出す。ここでは、モデル（DSL）が仕様、Aggregate の Factory と Operation が証明の対象、生成したコードはテストで追う。

### 決定

| 決めたこと | 内容 | 理由 |
|---|---|---|
| 何を証明するか | Factory・Operation ごとに、断る理由になるチェック（新しい状態の Invariant とフィールドの制約、変更が組み立てる値オブジェクト・エンティティの制約と Invariant、イベントの値で組み立てる値オブジェクト、0 で割るかもしれない割り算）を 1 つずつ「`require` を満たすなら、このチェックが最初に失敗するチェックになることはない」という義務にする。成り立てば証明、成り立たなければ反例（具体的な値） | 生成するコードは、Invariant を破る変更を例外で断る。だから「Invariant は守られる」は自明で、知りたいのは「どの操作が、どの状態と引数で、どのルールに断られるか」。それが業務として正しいかを PM に聞ける（§27 の質問に足す） |
| 前の状態 | 生成するコードが確かめる Invariant（ルートはすべて、値オブジェクト・エンティティは construct のものだけ。transition だけのものはどこでも確かめないので仮定しない）と制約を満たし、状態のフィールドが §27 の「たどり着ける値」のどれかである任意の状態（帰納的な検査） | Factory から何手でも行ける状態を全部並べることはできない。代わりに「成り立っている状態から 1 手」で調べる。たどり着けない状態からの反例が出ることがあり、それは Invariant が足りないことを示す（下の「手順」で区別する） |
| ソルバー | Z3（npm の `z3-solver`、WebAssembly）を Bun の中で使う。新しいパッケージ `packages/verify` に置き、core と Web には入れない | 34 MB の WebAssembly を Web に載せない（ブラウザでは SharedArrayBuffer も要る）。CLI とサーバーで動けば足りる |
| Z3 への渡し方 | 式を SMT-LIB 2 の文字列で組み立て、`Z3_eval_smtlib2_string` で評価する。Z3 の JavaScript のオブジェクトを作らない | 高レベル API のオブジェクトは JavaScript のガベージコレクタが解放し、その解放が Z3 のワーカースレッドの `check` と競合して、Bun では WebAssembly のメモリ違反で落ちた（6 回に 1 回ほど）。文字列だけなら競合がない。各義務は単独の SMT-LIB のスクリプトとして書き出せる（`ddd verify --smt2`）ので、別のソルバーで確かめ直せる |
| 値の表し方 | Integer は整数、Decimal は有理数（`decimal_places` は `is_int` で守る）、日時・期間はミリ秒の整数（Date は 1 日の倍数）、String・UUID・Ref は「同じか違うか」を表す整数と長さの関数、enum は番号、Optional は null の印と値、値オブジェクト・エンティティはフィールドの組。`round` は half-up を整数で正確に表す。割り切れるとは限らない割り算（割る数が 2 と 5 だけでできた定数でない）は、正確な商から 28 桁目の半分以内のどれかの値。割る数が 0 になりうる割り算は、ConstraintViolation のチェック。大文字・小文字への変換は長さを保たない（ß → SS）。`length()` は文字数（コードポイント。両ターゲットとも同じ） | 生成するコード（decimal.js・Python の Decimal は 28 桁で丸める）が実際に出しうる値をすべて含むように表す。含めすぎると反例が出すぎるが、含め足りないと「証明」が生成したコードについて嘘になる。足し算・掛け算の丸め（28 桁を超える値）は表さず、前提に書く |
| リスト | 要素ごとに「ある・ない」の印を持つ枠の並び。`append` は枠を 1 つ足す、`remove_where` は印を消す、`replace_where` は枠ごとに置き換える。言語のリスト関数はどれも順番によらないので、これで正確に表せる。枠の数は既定 2、証明できたものは、モデルがリストの大きさと比べる数（`count(lines) <= 50` → 51、`max_items: 3` → 4。ルートのフィールドだけでなく、値オブジェクト・エンティティのフィールドと引数も。リストの引数はルートのいちばん大きな数）まで増やしてもう一度調べる（上限 60）。示す上限は、その義務で使ったリストのうちいちばん少ない枠の数。大きな枠で調べ直すのは、小さな枠で証明できたものと成功するかどうかだけ | 長さが決まっていないリストは SMT では扱いにくい。小さな枠で反例を速く見つけ、上限の付近（51 行目の追加）だけは大きな枠で確かめる。上限のない証明は Lean で行う（下） |
| チェックの順番 | 生成するコードと同じ順（require の中の割り算 → 変更が組み立てる値 → フィールドの制約 → construct の Invariant → transition の Invariant → イベントの値）。チェックは 1 回ずつ並べ、同じチェックが 2 回出る（変更とイベントで同じ値オブジェクトを組み立てる）ときは、どちらかが「最初に失敗するチェック」になれば反例。義務はそのチェックより前のチェックが通ったことだけを仮定する | 反例のときに実際に出るエラーが、そのチェックのエラーになる。だから反例はそのままシナリオ（`then: raises`）にできる |
| 反例の手順 | 反例ごとに、Factory から最大 2 つの操作のあと、その操作でそのチェックが破れる道を探す（1 問 1 秒、全体 8 秒まで）。見つかれば「手順: open → add_line → apply_discount → remove_line」を付ける | 業務で起きる反例と、たどり着けない状態からの反例（Invariant が足りない）を分けて見せる。PM には、たどり着ける反例を先に聞きたい |
| 成功しない操作 | ガードとチェックを全部満たす状態と引数がない操作は警告 `never-succeeds` | §27 の「実行できない操作」は状態だけで判断する。こちらは値まで見る |
| レビューへの載せ方 | 反例ごとに「〜をするとき、〜を守れなくなることがあり、そのときは〜で断られる」を質問（分類「断られる場合（Z3 の反例）」、モデルの答えは「はい」）。根拠に反例の値と手順。証明できたものは質問にしない | 定理の文（Invariant）は §27 で「いつでも〜が成り立つ」として聞いている。新しく聞くべきは「その結果、ここで断るのは正しいか」。いいえなら、ガードを足して先に理由を示すか、changes を直すか、起きない状態なら Invariant を足す |
| 結果の ID | `proof:<Context>.<Aggregate>.<操作>.<チェック>:<指紋>`。指紋は、その義務の単独の SMT-LIB スクリプト（仮定する Invariant・制約・正規化・イベントの値まで含む）とエラーの名前から作る | 回答はその定理の文に対してのもの。文が変われば新しい質問になり、式の書き方（空白）だけを変えても回答は残る（フロー図の ID と同じ考え方） |
| 反例からシナリオ | 「シナリオとして足す」で、反例を Aggregate のシナリオ（given・when・then: raises）としてモデルに足す。制約（ConstraintViolation）と最初の状態の義務は対象外 | 反例が回帰テストになる。生成器のテストで、注文モデルの反例 11 個をすべてシナリオにして、生成した TypeScript と Python のテストが通る（予測したエラーを実際に出す）ことを確かめている。Z3 の表し方と生成器がずれていれば、ここで落ちる |
| サーバー | `GET /api/projects/:id/proofs?version=n` が保存された版を証明する。結果はモデルの本文の SHA-256 ごとに覚える（50 件まで。証明は本文だけで決まるので、同じ本文の別の版・別のプロジェクトは証明し直さない）。証明は同時に 1 つ、待ちは 4 つまで（あふれたら 429 `busy`）、1 つのプロジェクトは 1 つずつ。サーバーは `verifyModel` に全体の時間 `deadlineMs`（`DDD_PROOF_BUDGET_MS`、既定 60 秒）と `AbortSignal` を渡す。使い切ると残りの義務を「不明（時間切れ（全体））」にして、レポートに `partial` を付けて返す。Z3 で実行中の問い合わせは止められないので、さらに猶予（予算と 5 秒の短いほう）を過ぎたら `timeout` と答える。失敗・時間切れ・`partial` の結果は覚えない。実行中の証明は覚えから追い出さない。`DDD_PROOFS=off` で止められる | 証明は数秒かかる。版は変わらないので一度でよい。閲覧者も見られる（質問と同じ） |
| プロパティテスト | `generation.property_tests: true` で、Aggregate ごとにランダムな Factory・Operation の列を流すテストを生成する（Python は Hypothesis の RuleBasedStateMachine、TypeScript は fast-check）。呼び出しは成功するか、モデルがその呼び出しに宣言したエラー（ガードのエラー、破りうる Invariant のエラー、組み立てる値の Invariant のエラー、ConstraintViolation）を出すかのどちらか。それ以外の例外（クラッシュ・宣言していないエラー）で失敗する | 記事の「fuzz テストが落ちない」の生成版。証明はモデルの上、テストは生成したコードの上で、同じ仕様（モデル）を確かめる。実際、注文モデルで `place` の `OrderPlaced` に組み立てる `Money` が通貨 3 文字の制約で断られる（ConstraintViolation）ことをプロパティテストが先に見つけ、それを受けて Z3 にもイベントの値のチェックを足した |
| 値の作り方 | フィールドの制約の範囲で作る（文字列の長さ、数の範囲、桁数、pattern は `from_regex` / `stringMatching`）。文字列は少数の候補（"aaa"・"bbb"、モデルの文字列の定数、長さが変わる大文字・小文字の変換 "ß"・"İ"、UTF-16 で 2 単位の "😀"、前後に空白のある " a "）を混ぜ、整数はモデルの定数の前後を混ぜる。組み立てに失敗した値オブジェクトはその手順を飛ばす | 同じ通貨・同じ行番号のような「等しい値」がランダムな文字列ではまず出ない。境界の値（50・51・99・100）も出にくい |
| オプトイン | 既定では生成しない。Python は `hypothesis`、TypeScript は `fast-check`（scaffold の package.json に足す）が要る | 依存が増える。既存のプロジェクトのテストが急に失敗しないようにする |
| Lean の証明 | `ddd verify --lean <dir>` が、Z3 がリストの上限つきで証明したもの、または決められなかったものを Lean 4 の定理として書き出す（Aggregate は structure、Invariant・制約・ガードは命題、操作は関数）。`--prove` で Claude Code（print モード、道具なし）に証明を書かせ、Lean で確かめる。Lean の誤りは 3 回まで返して直させる | 上限のない証明（リストが何個でも）は SMT では難しく、証明支援系の仕事。記事と同じく、証明はモデルが書き、確かめるのは Lean。依存は Lean の core だけ（Rat・List・String）で、Mathlib を落とさない |
| 抜け道の封じ方 | 定義と定理の文はこちらが書き、証明の文だけを受け取って `sorry` の位置に入れる。`sorry`・`admit`・`axiom`・`native_decide`・`set_option`・属性、コマンドのキーワード（`instance`・`def`・`attribute`・`open`・`notation`・`macro` など）、`#` のコマンド、引用、メタプログラミング（`run_tac`・`Lean.`・`IO.`）を含む証明は Lean に渡す前に断る。最後に `#print axioms` で、標準の公理（propext・Classical.choice・Quot.sound）以外に頼る証明を失敗にする（定理の完全な名前の行を読む）。Claude Code は `--safe-mode`（CLAUDE.md・メモリ・スキル・プラグイン・フックなし）で動かし、環境変数は認証に要るものだけ渡す | 記事の「定理を通すためにプログラムを変える」に当たるのは、文や定義を変えること。それができない形にした。`native_decide` はコンパイルしたコードを信じる公理を足すので受け付けない。証明の中のコマンドは戦術の並びを終わらせ、同じファイルのあとの定理の意味を変える宣言（`instance` など）になりうる。メタプログラミングは Lean が確かめる間にコードを動かす |
| 振る舞いの差分 | `behaviorChanges(before, after)`（core）が、2 つのモデルの振る舞いの違いを並べる。検査を緩める変更（Invariant・ガード・シナリオ・期待するエラー・fail の削除、式や fail の前の `if` の条件の変更、制約を緩める、必須を外す、公開範囲・ロール・権限を広げる、クエリの principal や値による行の絞り込みを外す、rate_limit を緩める・外す、状態をまたいでできる操作が増える）を `weakens` として先頭に出す。操作の `changes`・Factory の `fields`・enum の値・Invariant のエラー・use case の手順・クエリのシナリオの期待の変更は、緩めるとはせずに並べる。AI の提案ダイアログに出し、CLI は `ddd changes <before> [model] [--check]` | 記事の「パッチがどの入力の振る舞いを何個変えたかを示させ、すべてのパッチを記録する」。AI に「検査を通して」と頼むと、検査そのものを緩めることがある。テキストの差分では見落とすので、意味で並べる。CI で `--check` にすれば、緩める変更は理由なしに入らない |

### 確かめたこと

- verify のテスト（16。Lean を使う 1 つは `DDD_LEAN` があるときだけ）: 注文モデルで、定数だけの Factory は上限なしで証明。`remove_line` × 割引の上限は反例で、手順 `open → add_line → apply_discount → remove_line` が見つかる。`add_line` × 割引の上限はリスト 51 個まで証明、51 行目の追加は反例。値オブジェクトの Invariant（数量 100）、負の割引率、たどり着けない反例（open の注文に返金額がある）に手順が付かないこと、ID が同じモデルで同じこと、質問と Markdown、`decimal_places` の定数は証明・制約のない引数は反例、成功しない操作の警告、全テスト用モデルで「対象外」が出ないこと。
- 「証明」が生成したコードより多くを言わないこと（`packages/verify/test/soundness.test.ts` と fixtures）: エンティティの transition だけの Invariant を仮定しない、イベントの値オブジェクトは状態の Invariant のあと、リストの引数も上限まで増やす、`x / 3 * 3` は `x` にならない、0 で割る、`upper` で長くなる。どれも直す前は「証明」で、生成した TypeScript がそのエラーを出していた（2026-12 のレビュー）。`length()` が UTF-16 の単位を数える件は、生成する TypeScript をコードポイントで数えるように直したので、証明の側の幅（文字数の 2 倍まで）と Lean で書き出さない扱いは外した。
- 4 回続けてテストを流して、Z3 が落ちないこと（SMT-LIB 化の前は、同じテストで落ちた）。
- 生成器のテスト: 注文モデルの反例をすべてシナリオにして、TypeScript（tsc --strict・bun test・ミューテーション）と Python（pytest・mypy --strict・ruff）が通る。
- プロパティテスト: Python は注文・kitchen-sink・security・tenancy・queries・secure-queries・identities・context-map で pytest・mypy --strict・ruff check・ruff format が通る。TypeScript は注文・kitchen-sink・security で tsc --strict・bun test、注文・kitchen-sink で typescript-eslint strictTypeChecked と Prettier が通る。宣言したエラーから 1 つ消すと、どちらも毎回失敗し（fast-check は縮めた手順を出す）、テストが本当に呼び出しを確かめていることを確かめた。Hypothesis の統計で、行の追加・返金などが成功する深さまで届いていることを見た。
- Lean: 注文モデルの 6 定理が Lean 4.35 で型検査を通る。決まった証明・`sorry`・誤った証明を返す偽の prover で、受理・拒否・失敗を確かめた。本物の Claude Code（`ddd verify --lean … --prove`）で 6 定理のうち 4 つ（`change_quantity` と `remove_line` が行数の上限と通貨の一致を保つこと。1 つは 2 回目）が証明され、Lean と `#print axioms` を通った（リストの長さに上限のない証明）。単価 × 数量の合計（Rat）を使う `add_line` の 2 つは 3 回とも失敗し、`sorry` のまま「未完了」になった。
- 振る舞いの差分: ガードを外す・Invariant を消す・式を緩める・失敗するシナリオを消す・制約を緩める・権限を足すがそれぞれ `weakens` になり、厳しくする変更はならないこと。CLI の `ddd changes --check` が緩める変更で終了コード 1 になること。
- ブラウザ（作業用サーバー）で、「証明（Z3）」タブの表示、反例の質問が質問の一覧に出ること、「シナリオとして足す」でモデルに足されて検証が通ることを確かめた。

### 制限

- Z3 が見るのは Aggregate の Factory と Operation だけ。Use case（読み込み・保存・ほかの Aggregate・Extension point・時計）と認可は対象外（認可は §20〜22 の生成テストと §27 の質問で確かめる）。
- 文字列の中身（pattern・strip・lower）は見ない。Decimal の足し算・掛け算が 28 桁を超えて丸められる場合は表さない（割り算だけ丸めを表す）。リストを含む証明は上限つき（結果ごとに上限を示す）。時間切れは「不明」になる。
- 前の状態は「Invariant を満たす任意の状態」なので、業務では起きない状態からの反例が出る。手順の探索は浅い（2 手）ので、手順が付かない反例がすべてたどり着けないとは限らない（50 行の注文など）。
- プロパティテストは乱数で探すだけで、証明ではない。値の作り方は型と制約から決まり、モデルが知らない業務の値の偏りは知らない。
- Lean の定理は、Z3 が上限つきで証明したか決められなかった Aggregate の Invariant と制約だけ。割り切れるとは限らない割り算と、正規化する値オブジェクトの組み立てを含むコンテキストは書き出さない（Lean の Rat は生成するコードと値が違う）。文字列の `length()` は Lean の `String.length` と同じくコードポイントで数えるので書き出す。値オブジェクト・エンティティの Invariant、イベントの値は Lean に書き出さない。Rat の非線形な式（単価 × 数量の合計）は、core だけの Lean では証明が難しいことがある（失敗したものは `sorry` のまま「未完了」と出る）。
- 振る舞いの差分は、式の変更を「緩くなったかもしれない」として出す（含意を証明して緩いかどうかまでは決めない）。
- 手順の探索の時間は Aggregate ごとに 8 秒まで、各問いは 4 秒まで。義務の数には上限がないので、Aggregate と操作の多いモデルでは、保存した版ごとの最初の証明がサーバーで長くかかる（版ごとに 1 回だけ。全体の時間の上限はまだない）。負荷で時間切れになると、反例が「不明」になって質問から消えることがある（その回答は、レポートがある版では「使われなくなった回答」に出る）。
- `declaredErrors`（core。プロパティテストが受け付けるエラー、両方の生成器が使う）と Z3 のチェック（packages/verify）、Lean の文、生成器のチェックの順番は、それぞれ別に実装している。同じ規則（変更とイベントの値が組み立てる値、生成するコードが確かめる Invariant、ガード、制約）に従うが、1 つの「チェックの計画」から作ってはいない（ずれは verify の soundness テストのモデルで見張る）。
