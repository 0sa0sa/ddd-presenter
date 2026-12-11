import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkExpression, coverageDiagnostics, deriveViolations, evaluateOnValues, makeEnv, parseExpr, parseModel, ruleUsage, T, validateModelText, type ContextIR, type Type } from "../src/index.ts";

const SAMPLE = readFileSync(join(import.meta.dir, "../../../examples/cleaning-platform/model.ddd.yaml"), "utf8");

function codes(text: string): string[] {
  return validateModelText(text).diagnostics.filter((d) => d.severity === "error").map((d) => d.code);
}

/** Minimal model with one aggregate; `extra` is spliced into the aggregate. */
function model(aggregateExtra = "", contextExtra = ""): string {
  return `schema_version: 1
project: demo
contexts:
  - name: Sales
    errors:
      - { name: Invalid, code: invalid, message: invalid }
    enums:
      - { name: Status, values: [draft, placed] }
${contextExtra}
    aggregates:
      - name: Order
        identity: id
        fields:
          - { name: id, type: UUID }
          - { name: status, type: Status }
          - { name: total, type: Integer }
          - { name: note, type: String, required: false }
${aggregateExtra}
`;
}

describe("sample model", () => {
  test("validates without errors or warnings", () => {
    const r = validateModelText(SAMPLE);
    expect(r.diagnostics.filter((d) => d.severity !== "info")).toEqual([]);
    expect(r.ok).toBe(true);
  });

  test("is deterministic", () => {
    expect(JSON.stringify(validateModelText(SAMPLE).diagnostics)).toBe(JSON.stringify(validateModelText(SAMPLE).diagnostics));
  });

  test("rule usage traces guards to operations, use cases and scenarios", () => {
    const r = validateModelText(SAMPLE);
    const usage = ruleUsage(r.analysis!);
    const guard = usage.find((u) => u.rule === "pending_until_expiry")!;
    expect(guard.kind).toBe("state_guard");
    expect(guard.appliedBy.map((a) => `${a.kind}:${a.name}`)).toEqual(["operation:accept"]);
    expect(guard.scenarios.map((s) => s.name)).toContain("expired_invitation_is_rejected");
    const isOpen = usage.find((u) => u.rule === "is_open")!;
    expect(isOpen.appliedBy.map((a) => `${a.kind}:${a.name}`)).toEqual(["operation:revoke", "use_case:revoke_invitation"]);
    const inv = usage.find((u) => u.rule === "expiry_after_creation")!;
    expect(inv.appliedBy.map((a) => a.kind)).toEqual(["construct", "factory", "operation", "operation"]);
  });
});

describe("structure", () => {
  test("reports YAML syntax errors with a location", () => {
    const r = parseModel("schema_version: 1\ncontexts: [\n");
    expect(r.diagnostics[0]!.code).toBe("yaml-syntax");
    expect(r.diagnostics[0]!.line).toBeGreaterThan(0);
  });

  test("rejects unsupported schema versions", () => {
    expect(codes("schema_version: 99\nproject: x\ncontexts: []\n")).toContain("unsupported-schema-version");
  });

  test("reports unknown keys (typos) with the exact line", () => {
    const r = validateModelText(model("        invariantz: []"));
    const d = r.diagnostics.find((x) => x.code === "unknown-key")!;
    expect(d.message).toContain("invariantz");
    expect(d.line).toBe(18);
  });
});

