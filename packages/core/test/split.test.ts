import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { join } from "node:path";
import { applySplitToYaml, collectModelSources, protoFiles, sortDiagnostics, DEFAULT_MAX_PAGE_SIZE, DEFAULT_MIN_SIMILARITY, DEFAULT_PAGE_SIZE, MAX_SOURCES, type SourceTree, formatDiagnostic, isModelSource, renameAt, modelSourceText, parseExpr, parseFlow, parseModel, parseModelFiles, splitModelText, splitToYaml, validateModelFiles, validateModelText, type Diagnostic } from "../src/index.ts";

const ROOT = join(import.meta.dir, "../../..");
const FIXTURES = join(ROOT, "packages/generator/test/fixtures");
const CORPUS: [string, string][] = [
  ["cleaning-platform", join(ROOT, "examples/cleaning-platform/model.ddd.yaml")],
  ["cleaning-platform-ts", join(ROOT, "examples/cleaning-platform-ts/model.ddd.yaml")],
  ...readdirSync(FIXTURES)
    .filter((f) => f.endsWith(".ddd.yaml"))
    .map((f): [string, string] => [f, join(FIXTURES, f)]),
];

/** IR without source paths (they differ by design: YAML paths vs assembled paths are the same, but stay out of it). */
function strip(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(strip);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).filter(([k, x]) => k !== "path" && x !== undefined).map(([k, x]) => [k, strip(x)]));
  return v;
}

const errors = (ds: Diagnostic[]) => ds.filter((d) => d.severity === "error");
const splitRename = (files: Record<string, string>, file: string, offset: number, name: string) => renameAt({ format: "split", files }, file, offset, name);

/**
 * Where the YAML data and the data read back from the split files differ, as `path: yaml → split`. Scalars compare as
 * text (`return: true` reads back as "true"), and the defaults the split format leaves unwritten are filled in.
 */
function dataDifferences(yaml: unknown, split: unknown): string[] {
  const DEFAULTS: Record<string, unknown> = {
    check_on: ["construct", "transition"],
    transaction: "required",
    page: { size: DEFAULT_PAGE_SIZE, max_size: DEFAULT_MAX_PAGE_SIZE },
    min_similarity: DEFAULT_MIN_SIMILARITY,
    changes: {},
  };
  const norm = (key: string, v: unknown): unknown => {
    if (v === undefined && key in DEFAULTS) return DEFAULTS[key];
    if (key === "order_by" && Array.isArray(v)) {
      return v.map((o) => {
        const x = typeof o === "string" ? { field: o } : (o as { field: string; direction?: string });
        return { field: x.field, direction: x.direction ?? (x.field === "relevance" ? "desc" : "asc") };
      });
    }
    // An expression written as a YAML list (`tags: []`) reads back as its text.
    if (Array.isArray(v) && !v.length) return "[]";
    return v;
  };
  const out: string[] = [];
  const walk = (a: unknown, b: unknown, path: string, key: string) => {
    a = norm(key, a);
    b = norm(key, b);
    if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) return a.forEach((x, i) => walk(x, b[i], `${path}[${i}]`, key));
    const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
    if (isObj(a) && isObj(b)) {
      for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) walk(a[k], b[k], `${path}.${k}`, k);
      return;
    }
    const s = (v: unknown) => JSON.stringify(v, (_k, x: unknown) => (x === null || typeof x === "object" ? x : String(x)));
    if (s(a) !== s(b)) out.push(`${path}: ${s(a)} → ${s(b)}`);
  };
  walk(yaml, split, "", "");
  return out;
}

