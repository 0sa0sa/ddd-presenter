import { describe, expect, test } from "bun:test";
import { indexSource, references, renameAt, renameSymbol, splitModelText, symbolId, YAML_FILE, type ModelIR, type ModelSource, type SymbolKind } from "../src/index.ts";

/** Two contexts that declare the same names, and two aggregates of one context with the same members. */
const TWINS = `schema_version: 1
project: twins
contexts:
  - name: Sales
    errors:
      - { name: Gone, code: gone, message: gone }
      - { name: Closed, code: closed, message: closed }
    enums:
      - { name: Status, values: [open, done] }
    aggregates:
      - name: Order
        identity: id
        fields:
          - { name: id, type: UUID }
          - { name: status, type: Status }
        state_guards:
          - { name: is_open, expression: status == Status.open, error: Closed }
        factories:
          - name: start
            parameters: [{ name: id, type: UUID }]
            fields: { id: id, status: Status.open }
            emits: [{ name: Placed, fields: [id] }]
        operations:
          - name: close
            require: [is_open]
            changes: { status: Status.done }
        scenarios:
          - name: closes
            given: { aggregate: { id: "6f1c2a8e-0000-4000-8000-000000000001", status: open } }
            when: { operation: close }
            then: { state: { status: done } }
      - name: Cart
        identity: id
        fields:
          - { name: id, type: UUID }
          - { name: status, type: Status }
        state_guards:
          - { name: is_open, expression: status == Status.open, error: Closed }
        factories:
          - name: start
            parameters: [{ name: id, type: UUID }]
            fields: { id: id, status: Status.open }
        operations:
          - name: close
            require: [is_open]
            changes: { status: Status.done }
    use_cases:
      - name: close_both
        command: CloseBoth
        input: [{ name: order_id, type: UUID }, { name: cart_id, type: UUID }]
        steps:
          - load: { aggregate: Order, by: order_id, as: order, not_found: Gone }
          - load: { aggregate: Cart, by: cart_id, as: cart, not_found: Gone }
          - if: { condition: not order.is_open or not cart.is_open, then: [{ fail: Closed }] }
          - invoke: { target: order, operation: close }
          - invoke: { target: cart, operation: close }
          - save: order
          - save: cart
      - name: start_order
        command: StartOrder
        input: [{ name: id, type: UUID }]
        steps:
          - create: { aggregate: Order, factory: start, as: order, args: { id: id } }
          - save: order
          - publish: Placed
          - return: order.id
        scenarios:
          - name: starts
            when: { input: { id: "6f1c2a8e-0000-4000-8000-000000000001" } }
            then: { emits: [{ event: Placed }] }
  - name: Billing
    errors:
      - { name: Gone, code: gone, message: gone }
    aggregates:
      - name: Order
        identity: id
        fields: [{ name: id, type: UUID }]
        factories:
          - name: start
            parameters: [{ name: id, type: UUID }]
            fields: { id: id }
            emits: [{ name: Placed, fields: [id] }]
    use_cases:
      - name: open_bill
        command: OpenBill
        input: [{ name: id, type: UUID }]
        steps:
          - create: { aggregate: Order, factory: start, as: order, args: { id: id } }
          - save: order
          - publish: Placed
      - name: find_bill
        command: FindBill
        input: [{ name: id, type: UUID }]
        steps:
          - load: { aggregate: Order, by: id, as: order, not_found: Gone }
          - return: order.id
    policies:
      - { name: bill_placed_order, when: Sales.Placed, run: open_bill, args: { id: event.id } }
relationships:
  - { upstream: Sales, downstream: Billing, pattern: customer_supplier, events: [Placed] }
`;

/** The same model in each format, and how to put a cursor on a piece of text in it. */
const FORMATS: { name: string; src: ModelSource; cursor: (needle: string, delta?: number) => [string, number] }[] = [
  {
    name: "YAML",
    src: { format: "yaml", text: TWINS },
    cursor: (needle, delta = 0) => [YAML_FILE, TWINS.indexOf(needle) + delta],
  },
  (() => {
    const files = splitModelText(TWINS).files;
    return {
      name: "multi-file",
      src: { format: "split" as const, files },
      cursor: (needle: string, delta = 0): [string, number] => {
        const file = Object.keys(files).find((f) => files[f]!.includes(needle))!;
        return [file, files[file]!.indexOf(needle) + delta];
      },
    };
  })(),
];