describe("types and names", () => {
  test("unknown type with suggestion", () => {
    const r = validateModelText(model().replace("type: Status }", "type: Statuss }"));
    const d = r.diagnostics.find((x) => x.code === "unknown-type")!;
    expect(d.hint).toContain('"Status"');
  });

  test("duplicate field and reserved names", () => {
    expect(codes(model().replace("{ name: total, type: Integer }", "{ name: status, type: Integer }"))).toContain("duplicate-name");
    expect(codes(model().replace("name: note,", "name: class,"))).toContain("reserved-name");
    expect(codes(model().replace("name: note,", "name: model_dump,"))).toContain("reserved-name");
  });

  test("aggregate held directly by another aggregate is a boundary violation", () => {
    const text = model(
      "",
      `    value_objects: []`,
    ).replace(
      "    aggregates:\n",
      `    aggregates:
      - name: Customer
        identity: id
        fields:
          - { name: id, type: UUID }
          - { name: last_order, type: Order }
`,
    );
    expect(codes(text)).toContain("aggregate-boundary");
    expect(validateModelText(text.replace("type: Order }", "type: Ref[Order] }")).diagnostics[0]?.hint).toContain("quote");
    expect(codes(text.replace("type: Order }", 'type: "Ref[Order]" }'))).toEqual([]);
  });

  test("value object cycles are detected", () => {
    const text = model(
      "",
      `    value_objects:
      - name: A
        fields: [{ name: b, type: B }]
      - name: B
        fields: [{ name: a, type: A }]`,
    );
    expect(codes(text)).toContain("circular-dependency");
  });

  test("VER-1: an entity's or value object's invariant checked only on transition is never checked", () => {
    const text = (checkOn: string) =>
      model(
        `        entities:
          - name: Line
            identity: line_id
            fields: [{ name: line_id, type: Integer }, { name: qty, type: Integer }]
            invariants:
              - { name: small_qty, expression: qty <= 5, error: Invalid${checkOn} }`,
        `    value_objects:
      - name: Money
        fields: [{ name: amount, type: Integer }]
        invariants:
          - { name: positive, expression: amount > 0, error: Invalid${checkOn} }`,
      ).replace("          - { name: note, type: String, required: false }", '          - { name: lines, type: "List[Line]" }\n          - { name: price, type: Money }');
    const never = validateModelText(text(", check_on: [transition]")).diagnostics.filter((d) => d.code === "never-checked");
    expect(never.map((d) => d.message)).toEqual([
      "Invariant positive is never checked: the generated code runs a value object's invariants only when it is built",
      "Invariant small_qty is never checked: the generated code runs an entity's invariants only when it is built",
    ]);
    expect(codes(text(""))).toEqual([]);
    expect(codes(text(", check_on: [construct]"))).toEqual([]);
  });

  test("VER-19: check_on cannot be empty", () => {
    const text = model("        invariants:\n          - { name: has_total, expression: total >= 0, error: Invalid, check_on: [] }");
    expect(codes(text)).toEqual(["invalid-value"]);
    // CORE-18: the IR never holds an empty check_on; the invariant keeps the default timings.
    expect(validateModelText(text).model!.contexts[0]!.aggregates[0]!.invariants[0]!.checkOn).toEqual(["construct", "transition"]);
  });

  test("CORE-18: generation.typescript is there for the TypeScript target, or when a Python model writes it", () => {
    const gen = (g: string) => validateModelText(model().replace("project: demo\n", `project: demo\ngeneration: ${g}\n`)).model!.generation;
    expect(gen("{}").typescript).toBeUndefined();
    expect(gen("{ target: typescript }").typescript).toEqual({ testRunner: "vitest" });
    expect(gen("{ typescript: { test_runner: bun } }")).toMatchObject({ target: "python", typescript: { testRunner: "bun" } });
  });

  test("constraints must fit the field type", () => {
    expect(codes(model().replace("type: Integer }", "type: Integer, constraints: { max_length: 3 } }"))).toContain("invalid-constraint");
    expect(codes(model().replace("type: Integer }", "type: Integer, constraints: { min: 5, max: 1 } }"))).toContain("invalid-constraint");
  });
});

describe("rules", () => {
  test("invariant must reference declared errors", () => {
    const text = model(`        invariants:
          - { name: positive_total, expression: total > 0, error: Missing }`);
    const r = validateModelText(text);
    expect(r.diagnostics.find((d) => d.code === "unknown-error")).toBeDefined();
  });

  test("invariant expressions are type-checked", () => {
    const text = model(`        invariants:
          - { name: bad, expression: total > status, error: Invalid }`);
    expect(codes(text)).toContain("invalid-expression");
  });

  test("optional fields require a null check", () => {
    const bad = model(`        invariants:
          - { name: note_short, expression: 'length(note) < 10', error: Invalid }`);
    expect(codes(bad)).toContain("invalid-expression");
    const good = model(`        invariants:
          - { name: note_short, expression: 'note == null or length(note) < 10', error: Invalid }`);
    expect(codes(good)).toEqual([]);
  });

  test("hidden clock access is rejected", () => {
    const text = model(`        invariants:
          - { name: bad, expression: now > total, error: Invalid }`);
    const d = validateModelText(text).diagnostics.find((x) => x.code === "invalid-expression")!;
    expect(d.hint).toContain("parameter");
  });

  test("operations: require must name a guard, identity cannot change, changes are typed", () => {
    const text = model(`        state_guards:
          - { name: is_draft, expression: status == draft, error: Invalid }
        operations:
          - name: place
            require: [is_draft]
            changes: { status: placed }
          - name: broken
            require: ["total > 0"]
            changes: { id: id, total: "'x'" }`);
    const c = codes(text);
    expect(c).toContain("invalid-require");
    expect(c).toContain("identity-change");
    expect(c).toContain("invalid-expression");
    expect(c.length).toBe(3);
  });

  test("duplicate event in the same operation is reported", () => {
    const text = model(`        operations:
          - name: place
            changes: { status: placed }
            emits: [{ name: Placed, fields: [id] }, { name: Placed, fields: [id] }]`);
    expect(codes(text)).toContain("duplicate-event");
  });

  test("the event tag event_type and the event union AnyEvent are reserved", () => {
    const op = (fields: string) => `        operations:
          - name: place
            changes: { status: placed }
            emits: [{ name: Placed, fields: ${fields} }]`;
    expect(codes(model(op("[id]")))).toEqual([]);
    expect(codes(model(op('[id, { name: event_type, value: "x" }]')))).toContain("reserved-name");
    expect(codes(model().replace("name: Status,", "name: AnyEvent,").replace("type: Status }", "type: AnyEvent }"))).toContain("reserved-name");
  });

  test("the same event emitted with different payloads is a contract mismatch", () => {
    const text = model(`        operations:
          - name: place
            changes: { status: placed }
            emits: [{ name: Changed, fields: [id] }]
          - name: reset
            changes: { status: draft }
            emits: [{ name: Changed, fields: [id, total] }]`);
    expect(codes(text)).toContain("event-contract-mismatch");
  });
});

