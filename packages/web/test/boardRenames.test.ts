import { describe, expect, test } from "bun:test";
import type { Board } from "@ddd/board";
import { applyRenames } from "../src/lib/boardRenames.ts";

const twoContexts: Board = {
  version: 1,
  frames: [
    { id: "f1", title: "Sales", codeName: "Sales", x: 0, y: 0, w: 400, h: 300 },
    { id: "f2", title: "Billing", codeName: "Billing", x: 500, y: 0, w: 400, h: 300 },
  ],
  items: [
    { id: "a", kind: "aggregate", text: "Order", codeName: "Order", x: 50, y: 50, w: 200, h: 120 },
    { id: "b", kind: "aggregate", text: "Order", codeName: "Order", x: 550, y: 50, w: 200, h: 120 },
    { id: "c", kind: "aggregate", text: "Order", codeName: "Order", x: 50, y: 900, w: 200, h: 120 },
  ],
  connectors: [],
};

const names = (b: Board) => Object.fromEntries(b.items.map((i) => [i.id, i.codeName]));

describe("renames carried to the board", () => {
  test("a rename in one context leaves the same name in another context's frame alone", () => {
    expect(names(applyRenames(twoContexts, [{ from: "Order", to: "Purchase", context: "Sales" }]))).toEqual({ a: "Purchase", b: "Order", c: "Purchase" });
  });

  test("without a known context every sticky with the name follows", () => {
    expect(names(applyRenames(twoContexts, [{ from: "Order", to: "Purchase" }]))).toEqual({ a: "Purchase", b: "Purchase", c: "Purchase" });
  });
});
