import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { validateModelText } from "@ddd/core";
import { servicePlan } from "../src/service-plan.ts";

const IDENTITIES = readFileSync(new URL("./fixtures/identities.ddd.yaml", import.meta.url), "utf8");

describe("Connect plan field numbers", () => {
  test("ARCH-1: a field's number is its wire number; the others keep declaration order", () => {
    const text = IDENTITIES.replace(
      "        input:\n          - { name: sku, type: String }\n          - { name: name, type: String }",
      "        input:\n          - { name: sku, type: String, number: 3 }\n          - { name: name, type: String }",
    );
    const r = validateModelText(text);
    expect(r.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const plan = servicePlan(r.analysis!);
    const rename = plan.procedures.find((p) => p.useCase?.name === "rename_product")!;
    expect(rename.request.map((f) => [f.name, f.no])).toEqual([
      ["sku", 3],
      ["name", 2],
    ]);
    const shelf = plan.procedures.find((p) => p.useCase?.name === "open_shelf")!;
    expect(shelf.request.map((f) => f.no)).toEqual([1, 2]);
  });
});
