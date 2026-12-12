# ADR 0033. 生成するものを 1 か所で決め、両ターゲットの輸送を 1 つの計画から作る

- 日付: 2026-12-11
- 状態: 採用。[ADR 0023](0023-architecture-diagram.md) の L2 の条件（`generatesHttpApi`、`generatesJwt`）と [ADR 0025](0025-connect-protocol.md) の `connect-plan.ts` を置き換える。Python に REST 層を作らないことは持ち主の決定待ち（docs/13 §4.6）で、既定で Connect だけ。Python の Connect の rate limit の順は [ADR 0040](0040-python-connect-service-plan-order.md) が置き換える
- 元: docs/13 §5 の手順 15・28（ARCH-6）

## 背景

HTTP API、Python の Connect アプリ、JWT の検証を作るかどうかを、`core/architecture.ts`（`generatesHttpApi`、`generatesJwt`）、TypeScript 生成器（`usesJwt`、`generation.typescript.api`）、Python 生成器（`generation.python.connect`、`authentication.scheme`）が別々に決めていた。一致は `architecture.test.ts` だけが守っていた。Connect の手続きの計画（`connect-plan.ts`）は型と番号だけを持ち、認証と rate limit の流れは両ターゲットで違っていた。

## 決定

- `generationFeatures(model, target)`（`packages/core/src/architecture.ts`）が、そのターゲットで作るもの（`httpApi`、`pythonConnect`、`jwt`）を返す。両方の生成器、アーキテクチャ図、フロー図がこれを読む。`generatesHttpApi` はなくなった。
- `connect-plan.ts` は `packages/generator/src/service-plan.ts` になった。手続きごとに、呼べる人（`auth`）、効く rate limit、各エラーの HTTP の状態を持つ。
- `ServicePlan` が定める手続きの流れは、クライアントの IP か全体で数える rate limit、（principal の手続きなら）認証と現在のテナント、principal かテナントで数える rate limit、本文の解読、Use case かクエリ。表にあるドメインエラーはその状態で返し（表にないものは 422）、それ以外は 500（Connect は `internal`）。
- TS の HTTP API はこの順で動く。Python の Connect は、principal の rpc で認証と現在のテナントを先に確かめ、そのあとで rate limit を 1 回まとめて当てる（IP や全体で数える制限も認証のあと）。どちらも本文を読む前。TS の Connect は本文を解読してから HTTP API の流れに渡す。この違いは 2026-12-11 の時点のコードのもの。Python の Connect は [ADR 0040](0040-python-connect-service-plan-order.md) でこの順に揃えた。
- Python は Connect だけを生成する。REST 層は作らない（既定。持ち主が変えられる）。

## 退けた案

- Python にも REST 層を作る（L）。要る利用者がまだいない。
- 各生成器が自分で条件を決めたまま、テストで一致を守る。

## 結果

- TypeScript の出力はバイト単位で同じ。
- Python の Connect は認証と rate limit の扱いを TypeScript に合わせ、生成器は 0.3.1 になった。利用者に見える違い:
  - public の rpc は認証しない。前は不正なトークンで unauthenticated を返した。
  - principal の rpc に資格情報がなければ、本文を読む前に unauthenticated（401）を返す。前は Use case が `principal=None` を受けて、本文を読んだあとで断った。
  - テナントの rpc で、principal に現在のテナントがなければ、テナントがないことを示す challenge つきの unauthenticated を返す（TS と同じ）。
  - 資格情報がないときも、拒んだトークンと同じく、クライアントの IP の bucket からトークンを 1 つ使う。
- 生成する `test_connect.py` は既定で呼び出し元を受け入れ、トークンがない場合と、public の rpc がトークンを見ない場合のテストを持つ。
