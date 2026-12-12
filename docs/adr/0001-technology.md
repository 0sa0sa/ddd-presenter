# ADR 0001. 技術選定

- 日付: 2026-09-27
- 状態: 採用
- 元: docs/09 §1。本文の「§n」は docs/09 の節番号で、[索引](../09-implementation-decisions.md)から ADR を引ける

| 項目 | 決定 | 理由 |
|---|---|---|
| 実装範囲 | Phase 1（CLI MVP）+ Phase 2（Web編集・チームレビュー） | 利用者指定 |
| ツール本体 | TypeScript / Bun（workspace, `bun test`, `bun:sqlite`） | WebとCLIで同一パーサ・検証・生成を共有する（FR-030/FR-034） |
| Web | Bun + Hono API、React + Vite SPA、SQLite | ローカル完結で動作確認できる。後でクラウドへ移行可能 |
| 認証 | パスワード（Bun.password / argon2id）＋セッションCookie。ローカルの初回だけユーザー名のみの簡易ログイン、認証プロキシのヘッダーも可（§11） | 当初は利用者指定で簡易ログインのみ。2026-10-03 に強化。認可（テナント分離・Owner/Editor/Viewer）は本実装する |
| 生成Python | Python 3.11+、Pydantic v2 profile、mypy公式サポート、pytest | 利用者指定 / docs/product/05-generation-and-architecture.md |
| 生成TypeScript | TypeScript（strict・ESM）、Zod v4、decimal.js、vitest または bun test（§14） | 利用者指定（2026-10-03） |
| 状態変更 | 不変オブジェクトの置換。操作は `Transition[T]`（新Aggregate + Events）を返す | 候補状態を作りInvariant通過時のみ確定する意味論と一致 |