describe("use cases", () => {
  const withUseCase = (steps: string, extra = "") =>
    model(
      `        operations:
          - name: place
            changes: { status: placed }
            emits: [{ name: Placed, fields: [id] }]`,
    ) +
    `    use_cases:
      - name: place_order
        command: PlaceOrder
        input: [{ name: order_id, type: UUID }]
${extra}
        steps:
${steps}
`;

  test("valid flow", () => {
    const text = withUseCase(`          - load: { aggregate: Order, by: order_id, as: order, not_found: Invalid }
          - invoke: { target: order, operation: place }
          - save: order
          - publish_after_commit: Placed`);
    expect(codes(text)).toEqual([]);
  });

  test("publishing an event that no earlier step produces", () => {
    const text = withUseCase(`          - load: { aggregate: Order, by: order_id, as: order, not_found: Invalid }
          - publish_after_commit: Placed
          - invoke: { target: order, operation: place }
          - save: order`);
    expect(codes(text)).toContain("event-not-produced");
  });

  test("unsaved change is a warning, unknown variable an error", () => {
    const text = withUseCase(`          - load: { aggregate: Order, by: order_id, as: order, not_found: Invalid }
          - invoke: { target: order, operation: place }`);
    expect(validateModelText(text).diagnostics.map((d) => d.code)).toContain("unsaved-change");
    expect(codes(withUseCase(`          - invoke: { target: ghost, operation: place }`))).toContain("unknown-variable");
  });

  test("publish_after_commit needs a transaction", () => {
    const text = withUseCase(
      `          - load: { aggregate: Order, by: order_id, as: order, not_found: Invalid }
          - invoke: { target: order, operation: place }
          - save: order
          - publish_after_commit: Placed`,
      "        transaction: none",
    );
    expect(codes(text)).toContain("publish-after-commit-without-transaction");
  });

  test("steps after fail are unreachable; missing returns are errors", () => {
    expect(codes(withUseCase(`          - fail: Invalid\n          - return: 1`))).toContain("unreachable-step");
    const text = withUseCase(`          - load: { aggregate: Order, by: order_id, as: order, not_found: Invalid }
          - if:
              condition: "order.total > 0"
              then:
                - return: 1`);
    expect(codes(text)).toContain("missing-return");
  });

  test("retry needs an idempotency key, and the key must be a scalar input", () => {
    const text = withUseCase(`          - fail: Invalid`, "        retry: true");
    expect(codes(text)).toContain("missing-idempotency-key");
    expect(codes(withUseCase(`          - fail: Invalid`, "        retry: true\n        idempotency_key: order_id"))).toEqual([]);
    const listKey = withUseCase(`          - fail: Invalid`, "        idempotency_key: order_id").replace("input: [{ name: order_id, type: UUID }]", 'input: [{ name: order_id, type: "List[UUID]" }]');
    expect(codes(listKey)).toEqual(["invalid-idempotency-key"]);
  });
});

describe("scenarios", () => {
  const base = model(
    `        state_guards:
          - { name: is_draft, expression: status == draft, error: Invalid }
        operations:
          - name: place
            require: [is_draft]
            changes: { status: placed }
        scenarios:
          - name: s1
            given:
              aggregate: { id: "00000000-0000-0000-0000-000000000001", status: placed, total: 1 }
            when: { operation: place }
            then: THEN`,
  );

  test("then without an expectation is ambiguous", () => {
    expect(codes(base.replace("then: THEN", "then: {}"))).toContain("ambiguous-scenario");
  });

  test("valid scenario", () => {
    expect(codes(base.replace("then: THEN", "then: { raises: Invalid }"))).toEqual([]);
  });

  test("given must be complete and typed", () => {
    const missing = base.replace(", total: 1 }", " }").replace("then: THEN", "then: { raises: Invalid }");
    expect(codes(missing)).toContain("incomplete-scenario");
    const wrong = base.replace("status: placed, total", "status: shipped, total").replace("then: THEN", "then: { raises: Invalid }");
    expect(codes(wrong)).toContain("invalid-scenario-value");
  });

  test("renaming an error invalidates scenarios before generation", () => {
    expect(codes(base.replace("then: THEN", "then: { raises: Invalidd }"))).toContain("unknown-error");
  });
});