describe("YAML → multi-file → IR round trip", () => {
  for (const [name, path] of CORPUS) {
    test(`${name}: the split files read back into the same IR`, () => {
      const text = readFileSync(path, "utf8");
      const out = splitModelText(text);
      expect(errors(out.diagnostics)).toEqual([]);
      const back = parseModelFiles(out.files);
      expect(errors(back.diagnostics).map((d) => formatDiagnostic(d))).toEqual([]);
      expect(strip(back.model)).toEqual(strip(parseModel(text).model));
    });

    test(`${name}: the split files convert back to a YAML model with the same IR`, () => {
      const text = readFileSync(path, "utf8");
      const back = splitToYaml(splitModelText(text).files);
      expect(back.yaml).toBeDefined();
      expect(strip(parseModel(back.yaml!).model)).toEqual(strip(parseModel(text).model));
    });

    test(`${name}: unchanged split files write back the YAML exactly as it was`, () => {
      const text = readFileSync(path, "utf8");
      expect(applySplitToYaml(text, splitModelText(text).files)).toMatchObject({ yaml: text, mode: "edited" });
    });

    test(`${name}: the split files carry every YAML value, up to the known spellings of defaults`, () => {
      const text = readFileSync(path, "utf8");
      const back = parseModelFiles(splitModelText(text).files).data;
      expect(dataDifferences(parseYaml(text), back)).toEqual([]);
    });

    test(`${name}: every YAML comment is in some split file`, () => {
      const text = readFileSync(path, "utf8");
      const all = Object.values(splitModelText(text).files).join("\n");
      const comments = [...text.matchAll(/(?:^|\s)#\s?(.*)$/gm)].map((m) => m[1]!.trim()).filter(Boolean);
      expect(comments.filter((c) => !all.includes(c))).toEqual([]);
    });

    test(`${name}: validation gives the same diagnostics in both formats`, () => {
      const text = readFileSync(path, "utf8");
      const yaml = validateModelText(text);
      const split = validateModelFiles(splitModelText(text).files);
      const key = (d: Diagnostic) => `${d.severity} ${d.code} ${d.message}`;
      expect(split.diagnostics.map(key).sort()).toEqual(yaml.diagnostics.map(key).sort());
      expect(split.ok).toBe(yaml.ok);
    });
  }

  test("the files of the example look like the documented format", () => {
    const { files } = splitModelText(readFileSync(CORPUS[0]![1], "utf8"));
    expect(Object.keys(files).sort()).toEqual([
      "buf.yaml",
      "cleaning_staff.domain",
      "cleaning_staff.flow",
      "cleaning_staff.scenarios.yaml",
      "cleaning_staff/v1/cleaning_staff.proto",
      "ddd.yaml",
      "ddd/v1/options.proto",
      "staffing.domain",
      "staffing.flow",
      "staffing.scenarios.yaml",
      "staffing/v1/staffing.proto",
    ]);
    expect(files["cleaning_staff.flow"]).toContain("flow issue_invitation(email, valid_until) {\n  if is_blocked_email(email) fail EmailBlocked\n");
    expect(files["cleaning_staff.domain"]).toContain("invariant expiry_after_creation: expires_at > created_at else InvalidInvitationWindow\n");
    expect(files["cleaning_staff/v1/cleaning_staff.proto"]).toContain("  INVITATION_STATUS_PENDING = 1;\n");
    expect(files["cleaning_staff/v1/cleaning_staff.proto"]).toContain('option (ddd.v1.rate_limit) = { requests: 10 per: MINUTE by: TENANT };');
    // Settings and scenarios keep their YAML comments.
    expect(files["ddd.yaml"]).toContain("# 認証・認可・レート制限");
    expect(files["ddd.yaml"]).toContain("contexts:\n  - CleaningStaff\n  - Staffing\n");
    expect(files["cleaning_staff.scenarios.yaml"]).toStartWith("context: CleaningStaff\naggregates:\n");
  });
});

// ---------------------------------------------------------------------------
// A small hand-written model for diagnostics
// ---------------------------------------------------------------------------

const MANIFEST = `schema_version: 1
project: shop
contexts: [Ordering]
`;

const PROTO = `syntax = "proto3";
package ordering.v1;
import "ddd/v1/options.proto";
import "google/protobuf/timestamp.proto";

option (ddd.v1.context) = { name: "Ordering" subdomain: CORE };

// The order was not found.
message OrderNotFound {
  option (ddd.v1.error) = { code: "order_not_found" message: "No such order" };
}

message OrderClosed {
  option (ddd.v1.error) = { code: "order_closed" message: "The order is closed" };
}

enum OrderStatus {
  ORDER_STATUS_UNSPECIFIED = 0;
  ORDER_STATUS_OPEN = 1;
  ORDER_STATUS_PLACED = 2;
  ORDER_STATUS_PAUSED = 3 [(ddd.v1.value) = "on_hold"];
}

// An order
message Order {
  option (ddd.v1.aggregate) = { identity: "id" };
  string id = 1 [(ddd.v1.type) = UUID];
  OrderStatus status = 2;
  // When it was placed.
  optional google.protobuf.Timestamp placed_at = 3;
  repeated string tags = 4 [(ddd.v1.rules) = { max_items: 5 }];
  string customer_id = 5 [(ddd.v1.ref) = "Order"];
  string total = 6 [(ddd.v1.type) = DECIMAL];
}

service OrderingService {
  // Opens an order.
  rpc OpenOrder(OpenOrderRequest) returns (OpenOrderResponse) {}
  rpc PlaceOrder(PlaceOrderRequest) returns (PlaceOrderResponse) {
    option (ddd.v1.use_case) = { actor: "Clerk" };
  }
}

message OpenOrderRequest {}
message OpenOrderResponse {}
message PlaceOrderRequest {
  string order_id = 1 [(ddd.v1.type) = UUID];
  google.protobuf.Timestamp at = 2;
}
message PlaceOrderResponse {}
`;

const DOMAIN = `context Ordering

aggregate Order {
  // Placed orders know when.
  invariant placed_has_time: status != placed or placed_at != null else OrderClosed

  guard is_open: status == open else OrderClosed

  // Opens an order.
  factory open(id: UUID) {
    new { id, status: open, tags: [], customer_id: id, total: 0 }
  }

  operation place(at: DateTime) requires is_open {
    change { status: placed, placed_at: at }
    emit OrderPlaced { id, at }
  }
}
`;

const FLOW = `context Ordering

flow open_order() {
  let order = Order.open(id: ids.new)
  save order
  return order.id
}

flow place_order(order_id, at) {
  let order = load Order(order_id) else fail OrderNotFound
  if order.status == placed {
    return false
  } else if order.status == open {
    order.place(at: at)
  } else {
    fail OrderClosed
  }
  save order
  publish OrderPlaced after commit
  return true
}
`;

const files = (over: Record<string, string> = {}) => ({ "ddd.yaml": MANIFEST, "ordering.proto": PROTO, "ordering.domain": DOMAIN, "ordering.flow": FLOW, ...over });

describe("multi-file format: reading", () => {
  test("a hand-written model reads and validates", () => {
    const r = validateModelFiles(files());
    expect(errors(r.diagnostics).map((d) => formatDiagnostic(d))).toEqual([]);
    const ctx = r.model!.contexts[0]!;
    expect(ctx.subdomain).toBe("core");
    expect(ctx.errors[0]).toMatchObject({ name: "OrderNotFound", description: "The order was not found." });
    expect(ctx.errors[1]!.description).toBeUndefined();
    expect(ctx.enums[0]!.values).toEqual(["open", "placed", "on_hold"]);
    const order = ctx.aggregates[0]!;
    expect(order.description).toBe("An order");
    expect(order.fields.map((f) => [f.name, f.type, f.required])).toEqual([
      ["id", "UUID", true],
      ["status", "OrderStatus", true],
      ["placed_at", "DateTime", false],
      ["tags", "List[String]", true],
      ["customer_id", "Ref[Order]", true],
      ["total", "Decimal", true],
    ]);
    expect(order.fields[2]!.description).toBe("When it was placed.");
    expect(order.fields[3]!.constraints).toEqual({ max_items: 5 });
    expect(order.invariants[0]).toMatchObject({ name: "placed_has_time", description: "Placed orders know when.", checkOn: ["construct", "transition"] });
    expect(order.factories[0]!.fields).toEqual({ id: "id", status: "open", tags: "[]", customer_id: "id", total: "0" });
    expect(order.operations[0]!.require).toEqual(["is_open"]);
    const [open, place] = ctx.useCases;
    expect(open).toMatchObject({ name: "open_order", command: "OpenOrder", description: "Opens an order.", transaction: "required" });
    expect(place!.actor).toBe("Clerk");
    expect(place!.input.map((f) => f.name)).toEqual(["order_id", "at"]);
    const ifStep = place!.steps[1]!;
    expect(ifStep.kind).toBe("if");
    if (ifStep.kind === "if") {
      expect(ifStep.condition).toBe("order.status == placed");
      expect(ifStep.else[0]!.kind).toBe("if");
    }
  });

  test("a let of Name.member(...) is a factory call only when Name is an aggregate", () => {
    const flow = FLOW.replace("let order = Order.open(id: ids.new)", "let x = Money.of(amount: 1)\n  let order = Order.open(id: ids.new)");
    const r = parseModelFiles(files({ "ordering.flow": flow }));
    const steps = r.model!.contexts[0]!.useCases[0]!.steps;
    expect(steps[0]).toMatchObject({ kind: "let", name: "x", value: "Money.of(amount: 1)" });
    expect(steps[1]).toMatchObject({ kind: "create", aggregate: "Order", factory: "open", as: "order", args: { id: "ids.new" } });
  });

  test("a syntax error points at its file, line and column", () => {
    const r = parseModelFiles(files({ "ordering.flow": FLOW.replace("save order\n  return", "save order extra\n  return") }));
    const [d] = errors(r.diagnostics);
    expect(d).toMatchObject({ code: "syntax", file: "ordering.flow", line: 5, column: 14 });
    expect(d!.message).toContain('Unexpected "extra" after save');
  });

  test("semantic errors from the shared validator point into the right file", () => {
    const r = validateModelFiles(files({ "ordering.flow": FLOW.replace("fail OrderClosed", "fail NoSuchError") }));
    const d = errors(r.diagnostics).find((x) => x.message.includes("NoSuchError"));
    expect(d).toBeDefined();
    expect(d!.file).toBe("ordering.flow");
    expect(d!.line).toBe(16);

    const r2 = validateModelFiles(files({ "ordering.domain": DOMAIN.replace("else OrderClosed\n\n  guard", "else Missing\n\n  guard") }));
    const d2 = errors(r2.diagnostics).find((x) => x.message.includes("Missing"));
    expect(d2).toMatchObject({ file: "ordering.domain", line: 5 });

    const r3 = validateModelFiles(files({ "ordering.proto": PROTO.replace("OrderStatus status = 2;", "OrderState status = 2;") }));
    const d3 = errors(r3.diagnostics).find((x) => x.message.includes("OrderState"));
    expect(d3).toMatchObject({ file: "ordering.proto", line: 28, column: 3 });
  });

  test("rpcs and flows must match, and a flow lists its request fields", () => {
    const missingFlow = parseModelFiles(files({ "ordering.flow": FLOW.replace(/flow open_order[\s\S]*?\n}\n/, "") }));
    expect(errors(missingFlow.diagnostics).map((d) => d.code)).toContain("missing-flow");
    const missingRpc = parseModelFiles(files({ "ordering.flow": FLOW + "\nflow cancel_order() {\n  return 1\n}\n" }));
    expect(errors(missingRpc.diagnostics).find((d) => d.code === "missing-rpc")).toMatchObject({ file: "ordering.flow", line: 23, column: 6 });
    const wrongInput = parseModelFiles(files({ "ordering.flow": FLOW.replace("flow place_order(order_id, at)", "flow place_order(order, at)") }));
    expect(errors(wrongInput.diagnostics).map((d) => d.code).sort()).toEqual(["missing-input", "unknown-input"]);
  });

  test("VER-19: an invariant's timings are construct and transition; `on none` is not a timing list", () => {
    const at = (on: string) => parseModelFiles(files({ "ordering.domain": DOMAIN.replace("else OrderClosed\n\n  guard", `else OrderClosed${on}\n\n  guard`) }));
    expect(at(" on transition").model!.contexts[0]!.aggregates[0]!.invariants[0]!.checkOn).toEqual(["transition"]);
    expect(errors(at(" on none").diagnostics).map((d) => d.code)).toEqual(["invalid-value"]);
  });

  test("CORE-15: a typo'd option field does not hide the model's other errors", () => {
    const proto = PROTO.replace('{ actor: "Clerk" }', '{ actr: "Clerk" }').replace('(ddd.v1.ref) = "Order"', '(ddd.v1.ref) = "Ordr"');
    const r = validateModelFiles(files({ "ordering.proto": proto }));
    expect(errors(r.diagnostics).map((d) => [d.code, d.line])).toEqual([
      ["unknown-type", 32],
      ["unknown-key", 40],
    ]);
  });

  test("unknown option fields, unlisted contexts and missing files are reported", () => {
    const r = parseModelFiles(files({ "ordering.proto": PROTO.replace('{ actor: "Clerk" }', '{ actr: "Clerk" }') }));
    expect(errors(r.diagnostics).find((d) => d.code === "unknown-key")).toMatchObject({ file: "ordering.proto", message: 'Unknown field "actr" in (ddd.v1.use_case)' });
    const r2 = parseModelFiles(files({ "ddd.yaml": "schema_version: 1\nproject: shop\ncontexts: []\n" }));
    expect(errors(r2.diagnostics).map((d) => d.code)).toContain("unlisted-context");
    const r3 = parseModelFiles({ "ddd.yaml": MANIFEST });
    expect(errors(r3.diagnostics).map((d) => d.code)).toEqual(["missing-proto"]);
    const r4 = parseModelFiles({ "ordering.proto": PROTO });
    expect(errors(r4.diagnostics).map((d) => d.code)).toEqual(["missing-manifest"]);
  });

  test("scenarios in their own file are located there", () => {
    const scenarios = `context: Ordering
aggregates:
  Order:
    - name: open_order_is_open
      when:
        factory: open
        args: { id: "00000000-0000-0000-0000-000000000001" }
      then:
        state: { status: placed }
use_cases:
  nothing_here: []
`;
    const r = validateModelFiles(files({ "ordering.scenarios.yaml": scenarios }));
    expect(errors(r.diagnostics).find((d) => d.code === "unknown-scenario-owner")).toMatchObject({ file: "ordering.scenarios.yaml", line: 11 });
    const ok = validateModelFiles(files({ "ordering.scenarios.yaml": scenarios.replace("use_cases:\n  nothing_here: []\n", "") }));
    expect(errors(ok.diagnostics)).toEqual([]);
    expect(ok.model!.contexts[0]!.aggregates[0]!.scenarios[0]!.name).toBe("open_order_is_open");
  });

  test("a detached comment is not a description", () => {
    const proto = PROTO.replace("// An order\nmessage Order {", "// Just a note.\n\nmessage Order {");
    const r = parseModelFiles(files({ "ordering.proto": proto }));
    expect(r.model!.contexts[0]!.aggregates[0]!.description).toBeUndefined();
  });
});

describe("multi-file format: hostile input", () => {
  test("deep nesting is a diagnostic, not a crash", () => {
    const deepProto = PROTO.replace('option (ddd.v1.context) = { name: "Ordering" subdomain: CORE };', `option (ddd.v1.context) = { name: "Ordering" x ${"{ a ".repeat(5000)}${"}".repeat(5000)} };`);
    const r1 = parseModelFiles(files({ "ordering.proto": deepProto }));
    expect(errors(r1.diagnostics)[0]).toMatchObject({ code: "syntax", file: "ordering.proto", message: "Nested too deeply (more than 64 levels)" });
    const deepFlow = `context Ordering\n\nflow open_order() {\n${"if true {\n".repeat(3000)}${"}\n".repeat(3000)}}\n`;
    const r2 = parseModelFiles(files({ "ordering.flow": deepFlow }));
    expect(errors(r2.diagnostics)[0]!.message).toContain("Nested too deeply");
    const elseIfs = `context Ordering\n\nflow open_order() {\n  if a {\n  }${" else if a {\n  }".repeat(3000)}\n}\n`;
    expect(errors(parseModelFiles(files({ "ordering.flow": elseIfs })).diagnostics)[0]!.message).toContain("Nested too deeply");
  });

  test("garbage in any file is a syntax error with a position", () => {
    for (const [f, text] of [
      ["ordering.proto", 'option (ddd.v1.context) = { name: "Ordering" };\nmessage { ;; ]]'],
      ["ordering.domain", "context Ordering\naggregate Order { invariant }"],
      ["ordering.flow", "context Ordering\nflow x( {"],
      ["ordering.flow", "\u0000\u0001"],
    ] as const) {
      const r = parseModelFiles(files({ [f]: text }));
      const d = errors(r.diagnostics)[0]!;
      expect(d.file).toBe(f);
      expect(d.line).toBeGreaterThan(0);
    }
  });
});

describe("multi-file format: what a hand-written project has", () => {
  const THIRD_PARTY = `syntax = "proto2";
package vendor;
message Thing {
  map<string, int32> counts = 1;
  oneof kind { string a = 2; int32 b = 3; }
}
`;

  test("a .proto that does not declare a context is not part of the model", () => {
    const r = validateModelFiles(files({ "third_party/vendor.proto": THIRD_PARTY }));
    expect(errors(r.diagnostics)).toEqual([]);
    expect(modelSourceText(files({ "third_party/vendor.proto": THIRD_PARTY }))).toBe(modelSourceText(files()));
    expect(isModelSource("third_party/vendor.proto", THIRD_PARTY)).toBe(false);
    expect(isModelSource("ordering.proto", PROTO)).toBe(true);
  });

  test("a misspelt field inside a nested option is reported, not dropped", () => {
    const typo = PROTO.replace('option (ddd.v1.aggregate) = { identity: "id" };', 'option (ddd.v1.aggregate) = { identity: "id" authorize { permisions: ["order.read"] } };');
    const r = parseModelFiles(files({ "ordering.proto": typo }));
    expect(errors(r.diagnostics).find((d) => d.code === "unknown-key")).toMatchObject({ file: "ordering.proto", line: 26, message: 'Unknown field "permisions" in authorize of (ddd.v1.aggregate)' });
    const norm = PROTO.replace('option (ddd.v1.aggregate) = { identity: "id" };', 'option (ddd.v1.aggregate) = { identity: "id" rate_limit { requests: 1 per: MINUTE bye: IP } };');
    expect(errors(parseModelFiles(files({ "ordering.proto": norm })).diagnostics).map((d) => d.message)).toContain('Unknown field "bye" in rate_limit of (ddd.v1.aggregate)');
    const misspeltOption = PROTO.replace("option (ddd.v1.aggregate) =", "option (ddd.v1.agregate) =");
    expect(errors(parseModelFiles(files({ "ordering.proto": misspeltOption })).diagnostics).find((d) => d.code === "unknown-option")).toMatchObject({ line: 26, message: "(ddd.v1.agregate) is not an option of message Order" });
  });

  test("long lists and rules continue on the next line; else may start a line", () => {
    const domain = DOMAIN.replace("operation place(at: DateTime) requires is_open {", "operation place(at: DateTime) requires is_open,\n      is_open {").replace(
      "invariant placed_has_time: status != placed or placed_at != null else OrderClosed",
      "invariant placed_has_time: (status != placed\n    or placed_at != null) else OrderClosed",
    );
    const flow = FLOW.replace("  } else if order.status == open {", "  }\n  else if order.status == open {");
    const r = validateModelFiles(files({ "ordering.domain": domain, "ordering.flow": flow }));
    expect(errors(r.diagnostics).map((d) => formatDiagnostic(d))).toEqual([]);
    const order = r.model!.contexts[0]!.aggregates[0]!;
    expect(order.operations[0]!.require).toEqual(["is_open", "is_open"]);
    expect(order.invariants[0]!.expression).toBe("(status != placed\n    or placed_at != null)");
    const q = parseFlow("context X\nquery q(a) from Order {\n  where a == :a and\n    b == :a\n  search s on x,\n    y trigram\n  order by a,\n    b desc\n  returns a,\n    b\n}\n").ast!.queries[0]!;
    expect(q.where.map((w) => w.field)).toEqual(["a", "b"]);
    expect(q.search!.fields).toEqual(["x", "y"]);
    expect(q.orderBy.map((o) => o.field)).toEqual(["a", "b"]);
    expect(q.returns).toEqual(["a", "b"]);
  });

  test("a context may spread over several .flow / .domain / .scenarios.yaml files", () => {
    const [first, second] = [FLOW.slice(0, FLOW.indexOf("flow place_order")), "context Ordering\n\n" + FLOW.slice(FLOW.indexOf("flow place_order"))];
    const scenario = (name: string, factory: string) => `context: Ordering
aggregates:
  Order:
    - name: ${name}
      when: { factory: ${factory}, args: { id: "00000000-0000-0000-0000-000000000001" } }
      then: { state: { status: open } }
`;
    const r = validateModelFiles({
      ...files({ "ordering.flow": first! }),
      "ordering.place.flow": second!, // files are read in path order
      "a.scenarios.yaml": scenario("opens", "open"),
      "b.scenarios.yaml": scenario("is_not_placed_yet", "opn"),
    });
    expect(r.model!.contexts[0]!.useCases.map((u) => u.name)).toEqual(["open_order", "place_order"]);
    expect(r.model!.contexts[0]!.aggregates[0]!.scenarios.map((s) => s.name)).toEqual(["opens", "is_not_placed_yet"]);
    // The second file's scenario is wrong; its diagnostic points into that file.
    const d = errors(r.diagnostics);
    expect(d.length).toBeGreaterThan(0);
    expect(d.every((x) => x.file === "b.scenarios.yaml" && x.line === 5)).toBe(true);
  });
});

describe("multi-file format: rename", () => {
  const sample = () => splitModelText(readFileSync(CORPUS[0]![1], "utf8")).files;
  const at = (files: Record<string, string>, file: string, needle: string, delta = 1) => files[file]!.indexOf(needle) + delta;

  test("an error, an event, an enum and a guard are renamed in every file", () => {
    const files = sample();
    const err = splitRename(files, "cleaning_staff.flow", at(files, "cleaning_staff.flow", "EmailBlocked"), "EmailRefused");
    expect(err.ok).toBe(true);
    if (!err.ok) return;
    expect(err.changed.sort()).toEqual(["cleaning_staff.flow", "cleaning_staff.scenarios.yaml", "cleaning_staff/v1/cleaning_staff.proto"]);
    expect(err.files["cleaning_staff/v1/cleaning_staff.proto"]).toContain("message EmailRefused {");
    expect(err.files["cleaning_staff.scenarios.yaml"]).toContain("raises: EmailRefused");
    expect(validateModelFiles(err.files).ok).toBe(true);

    const ev = splitRename(files, "cleaning_staff.domain", at(files, "cleaning_staff.domain", "emit InvitationAccepted", 6), "InvitationTaken");
    expect(ev.ok).toBe(true);
    if (ev.ok) {
      expect(ev.files["staffing.flow"]).toContain("on CleaningStaff.InvitationTaken {");
      expect(ev.files["ddd.yaml"]).toContain("events: [InvitationTaken]");
      expect(validateModelFiles(ev.files).ok).toBe(true);
    }

    const en = splitRename(files, "cleaning_staff/v1/cleaning_staff.proto", at(files, "cleaning_staff/v1/cleaning_staff.proto", "enum InvitationStatus", 6), "InviteState");
    expect(en.ok).toBe(true);
    if (en.ok) {
      expect(en.files["cleaning_staff/v1/cleaning_staff.proto"]).toContain("INVITE_STATE_PENDING = 1;");
      expect(validateModelFiles(en.files).ok).toBe(true);
    }

    const g = splitRename(files, "cleaning_staff.domain", at(files, "cleaning_staff.domain", "guard is_open", 7), "still_open");
    expect(g.ok).toBe(true);
    if (g.ok) {
      expect(g.files["cleaning_staff.domain"]).toContain("requires still_open");
      expect(g.files["cleaning_staff.flow"]).toContain("if invitation.still_open {");
      expect(validateModelFiles(g.files).ok).toBe(true);
    }
  });

  test("an aggregate is renamed in references written as strings too", () => {
    const r = validateModelFiles(files());
    expect(r.ok).toBe(true);
    const f = files();
    const res = splitRename(f, "ordering.flow", at(f, "ordering.flow", "load Order(", 5), "Purchase");
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.files["ordering.proto"]).toContain('[(ddd.v1.ref) = "Purchase"]');
      expect(validateModelFiles(res.files).ok).toBe(true);
    }
  });

  test("what cannot be renamed says why", () => {
    const files = sample();
    expect(splitRename(files, "cleaning_staff.flow", at(files, "cleaning_staff.flow", "email, valid_until"), "mail")).toMatchObject({ ok: false });
    expect(splitRename(files, "cleaning_staff.flow", at(files, "cleaning_staff.flow", "EmailBlocked"), "emailRefused")).toMatchObject({ ok: false, error: "emailRefused は PascalCase で書いてください" });
    expect(splitRename(files, "cleaning_staff.flow", at(files, "cleaning_staff.flow", "EmailBlocked"), "InvitationNotFound")).toMatchObject({ ok: false, error: "InvitationNotFound はコンテキスト CleaningStaff ですでに使われています" });
  });
});

