import { describe, expect, test } from "bun:test";
import type { TExpr } from "../src/checker.ts";
import { conditionText, describeCondition } from "../src/conditions.ts";

const e = (x: object) => x as TExpr;
const field = (name: string, owner?: TExpr) => e({ t: "field", name, ...(owner ? { owner } : {}) });
const local = (name: string) => e({ t: "local", name });
const nul = e({ t: "lit", kind: "null", value: null });
const bin = (op: string, left: TExpr, right: TExpr) => e({ t: "binary", op, left, right });
const notNull = (operand: TExpr) => e({ t: "isNull", negate: true, operand });

describe("conditions in words", () => {
  const cases: [string, TExpr, string, { self?: string; locals?: Record<string, string> }?][] = [
    ["a comparison with an enum value", bin("==", field("status"), e({ t: "enumValue", value: "pending" })), "status が pending"],
    ["a comparison of two values", bin("==", e({ t: "principal", member: "email" }), field("email", local("invitation"))), "本人の email が招待の email と同じ", { locals: { invitation: "招待" } }],
    ["a null check before a comparison of the same value is dropped", bin("and", notNull(field("expires_at")), bin("<", e({ t: "port", port: "clock" }), field("expires_at"))), "いまの時刻 < expires_at"],
    ["and / or (a space before Latin text after 、または)", bin("or", bin("!=", field("a"), field("b")), bin("==", field("c"), nul)), "a が b と違う、または c がない"],
    ["not", e({ t: "not", operand: e({ t: "hasRole", role: "admin" }) }), "「admin のロールを持つ」ではない"],
    ["a guard on a receiver", e({ t: "guard", guard: "is_active", receiver: local("staff") }), "スタッフが is_active を満たす", { locals: { staff: "スタッフ" } }],
    ["own fields under a name", bin("!=", field("owner_id"), e({ t: "principal", member: "id" })), "招待の owner_id が本人の ID と違う", { self: "招待" }],
  ];
  for (const [name, expr, words, names] of cases) {
    test(name, () => expect(describeCondition(expr, names)).toBe(words));
  }

  test("what is not put into words is shown as written", () => {
    const arithmetic = bin(">", bin("+", field("a"), field("b")), field("c"));
    expect(conditionText(arithmetic, undefined, "a + b > c")).toBe("「a + b > c」");
  });
});
