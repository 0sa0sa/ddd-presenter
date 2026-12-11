import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { applyEdits, symbolId, templates, unifiedDiff, validateModelText, type SymbolKind } from "../src/index.ts";

const SAMPLE = readFileSync(join(import.meta.dir, "../../../examples/cleaning-platform/model.ddd.yaml"), "utf8");
const rename = (context: string, kind: SymbolKind, from: string, to: string, owner?: string) => ({ op: "rename" as const, symbol: symbolId(context, kind, from, owner), to });
const edit = (...ops: Parameters<typeof applyEdits>[1]) => {
  const r = applyEdits(SAMPLE, ops);
  if (!r.ok) throw new Error(r.error);
  return r.text;
};

describe("structural edits", () => {
  test("no-op round trip preserves the document", () => {
    const r = applyEdits(SAMPLE, []);
    expect(r.ok && validateModelText(r.text).ok).toBe(true);
  });

  test("comments survive edits", () => {
    const text = "# top comment\n" + SAMPLE.replace("    enums:", "    # enums below\n    enums:");
    const r = applyEdits(text, [{ op: "set", path: ["description"], value: "changed" }]);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.text).toContain("# top comment");
      expect(r.text).toContain("# enums below");
      expect(r.text).toContain("description: changed");
    }
  });

  test("add a field and a new aggregate from templates", () => {
    const text = edit(
      { op: "add", path: ["contexts", 0, "aggregates", 0, "fields"], value: { name: "note", type: "String", required: false } },
      // The sample declares security: a new aggregate states who may read it (deny by default).
      { op: "add", path: ["contexts", 0, "aggregates"], value: { ...templates.aggregate("Crew"), authorize: { roles: ["admin"] } } },
    );
    expect(text).toMatch(/- \{ ?name: note, type: String, required: false ?\}/);
    const r = validateModelText(text);
    expect(r.ok).toBe(true);
    expect(r.model!.contexts[0]!.aggregates.map((a) => a.name)).toEqual(["CleaningStaffInvitation", "Crew"]);
  });

  test("remove an element", () => {
    const text = edit({ op: "remove", path: ["contexts", 0, "glossary"] });
    expect(validateModelText(text).model!.contexts[0]!.glossary).toEqual([]);
  });

  test("renaming an error updates every reference and keeps the model valid", () => {
    const text = edit(rename("CleaningStaff", "error", "InvitationNotDeliverable", "InvitationClosed"));
    expect(text).not.toContain("InvitationNotDeliverable");
    expect(validateModelText(text).ok).toBe(true);
  });

  test("renaming an enum updates field types but not scenario literals", () => {
    const text = edit(rename("CleaningStaff", "enum", "InvitationStatus", "Status"));
    expect(text).toMatch(/type: Status ?\}/);
    expect(validateModelText(text).ok).toBe(true);
  });

  test("renaming an aggregate updates steps, scenarios and repositories", () => {
    const text = edit(rename("CleaningStaff", "aggregate", "CleaningStaffInvitation", "Invitation"));
    expect(text).not.toContain("CleaningStaffInvitation");
    expect(validateModelText(text).ok).toBe(true);
  });

  test("renaming an event updates emits, publish steps and expectations", () => {
    const text = edit(rename("CleaningStaff", "event", "InvitationAccepted", "InvitationWasAccepted"));
    expect(text).not.toContain("InvitationAccepted");
    expect(validateModelText(text).ok).toBe(true);
  });

  test("renaming a guard updates require lists and use case conditions", () => {
    const text = edit(rename("CleaningStaff", "guard", "is_open", "still_open", "CleaningStaffInvitation"));
    expect(text).toContain("require: [still_open]");
    expect(text).toContain("condition: invitation.still_open");
    expect(validateModelText(text).ok).toBe(true);
  });

  test("renames touch only the lines that mention the name (reviewable diffs)", () => {
    for (const [op, from] of [
      [rename("CleaningStaff", "error", "InvitationNotDeliverable", "InvitationClosed"), "InvitationNotDeliverable"],
      [rename("CleaningStaff", "guard", "is_open", "still_open", "CleaningStaffInvitation"), "is_open"],
    ] as const) {
      const r = applyEdits(SAMPLE, [op]);
      expect(r.ok).toBe(true);
      if (!r.ok) continue;
      const before = SAMPLE.split("\n");
      const after = r.text.split("\n");
      expect(after.length).toBe(before.length);
      const changed = before.filter((l, i) => l !== after[i]);
      expect(changed.length).toBeGreaterThan(0);
      expect(changed.every((l) => l.includes(from))).toBe(true);
    }
  });

  test("invalid operations report errors instead of corrupting the text", () => {
    const r = applyEdits(SAMPLE, [rename("CleaningStaff", "error", "Nope", "X")]);
    expect(r.ok).toBe(false);
    const r2 = applyEdits(SAMPLE, [{ op: "add", path: ["project"], value: 1 }]);
    expect(r2.ok).toBe(false);
  });
});