describe("multi-file format: half-typed .proto input", () => {
  test("reserved or extend cut off at the end of the file is a syntax error, not a hang", () => {
    for (const tail of ["message X {\n  reserved 5\n}\n", "message X {\n  reserved 5", "enum E {\n  E_UNSPECIFIED = 0;\n  reserved 2\n}\n", "extend google.protobuf.FieldOptions\n"]) {
      const r = parseModelFiles(files({ "ordering.proto": PROTO + tail }));
      expect(errors(r.diagnostics)[0]).toMatchObject({ code: "syntax", file: "ordering.proto" });
    }
    expect(errors(parseModelFiles(files({ "ordering.proto": PROTO + "message X {\n  reserved 5;\n}\n" })).diagnostics)).toEqual([]);
  });
});

describe("multi-file format: field numbers are the wire contract", () => {
  const renumbered = PROTO.replace("string order_id = 1 [(ddd.v1.type) = UUID];\n  google.protobuf.Timestamp at = 2;", "string order_id = 7 [(ddd.v1.type) = UUID];\n  google.protobuf.Timestamp at = 9;");

  test("ARCH-1: a model message keeps the numbers written in the source, and the generated .proto reserves the gaps", () => {
    const r = validateModelFiles(files({ "ordering.proto": renumbered }));
    expect(errors(r.diagnostics)).toEqual([]);
    expect(r.model!.contexts[0]!.useCases[1]!.input.map((f) => [f.name, f.number])).toEqual([
      ["order_id", 7],
      ["at", 9],
    ]);
    const generated = Object.values(protoFiles(r.model!, r.analysis)).join("\n");
    expect(generated).toContain("  string order_id = 7 [(ddd.v1.type) = UUID];\n  google.protobuf.Timestamp at = 9;\n  reserved 1 to 6, 8;\n");
  });

  test("ARCH-1: a source numbered in declaration order reads without numbers", () => {
    const r = validateModelFiles(files());
    expect(r.model!.contexts[0]!.aggregates[0]!.fields.some((f) => f.number !== undefined)).toBe(false);
  });

  test("a reused number is reported where it is written", () => {
    const r = validateModelFiles(files({ "ordering.proto": PROTO.replace("OrderStatus status = 2;", "OrderStatus status = 1;") }));
    expect(errors(r.diagnostics).map((x) => [x.code, x.file, x.line, x.message])).toEqual([["duplicate-field-number", "ordering.proto", 28, "Order.status and id are both field 1"]]);
  });

  test("a message that is not model fields (a response) is still numbered in declaration order", () => {
    const r = parseModelFiles(files({ "ordering.proto": PROTO.replace("message PlaceOrderResponse {}", "message PlaceOrderResponse {\n  bool ok = 2;\n}") }));
    expect(errors(r.diagnostics).map((x) => x.message)).toEqual(["ok of PlaceOrderResponse is field 2; the generated contract numbers it 1"]);
  });
});