describe("expressions", () => {
  const ctx: ContextIR = {
    name: "X",
    glossary: [],
    errors: [],
    enums: [{ name: "Status", values: ["draft", "placed"], path: [] }],
    valueObjects: [],
    aggregates: [],
    extensionPoints: [],
    useCases: [],
    policies: [],
    queries: [],
    path: [],
  };
  const env = () =>
    makeEnv(ctx, {
      self: {
        name: "Order",
        fields: new Map<string, Type>([
          ["status", { k: "enum", name: "Status" }],
          ["total", T.Integer],
          ["at", { k: "optional", inner: T.DateTime }],
          ["tags", { k: "list", item: T.String }],
        ]),
      },
    });

  test("parses precedence: not > and > or", () => {
    const e = parseExpr("not a or b and c");
    expect(e.t).toBe("binary");
    expect((e as { op: string }).op).toBe("or");
  });

  test("rejects python-isms", () => {
    expect(() => parseExpr("a = 1")).toThrow();
    expect(() => parseExpr("a && b")).toThrow();
    expect(() => parseExpr("1 < a < 3")).toThrow();
    expect(checkExpression("__import__('os')", env(), T.Boolean).errors.length).toBeGreaterThan(0);
  });

  test("contextual enum resolution on either side", () => {
    expect(checkExpression("status == placed", env(), T.Boolean).errors).toEqual([]);
    expect(checkExpression("placed == status", env(), T.Boolean).errors).toEqual([]);
    expect(checkExpression("Status.placed != status", env(), T.Boolean).errors).toEqual([]);
    expect(checkExpression("status == shipped", env(), T.Boolean).errors.length).toBe(1);
  });

  test("null narrowing through and / or / not", () => {
    expect(checkExpression("at != null and at > at", env(), T.Boolean).errors).toEqual([]);
    expect(checkExpression("at == null or at > at", env(), T.Boolean).errors).toEqual([]);
    expect(checkExpression("not (at == null) and at > at", env(), T.Boolean).errors).toEqual([]);
    expect(checkExpression("at > at", env(), T.Boolean).errors.length).toBe(1);
  });

  test("builtins are typed", () => {
    expect(checkExpression("not is_empty(tags) and contains(tags, 'vip')", env(), T.Boolean).errors).toEqual([]);
    expect(checkExpression("contains(tags, 3)", env(), T.Boolean).errors.length).toBe(1);
    expect(checkExpression("length(total) > 1", env(), T.Boolean).errors.length).toBe(1);
  });
});

