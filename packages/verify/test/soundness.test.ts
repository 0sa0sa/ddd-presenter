import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { validateModelText, type ProofReport } from "@ddd/core";
import { verifyModel, type VerifyOptions } from "../src/index.ts";

// Each model here has a case where the generated code raises an error on a reachable input (docs/09 §29): the
// report must not call that check proven.
const model = (name: string) => readFileSync(new URL(`./fixtures/${name}.ddd.yaml`, import.meta.url), "utf8");

async function verify(text: string, opts: VerifyOptions = {}): Promise<ProofReport> {
  const r = validateModelText(text);
  expect(r.ok).toBe(true);
  return verifyModel(r.analysis!, { traceDepth: 0, ...opts });
}

const outcome = (rep: ProofReport, aggregate: string, op: string, source: string) => rep.results.find((r) => r.aggregate === aggregate && r.name === op && r.source.name === source);

describe("proven means the generated code never raises the error", () => {
  let sound: ProofReport;
  beforeAll(async () => {
    sound = await verify(model("sound"));
  }, 60_000);

  test("an entity invariant checked only on transition is rejected: nothing would ever check it", () => {
    const r = validateModelText(model("entinv"));
    expect(r.ok).toBe(false);
    expect(r.diagnostics.map((d) => d.code)).toContain("never-checked");
  });

  test("a value object built for an event is checked after the state's invariants (go(11) raises Bad, not ConstraintViolation)", async () => {
    const rep = await verify(model("order"));
    expect(outcome(rep, "Box", "go", "n_le_10")!.outcome).toBe("counterexample");
    // Small(v=k) for the event runs only after n <= 10 passed, so it never fails.
    expect(outcome(rep, "Box", "go", "v")!.outcome).toBe("proven");
  }, 60_000);

  test("a list parameter gets as many elements as the bound reported (4 tags break max_items: 3)", () => {
    const r = outcome(sound, "Bag", "create", "tags")!;
    expect(r.outcome).toBe("counterexample");
    expect((r.example!.args.tags as unknown[]).length).toBe(4);
  });

  test("Decimal division rounds to 28 digits in the generated code (x / 3 * 3 is not x)", () => {
    expect(outcome(sound, "Split", "set", "same")!.outcome).toBe("counterexample");
    // Without a division the arithmetic is exact.
    expect(outcome(sound, "Split", "grow", "same")!.outcome).not.toBe("counterexample");
  });

  test("dividing by zero is a check of its own (ConstraintViolation)", () => {
    const r = outcome(sound, "Ratio", "divide", "division")!;
    expect(r.outcome).toBe("counterexample");
    expect(r.source.error).toBe("ConstraintViolation");
    expect(r.example!.args.d).toBe("0");
  });

  test("upper() can make a string longer (ß → SS), so Tag.value's max_length can fail", () => {
    expect(outcome(sound, "Label", "tag_it", "value")!.outcome).toBe("counterexample");
  });

  test("max_digits counts digits as both targets do: 12345 breaks max_digits: 4, in the state and in a value object built for an event", async () => {
    const rep = await verify(model("digits"));
    for (const [op, field] of [["set", "reading"], ["quote", "amount"]] as const) {
      const r = outcome(rep, "Meter", op, field)!;
      expect(r.outcome).toBe("counterexample");
      expect(Math.abs(r.example!.args.x as number)).toBeGreaterThan(9999);
    }
    expect(outcome(rep, "Meter", "set_small", "reading")!.outcome).toBe("proven");
    // Python also refuses a whole part longer than max_digits - decimal_places (99999 with max_digits: 6, decimal_places: 2).
    expect(outcome(rep, "Ledger", "set_whole", "total")!.outcome).toBe("counterexample");
    expect(outcome(rep, "Ledger", "set_fits", "total")!.outcome).toBe("proven");
  }, 60_000);

  test("an Integer is a safe integer in both targets: a sum past 2^53 - 1 breaks the field, in the state, a list, a value object built for an event and an event", async () => {
    const rep = await verify(model("integers"));
    const max = Number.MAX_SAFE_INTEGER;
    for (const [op, field] of [["bump", "count"], ["add", "total"], ["record", "history"], ["score", "points"], ["announce", "next"]] as const) {
      const r = outcome(rep, "Counter", op, field);
      expect({ op, outcome: r?.outcome }).toEqual({ op, outcome: "counterexample" });
      for (const v of [...Object.values(r!.example!.state ?? {}), ...Object.values(r!.example!.args)]) {
        for (const n of [v].flat()) if (typeof n === "number") expect(Math.abs(n)).toBeLessThanOrEqual(max);
      }
    }
    expect(outcome(rep, "Counter", "set", "count")!.outcome).toBe("proven");
    expect(outcome(rep, "Counter", "double_small", "count")!.outcome).toBe("proven");
  }, 60_000);

  test("a pattern is part of the field's constraint: any string or a literal that does not match breaks it", async () => {
    const rep = await verify(model("pattern"));
    expect(outcome(rep, "Sku", "rename", "code")!.outcome).toBe("counterexample");
    expect(outcome(rep, "Sku", "reset", "code")!.outcome).toBe("counterexample");
    // Values that matched the same pattern before still do.
    expect(outcome(rep, "Sku", "swap", "code")!.outcome).toBe("proven");
    expect(outcome(rep, "Sku", "create", "code")!.outcome).toBe("proven");
  }, 60_000);

  test("length() of a string counts code points, as max_length does in both targets", async () => {
    const rep = await verify(model("len"));
    expect(outcome(rep, "Nick", "create", "short")!.outcome).toBe("proven");
  }, 60_000);
});