describe("YAML field numbers", () => {
  const withNumbers = (a: string, b: string) =>
    SMALL().replace("          - { name: id, type: UUID }\n          - { name: note, type: String, required: false }", `          - { name: id, type: UUID${a} }\n          - { name: note, type: String, required: false${b} }`);

  test("ARCH-1: number sets the wire number; the .proto writers reserve the gaps and read it back", () => {
    const text = withNumbers("", ", number: 4");
    expect(errors(validateModelText(text).diagnostics)).toEqual([]);
    const split = splitModelText(text).files;
    expect(split["sales/v1/sales.proto"]).toContain("  string id = 1 [(ddd.v1.type) = UUID];\n  optional string note = 4;\n  reserved 2 to 3;\n");
    expect(parseModelFiles(split).model!.contexts[0]!.aggregates[0]!.fields.map((f) => f.number)).toEqual([undefined, 4]);
  });

  test("numbers are unique, in protobuf's range, and not on query parameters", () => {
    const codesOf = (text: string) => errors(validateModelText(text).diagnostics).map((d) => [d.code, d.path.join(".")]);
    expect(codesOf(withNumbers("", ", number: 1"))).toEqual([["duplicate-field-number", "contexts.0.aggregates.0.fields.1.number"]]);
    // A field without number is numbered by its position, which another field may already use.
    expect(codesOf(withNumbers(", number: 2", ""))).toEqual([["duplicate-field-number", "contexts.0.aggregates.0.fields.1.name"]]);
    expect(codesOf(withNumbers("", ", number: 19000"))).toEqual([["invalid-value", "contexts.0.aggregates.0.fields.1.number"]]);
    expect(codesOf(withNumbers("", ", number: 0"))).toEqual([["invalid-value", "contexts.0.aggregates.0.fields.1.number"]]);
    expect(codesOf(withNumbers("", ", number: two"))).toEqual([["invalid-shape", "contexts.0.aggregates.0.fields.1.number"]]);
    const query = `${SMALL()}    queries:\n      - name: by_note\n        from: Order\n        params: [{ name: note, type: String, number: 3 }]\n        where: [{ field: note, op: eq, param: note }]\n`;
    expect(codesOf(query)).toEqual([["invalid-key", "contexts.0.queries.0.params.0.number"]]);
  });
});

