/**
 * Hostile-input limits (docs/09 §11): inputs that used to crash or stall the parser and completion must give a normal
 * result quickly. The board assistant and the draw.io reader have theirs in @ddd/board (test/limits.test.ts).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { complete, isSafeRelativeDir, MAX_EXPR_NESTING, parseExpr, validateModelText } from "../src/index.ts";

const SAMPLE = readFileSync(join(import.meta.dir, "../../../examples/cleaning-platform/model.ddd.yaml"), "utf8");

const timed = <T>(f: () => T): [T, number] => {
  const t = performance.now();
  const r = f();
  return [r, performance.now() - t];
};

describe("expression limits", () => {
  test("deeply nested parentheses are a diagnostic, not a stack overflow", () => {
    const deep = `${"(".repeat(300_000)}status == pending${")".repeat(300_000)}`;
    const text = SAMPLE.replace("expression: status == pending\n", `expression: "${deep}"\n`);
    const [r, ms] = timed(() => validateModelText(text));
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.severity === "error" && /too long|nested too deeply/.test(d.message))).toBe(true);
    expect(ms).toBeLessThan(3000);
  });

  test("nesting beyond the limit is rejected; up to the limit parses", () => {
    expect(() => parseExpr(`${"(".repeat(MAX_EXPR_NESTING)}a${")".repeat(MAX_EXPR_NESTING)}`)).not.toThrow();
    expect(() => parseExpr(`${"(".repeat(MAX_EXPR_NESTING + 1)}a${")".repeat(MAX_EXPR_NESTING + 1)}`)).toThrow(/nested too deeply/);
    expect(() => parseExpr(`${"not ".repeat(MAX_EXPR_NESTING + 1)}a`)).toThrow(/nested too deeply/);
    expect(() => parseExpr(`f(${"g(".repeat(MAX_EXPR_NESTING)}a${")".repeat(MAX_EXPR_NESTING)})`)).toThrow(/nested too deeply/);
  });

  test("very long flat expressions are rejected before they build a deep tree", () => {
    expect(() => parseExpr(Array(5000).fill("a").join(" and "))).toThrow(/too long/);
    expect(() => parseExpr(Array(100).fill("a").join(" and "))).not.toThrow();
  });
});

describe("generation paths", () => {
  test("only plain relative segments are accepted", () => {
    for (const ok of ["src", "src/app", "tests", "a.b/c-d_e", ".", "src/"]) expect(isSafeRelativeDir(ok)).toBe(true);
    for (const bad of ["/abs", "C:/x", "C:", "c:\\x", "~", "~/x", "", "a//b", "../x", "a/../b", "a/./b", "a\u0000b", "a\\b", "a b"]) expect(isSafeRelativeDir(bad)).toBe(false);
  });

  test("the validator reports unsafe src_dir / tests_dir", () => {
    for (const dir of ["/etc", "C:/x", '"~"', "a/../../b", '""']) {
      const r = validateModelText(SAMPLE.replace("src_dir: src", `src_dir: ${dir}`));
      expect(r.diagnostics.some((d) => d.code === "invalid-path")).toBe(true);
    }
    expect(validateModelText(SAMPLE.replace("src_dir: src", "src_dir: src/app")).diagnostics.some((d) => d.code === "invalid-path")).toBe(false);
  });
});

describe("completion on long values", () => {
  test("a 40 KB expression completes quickly", () => {
    const marker = "expression: status == pending\n";
    const long = `status == pending and ${"a".repeat(40_000)}`;
    const text = SAMPLE.replace(marker, `expression: ${long}\n`);
    const offset = text.indexOf(long) + long.length;
    const [, ms] = timed(() => complete(text, offset));
    expect(ms).toBeLessThan(300);
    // A member access at the end of a long value still completes members.
    const dotted = SAMPLE.replace(marker, `expression: ${"a".repeat(40_000)} or status.\n`);
    expect(() => complete(dotted, dotted.indexOf(" or status.") + " or status.".length)).not.toThrow();
  });
});