const modelOf = (src: ModelSource, files: Record<string, string>): ModelIR => {
  const ix = indexSource(src.format === "yaml" ? { format: "yaml", text: files[YAML_FILE]! } : { format: "split", files });
  expect(ix.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  return ix.model!;
};
const ctx = (m: ModelIR, name: string) => m.contexts.find((c) => c.name === name)!;
const agg = (m: ModelIR, context: string, name: string) => ctx(m, context).aggregates.find((a) => a.name === name)!;
/** Every step of a use case, `if` branches flattened. */
const steps = (m: ModelIR, context: string, useCase: string) => {
  const flat = (list: ModelIR["contexts"][number]["useCases"][number]["steps"]): typeof list => list.flatMap((s) => (s.kind === "if" ? [s, ...flat(s.then), ...flat(s.else)] : [s]));
  return flat(ctx(m, context).useCases.find((u) => u.name === useCase)!.steps);
};

for (const f of FORMATS) {
  describe(`rename by reference (${f.name})`, () => {
    const rename = (context: string, kind: SymbolKind, name: string, to: string, owner?: string) => {
      const r = renameSymbol(f.src, symbolId(context, kind, name, owner), to);
      if (!r.ok) throw new Error(r.error);
      return modelOf(f.src, r.files);
    };

    test("the model is valid, and every renamable declaration has its references placed", () => {
      const ix = indexSource(f.src);
      expect(ix.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      expect(ix.unplaced).toEqual([]);
      expect(ix.ambiguous).toEqual([]);
    });

    test("one of two errors named alike in different contexts", () => {
      const m = rename("Sales", "error", "Gone", "Missing");
      expect(ctx(m, "Sales").errors.map((e) => e.name)).toEqual(["Missing", "Closed"]);
      expect(ctx(m, "Billing").errors.map((e) => e.name)).toEqual(["Gone"]);
      expect(steps(m, "Sales", "close_both").flatMap((s) => (s.kind === "load" ? [s.notFound] : []))).toEqual(["Missing", "Missing"]);
      expect(steps(m, "Billing", "find_bill").flatMap((s) => (s.kind === "load" ? [s.notFound] : []))).toEqual(["Gone"]);
    });

    test("one of two aggregates named alike in different contexts", () => {
      const m = rename("Sales", "aggregate", "Order", "Purchase");
      expect(ctx(m, "Sales").aggregates.map((a) => a.name)).toEqual(["Purchase", "Cart"]);
      expect(ctx(m, "Billing").aggregates.map((a) => a.name)).toEqual(["Order"]);
      expect(steps(m, "Sales", "start_order")[0]).toMatchObject({ kind: "create", aggregate: "Purchase" });
      expect(steps(m, "Billing", "open_bill")[0]).toMatchObject({ kind: "create", aggregate: "Order" });
    });

    test("one of two events named alike: the other context's policy and contract follow it, its own event stays", () => {
      const m = rename("Sales", "event", "Placed", "Ordered");
      expect(agg(m, "Sales", "Order").factories[0]!.emits.map((e) => e.name)).toEqual(["Ordered"]);
      expect(steps(m, "Sales", "start_order")[2]).toMatchObject({ kind: "publish", event: "Ordered" });
      expect(ctx(m, "Sales").useCases[1]!.scenarios[0]!.then.emits).toEqual([expect.objectContaining({ event: "Ordered" })]);
      expect(ctx(m, "Billing").policies[0]!.when).toBe("Sales.Ordered");
      expect(m.relationships[0]!.events).toEqual(["Ordered"]);
      expect(agg(m, "Billing", "Order").factories[0]!.emits.map((e) => e.name)).toEqual(["Placed"]);
      expect(steps(m, "Billing", "open_bill")[2]).toMatchObject({ kind: "publish", event: "Placed" });
    });

    test("one of three factories named alike (two aggregates of one context, and another context)", () => {
      const m = rename("Sales", "factory", "start", "begin", "Order");
      expect(agg(m, "Sales", "Order").factories.map((x) => x.name)).toEqual(["begin"]);
      expect(agg(m, "Sales", "Cart").factories.map((x) => x.name)).toEqual(["start"]);
      expect(agg(m, "Billing", "Order").factories.map((x) => x.name)).toEqual(["start"]);
      expect(steps(m, "Sales", "start_order")[0]).toMatchObject({ factory: "begin" });
      expect(steps(m, "Billing", "open_bill")[0]).toMatchObject({ factory: "start" });
    });

    test("one of two guards named alike: the receiver decides which reference is renamed", () => {
      const m = rename("Sales", "guard", "is_open", "still_open", "Order");
      expect(agg(m, "Sales", "Order").stateGuards.map((g) => g.name)).toEqual(["still_open"]);
      expect(agg(m, "Sales", "Order").operations[0]!.require).toEqual(["still_open"]);
      expect(agg(m, "Sales", "Cart").stateGuards.map((g) => g.name)).toEqual(["is_open"]);
      expect(agg(m, "Sales", "Cart").operations[0]!.require).toEqual(["is_open"]);
      expect(steps(m, "Sales", "close_both")[2]).toMatchObject({ kind: "if", condition: "not order.still_open or not cart.is_open" });
    });

    test("one of two operations named alike: only the invoke on that aggregate's variable follows", () => {
      const m = rename("Sales", "operation", "close", "shut", "Cart");
      expect(agg(m, "Sales", "Cart").operations.map((o) => o.name)).toEqual(["shut"]);
      expect(agg(m, "Sales", "Order").operations.map((o) => o.name)).toEqual(["close"]);
      expect(agg(m, "Sales", "Order").scenarios[0]!.when).toMatchObject({ kind: "operation", operation: "close" });
      expect(steps(m, "Sales", "close_both").flatMap((s) => (s.kind === "invoke" ? [`${s.target}.${s.operation}`] : []))).toEqual(["order.close", "cart.shut"]);
    });

    test("one of two fields named alike: its rules, data keys and scenario values follow, the other aggregate's stay", () => {
      const m = rename("Sales", "field", "status", "state", "Order");
      const order = agg(m, "Sales", "Order");
      expect(order.fields.map((x) => x.name)).toEqual(["id", "state"]);
      expect(order.stateGuards[0]!.expression).toBe("state == Status.open");
      expect(Object.keys(order.factories[0]!.fields)).toEqual(["id", "state"]);
      expect(Object.keys(order.operations[0]!.changes)).toEqual(["state"]);
      expect(order.scenarios[0]!.given!.aggregate).toMatchObject({ state: "open" });
      expect(order.scenarios[0]!.then.state).toEqual({ state: "done" });
      const cart = agg(m, "Sales", "Cart");
      expect(cart.fields.map((x) => x.name)).toEqual(["id", "status"]);
      expect(cart.stateGuards[0]!.expression).toBe("status == Status.open");
    });

    test("a field written by shorthand (`new { id }`) keeps the value it copies", () => {
      const m = rename("Sales", "field", "id", "ident", "Order");
      const order = agg(m, "Sales", "Order");
      expect(order.identity).toBe("ident");
      expect(order.factories[0]!.fields).toMatchObject({ ident: "id" });
      // The event copies the factory's parameter `id`, which is not the field.
      expect(order.factories[0]!.emits[0]!.fields.map((x) => x.name)).toEqual(["id"]);
      expect(steps(m, "Sales", "start_order")[3]).toMatchObject({ kind: "return", value: "order.ident" });
      expect(agg(m, "Billing", "Order").fields.map((x) => x.name)).toEqual(["id"]);
    });

    test("an enum value: qualified and bare uses, and scenario data", () => {
      const m = rename("Sales", "enumValue", "open", "active", "Status");
      expect(ctx(m, "Sales").enums[0]!.values).toEqual(["active", "done"]);
      const order = agg(m, "Sales", "Order");
      expect(order.stateGuards[0]!.expression).toBe("status == Status.active");
      expect(order.factories[0]!.fields).toMatchObject({ status: "Status.active" });
      expect(order.scenarios[0]!.given!.aggregate).toMatchObject({ status: "active" });
      expect(agg(m, "Sales", "Cart").stateGuards[0]!.expression).toBe("status == Status.active");
    });

    test("a use case and the command named after it are one name: renaming either renames both", () => {
      const byUseCase = rename("Sales", "useCase", "close_both", "finish_both");
      expect(ctx(byUseCase, "Sales").useCases.map((u) => [u.name, u.command])).toEqual([
        ["finish_both", "FinishBoth"],
        ["start_order", "StartOrder"],
      ]);
      const byCommand = rename("Billing", "command", "OpenBill", "StartBill");
      expect(ctx(byCommand, "Billing").useCases.map((u) => [u.name, u.command])).toEqual([
        ["start_bill", "StartBill"],
        ["find_bill", "FindBill"],
      ]);
      // The policy that runs it follows.
      expect(ctx(byCommand, "Billing").policies[0]!.run).toBe("start_bill");
    });

    test("a use case or command name already taken is refused", () => {
      expect(renameSymbol(f.src, symbolId("Sales", "useCase", "close_both"), "start_order")).toMatchObject({ ok: false, error: "start_order はコンテキスト Sales ですでに使われています" });
      // A command is generated as a class: it shares the names of the context's types.
      expect(renameSymbol(f.src, symbolId("Sales", "command", "CloseBoth"), "Cart")).toMatchObject({ ok: false, error: "Cart はコンテキスト Sales ですでに使われています" });
      expect(renameSymbol(f.src, symbolId("Sales", "field", "status", "Order"), "id")).toMatchObject({ ok: false, error: "id はコンテキスト Sales ですでに使われています" });
    });

    test("from a cursor on a reference", () => {
      const [file, offset] = f.cursor("cart.is_open", "cart.".length + 2);
      const r = renameAt(f.src, file, offset, "still_open");
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const m = modelOf(f.src, r.files);
      expect(agg(m, "Sales", "Cart").stateGuards.map((g) => g.name)).toEqual(["still_open"]);
      expect(agg(m, "Sales", "Order").stateGuards.map((g) => g.name)).toEqual(["is_open"]);
    });

    test("a name taken in the same context is refused; one taken only in another context is not", () => {
      expect(renameSymbol(f.src, symbolId("Sales", "aggregate", "Order"), "Cart")).toEqual({ ok: false, error: "Cart はコンテキスト Sales ですでに使われています" });
      expect(renameSymbol(f.src, symbolId("Sales", "guard", "is_open", "Order"), "close")).toEqual({ ok: false, error: "close はコンテキスト Sales ですでに使われています" });
      expect(rename("Billing", "aggregate", "Order", "Cart").contexts.map((c) => c.aggregates.map((a) => a.name))).toEqual([["Order", "Cart"], ["Cart"]]);
    });

    test("CORE-9: a rename that would add errors is refused", () => {
      const r = renameSymbol(f.src, symbolId("Sales", "aggregate", "Order"), "String");
      expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/^名前を変えるとエラーになります: /) });
    });

    test("renaming back gives the sources that were written", () => {
      for (const [kind, name, to, owner] of [
        ["error", "Gone", "Missing"],
        ["aggregate", "Order", "Purchase"],
        ["event", "Placed", "Ordered"],
        ["guard", "is_open", "still_open", "Order"],
        ["factory", "start", "begin", "Order"],
        ["enum", "Status", "State"],
        ["field", "status", "state", "Order"],
        ["field", "id", "ident", "Order"],
        ["enumValue", "open", "active", "Status"],
        ["useCase", "close_both", "finish_both"],
        ["command", "StartOrder", "BeginOrder"],
      ] as const) {
        const there = renameSymbol(f.src, symbolId("Sales", kind, name, owner), to);
        if (!there.ok) throw new Error(there.error);
        const next: ModelSource = f.src.format === "yaml" ? { format: "yaml", text: there.files[YAML_FILE]! } : { format: "split", files: there.files };
        const back = renameSymbol(next, symbolId("Sales", kind, to, owner), name);
        if (!back.ok) throw new Error(back.error);
        expect(back.files).toEqual(f.src.format === "yaml" ? { [YAML_FILE]: f.src.text } : f.src.files);
      }
    });

    test("references list the declaration first, then every use", () => {
      const ix = indexSource(f.src);
      const refs = references(ix, symbolId("Sales", "guard", "is_open", "Cart"));
      expect(refs[0]!.decl).toBe(true);
      // The declaration, `require: [is_open]` and `cart.is_open`.
      expect(refs.length).toBe(3);
    });
  });
}

test("a rename in YAML and the same rename in the multi-file form give the same files", () => {
  for (const [kind, name, to, owner] of [
    ["error", "Gone", "Missing"],
    ["event", "Placed", "Ordered"],
    ["operation", "close", "shut", "Cart"],
    ["field", "status", "state", "Order"],
    ["enumValue", "open", "active", "Status"],
    ["useCase", "close_both", "finish_both"],
  ] as const) {
    const yaml = renameSymbol(FORMATS[0]!.src, symbolId("Sales", kind, name, owner), to);
    const split = renameSymbol(FORMATS[1]!.src, symbolId("Sales", kind, name, owner), to);
    if (!yaml.ok || !split.ok) throw new Error("rename refused");
    expect(split.files).toEqual(splitModelText(yaml.files[YAML_FILE]!).files);
  }
});