const SMALL = (extra = "", params = "[{ name: id, type: UUID }]") => `schema_version: 1
project: t
contexts:
  - name: Sales
    errors:
      - { name: Bad, code: bad, message: bad }
    aggregates:
      - name: Order
        identity: id
        fields:
          - { name: id, type: UUID }
          - { name: note, type: String, required: false }
${extra}
        factories:
          - name: open
            parameters: ${params}
            fields: { id: id }
`;

describe("multi-file format: something written twice", () => {
  test("a second entity block in one aggregate is reported, not ignored", () => {
    const proto = PROTO.replace('  string total = 6 [(ddd.v1.type) = DECIMAL];\n}', '  string total = 6 [(ddd.v1.type) = DECIMAL];\n  repeated Line lines = 7;\n  message Line {\n    option (ddd.v1.entity) = { identity: "id" };\n    string id = 1;\n  }\n}');
    const domain = DOMAIN.replace("aggregate Order {\n", 'aggregate Order {\n  entity Line {\n    invariant a: id != "" else OrderClosed\n  }\n  entity Line {\n    invariant b: id != "x" else OrderClosed\n  }\n');
    const r = parseModelFiles(files({ "ordering.proto": proto, "ordering.domain": domain }));
    expect(errors(r.diagnostics).map((d) => [d.code, d.file, d.line])).toEqual([["duplicate-name", "ordering.domain", 7]]);
  });

  test("a query clause written twice is a syntax error", () => {
    for (const clause of ["page 5", "returns id", "search q on id exact", "authorize true"]) {
      const r = parseFlow(`context X\nquery q() from Order {\n  ${clause}\n  ${clause}\n}\n`);
      expect(r.errors.map((e) => [e.message, e.tok.line])).toEqual([[expect.stringContaining("has more than one"), 4]]);
    }
  });

  test("a flow written twice is reported at the second flow in the .flow file", () => {
    const r = parseModelFiles(files({ "ordering.flow": FLOW + "\nflow open_order() {\n  return 1\n}\n" }));
    expect(errors(r.diagnostics).map((d) => [d.code, d.file, d.line])).toEqual([["duplicate-name", "ordering.flow", 23]]);
  });
});