describe("QA fixes (2026-10-03)", () => {
  const twoOrders = (extraInput = "") =>
    model(
      `        operations:
          - name: place
            changes: { status: placed }`,
    ) +
    `    use_cases:
      - name: place_both
        command: PlaceBoth
        transaction: required
        input: [{ name: first_id, type: UUID }, { name: second_id, type: UUID }${extraInput}]
        steps:
          - load: { aggregate: Order, by: first_id, as: first, not_found: Invalid }
          - load: { aggregate: Order, by: second_id, as: second, not_found: Invalid }
          - invoke: { target: first, operation: place }
          - invoke: { target: second, operation: place }
          - save: first
          - save: second
`;

  test("two instances of the same aggregate changed in one transaction are reported", () => {
    const d = validateModelText(twoOrders()).diagnostics.find((x) => x.code === "multi-aggregate-transaction");
    expect(d?.severity).toBe("warning");
    expect(d?.message).toBe("Use case place_both changes several aggregates (first: Order, second: Order) in one transaction");
    // One instance changed twice is still one aggregate.
    const once = twoOrders().replace("          - invoke: { target: second, operation: place }\n", "          - invoke: { target: first, operation: place }\n").replace("          - save: second\n", "");
    expect(validateModelText(once).diagnostics.map((x) => x.code)).not.toContain("multi-aggregate-transaction");
  });

  test("YAML that expands too many aliases is a positioned diagnostic, not a crash", () => {
    const yaml = "a: &a [x, x, x, x, x, x, x, x, x, x]\nb: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]\nc: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b, *b]\nd: [*c, *c, *c, *c, *c, *c, *c, *c, *c, *c]\n";
    const r = validateModelText(yaml);
    expect(r.ok).toBe(false);
    expect(r.diagnostics).toHaveLength(1);
    expect(r.diagnostics[0]).toMatchObject({ severity: "error", code: "yaml-aliases", line: 2, column: 8, path: ["b", 0] });
  });

  test("an unquoted bracket in a flow map gets a precise hint and location", () => {
    const text = model().replace("          - { name: total, type: Integer }", "          - { name: tags, type: List[String] }");
    const ds = validateModelText(text).diagnostics;
    expect(ds).toHaveLength(1); // the parser's follow-up errors on the same line are dropped
    expect(ds[0]).toMatchObject({ code: "yaml-syntax", path: ["contexts", 0, "aggregates", 0, "fields", 2, "type"] });
    expect(ds[0]!.hint).toBe('Write it quoted: type: "List[String]"');
    expect(ds[0]!.line).toBeGreaterThan(0);
  });

  test("a field named like an enum value: the diagnostic names the shadowing and the qualified form", () => {
    const text = model(
      `        invariants:
          - { name: r, expression: status == placed, error: Invalid }`,
    ).replace("          - { name: note, type: String, required: false }", "          - { name: placed, type: Integer }");
    const d = validateModelText(text).diagnostics.find((x) => x.severity === "error")!;
    expect(d.message).toBe('Cannot compare Status with Integer: "placed" is the field placed (Integer), not the enum value Status.placed');
    expect(d.hint).toContain("Write Status.placed for the enum value");
    // The qualified form works end to end.
    expect(codes(text.replace("status == placed", "status == Status.placed"))).toEqual([]);
  });

  test("a field whose type is wrong is reported once, not again where it is used", () => {
    const text = model(
      `        invariants:
          - { name: r, expression: other != null, error: Invalid }
        operations:
          - name: relink
            changes: { other: other }
        scenarios:
          - name: s
            when:
              construct: { id: "00000000-0000-0000-0000-000000000001", status: draft, total: 1, other: "00000000-0000-0000-0000-000000000002" }
            then: { raises: Invalid }`,
    ).replace("          - { name: note, type: String, required: false }", '          - { name: other, type: "Ref[Status]", required: false }');
    const errors = validateModelText(text).diagnostics.filter((d) => d.severity === "error");
    expect(errors.map((d) => d.code)).toEqual(["unknown-type"]);
  });

  test("entity-typed parameters are flagged: a use case can only pass entities it already holds", () => {
    const text = model(
      `        entities:
          - name: Line
            identity: line_id
            fields: [{ name: line_id, type: Integer }]
        operations:
          - name: replace_lines
            parameters: [{ name: lines, type: "List[Line]" }]
            changes: { lines: lines }`,
    ).replace("          - { name: note, type: String, required: false }", '          - { name: lines, type: "List[Line]" }');
    const d = validateModelText(text).diagnostics.find((x) => x.code === "entity-parameter");
    expect(d).toMatchObject({ severity: "warning", path: ["contexts", 0, "aggregates", 0, "operations", 0, "parameters", 0, "type"] });
    expect(d!.message).toBe('Operation replace_lines takes entity List[Line] as "lines", which a use case cannot create');
    // Passing the lines of a loaded aggregate is the one way a use case can call it.
    const withUseCase =
      text +
      `    use_cases:
      - name: copy_lines
        command: CopyLines
        input: [{ name: from_id, type: UUID }, { name: to_id, type: UUID }]
        steps:
          - load: { aggregate: Order, by: from_id, as: source, not_found: Invalid }
          - load: { aggregate: Order, by: to_id, as: target, not_found: Invalid }
          - invoke: { target: target, operation: replace_lines, args: { lines: source.lines } }
          - save: target
`;
    expect(codes(withUseCase)).toEqual([]);
  });
});

