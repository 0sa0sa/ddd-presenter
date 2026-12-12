# サーバーの運用（Web）

Web のサーバー（`packages/server`）を動かすときの設定。使い方は [discovery-and-editing.md](discovery-and-editing.md)、決定の理由は [ADR 0011](../adr/0011-security-hardening.md)。

## 起動

- 開発: `bun run dev:server`（API、:4870）と `bun run dev:web`（Vite、:5173）を別々に起動する。ポートを変えるときは `PORT=4900 bun run dev:server` と `DDD_PORT=4900 bun run dev:web`。
- 1 プロセスで配信: `bun run build:web && bun run start`（http://localhost:4870）。
- 起動時に、追記だけのマイグレーションを DB に当てる（たとえば `version_artifacts` の追加と、ドメイン図の位置のアーキテクチャのレイアウトへの移動）。

ログインはユーザー名とパスワード。サーバーは既定で `127.0.0.1` だけで待ち受け、パスワードを持つアカウントがまだない間は、ユーザー名だけで入れる「開発用の簡易ログイン」も使える（最初のパスワード付きアカウントができると自動で無効になる）。アカウントを作ると個人ワークスペースができる。データは `packages/server/data/ddd.sqlite`（`DDD_DB` で変更可）。

AI の予測・提案を使うには、サーバーのマシンで Claude Code（`claude`）か Codex CLI（`codex`）にログインしておくか、`ANTHROPIC_API_KEY=... bun run dev:server` で起動し、ワークスペースの「設定」タブで使う AI を選んで有効にする（既定はオフ。オフでもローカルの予測は使える。docs/reference/discovery-and-editing.md §3）。

## セキュアに動かす

**ひとりで使う（既定）**: そのまま `bun run start`。`127.0.0.1` だけで待ち受けるので、ほかのマシンからは接続できない。初回は簡易ログインで入れる。右上のメニューからパスワードを設定すると簡易ログインは無効になり、以後はパスワードでログインする。

**チームで使う**: HTTPS の終端（リバースプロキシ）の裏で動かす。

`DDD_HOST=127.0.0.1 DDD_ALLOWED_HOSTS=ddd.example.com DDD_SECURE_COOKIES=1 DDD_AI_ADMINS=alice bun run start`

- `DDD_HOST`: プロキシと同じマシンなら loopback のまま。別マシンなら `0.0.0.0` など。
- `DDD_ALLOWED_HOSTS`: 利用者がブラウザで開くホスト名（DNS リバインディング対策の許可リスト）。
- `DDD_SECURE_COOKIES`: Cookie に Secure を付ける（HTTPS 必須）。
- `DDD_AI_ADMINS`: AI をオンにできる人（サーバーの API キー・CLI 契約を使うため）。

- loopback 以外で待ち受けるとき、画面からの登録は既定で閉じている。管理者が `bun run admin set-password <ユーザー名>`（パスワードは標準入力）でアカウントを作る。パスワードを忘れた人も同じコマンドで再設定できる。各自に登録させるときは `DDD_REGISTRATION=open` にする。ユーザー名は英数字と `.` `-` `_` `@` `+`（100 文字まで）で、メールアドレスも使える。
- ログインの失敗はアカウントと接続元のアドレスの組で数える（10 回で 15 分止まる。ほかの人の失敗で本人が締め出されることはない）。アドレスごとにログインと登録の回数にも上限がある。リバースプロキシの裏では `DDD_TRUST_PROXY=1` を設定し、プロキシが `X-Forwarded-For` に接続元を付け足すようにする（最後の値を接続元とみなす）。設定しないとプロキシのアドレスで数えるので、全員が同じ上限を分け合う。
- 会社の SSO（OIDC）を使うときは oauth2-proxy などの認証プロキシを前に置き、`DDD_TRUSTED_USER_HEADER=X-Forwarded-User` を設定する。このヘッダーの値をユーザー名として信頼するので、**サーバーに届くのがプロキシ経由の要求だけ**であること、プロキシがクライアントから来た同名のヘッダーを消すことを必ず確認する。
- プロキシは `Host` をそのまま渡す（nginx なら `proxy_set_header Host $host;`）。書き換えると Origin の照合で更新系の要求が 403 になる。
- **Claude Code を AI に使うときの注意**: Claude Code は、ログインしているアカウントのメールアドレスとマシンの情報（OS・シェルなど）を毎回モデルに渡す（2.1.x で確認。`--bare` だけがこれを止めるが、`--bare` は OAuth のログインを使わず API キーだけを受け付ける）。サーバーは起動時に `claude auth status` でそのアドレスを読み、AI の答えから `[redacted]` に置き換える。ほかに隠したい文字列は `DDD_AI_REDACT` に並べる。共有するサーバーでは、個人のアカウントではなくサービス用のアカウントでログインした専用の設定ディレクトリ（`CLAUDE_CONFIG_DIR=/srv/ddd/claude claude /login` でログインし、サーバーも同じ `CLAUDE_CONFIG_DIR` で起動する）を使う。

## 環境変数