describe("multi-file format: rename touches only what it names", () => {
  const offsetOf = (files: Record<string, string>, file: string, needle: string, delta: number) => files[file]!.indexOf(needle) + delta;

  test("of two factories with the same name, only the one under the cursor is renamed", () => {
    const yaml = SMALL().replace(
      "        factories:",
      "        factories:\n          - name: start\n            parameters: [{ name: id, type: UUID }]\n            fields: { id: id }",
    ) + `      - name: Cart
        identity: id
        fields:
          - { name: id, type: UUID }
        factories:
          - name: start
            parameters: [{ name: id, type: UUID }]
            fields: { id: id }
`;
    const files = splitModelText(yaml).files;
    expect(validateModelFiles(files).ok).toBe(true);
    const r = splitRename(files, "sales.domain", offsetOf(files, "sales.domain", "factory start", 9), "begin");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.changed).toEqual(["sales.domain"]);
    expect(parseModelFiles(r.files).model!.contexts[0]!.aggregates.map((a) => [a.name, a.factories.map((f) => f.name)])).toEqual([
      ["Order", ["begin", "open"]],
      ["Cart", ["start"]],
    ]);
    expect(validateModelFiles(r.files).ok).toBe(true);
  });

  test("renaming an enum leaves another enum whose name starts the same alone", () => {
    const yaml = SMALL().replace("    aggregates:", "    enums:\n      - { name: Status, values: [open, closed] }\n      - { name: StatusReason, values: [late, early] }\n    aggregates:");
    const files = splitModelText(yaml).files;
    const proto = "sales/v1/sales.proto";
    const r = splitRename(files, proto, offsetOf(files, proto, "enum Status {", 6), "State");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.files[proto]).toContain("enum State {\n  STATE_UNSPECIFIED = 0;\n  STATE_OPEN = 1;");
    expect(r.files[proto]).toContain("  STATUS_REASON_LATE = 1;\n  STATUS_REASON_EARLY = 2;");
    expect(parseModelFiles(r.files).model!.contexts[0]!.enums.map((e) => [e.name, e.values])).toEqual([
      ["State", ["open", "closed"]],
      ["StatusReason", ["late", "early"]],
    ]);
  });

  test("a rename changes only the renamed scalars of a hand-formatted scenarios file", () => {
    const files = splitModelText(readFileSync(CORPUS[0]![1], "utf8")).files;
    const padded = files["cleaning_staff.scenarios.yaml"]!.replace(/\{(\S)/g, "{ $1").replace(/(\S)\}/g, "$1 }");
    const mine = { ...files, "cleaning_staff.scenarios.yaml": padded };
    const r = splitRename(mine, "cleaning_staff.flow", offsetOf(mine, "cleaning_staff.flow", "EmailBlocked", 1), "EmailRefused");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.files["cleaning_staff.scenarios.yaml"]).toBe(padded.replaceAll("raises: EmailBlocked", "raises: EmailRefused"));
  });

  test("a rename that fixes one error and causes another is refused", () => {
    const f = files({ "ordering.flow": FLOW.replace("  save order\n  publish", "  if order.at fail OrderClosed\n  save order\n  publish") });
    expect(errors(validateModelFiles(f).diagnostics).map((d) => d.message)).toEqual(['Order has no field "at"']);
    // The guard named at makes order.at read, and turns requires is_open into the DateTime parameter at.
    const r = splitRename(f, "ordering.domain", offsetOf(f, "ordering.domain", "guard is_open", 7), "at");
    expect(r).toEqual({ ok: false, error: "名前を変えるとエラーになります: Expected Boolean, got DateTime" });
  });
});

describe("multi-file format: the .proto agrees with the Connect runtime", () => {
  test("an enum value with a double underscore keeps it in the .proto, as the runtime spells it", () => {
    const yaml = SMALL().replace("    aggregates:", "    enums:\n      - { name: St, values: [x__y, open] }\n    aggregates:");
    const out = splitModelText(yaml);
    expect(out.files["sales/v1/sales.proto"]).toContain("  ST_X__Y = 1;\n  ST_OPEN = 2;\n");
    expect(parseModelFiles(out.files).model!.contexts[0]!.enums[0]!.values).toEqual(["x__y", "open"]);
  });
});