describe("rule coverage is credited only when it is sound (QA 2026-10-03)", () => {
  const usageOf = (text: string) => {
    const r = validateModelText(text);
    if (!r.analysis) throw new Error(JSON.stringify(r.diagnostics));
    return ruleUsage(r.analysis);
  };

  test("a scenario raising an error that two rules share counts for neither", () => {
    const usage = usageOf(SAMPLE);
    for (const rule of ["expiry_after_creation", "accepted_invitation_has_accepted_at"]) {
      const u = usage.find((x) => x.rule === rule)!;
      expect(u.scenarios).toEqual([]);
      expect(u.ambiguous.map((a) => a.name)).toEqual(["invitation_window_must_be_positive", "past_expiry_is_rejected"]);
    }
    expect(usage.find((x) => x.rule === "expiry_after_creation")!.ambiguous[0]!.alsoRaisedBy).toEqual(["invariant accepted_invitation_has_accepted_at"]);
    // Both are still covered, by tests built from violating values derived from the scenarios.
    expect(usage.find((x) => x.rule === "expiry_after_creation")!.derived).toEqual({
      test: "test_invariant_cleaning_staff_invitation_expiry_after_creation",
      from: "email_is_normalized",
      changed: ["expires_at"],
    });
    expect(usage.find((x) => x.rule === "accepted_invitation_has_accepted_at")!.tests).toEqual(["test_invariant_cleaning_staff_invitation_accepted_invitation_has_accepted_at"]);
  });

  test("with its own error, the same scenario counts for the rule it exercises", () => {
    const text = SAMPLE.replace(
      "            expression: status != accepted or accepted_at != null\n            error: InvalidInvitationWindow",
      "            expression: status != accepted or accepted_at != null\n            error: InvitationNotDeliverable",
    );
    const u = usageOf(text).find((x) => x.rule === "expiry_after_creation")!;
    expect(u.scenarios.map((s) => s.name)).toEqual(["invitation_window_must_be_positive", "past_expiry_is_rejected"]);
    expect(u.ambiguous).toEqual([]);
  });

  test("a guard whose error a use case's fail step can raise too is ambiguous for that use case's scenarios", () => {
    const withUseCase = (failStep: string) =>
      model(
        `        state_guards:
          - { name: is_draft, expression: status == draft, error: Invalid }
        operations:
          - name: place
            require: [is_draft]
            changes: { status: placed }`,
      ) +
      `    use_cases:
      - name: place_order
        command: PlaceOrder
        input: [{ name: order_id, type: UUID }]
        steps:
          - load: { aggregate: Order, by: order_id, as: order }
${failStep}          - invoke: { target: order, operation: place }
          - save: order
        scenarios:
          - name: placed_order_cannot_be_placed_again
            given:
              aggregates: [{ type: Order, fields: { id: "00000000-0000-0000-0000-000000000001", status: placed, total: 1 } }]
            when: { input: { order_id: "00000000-0000-0000-0000-000000000001" } }
            then: { raises: Invalid }
`;
    const plain = usageOf(withUseCase("")).find((x) => x.rule === "is_draft")!;
    expect(plain.scenarios.map((s) => s.name)).toEqual(["placed_order_cannot_be_placed_again"]);
    const withFail = usageOf(withUseCase("          - if: { condition: order.total > 100, then: [{ fail: Invalid }] }\n")).find((x) => x.rule === "is_draft")!;
    expect(withFail.scenarios).toEqual([]);
    expect(withFail.ambiguous).toEqual([expect.objectContaining({ name: "placed_order_cannot_be_placed_again", alsoRaisedBy: ["fail step in place_order"] })]);
  });

  test("violating values: found when a small change breaks only the target rule, absent when the rule cannot fail", () => {
    const r = validateModelText(SAMPLE);
    const d = deriveViolations(r.analysis!.contexts.get("CleaningStaff")!);
    expect(d.map((x) => `${x.owner}.${x.rule}:${x.changed.join("+")}`)).toEqual([
      "CleaningStaffInvitation.expiry_after_creation:expires_at",
      "CleaningStaffInvitation.accepted_invitation_has_accepted_at:status",
    ]);
    expect(d[1]!.record).toMatchObject({ status: "accepted", email: { value: "staff@example.com" } }); // normalized like Python does
    // total >= 0 can never fail for a field constrained to min: 0.
    const never = model(
      `        invariants:
          - { name: non_negative, expression: total >= 0, error: Invalid }
        scenarios:
          - name: ok
            when:
              construct: { id: "00000000-0000-0000-0000-000000000001", status: draft, total: 1 }
            then: { state: { total: 1 } }`,
    ).replace("{ name: total, type: Integer }", "{ name: total, type: Integer, constraints: { min: 0 } }");
    expect(deriveViolations(validateModelText(never).analysis!.contexts.get("Sales")!)).toEqual([]);
  });

  test("evaluation over scenario values follows Python semantics for the generated operators", () => {
    const ctx: ContextIR = { name: "X", glossary: [], errors: [], enums: [{ name: "Status", values: ["draft", "placed"], path: [] }], valueObjects: [], aggregates: [], extensionPoints: [], useCases: [], policies: [], queries: [], path: [] };
    const fields = new Map<string, Type>([
      ["status", { k: "enum", name: "Status" }],
      ["total", T.Integer],
      ["at", { k: "optional", inner: T.DateTime }],
      ["tags", { k: "list", item: T.String }],
    ]);
    const e = (src: string) => checkExpression(src, makeEnv(ctx, { self: { name: "Order", fields } }), T.Boolean).expr!;
    expect(evaluateOnValues(e("status == placed and total >= 1"), { status: "placed", total: 1 })).toBe(true);
    expect(evaluateOnValues(e("at == null or at > at"), { at: null })).toBe(true);
    expect(evaluateOnValues(e("not is_empty(tags) and contains(tags, 'vip')"), { tags: ["vip"] })).toBe(true);
    expect(evaluateOnValues(e("at != null"), {})).toBe(false);
    expect(evaluateOnValues(e("at != null and at > at"), { at: "2026-01-01T10:00:00+00:00" })).toBe(false);
  });

  test("strict coverage diagnostics: untested rules, unused errors, unused extension points", () => {
    const r = validateModelText(SAMPLE);
    expect(coverageDiagnostics(r.analysis!)).toEqual([]);
    const text = SAMPLE.replace(
      "      - name: EmailBlocked\n",
      "      - name: NeverRaised\n        code: never_raised\n        message: never\n      - name: EmailBlocked\n",
    ).replace(
      "    extension_points:\n",
      "    extension_points:\n      - { name: never_called, parameters: [], returns: Boolean, test_default: true }\n",
    );
    const ds = coverageDiagnostics(validateModelText(text).analysis!, parseModel(text).locate);
    expect(ds.map((d) => d.code).sort()).toEqual(["unused-error", "unused-extension-point"]);
    expect(ds.every((d) => d.severity === "warning" && (d.line ?? 0) > 0)).toBe(true);
  });
});

