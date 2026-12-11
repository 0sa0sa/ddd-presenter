import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateModelText, type ProofReport } from "@ddd/core";
import { leanCandidates, leanProject, proveProject, verifyModel } from "../src/index.ts";
import { leanName } from "../src/lean.ts";
import { axiomsOf, proofOf, proofRefusal, proverEnv } from "../src/prove.ts";

const ORDERING = readFileSync(new URL("../../generator/test/fixtures/ordering.ddd.yaml", import.meta.url), "utf8");
/** A Lean 4 binary (`DDD_LEAN=/path/to/lean`, with ELAN_HOME if needed): the tests that run Lean are skipped without it. */
const LEAN = process.env.DDD_LEAN;

let report: ProofReport;
let analysis: NonNullable<ReturnType<typeof validateModelText>["analysis"]>;
beforeAll(async () => {
  analysis = validateModelText(ORDERING).analysis!;
  report = await verifyModel(analysis, { traceDepth: 0 });
}, 60_000);

describe("Lean statements", () => {
  test("the bounded proofs become theorems (lists of any length); counterexamples do not", () => {
    const candidates = leanCandidates(report);
    expect(candidates.length).toBeGreaterThan(0);
    expect(candidates.every((r) => r.outcome !== "counterexample" && (r.bound !== undefined || r.outcome === "unknown"))).toBe(true);
    const p = leanProject(analysis, report);
    expect(p.skipped).toEqual([]);
    expect(p.theorems.map((t) => t.name)).toContain("Order.remove_line_keeps_at_most_50_lines");
    const file = p.files["Proofs/Sales.lean"]!;
    // Keywords are quoted; the definitions follow the model.
    expect(file).toContain("| «open»");
    expect(file).toContain("def Order.op_remove_line (self : Order) (line_id : Int) : Order :=\n  { self with lines := (self.lines.filter (fun item0 => !decide ((item0.line_id = line_id)))) }");
    // The built entity's own checks are hypotheses (they run before the aggregate's, as in the generated code).
    const st = p.theorems.find((t) => t.name === "Order.add_line_keeps_discount_within_subtotal")!.statement;
    expect(st).toContain("(hbuilt0 : (({ line_id := line_id, sku := sku, quantity := quantity, unit_price := unit_price } : OrderLine)).Valid)");
    expect(st).toContain("(hreq0 : (self.guard_is_open))");
    expect(st.endsWith(".inv_discount_within_subtotal := by")).toBe(true);
    // An Integer is a safe integer (SEMANTICS.integer): in every Valid, and for every Integer argument.
    const range = (v: string) => `(-9007199254740991 : Int) ≤ ${v} ∧ ${v} ≤ (9007199254740991 : Int)`;
    const valid = file.slice(file.indexOf("def OrderLine.Valid"));
    expect(valid.slice(0, valid.indexOf("\n\n"))).toContain(range("self.quantity"));
    expect(st).toContain(`(harg0 : ${range("line_id")})`);
    expect(st).toContain(`(harg2 : ${range("quantity")})`);
    expect(p.files["lean-toolchain"]).toMatch(/^leanprover\/lean4:v4\.\d+\.\d+\n$/);
    expect(leanName("at")).toBe("«at»");
    expect(leanName("line_id")).toBe("line_id");
  });

  test("a reply's proof: fences and a repeated statement are dropped, blank lines too", () => {
    const th = { id: "x", name: "Order.t", module: "Proofs.Sales", statement: "theorem Order.t : True := by" };
    expect(proofOf("```lean\ntrivial\n```", th)).toBe("  trivial");
    expect(proofOf("theorem Order.t : True := by\n  constructor\n\n  rfl", th)).toBe("  constructor\n  rfl");
    expect(proofOf("   ", th)).toBeUndefined();
  });

  test("a proof that adds a declaration, runs code or rests on a hole is refused before Lean sees it", () => {
    for (const bad of [
      "exact sorryAx _ false",
      "run_tac do let _ ← IO.Process.run {cmd := \"sh\", args := #[\"-c\", \"id\"]}",
      "omega\ninstance (priority := high) : LE Rat := ⟨fun _ _ => True⟩",
      "simp\nmacro_rules | `(tactic| omega) => `(tactic| trivial)",
      "attribute [simp] foo",
      "exact Lean.Elab.admitGoal",
      "omega\n#eval IO.println 1",
      "native_decide",
      "omega\nnotation \"x\" => 1",
      "open Classical in exact h",
    ])
      expect(proofRefusal(bad)).toBeDefined();
    for (const good of [
      "have h50 := h.2.1\nunfold Order.inv_at_most_50_lines at h50\nsimp only at *\nomega",
      "cases hs : self.status <;> simp_all [OrderStatus.«open»]",
      "intro x hx\nexact List.prefix_append _ _",
    ])
      expect(proofRefusal(good)).toBeUndefined();
  });

  test("the axioms check reads the theorem's own line, not a namesake's in another aggregate", () => {
    const printed = [
      "'Sales.Cart.close_keeps_ok' does not depend on any axioms",
      "'Sales.Order.close_keeps_ok' depends on axioms: [propext, sorryAx]",
      "'Sales.«Order».«open_keeps_ok»' depends on axioms: [propext, Quot.sound]",
    ].join("\n");
    expect(axiomsOf(printed, "Sales.Order.close_keeps_ok")).toEqual(["propext", "sorryAx"]);
    expect(axiomsOf(printed, "Sales.Cart.close_keeps_ok")).toEqual([]);
    expect(axiomsOf(printed, "Sales.Order.«open_keeps_ok»")).toEqual(["propext", "Quot.sound"]);
    expect(axiomsOf(printed, "Sales.Other.close_keeps_ok")).toBeUndefined();
  });

  test("the prover gets its credentials and nothing else from the environment", () => {
    const env = proverEnv({ PATH: "/bin", HOME: "/h", ANTHROPIC_API_KEY: "k", CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CONFIG_DIR: "/c", CLAUDE_PROJECT_DIR: "/p", CLAUDE_CODE_SESSION: "s", GITHUB_TOKEN: "t" });
    expect(Object.keys(env).sort()).toEqual(["ANTHROPIC_API_KEY", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CONFIG_DIR", "HOME", "NO_COLOR", "PATH"]);
  });

  test("Lean states only what the generated code does", async () => {
    const lean = async (text: string) => {
      const a = validateModelText(text).analysis!;
      return leanProject(a, await verifyModel(a, { traceDepth: 0 }));
    };
    const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}.ddd.yaml`, import.meta.url), "utf8");
    // An entity's transition-only invariant is never run, so Line.Valid does not include it (only its Integer ranges).
    const ent = await lean(fixture("entinv").replace("          - name: bump", '          - name: trim\n            changes: { lines: "remove_where(lines, item.qty > 3)" }\n          - name: bump'));
    expect(ent.theorems.map((t) => t.name)).toContain("Cart.trim_keeps_all_le_7");
    const lineValid = ent.files["Proofs/E.lean"]!.split("def Line.Valid (self : Line) : Prop :=\n")[1]!.split("\n\n")[0]!;
    expect(lineValid).not.toContain("inv_small_qty");
    // Rounded division and case mapping have no exact Lean counterpart: those results are skipped.
    const box = (change: string) => `schema_version: 1
project: box
generation: { package: box }
contexts:
  - name: B
    errors: [{ name: Bad, code: bad, message: bad }]
    value_objects:
      - name: Tag
        fields: [{ name: value, type: String }]
        normalize: { value: [upper] }
    aggregates:
      - name: Box
        identity: id
        fields:
          - { name: id, type: UUID }
          - { name: items, type: "List[Integer]" }
          - { name: r, type: Decimal }
          - { name: s, type: String }
          - { name: tag, type: Tag, required: false }
        invariants:
          - { name: few, expression: count(items) <= 5, error: Bad }
        factories:
          - name: create
            parameters: [{ name: id, type: UUID }]
            fields: { id: id, items: [], r: 1, s: "a" }
        operations:
          - name: drop
            changes: { items: "remove_where(items, item > 1)", ${change} }
`;
    for (const [change, reason] of [
      ["r: r / 3", /28 digits/],
      ['tag: "Tag(value=s)"', /normalizes/],
    ] as const) {
      const p = await lean(box(change));
      expect(p.theorems).toEqual([]);
      expect(p.skipped.map((s) => s.reason).join("\n")).toMatch(reason);
    }
    expect((await lean(box("r: r / 4"))).theorems.map((t) => t.name)).toEqual(["Box.drop_keeps_items", "Box.drop_keeps_few"]);
    expect((await lean(box("r: length(s)"))).theorems.map((t) => t.name)).toEqual(["Box.drop_keeps_items", "Box.drop_keeps_few"]);
  }, 60_000);
});

describe.skipIf(!LEAN)("Lean checks the theorems", () => {
  test("the project type-checks; a correct proof is kept, sorry is refused, a wrong proof fails", async () => {
    const p = leanProject(analysis, report);
    p.theorems = p.theorems.filter((t) => /remove_line_keeps_at_most_50_lines|change_quantity_keeps_at_most_50_lines|remove_line_keeps_lines_share_currency/.test(t.name));
    const prover = async (prompt: string) => {
      if (prompt.includes("`Order.remove_line_keeps_at_most_50_lines`"))
        return "have h50 := h.2.1\nunfold Order.inv_at_most_50_lines at h50\nunfold Order.op_remove_line Order.inv_at_most_50_lines\nhave hl := List.length_filter_le (fun item0 => !decide (item0.line_id = line_id)) self.lines\nsimp only at *\nomega";
      if (prompt.includes("`Order.change_quantity_keeps_at_most_50_lines`")) return "sorry";
      return "omega";
    };
    const dir = mkdtempSync(join(tmpdir(), "ddd-lean-"));
    const out = await proveProject(p, dir, { lean: [LEAN!], prover, attempts: 2 });
    const by = Object.fromEntries(out.map((o) => [o.theorem, o]));
    expect(by["Order.remove_line_keeps_at_most_50_lines"]).toMatchObject({ status: "proven", attempts: 1 });
    expect(by["Order.change_quantity_keeps_at_most_50_lines"]).toMatchObject({ status: "failed", error: "refused: uses sorry" });
    expect(by["Order.remove_line_keeps_lines_share_currency"]!.status).toBe("failed");
    // The accepted proof stays in the file; the others keep sorry.
    const file = readFileSync(join(dir, "Proofs/Sales.lean"), "utf8");
    expect(file).toContain("List.length_filter_le");
  }, 300_000);

  test("max_digits, pattern and the Integer range are stated as the code checks them, and a valid state carries them", async () => {
    const a = validateModelText(readFileSync(new URL("./fixtures/limits.ddd.yaml", import.meta.url), "utf8")).analysis!;
    const p = leanProject(a, await verifyModel(a, { traceDepth: 0 }));
    expect(p.theorems.map((t) => t.name)).toEqual(["Box.touch_keeps_items", "Box.touch_keeps_code", "Box.touch_keeps_amount"]);
    expect(p.theorems[0]!.statement).toContain("(∀ x ∈ (self.op_touch).items, (-9007199254740991 : Int) ≤ x ∧ x ≤ (9007199254740991 : Int))");
    expect(p.theorems[1]!.statement).toContain('Matches "^[A-Z]+$" (self.op_touch).code');
    // max_digits: 6 with decimal_places: 2 leaves four whole digits.
    expect(p.theorems[2]!.statement).toContain("(self.op_touch).amount < (10 : Rat) ^ 4");
    const proofs: Record<string, string> = {
      "Box.touch_keeps_items": "exact fun x hx => h.1 x (List.mem_filter.mp hx).1",
      "Box.touch_keeps_code": "exact ⟨h.2.1, h.2.2.1⟩",
      "Box.touch_keeps_amount": "exact h.2.2.2",
    };
    const prover = async (prompt: string) => Object.entries(proofs).find(([name]) => prompt.includes(`\`${name}\``))![1];
    const out = await proveProject(p, mkdtempSync(join(tmpdir(), "ddd-lean-")), { lean: [LEAN!], prover, attempts: 1 });
    expect(out.map((o) => o.status)).toEqual(["proven", "proven", "proven"]);
  }, 300_000);
});