| 環境変数 | 既定 | 意味 |
| --- | --- | --- |
| `DDD_HOST`（`HOST`） | `127.0.0.1` | 待ち受けるアドレス。loopback 以外なら起動時に警告を出す |
| `PORT` / `DDD_PORT` | `4870` | ポート |
| `DDD_ALLOWED_HOSTS` | （なし） | `localhost`・`127.0.0.1`・`[::1]` のほかに受け付けるホスト名（カンマ区切り）。`DDD_HOST` に具体的なアドレスを指定したときはそれも許可。`*` はすべて許可（非推奨）。ほかのホスト名は 421 |
| `DDD_DEV_LOGIN` | （自動） | `1` で簡易ログインを常に有効（ネットワークに公開しないこと）、`0` で常に無効。未設定なら「このマシンだけから届く（loopback で待ち受け、`DDD_ALLOWED_HOSTS` に外向きの名前がなく、プロキシのヘッダーを信頼していない。`X-Forwarded-For` などが付いた要求は除く）」かつ「パスワード付きアカウントがない」ときだけ有効 |
| `DDD_REGISTRATION` | loopback なら `open`、それ以外は `closed` | `open` で画面からの登録を受け付け、`closed` で止める |
| `DDD_TRUST_PROXY` | （なし） | `1` で `X-Forwarded-For` の最後の値を接続元のアドレスとみなす（ログインの失敗回数・回数の上限に使う）。リバースプロキシの裏でだけ設定する |
| `DDD_DB` | `packages/server/data/ddd.sqlite` | データベースのファイル（`bun run admin` も同じものを使う） |
| `DDD_TRUSTED_USER_HEADER` | （なし） | 認証プロキシが付けるユーザー名のヘッダー（例 `X-Forwarded-User`）。設定したときだけ使う |
| `DDD_SECURE_COOKIES` | （なし） | `1` で Cookie に Secure を付ける |
| `DDD_AI_ADMINS` | （下記） | AI をオンにできるユーザー名（カンマ区切り）。未設定なら、このマシンだけから届くときは最初に作られたユーザー、それ以外では誰も（`DDD_AI_WORKSPACES` も未設定のとき） |
| `DDD_AI_WORKSPACES` | （なし） | オーナーなら誰でも AI をオンにできるワークスペース ID（カンマ区切り、`*` はすべて） |
| `DDD_AI_RATE_PER_MIN` / `DDD_AI_BURST` | `30` / `10` | 1人あたりの AI 呼び出しの上限（毎分の補充数・まとめて使える数）。超えると 429 |
| `DDD_AI` | （なし） | `off` で AI を使わない。`api,claude-code,codex` のように並べると、その中から選べる。未設定なら使えるものすべて（API キーがあれば Claude API、`claude` / `codex` が PATH にあれば各 CLI） |
| `DDD_AI_MODEL` / `DDD_AI_INLINE_MODEL` | `claude-opus-5`（CLI は CLI の既定）/ API は同じモデル、Claude Code は `haiku` | Claude API と Claude Code のモデル。INLINE は入力中の補完に使う |
| `DDD_AI_CODEX_MODEL` / `DDD_AI_CODEX_INLINE_MODEL` | （CLI の既定） | Codex のモデル |
| `DDD_CLAUDE_BIN` / `DDD_CODEX_BIN` | （PATH から探す） | `claude` / `codex` の実行ファイル |
| `DDD_AI_REDACT` | （なし） | AI の答えから消す文字列（カンマ区切り）。Claude Code のアカウントのメールアドレスは設定しなくても消す |
| `DDD_AI_QUEUE` | `8` | ローカル CLI の待ち行列の長さ（同時実行は 2）。あふれた要求は 429 |
| `DDD_AI_PASS_ENV` | （なし） | ローカル CLI に追加で渡す環境変数名（カンマ区切り）。既定では PATH・HOME・ロケール・プロキシ設定と、その CLI の認証情報だけを渡す |
| `DDD_CODEX_USER_CONFIG` | （なし） | `1` で Codex の `~/.codex/config.toml`（MCP サーバーなど）を読む。既定は読まない（認証は `~/.codex` のまま） |
| `DDD_PROOFS` | （なし） | `off` でレビュータブの証明（Z3）を止める |
| `DDD_PROOF_BUDGET_MS` | `60000` | 1 つの版の証明にかける時間。使い切ると、そこまでの結果に「時間切れ（全体）」の残りを付けて返し（途中までの結果は保存しない）、Z3 の問い合わせが止まらないまま猶予（予算と 5 秒の短いほう）も過ぎたら「時間切れ」と答える（Z3 は途中で止められないので、終わるまで次の証明は待つ。遅れて出た完全な結果は保存する）。結果はモデルの本文ごとに保存し、同じ本文の版は証明し直さない。証明は同時に 1 つ、待ちは 4 つまでで、あふれると 429 |
| `DDD_PROOF_WAIT_MS` | `8000` | 証明が終わるのを 1 回の要求で待つ時間。過ぎると 202「実行中」を返し、画面が聞き直す |
| `DDD_SERVE_SOURCEMAPS` | （なし） | `1` で `bun run start` でもソースマップを配信する |

## セッションと上限

セッションは 14 日で切れ、期限切れは 1 時間ごとに消す。データベースにはセッションのトークンそのものではなくハッシュを保存する（データベースの写しを手に入れてもログインできない）。右上のメニューの「すべての端末からログアウト」で自分のセッションをすべて終了できる。要求の本文は 4 MB まで（モデルは 1 MB、ボードは 2 MB・付箋 3000 枚まで）。詳しい決定は [ADR 0011](../adr/0011-security-hardening.md)。