describe("multi-file format: collecting a project's sources", () => {
  /** An in-memory tree: path → text, directories implied. */
  const tree = (paths: Record<string, string>): SourceTree => ({
    list: (dir) => {
      const prefix = dir === "/p" ? "" : dir.slice("/p/".length) + "/";
      const names = new Map<string, boolean>();
      for (const p of Object.keys(paths)) {
        if (!p.startsWith(prefix)) continue;
        const [head, ...rest] = p.slice(prefix.length).split("/");
        names.set(head!, rest.length > 0);
      }
      return names.size ? [...names].map(([name, directory]) => ({ name, directory })) : undefined;
    },
    read: (path) => paths[path.slice("/p/".length)],
  });

  test("a nested project's files stay out of the enclosing one", () => {
    const r = collectModelSources("/p", tree({ ...files(), "inner/ddd.yaml": MANIFEST, "inner/ordering/v1/o.proto": PROTO, "inner/x.flow": FLOW, "node_modules/y.flow": FLOW }));
    expect(Object.keys(r.files)).toEqual(["ddd.yaml", "ordering.domain", "ordering.flow", "ordering.proto"]);
    expect(validateModelFiles(r.files).ok).toBe(true);
  });

  test("a .proto without a context, deep trees and huge trees", () => {
    const r = collectModelSources("/p", tree({ ...files(), "vendor/v.proto": 'syntax = "proto3";\nmessage V {}\n', "a/b/c/d/e/f/g/h/i/j/deep.flow": FLOW }));
    expect(Object.keys(r.files)).toEqual(["ddd.yaml", "ordering.domain", "ordering.flow", "ordering.proto"]);
    const many = Object.fromEntries(Array.from({ length: MAX_SOURCES + 1 }, (_, i) => [`f${i}.flow`, FLOW]));
    expect(collectModelSources("/p", tree({ ...files(), ...many })).error).toContain(`More than ${MAX_SOURCES}`);
  });
});

describe("multi-file format: writing edits back into the YAML", () => {
  const changedLines = (a: string, b: string) => {
    const x = a.split("\n");
    const y = b.split("\n");
    return y.filter((l, i) => l !== x[i]).length + Math.abs(x.length - y.length);
  };

  test("a one-word edit in a .flow is a one-line edit in the YAML; comments and flow style stay", () => {
    const text = readFileSync(CORPUS[0]![1], "utf8");
    const files = splitModelText(text).files;
    const flow = files["cleaning_staff.flow"]!.replace("if is_blocked_email(email) fail EmailBlocked", "if is_blocked_email(email) fail InvitationNotFound");
    const r = applySplitToYaml(text, { ...files, "cleaning_staff.flow": flow });
    expect(r.mode).toBe("edited");
    expect(changedLines(text, r.yaml!)).toBe(1);
    expect(r.yaml).toContain("fail: InvitationNotFound");
    expect(strip(parseModel(r.yaml!).model)).toEqual(strip(parseModelFiles({ ...files, "cleaning_staff.flow": flow }).model));
  });

  test("a new flow and rpc are added without rewriting the rest", () => {
    const text = SMALL().replace("project: t\n", "project: t # the project\n");
    const files = splitModelText(text).files;
    const proto = files["sales/v1/sales.proto"]! + "\nservice SalesService {\n  rpc Ping(PingRequest) returns (PingResponse) {}\n}\nmessage PingRequest {}\nmessage PingResponse {}\n";
    const r = applySplitToYaml(text, { ...files, "sales/v1/sales.proto": proto, "sales.flow": "context Sales\n\nflow ping() {\n  return 1\n}\n" });
    expect(r.mode).toBe("edited");
    expect(r.yaml).toStartWith(text.trimEnd().split("\n").slice(0, -4).join("\n"));
    expect(r.yaml).toContain("# the project");
    expect(parseModel(r.yaml!).model!.contexts[0]!.useCases.map((u) => u.name)).toEqual(["ping"]);
  });

  test("files that do not read give their diagnostics and no YAML", () => {
    const r = applySplitToYaml(SMALL(), { "ddd.yaml": "contexts: [" });
    expect(r.yaml).toBeUndefined();
    expect(errors(r.diagnostics)[0]!.code).toBe("yaml-syntax");
  });
});

describe("multi-file format: parameter descriptions", () => {
  test("a parameter's description is written above it and read back", () => {
    const yaml = SMALL(
      `        state_guards:
          - name: allows
            parameters: [{ name: limit, type: Integer, description: "The most it may hold" }]
            expression: limit > 0
            error: Bad`,
      '[{ name: id, type: UUID, description: "Chosen by the caller.\\nNever reused." }]',
    );
    const out = splitModelText(yaml);
    expect(out.files["sales.domain"]).toContain("  guard allows(\n    // The most it may hold\n    limit: Integer\n  ): limit > 0 else Bad\n");
    expect(out.files["sales.domain"]).toContain("  factory open(\n    // Chosen by the caller.\n    // Never reused.\n    id: UUID\n  ) {\n");
    const back = parseModelFiles(out.files);
    expect(errors(back.diagnostics)).toEqual([]);
    const order = ((back.data!.contexts as Record<string, unknown>[])[0]!.aggregates as Record<string, { parameters: unknown[] }[]>[])[0]!;
    expect(order.state_guards![0]!.parameters).toEqual([{ name: "limit", type: "Integer", description: "The most it may hold" }]);
    expect(order.factories![0]!.parameters).toEqual([{ name: "id", type: "UUID", description: "Chosen by the caller.\nNever reused." }]);
  });
});

describe("multi-file format: lines and comments inside statements", () => {
  test("a block comment that spans lines ends the statement before it", () => {
    const r = validateModelFiles(files({ "ordering.flow": FLOW.replace("  save order\n  publish", "  save order /* first\n  second */ publish") }));
    expect(errors(r.diagnostics).map((d) => formatDiagnostic(d))).toEqual([]);
    expect(r.model!.contexts[0]!.useCases[1]!.steps.map((s) => s.kind)).toEqual(["load", "if", "save", "publish", "return"]);
  });

  test("a line break inside a string of a multi-line rule keeps its meaning", () => {
    const yaml = SMALL(`        invariants:
          - name: r3
            expression: |
              note == null or note != "a
              b"
            error: Bad`);
    const out = splitModelText(yaml);
    expect(out.files["sales.domain"]).toContain('invariant r3: note == null or note != "a\\nb" else Bad');
    const back = validateModelFiles(out.files);
    expect(errors(back.diagnostics)).toEqual([]);
    expect(JSON.stringify(parseExpr(back.model!.contexts[0]!.aggregates[0]!.invariants[0]!.expression))).toContain(JSON.stringify("a\nb"));
  });
});

