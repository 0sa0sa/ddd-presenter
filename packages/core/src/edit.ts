/**
 * Structural edits on the YAML model text. Forms and the diagram produce these operations,
 * so every view edits the same document and comments / key order are preserved.
 */
import { isMap, isScalar, isSeq, parse, parseDocument, type Document, type Node } from "yaml";
import type { Path } from "./diagnostics.ts";
import { keepLayout } from "./diff.ts";
import { pascal, toSnake } from "./names.ts";
import { renameSymbol, YAML_FILE } from "./symbol-service.ts";
import type { SymbolId } from "./symbols.ts";

export type EditOp =
  | { op: "set"; path: Path; value: unknown }
  /** Appends to the sequence at `path`, creating it when missing. */
  | { op: "add"; path: Path; value: unknown }
  | { op: "remove"; path: Path }
  /**
   * Renames a declared element and every reference to it (`renameSymbol`): another context's or aggregate's
   * element of the same name is left alone. Refused when the model would have new errors.
   */
  | { op: "rename"; symbol: SymbolId; to: string };

export type EditResult = { ok: true; text: string } | { ok: false; error: string };

/**
 * Applies operations in order. A rename rewrites only the names it changes (the rest of the file is untouched,
 * which keeps diffs reviewable). Structural operations (set / add / remove) round-trip the document through the
 * YAML library.
 */
export function applyEdits(text: string, ops: EditOp[]): EditResult {
  let current = text;
  try {
    for (let i = 0; i < ops.length; ) {
      const op = ops[i]!;
      const doc = parseDocument(current, { keepSourceTokens: false });
      if (doc.errors.length) return { ok: false, error: `The model has YAML syntax errors: ${doc.errors[0]!.message.split("\n")[0]}` };
      if (op.op === "rename") {
        const r = renameSymbol({ format: "yaml", text: current }, op.symbol, op.to);
        if (!r.ok) return r;
        current = r.files[YAML_FILE]!;
        i++;
        continue;
      }
      // Batch consecutive structural operations into one round-trip.
      while (i < ops.length && ops[i]!.op !== "rename") apply(doc, ops[i++]!);
      current = keepLayout(current, doc.toString({ lineWidth: 0, flowCollectionPadding: false, ...indentOf(current) }), sameYaml);
    }
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  return { ok: true, text: current };
}

/**
 * The author's indentation (`indent` spaces per level; whether `- ` items are indented under their key), so a
 * structural edit of a file indented with 4 spaces does not rewrite every line. Defaults to the YAML library's.
 */
export function indentOf(text: string): { indent: number; indentSeq: boolean } {
  let indent: number | undefined;
  let indentSeq: boolean | undefined;
  const lines = text.split("\n").filter((l) => l.trim() !== "" && !l.trimStart().startsWith("#"));
  for (let i = 0; i + 1 < lines.length && (indent === undefined || indentSeq === undefined); i++) {
    // A key that opens a block: `key:` alone on its line (possibly as the first key of a `- ` item).
    const parent = /^(\s*)(- )?[^\s#:][^:#]*:\s*(#.*)?$/.exec(lines[i]!);
    if (!parent) continue;
    const column = parent[1]!.length + (parent[2] ? 2 : 0);
    const child = /^(\s*)(-\s)?/.exec(lines[i + 1]!)!;
    const step = child[1]!.length - column;
    if (child[2]) {
      if (step >= 0) indentSeq ??= step > 0;
      if (step > 0) indent ??= step;
    } else if (step > 0) indent ??= step;
  }
  return { indent: indent ?? 2, indentSeq: indentSeq ?? true };
}

function sameYaml(a: string, b: string): boolean {
  try {
    return JSON.stringify(parse(a)) === JSON.stringify(parse(b));
  } catch {
    return false;
  }
}

function apply(doc: Document, op: EditOp): void {
  switch (op.op) {
    case "set":
      if (op.path.length === 0) throw new Error("Cannot replace the whole document");
      doc.setIn(op.path, styled(doc, op.value));
      return;
    case "add": {
      const existing = doc.getIn(op.path, true);
      const node = styled(doc, op.value);
      if (existing === undefined || existing === null || (isScalar(existing) && existing.value === null)) {
        const seq = doc.createNode([]);
        (seq as { flow?: boolean }).flow = false;
        doc.setIn(op.path, seq);
      } else if (!isSeq(existing)) {
        throw new Error(`${op.path.join(".")} is not a list`);
      } else if (existing.flow && existing.items.length === 0) {
        // `errors: []` in a template: switch to block style so added elements are readable.
        existing.flow = false;
      }
      doc.addIn(op.path, node);
      return;
    }
    case "remove":
      if (!doc.hasIn(op.path)) throw new Error(`Nothing at ${op.path.join(".")}`);
      doc.deleteIn(op.path);
      return;
    case "rename":
      throw new Error("renames are applied as text edits");
  }
}

/**
 * Creates a node in the house style: block collections, except small records (fields, parameters,
 * short step bodies) and short scalar lists, which read best in flow style: `{ name: id, type: UUID }`.
 */
function styled(doc: Document, value: unknown): Node {
  const node = doc.createNode(value) as Node;
  const walk = (n: unknown) => {
    if (isMap(n)) {
      // Single-entry maps (`- save: x`) stay in block style; small records go inline; empty maps read `{}`.
      n.flow = n.items.length === 0 || (n.items.length > 1 && isFlowish(n.toJSON()));
      if (!n.flow) for (const p of n.items) walk(p.value);
    } else if (isSeq(n)) {
      n.flow = n.items.length === 0 || (n.items.length <= 6 && n.items.every((i) => isScalar(i)));
      for (const i of n.items) walk(i);
    }
  };
  walk(node);
  return node;
}

/** Small records (fields, parameters) read best in flow style: `{ name: x, type: String }`. */
function isFlowish(v: unknown): boolean {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const entries = Object.entries(v as Record<string, unknown>);
  return entries.length <= 4 && entries.every(([, x]) => x === null || typeof x !== "object");
}

// ---------------------------------------------------------------------------
// Templates for new elements (used by the Web forms)
// ---------------------------------------------------------------------------

export const templates = {
  context: (name: string) => ({ name, description: "", errors: [], aggregates: [], use_cases: [] }),
  error: (name: string) => ({ name, code: toSnake(name), message: name }),
  enum: (name: string) => ({ name, values: ["value_a", "value_b"] }),
  valueObject: (name: string) => ({ name, fields: [{ name: "value", type: "String" }] }),
  aggregate: (name: string) => ({ name, identity: "id", fields: [{ name: "id", type: "UUID" }] }),
  field: (name: string, type = "String") => ({ name, type }),
  invariant: (name: string, error: string) => ({ name, expression: "true", error, check_on: ["construct", "transition"] }),
  stateGuard: (name: string, error: string) => ({ name, expression: "true", error }),
  operation: (name: string) => ({ name, changes: {} }),
  useCase: (name: string) => ({ name, command: pascal(name), transaction: "required", input: [], steps: [] }),
};
