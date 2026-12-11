# ADR 0023. アーキテクチャ図

- 日付: 2026-10-12
- 状態: 一部置き換え。L2 の条件は `generationFeatures(model, target)` を生成器と共有する（[ADR 0033](0033-service-plan.md)）。ドメイン図はアーキテクチャ図の段になった（[ADR 0031](0031-domain-diagram-as-architecture-level.md)）
- 元: docs/09 §23。本文の「§n」は docs/09 の節番号で、[索引](../09-implementation-decisions.md)から ADR を引ける

「アーキテクチャ全体を図にし、図として管理し、図から操作できるようにする」ために、検証済みのモデルから C4 風の3レベルのアーキテクチャを導く層（`packages/core/src/architecture.ts`）を足し、それを生成する文書（`ARCHITECTURE.md`、docs/product/05-generation-and-architecture.md §10）と Web の「アーキテクチャ」タブ（docs/reference/discovery-and-editing.md §9）の両方で使う。図はモデルから導くだけで、図だけの情報（意味）は持たない。持つのは配置（座標）だけ。

## 参照した資料と、適用

| 資料 | 要点 | 適用 |
|---|---|---|
| [The C4 model](https://c4model.com)（Simon Brown） | 抽象のレベルを分けて描く: System context（人と外部システムから見た全体）→ Container（別々に動く・配置する単位とその間の通信）→ Component（コンテナの中の部品）→ Code。要素には名前・種類・技術・説明を書き、線には「何をするか」と技術（プロトコル）を書く。表記（形や色）は自由だが凡例を付ける | L1 はコンテキスト（DDD の境界づけられたコンテキストを「システム」の内側の大きな部品として描く）・利用者・プラットフォームロール・外部システム。L2 は生成器が実際に作るもの（Web クライアント・HTTP API・Security・アプリケーションとドメイン・イベント配信・PostgreSQL・ID プロバイダ）で、線に `HTTPS JSON, Bearer JWT`・`SQL, tenant_id filter + RLS`・`JWKS (HTTPS)`・`in-process events` を書く。L3 はコンテキストごとの集約・Use case・クエリ・ポリシー・ポート・アダプタ。どの要素にも種類・技術・説明・バッジがある |
| Simon Brown「[Diagrams as code 2.0](https://dev.to/simonbrown/diagrams-as-code-2-0-82k)」・[Structurizr](https://docs.structurizr.com/) | 図ごとに描くのではなく、1つのモデルから複数のビューを導く（model-based diagramming）。同じ要素がビューごとに食い違わない。自動レイアウトと手動の配置を分けて持つ | 1つのモデル（DSL の YAML）から3レベルのビューを導く。要素 ID はビューをまたいで同じ（`ext:<Context>.<name>` は L1・L2・L3 で同じ ID）。配置はレベルごとに別に保存し、意味は持たない |
| [Mermaid: Flowcharts](https://mermaid.js.org/syntax/flowchart.html)・[Mermaid: C4 Diagrams](https://mermaid.js.org/syntax/c4.html)・[GitHub: Creating diagrams](https://docs.github.com/en/get-started/writing-on-github/working-with-advanced-formatting/creating-diagrams) | GitHub・GitLab・多くのエディタが Markdown の `mermaid` コードブロックを図にする。C4 の構文（`C4Context` など）は「実験的」と明記され、配置を制御しにくい。flowchart は `subgraph`・`classDef`・形（円柱・六角形など）・ラベル付きの線（`-->|"…"|`）が安定して使える。`end` などの語はノード ID に使えない。ラベルの `"` は `#quot;` のような実体参照にする | `ARCHITECTURE.md` は flowchart で書き、C4 の配色を `classDef` で、グループを `subgraph` で表す。ノード ID は `n_` で始まる `[A-Za-z0-9_]`、ラベルはいつも引用符で囲む。テストで Mermaid の構造（subgraph と end の釣り合い・ID の形・線の両端が宣言済み・引用符の対）を全フィクスチャで確かめる |

## 決めたこと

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

## 意図して採用しなかったもの

| 案 | 理由 |
|---|---|
| 図の上で集約や Use case を直接作る | 集約や Use case は不変条件・手順・シナリオがないと正しいモデルにならない。既存のフォーム（Inspector）と YAML に任せ、図はコンテキスト・関係・生成とセキュリティの設定・外部システムに絞った |
| Structurizr DSL / PlantUML の C4 を出力する | 追加の道具（サーバー・Java）が要る。Mermaid は GitHub でそのまま読め、draw.io / SVG / PNG の書き出しも Web にある |
| 配置をモデル（YAML）に書く | 座標の変更がモデルの差分とレビューを汚す（図のタブと同じく、配置は意味を持たないので別に保存する） |
| L4（コード） | 生成されたコードそのもの（生成プレビューへのリンクで足りる） |

## 制限

- 要素や関係の名前を変えると、そのレベルの保存した配置は失われ、自動配置に戻る（ID が名前から作られるため）。
- コンテキスト同士の線は、L1 で関係（`relationships`）だけを描く。モデルに書かれていない依存（共有の DB など）は描けない。
- 外部システムは拡張ポイントとしてだけ表す（拡張ポイントの説明を外部システムの説明として使う）。メッセージブローカーや実際のデプロイ（コンテナ・クラウドのサービス）は、生成しないので描かない。
- 図の上でできる操作は、コンテキストの追加、関係の追加・編集・削除、サブドメイン、生成ターゲット、HTTP API、セキュリティの足場、`tenancy.rls`、既定のレート制限、外部システム（拡張ポイント）の追加。
- 生成されるファイルへのリンクは、保存済みの版から生成したもの（未保存の変更は反映されない）。