describe("review fixes (core-model)", () => {
  const withCustomer = (aggregateExtra: string) =>
    model(aggregateExtra)
      .replace("          - { name: note, type: String, required: false }", '          - { name: note, type: String, required: false }\n          - { name: customer, type: "Ref[Customer]" }')
      .replace("    aggregates:\n", "    aggregates:\n      - name: Customer\n        identity: id\n        fields:\n          - { name: id, type: UUID }\n");
  const errors = (text: string) => validateModelText(text).diagnostics.filter((d) => d.severity === "error").map((d) => `${d.code}: ${d.message}`);
  const warnings = (text: string) => validateModelText(text).diagnostics.filter((d) => d.severity === "warning").map((d) => d.code);

  test("CORE-1: a Ref to one aggregate is not accepted where a Ref to another is expected", () => {
    const op = (param: string) => `        operations:
          - name: reassign
            parameters: [{ name: other, type: "${param}" }]
            changes: { customer: other }`;
    expect(errors(withCustomer(op("Ref[Order]")))).toEqual(["invalid-expression: Expected Ref[Customer], got Ref[Order]"]);
    expect(errors(withCustomer(op("Ref[Customer]")))).toEqual([]);
    // A plain UUID (an id field, ids.new()) still fits any Ref.
    expect(errors(withCustomer(op("UUID")))).toEqual([]);
  });

  test("CORE-2: Ref[X] is rejected when X's identity is not a UUID, instead of failing at every use", () => {
    const text = model()
      .replace("    aggregates:\n", "    aggregates:\n      - name: Shelf\n        identity: number\n        fields:\n          - { name: number, type: Integer }\n")
      .replace("          - { name: note, type: String, required: false }", '          - { name: note, type: String, required: false }\n          - { name: shelf, type: "Ref[Shelf]" }');
    expect(errors(text)).toEqual(["unknown-type: Ref[Shelf] needs Shelf's identity to be a UUID, but Shelf.number is Integer"]);
  });

  const useCase = (steps: string, input = "[{ name: order_id, type: UUID }, { name: go, type: Boolean }]") =>
    model(
      `        operations:
          - name: place
            changes: { status: placed }
          - name: annotate
            parameters: [{ name: text, type: String }]
            changes: { note: text }
        state_guards:
          - { name: accepts, parameters: [{ name: text, type: String }], expression: "note == null or text != note", error: Invalid }`,
      `    use_cases:
      - name: run
        command: Run
        input: ${input}
        steps:
          - load: { aggregate: Order, by: order_id, as: order }
${steps}`,
    );

  test("CORE-3: changing and saving inside one branch of an if is not an unsaved change", () => {
    const steps = `          - if:
              condition: go
              then:
                - invoke: { target: order, operation: place }
                - save: order`;
    expect(warnings(useCase(steps))).toEqual([]);
    // Saved in one branch, changed but not saved in the other: still reported.
    const unsavedElse = `${steps}
              else:
                - invoke: { target: order, operation: place }`;
    expect(warnings(useCase(unsavedElse))).toEqual(["unsaved-change"]);
    // Changed again after the save.
    const changedAgain = `          - invoke: { target: order, operation: place }
          - save: order
          - invoke: { target: order, operation: place }`;
    expect(warnings(useCase(changedAgain))).toEqual(["unsaved-change"]);
  });

  const optionalText = "[{ name: order_id, type: UUID }, { name: text, type: String, required: false }]";

  test("CORE-4: a null check in an if condition narrows the input inside the branch and after a guard clause", () => {
    const inBranch = `          - if:
              condition: text != null
              then:
                - invoke: { target: order, operation: annotate, args: { text: text } }
                - save: order`;
    expect(errors(useCase(inBranch, optionalText))).toEqual([]);
    const guardClause = `          - if:
              condition: text == null
              then:
                - fail: Invalid
          - invoke: { target: order, operation: annotate, args: { text: text } }
          - save: order`;
    expect(errors(useCase(guardClause, optionalText))).toEqual([]);
    const unchecked = `          - invoke: { target: order, operation: annotate, args: { text: text } }
          - save: order`;
    expect(errors(useCase(unchecked, optionalText))).toEqual(["invalid-expression: Expected String, got Optional[String]"]);
    // The else-branch of a non-null check does not see a narrowed value.
    const wrongBranch = `          - if:
              condition: text != null
              then:
                - save: order
              else:
                - invoke: { target: order, operation: annotate, args: { text: text } }
                - save: order`;
    expect(errors(useCase(wrongBranch, optionalText))).toEqual(["invalid-expression: Expected String, got Optional[String]"]);
  });

  test("CORE-5: guard arguments see the null check before them", () => {
    const steps = `          - if:
              condition: text != null and order.accepts(text)
              then:
                - invoke: { target: order, operation: place }
                - save: order`;
    expect(errors(useCase(steps, optionalText))).toEqual([]);
  });

  test("CORE-10: an event field value may be a YAML list", () => {
    const text = model(`        operations:
          - name: place
            changes: { status: placed }
            emits:
              - name: Placed
                fields: [{ name: statuses, value: [status, Status.draft] }]`);
    expect(errors(text)).toEqual([]);
    expect(validateModelText(text).analysis!.contexts.get("Sales")!.events.get("Placed")!.fields.map((f) => f.type)).toEqual([{ k: "list", item: { k: "enum", name: "Status" } }]);
  });

  test("CORE-11: YAML numbers in expressions keep their decimal form; integers beyond 2^53 are rejected", () => {
    const changes = (v: string) =>
      model(`        operations:
          - name: set_total
            changes: { total: ${v} }`).replace("{ name: total, type: Integer }", "{ name: total, type: Decimal }");
    expect(errors(changes("0.0000001"))).toEqual([]);
    expect(parseModel(changes("0.0000001")).model!.contexts[0]!.aggregates[0]!.operations[0]!.changes).toEqual({ total: "0.0000001" });
    expect(errors(changes("12345678901234567890"))[0]).toContain("is too large");
    expect(() => parseExpr("x == 12345678901234567890")).toThrow("Integer 12345678901234567890 is too large");
  });

  test("CORE-12: an emptied authorize list is an error, not 'any authenticated caller'", () => {
    const text = (auth: string) => `schema_version: 1
project: demo
security:
  roles: [admin, staff]
  authentication: { scheme: bearer_jwt, issuer: x, audience: y }
contexts:
  - name: Sales
    aggregates:
      - name: Order
        identity: id
        authorize: ${auth}
        fields:
          - { name: id, type: UUID }
`;
    expect(errors(text("{ roles: [] }"))).toEqual(["empty-authorize: authorize lists no roles or permissions"]);
    expect(errors(text("{ roles: [], permissions: [] }"))).toEqual(["empty-authorize: authorize lists no roles or permissions"]);
    expect(errors(text("{ roles: [admin] }"))).toEqual([]);
    expect(errors(text("authenticated"))).toEqual([]);
  });

  test("CORE-13: scenario dates must exist on the calendar", () => {
    const text = (at: string) =>
      model(`        factories:
          - name: open
            parameters: [{ name: id, type: UUID }, { name: at, type: DateTime }, { name: on, type: Date }]
            fields: { id: id, status: Status.draft, total: 0, placed_at: at, due: on }
        scenarios:
          - name: opens
            when: { factory: open, args: { id: "6f1c2a8e-0000-4000-8000-000000000001", at: "${at}", on: "2028-02-29" } }
            then: { state: { placed_at: "${at}" } }`).replace(
        "          - { name: note, type: String, required: false }",
        "          - { name: note, type: String, required: false }\n          - { name: placed_at, type: DateTime }\n          - { name: due, type: Date }",
      );
    expect(errors(text("2028-02-29T10:00Z"))).toEqual([]);
    expect(errors(text("2026-01-01T10:00:00+09:00"))).toEqual([]);
    for (const bad of ["2026-02-29T10:00Z", "2026-02-30T10:00Z", "2026-13-01T10:00Z", "2026-01-01T24:00Z", "2026-01-01T10:60Z", "2026-01-01T10:00+15:00"]) {
      expect(errors(text(bad))).toEqual([
        `invalid-scenario-value: Expected a valid ISO-8601 date-time with UTC offset, got "${bad}"`,
        `invalid-scenario-value: Expected a valid ISO-8601 date-time with UTC offset, got "${bad}"`,
      ]);
    }
  });

  test("GP-1: the project name has no control characters or line breaks", () => {
    for (const bad of ["demo\\nx", "demo\\rx", "demo\\tx", "demo\\u0085x", "demo\\u2028x", "demo\\u2029x"]) {
      expect(codes(model().replace("project: demo", `project: "${bad}"`))).toEqual(["invalid-name"]);
    }
    expect(codes(model().replace("project: demo", 'project: "Demo Shop — 2"'))).toEqual([]);
  });

  test("validateModelText locates paths in the text it validated", () => {
    const r = validateModelText(model());
    expect(r.locate(["contexts", 0, "aggregates", 0, "name"])).toEqual({ line: 11, column: 15 });
  });

  test("CORE-15: a typo'd key does not hide the model's other errors", () => {
    const text = model().replace("    errors:\n", "    descripton: typo\n    errors:\n").replace("{ name: total, type: Integer }", "{ name: total, type: Integr }");
    expect(codes(text)).toEqual(["unknown-key", "unknown-type"]);
  });

  test("CORE-20: rule usage counts guard calls in let values and load keys", () => {
    const text = useCase(`          - let: { name: ok, value: 'order.accepts("x")' }
          - if:
              condition: ok
              then:
                - invoke: { target: order, operation: place }
                - save: order`);
    expect(errors(text)).toEqual([]);
    const usage = ruleUsage(validateModelText(text).analysis!).find((u) => u.rule === "accepts")!;
    expect(usage.appliedBy.map((a) => a.path.join("."))).toEqual(["contexts.0.use_cases.0.steps.1.let.value"]);
  });
});
