# ADR 0040. Python の Connect は `ServicePlan` の順に動く（rate limit は認証の前から）

- 日付: 2026-12-11
- 状態: 採用。[ADR 0033](0033-service-plan.md) の「Python の Connect は認証のあとで rate limit を 1 回まとめて当てる」を置き換える
- 元: docs/13 §3.5（両ターゲットの輸送の順）、wave 3 の leftovers

## 背景

`ServicePlan`（`packages/generator/src/service-plan.ts`）の手続きの流れは、クライアントの IP か全体で数える rate limit、認証と現在のテナント、principal かテナントで数える rate limit、本文の解読の順。TypeScript のサーバーはこの順で動く。Python の WSGI アプリは毎回先に認証し、そのあとで rate limit を当てていた。認証に失敗した要求も、クライアントの IP の枠を 1 つ使った。

同じ匿名の大量の要求を両方に送ると違いが出た。TypeScript では、IP か全体の制限が 3 回目を認証の前に断り、principal ごとの制限は匿名の呼び出しを数えない。Python は毎回認証を走らせ、失敗した認証を IP の枠に数えた。

## 決定

- `connect_app`（Python のランタイム `_connect.py`）は `rate_check` を 2 回呼ぶ。認証の前に principal なしで 1 回。principal の rpc なら、認証して現在のテナントを確かめたあと、その principal でもう 1 回。
- 生成する `rate_check`（`connect.py`）は、IP か全体で数える制限と、public の rpc のすべての制限を 1 回目で数える。principal かテナントで数える制限は 2 回目で数える。TypeScript のサーバーと同じ。
- 拒まれたトークンや、トークンがないことで、クライアントの IP の枠は減らない。
- 本文を読むのは、どちらの rate limit と認証も通ったあと。

## 退けた案

- Python だけ認証を先にしたまま、違いを文書に書く。同じモデルから作った 2 つのサーバーが、同じ攻撃に違う応答をする。
- 1 回の `rate_check` の中で認証も行う。ランタイムと生成コードの境目が崩れ、利用者が `authenticate` を差し替えにくくなる。

## 結果

- 生成器は 0.3.3 になった。生成する `test_connect.py` の「失敗した認証が IP の枠を使う」テストは、順ごとのテスト（principal ごとの制限の順）に替わった。
- `packages/generator/test/connect-flow.test.ts` が、同じ匿名の大量の要求を、生成した TypeScript の Connect のハンドラと Python の WSGI アプリに送り、同じ順で断ることを確かめる。
- 利用者に見える違いとして、IP か全体の制限を超えた要求は、認証の前に `resource_exhausted` になる。不正なトークンを送り続けても、同じ IP の正しい要求の枠は減らない。
- 同じ版で、Python の Connect の解読器は、壊れたメッセージをすべて `ConnectInputError` にする（不正な UTF-8、型の合わないワイヤ型、途中で切れた固定長のフィールド、64 ビットを超える varint、範囲外の Timestamp、100 段を超える入れ子）。前は `UnicodeDecodeError`・`ValueError`・`RecursionError` が漏れるか、おかしな値に解読していた。
