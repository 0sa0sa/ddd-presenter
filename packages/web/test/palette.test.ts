import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { STICKY_KINDS } from "@ddd/board";

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

describe("sticky colours", () => {
  test("the canvas uses the colours of the SVG and draw.io exports", () => {
    const onCanvas = Object.fromEntries([...css.matchAll(/--st-([a-z_]+):\s*(#[0-9a-fA-F]{3,8})/g)].map((m) => [m[1]!, m[2]!.toLowerCase()]));
    for (const [kind, meta] of Object.entries(STICKY_KINDS)) expect({ kind, fill: onCanvas[kind] }).toEqual({ kind, fill: meta.fill.toLowerCase() });
  });
});
