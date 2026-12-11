import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { behaviorChanges } from "../src/behavior.ts";
import { validateModelText } from "@ddd/core";

const ORDERING = readFileSync(new URL("../../generator/test/fixtures/ordering.ddd.yaml", import.meta.url), "utf8");
const SECURE = readFileSync(new URL("../../generator/test/fixtures/secure-queries.ddd.yaml", import.meta.url), "utf8");
const KITCHEN = readFileSync(new URL("../../generator/test/fixtures/kitchen-sink.ddd.yaml", import.meta.url), "utf8");
const SAMPLE = readFileSync(new URL("../../../examples/cleaning-platform/model.ddd.yaml", import.meta.url), "utf8");
const analysis = (t: string) => {
  const r = validateModelText(t);
  expect(r.ok).toBe(true);
  return r.analysis!;
};
const changes = (before: string, after: string) => behaviorChanges(analysis(before), analysis(after));

describe("behaviour changes", () => {
  test("the same model changes nothing", () => {
    expect(changes(ORDERING, ORDERING)).toEqual([]);
  });

  test("dropping a guard to get past a check is flagged first; the transition it opens is listed", () => {
    const after = ORDERING.replace("            require: [is_open, has_line(line_id)]\n            changes:\n              lines: remove_where", "            require: [has_line(line_id)]\n            changes:\n              lines: remove_where");
    const c = changes(ORDERING, after);
    expect(c[0]).toMatchObject({ kind: "guard", weakens: true });
    expect(c[0]!.text).toContain("remove_line の require から is_open がなくなる");
    expect(c.some((x) => x.kind === "lifecycle" && x.text.includes("remove_line が「placed・delivered・cancelled」の Order でもできる"))).toBe(true);
  });

  test("a removed invariant, a looser expression and a removed failing scenario all weaken", () => {
    const after = ORDERING.replace("          - { name: at_most_50_lines, expression: count(lines) <= 50, error: TooManyLines }\n", "")
      .replace("expression: quantity >= 1 and quantity <= 99", "expression: quantity >= 0 and quantity <= 99")
      .replace(/          - name: duplicate_line_is_rejected\n(?:            .*\n)+?(?=          - name: new_line_quantity_is_checked)/, "");
    const c = changes(ORDERING, after);
    const weak = c.filter((x) => x.weakens).map((x) => x.text);
    expect(weak.some((t) => t.includes("Invariant at_most_50_lines（count(lines) <= 50）がなくなる"))).toBe(true);
    expect(weak.some((t) => t.includes("quantity_in_range の式が変わる"))).toBe(true);
    expect(weak.some((t) => t.includes("シナリオ duplicate_line_is_rejected（DuplicateLine になること）がなくなる"))).toBe(true);
  });

  test("a stricter edit is listed but does not weaken; looser constraints and wider roles do", () => {
    const stricter = ORDERING.replace("- { name: currency, type: String, constraints: { min_length: 3, max_length: 3 } }", "- { name: currency, type: String, constraints: { min_length: 3, max_length: 3, pattern: \"^[A-Z]+$\" } }");
    expect(changes(ORDERING, stricter).filter((x) => x.weakens)).toEqual([]);
    const looser = ORDERING.replace("constraints: { min_length: 3, max_length: 3 }", "constraints: { min_length: 1, max_length: 3 }");
    expect(changes(ORDERING, looser)).toEqual([expect.objectContaining({ kind: "constraint", weakens: true, text: "Money.currency の min_length が変わる: 3 → 1。" })]);
    const wider = SAMPLE.replace("authorize: { permissions: [invitation.revoke] }", "authorize: { permissions: [invitation.revoke, invitation.read] }");
    expect(changes(SAMPLE, wider)).toContainEqual(expect.objectContaining({ kind: "access", weakens: true, text: "CleaningStaff › revoke_invitation を許す権限が増える: invitation.read。" }));
  });

  const texts = (before: string, after: string) => changes(before, after).map((c) => `${c.weakens ? "▲" : "・"} ${c.text}`);
  const edit = (text: string, from: string | RegExp, to: string) => {
    const out = text.replace(from, to);
    expect(out).not.toBe(text);
    return out;
  };

  test("a query opened to the public and stripped of its row filter weakens access", () => {
    let after = edit(SECURE, "authorize: { roles: [admin, staff] }\n        rate_limit: { requests: 10, per: minute, by: principal }", "authorize: public\n        rate_limit: { requests: 10, per: minute, by: ip }");
    after = edit(after, "          - { field: company_id, op: eq, principal: company_id }\n", "");
    after = after.replace(/              principal: \{ roles: \[\w+\], claims: \{ company_id: "[\w-]+" \} \}\n/g, "");
    const t = texts(SECURE, after);
    expect(t).toContain("▲ Board › company_jobs の公開範囲が広がる: principal → public。");
    expect(t).toContain("▲ Board › company_jobs の行の絞り込み company_id == principal.company_id がなくなる（絞り込まれていた行も返す）。");
  });

  test("a principal row filter turned into a caller-supplied parameter weakens access", () => {
    let after = edit(SECURE, "          - { field: candidate_id, op: eq, principal: id }\n", "          - { field: candidate_id, op: eq, param: who }\n");
    after = edit(after, "        authorize: authenticated\n        where:", "        authorize: authenticated\n        params: [{ name: who, type: UUID }]\n        where:");
    const t = texts(SECURE, after);
    expect(t).toContain("▲ Board › my_applications の行の絞り込み candidate_id == principal.id がなくなる（絞り込まれていた行も返す）。");
    expect(t).toContain("・ Board › my_applications に行の絞り込み candidate_id == who が加わる。");
  });

  test("a removed query rate limit falls back to a looser default and weakens", () => {
    const after = edit(SECURE, "        rate_limit: { requests: 10, per: minute, by: principal }\n", "");
    expect(texts(SECURE, after)).toEqual(["▲ Board › company_jobs の rate_limit が変わる: 10 回/minute（principal ごと） → 既定の 60 回/minute（principal ごと）。"]);
    const stricter = edit(SECURE, "rate_limit: { requests: 10, per: minute, by: principal }", "rate_limit: { requests: 5, per: minute, by: principal }");
    expect(texts(SECURE, stricter)).toEqual(["・ Board › company_jobs の rate_limit が変わる: 10 回/minute（principal ごと） → 5 回/minute（principal ごと）。"]);
  });

  test("query scenarios are compared", () => {
    const removed = edit(SECURE, /          - name: other_company_with_status\n(?:            .*\n|              .*\n)+?(?=      # A candidate)/, "");
    expect(texts(SECURE, removed)).toContain("▲ company_jobs のシナリオ other_company_with_status がなくなる。生成するテストからも消える。");
    const expected = edit(SECURE, 'items: ["00000000-0000-4000-8000-0000000000a2"]', 'items: ["00000000-0000-4000-8000-0000000000a2", "00000000-0000-4000-8000-0000000000a4"]');
    expect(texts(SECURE, expected)).toEqual(["・ company_jobs のシナリオ other_company_with_status の期待が変わる。"]);
  });

  test("edited operation changes, factory fields, enum values and invariant errors are listed", () => {
    const op = edit(ORDERING, "lines: replace_where(lines, item.line_id == line_id, with(item, quantity=quantity))", "lines: lines");
    expect(texts(ORDERING, op)).toContain("・ Order.change_quantity の changes の lines が変わる: replace_where(lines, item.line_id == line_id, with(item, quantity=quantity)) → lines。");
    const factory = edit(ORDERING, "fields: { id: id, status: open, currency: currency", "fields: { id: id, status: placed, currency: currency");
    expect(texts(ORDERING, factory)).toContain("・ Order.open（Factory）の fields の status が変わる: open → placed。");
    const added = edit(ORDERING, "values: [open, placed, delivered, cancelled]", "values: [open, placed, delivered, cancelled, archived]");
    expect(texts(ORDERING, added)).toEqual(["・ OrderStatus に値 archived が加わる。"]);
    expect(texts(added, ORDERING)).toEqual(["・ OrderStatus から値 archived がなくなる。"]);
    const error = edit(ORDERING, "{ name: at_most_50_lines, expression: count(lines) <= 50, error: TooManyLines }", "{ name: at_most_50_lines, expression: count(lines) <= 50, error: InvalidLine }");
    expect(texts(ORDERING, error)).toEqual(["・ Order の Invariant at_most_50_lines のエラーが変わる: TooManyLines → InvalidLine。"]);
  });

  test("a narrowed condition before a use case's fail is flagged", () => {
    const after = edit(KITCHEN, "condition: not credit_ok(order.total) or not order.deliverable_on(on)", "condition: not credit_ok(order.total) and not order.deliverable_on(on)");
    expect(texts(KITCHEN, after)).toContain("▲ place_order の fail CreditRejected の条件が変わる: not credit_ok(order.total) or not order.deliverable_on(on) → not credit_ok(order.total) and not order.deliverable_on(on)（緩くなっていないか確かめる）。");
    const published = edit(KITCHEN, "          - publish: BigOrderPlaced\n", "          - publish_after_commit: BigOrderPlaced\n");
    expect(texts(KITCHEN, published)).toContain("・ place_order の手順が変わる。");
  });
});
