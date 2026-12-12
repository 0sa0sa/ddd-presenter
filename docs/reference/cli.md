# CLI（`ddd`）

`bun run ddd <コマンド>` で動かす。`ddd --help` が同じ内容を英語で出す。モデルの書き方は [dsl.md](dsl.md)、生成されるものは [generated-code.md](generated-code.md)。

モデルを省くと `./model.ddd.yaml`、なければ `./ddd.yaml` を読む。モデルは YAML のファイルか、`ddd.yaml` と `.proto` / `.domain` / `.flow` / `.scenarios.yaml` を置いたディレクトリ（[docs/reference/dsl.md §12](dsl.md)）。

## コマンド

| コマンド | すること | 主なオプション |
|---|---|---|
| `validate [model]` | モデルを検査する。エラーがあれば終了コード 1 | `--strict`（警告も失敗扱い。未検証のルール・使われないエラー・呼ばれない Extension point も警告）、`--format json` |
| `diff [model]` | 生成したら何が変わるかを出す | `--patch`（unified diff）、`--check`（生成物が古ければ終了コード 1。CI 用）、`--target python\|typescript` |
| `generate [model]` | 生成する（初回は `ddd.lock` を作る） | `--dry-run`、`--force`（手編集を破棄）、`--prune`（stale のファイルを削除）、`--update-lock`（`ddd.lock` の生成器の版か schema_version が違うと、これを付けるまで生成しない）、`--target python\|typescript`（モデルの `generation.target` を上書き）、`--format json`（`diff --format json` と同じ形に、書いた数 `written`・消した数 `pruned` を足す） |
| `rules [model]` | 名前の付いたルールの適用箇所とテスト | `--format json` |
| `review [model]` | プロダクトマネージャーに答えてもらう「はい／いいえ」の質問票（[docs/reference/discovery-and-editing.md §11](discovery-and-editing.md)） | `--key`（モデルの答えと根拠つき）、`--template`（回答を書き込む YAML）、`--answers <file>`（回答を読み、モデルを直すものを一覧にする。あれば終了コード 1）、`--flows`（フロー図の Markdown。docs/reference/discovery-and-editing.md §12）、`--proofs`（反例ごとの質問も足す）、`--format json` |
| `verify [model]` | Z3 で、各 Factory・Operation がガードを満たしたあとで Invariant や制約に断られうるかを調べる（証明か反例。docs/reference/discovery-and-editing.md §13） | `--smt2 <dir>`（各問いを SMT-LIB で書き出す）、`--depth n`（反例の手順を探す深さ、既定 2）、`--strict`（反例でも終了コード 1）、`--format json` |
| `verify [model] --lean <dir>` | 実験的。リストの上限つきで証明した結果を Lean 4 の定理として書き出す | `--prove`（実験的。Claude Code に証明を書かせ、Lean で確かめる。Lean の標準の公理だけを受け付ける）、`--lean-cmd "lean"` |
| `changes <before> [model]` | 別の版のモデルからの振る舞いの変化。検査を緩める変更に ▲ | `--check`（検査を緩める変更があれば終了コード 1）、`--format json` |
| `migrate [model]` | schema_version の確認（今は 1 だけ） | `--split`（複数ファイル形式に書き出す）、`--out <dir>`、`--force` |
| `init [dir]` | サンプルのモデルを作る | `--target typescript`、`--split`（複数ファイル形式） |
| `version` | 版を出す | `--format json` |

各コマンドは自分のオプションだけを受け付ける。ほかのコマンドのオプションや余分な引数は使い方の誤り（終了コード 2）。`--no-color` はどのコマンドでも使える。

## 終了コード

| コード | 意味 |
|---|---|
| 0 | 成功 |
| 1 | 検査のエラー、衝突、`--check` の差分あり |
| 2 | 使い方の誤り、`ddd.lock` の不一致 |
| 3 | ddd 自身の内部エラー（`DDD_DEBUG=1` でスタックトレースを出す） |

## ネットワーク

CLI はネットワークに接続しない。`verify` は Z3 をプロセスの中で動かす。`verify --prove` だけが Claude Code を呼ぶ。

## 実験的な機能

`verify --lean` と `--prove` は実験的（[ADR 0036](../adr/0036-keep-format-ts-lean-experimental.md)）。Lean 4 のツールチェーンが要り、`--prove` は Claude Code も要る。`bun run check` は Lean を動かすテストを「想定した飛ばし」として出し、`--strict` でもそれだけでは失敗しない。Lean を動かすテストは `DDD_LEAN=/path/to/lean bun test packages/verify` で走る。