describe("multi-file format: a syntax error does not hide the rest of the model", () => {
  const codes = (ds: Diagnostic[]) => errors(ds).map((d) => [d.file, d.line, d.code]);

  test("a syntax error in the .flow leaves the semantic errors of the .domain and the .proto in place", () => {
    const domain = DOMAIN.replace("guard is_open: status == open else OrderClosed", "guard is_open: status == open else NoSuchError");
    const proto = PROTO.replace("OrderStatus status = 2;", "OrderStatus status = 2;\n  NoSuchType thing = 7;");
    const clean = validateModelFiles(files({ "ordering.domain": domain, "ordering.proto": proto }));
    const semantic = codes(clean.diagnostics);
    expect([...new Set(semantic.map((d) => d[0]))].sort()).toEqual(["ordering.domain", "ordering.proto"]);
    const r = validateModelFiles(files({ "ordering.domain": domain, "ordering.proto": proto, "ordering.flow": FLOW.replace("save order\n  return", "save order extra\n  return") }));
    expect(codes(r.diagnostics)).toEqual(codes(sortDiagnostics([...clean.diagnostics, { severity: "error", code: "syntax", message: "", path: [], file: "ordering.flow", line: 5 }])));
  });

  test("a syntax error in the .flow keeps the state-machine warnings of the other files", () => {
    const machine = (ds: Diagnostic[]) => ds.filter((d) => d.code === "unreachable-state" || d.code === "never-enabled-operation").map((d) => [d.file, d.line, d.message]);
    const clean = machine(validateModelFiles(files()).diagnostics);
    expect(clean).toEqual([["ordering.proto", 28, "Order.status can never become on_hold: no factory creates it and no operation changes it to on_hold"]]);
    // The broken `let` leaves `save order` without a variable: an error of the broken file, which is not reported.
    const r = validateModelFiles(files({ "ordering.flow": FLOW.replace("Order.open(id: ids.new)", "Order.open(id: ids.new") }));
    expect(codes(r.diagnostics)).toEqual([["ordering.flow", 4, "syntax"]]);
    expect(machine(r.diagnostics)).toEqual(clean);
  });

  test("writing the files back into the YAML (the Web's split dialog) refuses, and still names the semantic errors", () => {
    const domain = DOMAIN.replace("guard is_open: status == open else OrderClosed", "guard is_open: status == open else NoSuchError");
    const back = applySplitToYaml("", files({ "ordering.domain": domain, "ordering.flow": FLOW.replace("save order\n  return", "save order extra\n  return") }));
    expect(back.yaml).toBeUndefined();
    expect(codes(back.diagnostics)).toEqual([
      ["ordering.domain", 7, "unknown-error"],
      ["ordering.flow", 5, "syntax"],
    ]);
  });

  test("every syntax error of a file is reported, and the declarations around them are kept", () => {
    const flow = FLOW.replace("let order = Order.open(id: ids.new)", "let order = Order.open(id: ids.new").replace("publish OrderPlaced after commit", "publish OrderPlaced after");
    const r = parseModelFiles(files({ "ordering.flow": flow }));
    expect(codes(r.diagnostics)).toEqual([
      ["ordering.flow", 4, "syntax"],
      ["ordering.flow", 19, "syntax"],
    ]);
    const [open, place] = r.model!.contexts[0]!.useCases;
    expect(open!.steps.map((s) => s.kind)).toEqual(["save", "return"]);
    expect(place!.steps.map((s) => s.kind)).toEqual(["load", "if", "save", "return"]);
  });

  test("each kind of source reads on after a broken statement", () => {
    const proto = parseModelFiles(files({ "ordering.proto": PROTO.replace("OrderStatus status = 2;", "OrderStatus status = ;") }));
    expect(codes(proto.diagnostics)).toEqual([["ordering.proto", 28, "syntax"]]);
    expect(proto.model!.contexts[0]!.aggregates[0]!.fields.map((f) => f.name)).toEqual(["id", "placed_at", "tags", "customer_id", "total"]);
    expect(proto.model!.contexts[0]!.useCases.map((u) => u.name)).toEqual(["open_order", "place_order"]);

    const domain = parseModelFiles(files({ "ordering.domain": DOMAIN.replace("guard is_open: status == open else OrderClosed", "guard is_open status == open else OrderClosed") }));
    expect(codes(domain.diagnostics)).toEqual([["ordering.domain", 7, "syntax"]]);
    const order = domain.model!.contexts[0]!.aggregates[0]!;
    expect([order.invariants.length, order.factories.length, order.operations.length]).toEqual([1, 1, 1]);
  });

  test("a block left open ends at the next declaration that starts a line", () => {
    const flow = FLOW.replace("  save order\n  return order.id\n}", "  save order\n  return order.id\n");
    const r = parseModelFiles(files({ "ordering.flow": flow }));
    expect(codes(r.diagnostics)).toEqual([["ordering.flow", 3, "syntax"]]);
    expect(errors(r.diagnostics)[0]!.message).toBe('Expected "}" to close flow open_order');
    expect(r.model!.contexts[0]!.useCases.map((u) => u.steps.length)).toEqual([3, 5]);
  });

  test("a string or comment that does not end is reported and the rest of the file still reads", () => {
    const r = parseModelFiles(files({ "ordering.domain": DOMAIN.replace("guard is_open: status == open else OrderClosed", 'guard is_open: status == "open else OrderClosed') }));
    expect(codes(r.diagnostics)).toEqual([["ordering.domain", 7, "syntax"]]);
    expect(r.model!.contexts[0]!.aggregates[0]!.operations.map((o) => o.name)).toEqual(["place"]);
    const c = parseModelFiles(files({ "ordering.flow": FLOW + "\n/* not closed\n" }));
    expect(codes(c.diagnostics)).toEqual([["ordering.flow", 23, "syntax"]]);
    expect(c.model!.contexts[0]!.useCases[1]!.steps).toHaveLength(5);
  });

  test("hostile input stops at a bounded number of errors", () => {
    const r = parseModelFiles(files({ "ordering.flow": "context Ordering\n" + "flow ( {\n".repeat(5000) }));
    expect(errors(r.diagnostics).length).toBeLessThanOrEqual(100);
  });

  test("breaking any line of the sample's .flow or .domain adds no diagnostic to another file", () => {
    const sample = splitModelText(readFileSync(CORPUS[0]![1], "utf8")).files;
    const key = (d: Diagnostic) => `${d.file}|${d.code}|${d.message}`;
    const base = new Set(validateModelFiles(sample).diagnostics.map(key));
    const added: string[] = [];
    for (const [file, text] of Object.entries(sample)) {
      if (!/\.(flow|domain)$/.test(file)) continue;
      const lines = text.split("\n");
      lines.forEach((line, i) => {
        if (!line.trim() || line.trim().startsWith("//")) return;
        const broken = [...lines.slice(0, i), `${line} §`, ...lines.slice(i + 1)].join("\n");
        const r = validateModelFiles({ ...sample, [file]: broken });
        if (!r.diagnostics.some((d) => d.file === file && d.code === "syntax")) return; // the junk became part of an expression
        for (const d of r.diagnostics) if (d.file !== file && !base.has(key(d))) added.push(`${file}:${i + 1} → ${key(d)}`);
      });
    }
    expect(added).toEqual([]);
  });
});