describe("review fixes (core-model)", () => {
  const ORDER = `schema_version: 1
project: demo
security:
  roles: [admin]
  authentication: { scheme: bearer_jwt, issuer: x, audience: y }
contexts:
  - name: Sales
    errors:
      - { name: Invalid, code: invalid, message: invalid }
    enums:
      - { name: Status, values: [draft, placed] }
    aggregates:
      - name: Order
        identity: id
        authorize:
          allow_if: status != Status.draft
        fields:
          - { name: id, type: UUID }
          - { name: status, type: Status }
          - { name: label, type: String }
        invariants:
          - name: known_status
            expression: >-
              status == Status.draft
              or label != "Status.placed"
            error: Invalid
          - name: quoted
            expression: "status != Status.placed or
              status == Status.placed"
            error: Invalid
        factories:
          - name: open
            parameters: [{ name: id, type: UUID }]
            fields: { id: id, status: Status.draft, label: "'x'" }
            emits: [{ name: Opened, fields: [id] }]
        scenarios:
          - name: opens
            when: { factory: open, args: { id: "6f1c2a8e-0000-4000-8000-000000000001" } }
            then: { emits: [Opened] }
`;
  const renameIn = (kind: SymbolKind, from: string, to: string, text = ORDER) => {
    const r = applyEdits(text, [rename("Sales", kind, from, to)]);
    if (!r.ok) throw new Error(r.error);
    return r.text;
  };
  const errorsOf = (text: string) => validateModelText(text).diagnostics.filter((d) => d.severity === "error").map((d) => d.code);

  test("the fixture validates before any rename", () => {
    expect(errorsOf(ORDER)).toEqual([]);
  });

  test("CORE-6/7: renaming a type updates folded and multi-line quoted expressions and allow_if, not string literals", () => {
    const text = renameIn("enum", "Status", "OrderStatus");
    expect(errorsOf(text)).toEqual([]);
    expect(text).toContain("            expression: >-\n              status == OrderStatus.draft\n              or label != \"Status.placed\"\n");
    expect(text).toContain('            expression: "status != OrderStatus.placed or\n              status == OrderStatus.placed"\n');
    expect(text).toContain("          allow_if: status != OrderStatus.draft\n");
    expect(text).not.toMatch(/(?<![\w"])Status\./);
  });

  test("CORE-8: renaming an event updates the string form of a scenario's then.emits", () => {
    const text = renameIn("event", "Opened", "OrderOpened");
    expect(errorsOf(text)).toEqual([]);
    expect(text).toContain("then: { emits: [OrderOpened] }");
  });

  test("CORE-9: a rename onto a name that is already taken is refused", () => {
    const withUseCase = `${ORDER}    use_cases:\n      - { name: place_order, command: PlaceOrder, authorize: { roles: [admin] }, steps: [] }\n`;
    for (const [kind, from, to] of [
      ["enum", "Status", "Order"],
      ["enum", "Status", "Invalid"],
      ["event", "Opened", "Status"],
      ["enum", "Status", "PlaceOrder"],
    ] as const) {
      const r = applyEdits(withUseCase, [rename("Sales", kind, from, to)]);
      expect(r).toEqual({ ok: false, error: `${to} はコンテキスト Sales ですでに使われています` });
    }
  });

  test("CORE-19: structural edits keep a file's 4-space indentation and unindented sequences", () => {
    const four = stringify(parse(ORDER), { indent: 4, lineWidth: 0 });
    expect(four).toContain("\nsecurity:\n    roles:\n");
    const r = applyEdits(four, [{ op: "set", path: ["project"], value: "renamed" }]);
    expect(r.ok && r.text).toBe(four.replace("project: demo", "project: renamed"));
    const flat = "schema_version: 1\nproject: demo\ncontexts:\n- name: Sales\n  aggregates:\n  - name: Order\n    identity: id\n    fields:\n    - name: id\n      type: UUID\n";
    const r2 = applyEdits(flat, [{ op: "set", path: ["project"], value: "renamed" }]);
    expect(r2.ok && r2.text).toBe(flat.replace("project: demo", "project: renamed"));
  });

  test("CORE-19: a diff of two large, entirely different texts reports every line without an n×m table", () => {
    const a = Array.from({ length: 5000 }, (_, i) => `a${i}`).join("\n");
    const b = Array.from({ length: 5000 }, (_, i) => `b${i}`).join("\n");
    const d = unifiedDiff("m", `same\n${a}\nend\n`, `same\n${b}\nend\n`);
    const lines = d.split("\n");
    expect(lines.filter((l) => /^-a\d+$/.test(l))).toHaveLength(5000);
    expect(lines.filter((l) => /^\+b\d+$/.test(l))).toHaveLength(5000);
    expect(lines[2]).toBe("@@ -1,5002 +1,5002 @@");
  });

  test("CORE-24: the error template's code is the snake_case of the name, acronyms included", () => {
    expect(templates.error("HTTPError").code).toBe("http_error");
  });
});