describe("running the verification", () => {
  test("a spent time budget or an abort makes the remaining obligations unknown and the report partial", async () => {
    for (const opts of [{ deadlineMs: 0 }, { signal: AbortSignal.abort() }]) {
      const rep = await verify(model("order"), opts);
      expect(rep.partial).toBe(true);
      expect(rep.results.length).toBeGreaterThan(0);
      for (const r of rep.results) {
        expect(r.outcome).toBe("unknown");
        expect(r.note).toContain("時間切れ（全体）");
      }
    }
    expect((await verify(model("order"))).partial).toBeUndefined();
  }, 60_000);

  test("the larger list bound re-checks only what was proven with two elements", async () => {
    const names: string[] = [];
    const ordering = readFileSync(new URL("../../generator/test/fixtures/ordering.ddd.yaml", import.meta.url), "utf8");
    await verify(ordering, { onQuery: (name) => names.push(name) });
    // Quantity 100 is a counterexample with two lines already; the discount needs the larger bound.
    expect(names).toContain("Sales.Order.add_line.entity-invariant.OrderLine.quantity_in_range");
    expect(names).not.toContain("Sales.Order.add_line.entity-invariant.OrderLine.quantity_in_range.full");
    expect(names).toContain("Sales.Order.add_line.invariant.Order.discount_within_subtotal.full");
  }, 60_000);

  test("a proof's id follows its statement: the same after reformatting, new when an assumed check changes", async () => {
    const ids = async (text: string) => Object.fromEntries((await verify(text)).results.map((r) => [`${r.name}.${r.source.name}`, r.id]));
    const before = await ids(model("order"));
    expect(await ids(model("order").replace("expression: n <= 10", "expression: n<=10"))).toEqual(before);
    const stricter = await ids(model("order").replace("constraints: { max: 10 }", "constraints: { max: 9 }"));
    // go's n_le_10 runs after Small(v=0) was checked: its statement assumes Small's constraint.
    expect(stricter["go.n_le_10"]).not.toBe(before["go.n_le_10"]);
    expect(stricter["create.n_le_10"]).toBe(before["create.n_le_10"]);
  }, 60_000);
});
