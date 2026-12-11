/**
 * Structural edits on the YAML model text. Forms and the diagram produce these operations,
 * so every view edits the same document and comments / key order are preserved.
 */
import { isMap, isPair, isScalar, isSeq, parse, parseDocument, visit, type Document, type Node, type Pair, type Scalar } from "yaml";
import type { Path } from "./diagnostics.ts";
import { keepLayout } from "./diff.ts";
import { pascal, SNAKE, toSnake } from "./names.ts";

export type EditOp =
  | { op: "set"; path: Path; value: unknown }
  /** Appends to the sequence at `path`, creating it when missing. */
  | { op: "add"; path: Path; value: unknown }
  | { op: "remove"; path: Path }
  /** Renames an enum, value object, entity, aggregate, error or event and updates every reference in the context (and, for events, the policies and contracts of other contexts). */
  | { op: "renameType"; context: string; from: string; to: string }
  /** Renames a state guard of an aggregate and updates `require` lists and use case conditions. */
  | { op: "renameGuard"; context: string; aggregate: string; from: string; to: string };

export type EditResult = { ok: true; text: string } | { ok: false; error: string };

/**
 * Applies operations in order. Renames only replace scalar values, so they are applied as
 * minimal text replacements (the rest of the file is untouched, which keeps diffs reviewable).
 * Structural operations (set / add / remove) round-trip the document through the YAML library.
 */
export function applyEdits(text: string, ops: EditOp[]): EditResult {
  let current = text;
  try {
    for (let i = 0; i < ops.length; ) {
      const op = ops[i]!;
      const doc = parseDocument(current, { keepSourceTokens: false });
      if (doc.errors.length) return { ok: false, error: `The model has YAML syntax errors: ${doc.errors[0]!.message.split("\n")[0]}` };
      if (op.op === "renameType" || op.op === "renameGuard") {
        const edits: TextEdit[] = [];
        const source = current;
        const edit: Rewrite = (node, rewrite) => {
          if (!node.range) throw new Error("Cannot locate a value to rename");
          const [from, to] = node.range;
          const raw = source.slice(from, to);
          // Rewrite the source text, not the parsed value: a folded or multi-line scalar's value has its line
          // breaks replaced by spaces, so it does not occur in the file. Quotes stay as written.
          const quoted = node.type === "QUOTE_DOUBLE" || node.type === "QUOTE_SINGLE";
          const body = quoted ? raw.slice(1, -1) : raw;
          const next = rewrite(body);
          if (next !== body) edits.push({ from, to, text: quoted ? raw[0] + next + raw[raw.length - 1] : next });
        };
        if (op.op === "renameType") renameType(doc, op.context, op.from, op.to, edit);
        else renameGuard(doc, op.context, op.aggregate, op.from, op.to, edit);
        current = applyTextEdits(current, edits);
        i++;
        continue;
      }
      // Batch consecutive structural operations into one round-trip.
      while (i < ops.length && ops[i]!.op !== "renameType" && ops[i]!.op !== "renameGuard") apply(doc, ops[i++]!);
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

interface TextEdit {
  from: number;
  to: number;
  text: string;
}

function applyTextEdits(text: string, edits: TextEdit[]): string {
  let out = text;
  for (const e of [...edits].sort((a, b) => b.from - a.from)) out = out.slice(0, e.from) + e.text + out.slice(e.to);
  return out;
}

/** Rewrites a scalar's source text (inside its quotes, if any). */
type Rewrite = (node: Scalar, rewrite: (src: string) => string) => void;

/** Replaces a scalar that is exactly a name. */
function replaceName(edit: Rewrite, node: Scalar, from: string, to: string): void {
  edit(node, (src) => src.replace(from, to));
}

function replaceTokens(edit: Rewrite, node: Scalar, from: string, to: string): void {
  edit(node, (src) => replaceToken(src, from, to));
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
    case "renameType":
    case "renameGuard":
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

function findContext(doc: Document, name: string): Node {
  const contexts = doc.get("contexts", true);
  if (!isSeq(contexts)) throw new Error("The model has no contexts");
  const ctx = contexts.items.find((c) => isMap(c) && c.get("name") === name);
  if (!ctx) throw new Error(`Unknown context ${name}`);
  return ctx as Node;
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

function replaceToken(src: string, from: string, to: string): string {
  // Leave string literals untouched.
  return src.replace(/("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|\b[A-Za-z_][A-Za-z0-9_]*\b/g, (m, str) => (str ? m : m === from ? to : m));
}

/**
 * Whether the scalar at this key path is a rule expression.
 * `keys` are the mapping keys from the context down to the scalar.
 */
function isExpressionPosition(keys: string[]): boolean {
  const key = keys[keys.length - 1] ?? "";
  const parent = keys[keys.length - 2] ?? "";
  if (keys.includes("scenarios")) return false; // scenario data are literals, never expressions
  if (["expression", "condition", "when", "return", "by", "allow_if"].includes(key)) return true;
  if (key === "value" && (keys.includes("emits") || parent === "let")) return true;
  if (parent === "changes" || parent === "args") return true;
  if (parent === "fields" && keys.includes("factories")) return true;
  return keys.includes("require");
}

function keyOf(pair: unknown): string | undefined {
  if (isPair(pair) && isScalar(pair.key)) return String(pair.key.value);
  return undefined;
}

type Ancestors = readonly (Node | Pair | Document)[];

function nearestKeys(path: Ancestors): string[] {
  return path.filter(isPair).map((p) => keyOf(p) ?? "");
}

/** Mapping keys whose `- name:` entries declare a type (or, under `emits`, an event). */
const DEFINITION_COLLECTIONS = ["errors", "enums", "value_objects", "aggregates", "entities", "emits"];

function renameType(doc: Document, context: string, from: string, to: string, edit: Rewrite): void {
  if (!IDENT.test(to)) throw new Error(`"${to}" is not a valid name`);
  const ctx = findContext(doc, context);
  if (to !== from) {
    // Renaming onto an existing name would merge the two types' references, and renaming back could not split them.
    visit(ctx, {
      Scalar(_key, node: Scalar, path) {
        if (node.value !== to) return;
        const keys = nearestKeys(path);
        const key = keys[keys.length - 1];
        if ((key === "name" && DEFINITION_COLLECTIONS.includes(keys[keys.length - 2] ?? "")) || (key === "command" && keys[keys.length - 2] === "use_cases")) {
          throw new Error(`${to} already names something in context ${context}`);
        }
      },
    });
  }
  let definitions = 0;
  visit(ctx, {
    Scalar(_key, node: Scalar, path) {
      if (typeof node.value !== "string") return;
      const keys = nearestKeys(path);
      const key = keys[keys.length - 1];
      const v = node.value;
      // Definition sites: `- name: From` directly under a type collection, or an emitted event name.
      if (key === "name" && v === from) {
        const collection = keys[keys.length - 2];
        if (DEFINITION_COLLECTIONS.includes(collection ?? "")) {
          replaceName(edit, node, from, to);
          definitions++;
        }
        return;
      }
      if (key === "type" || key === "returns") {
        replaceTokens(edit, node, from, to);
        return;
      }
      // `then: { emits: [Opened] }` lists event names as plain scalars.
      const eventName = key === "emits" && keys.includes("scenarios");
      if ((eventName || ["aggregate", "error", "not_found", "raises", "fail", "publish", "publish_after_commit", "event", "command"].includes(key ?? "")) && v === from) {
        replaceName(edit, node, from, to);
        if (key === "command") definitions++;
        return;
      }
      if (key === "from" && keys.includes("queries")) {
        // The aggregate a query reads.
        if (v === from) replaceName(edit, node, from, to);
        return;
      }
      if (key === "when" && keys.includes("policies")) {
        // A policy's event: `Event` or `Context.Event`; another context's event of the same name is left alone.
        const ref = /^\s*(?:([A-Za-z_]\w*)\s*\.\s*)?([A-Za-z_]\w*)\s*$/.exec(v);
        if (ref && (!ref[1] || ref[1] === context) && ref[2] === from) edit(node, (src) => src.replace(new RegExp(`${from}(\\s*)$`), `${to}$1`));
        return;
      }
      if (isExpressionPosition(keys)) replaceTokens(edit, node, from, to);
    },
  });
  if (definitions === 0) throw new Error(`No type named ${from} in context ${context}`);
  // Other contexts consume this context's events through `when: Context.Event` and the relationships' event contracts.
  const qualified = new RegExp(`^(\\s*${context}\\s*\\.\\s*)${from}(\\s*)$`);
  const contexts = doc.get("contexts", true);
  if (isSeq(contexts)) {
    for (const other of contexts.items) {
      if (other === ctx || !isMap(other)) continue;
      const policies = other.get("policies", true);
      if (!isSeq(policies)) continue;
      for (const p of policies.items) {
        const w = isMap(p) ? p.get("when", true) : undefined;
        if (isScalar(w) && typeof w.value === "string" && qualified.test(w.value)) edit(w, (src) => src.replace(new RegExp(`(${context}\\s*\\.\\s*)${from}\\b`), `$1${to}`));
      }
    }
  }
  const relationships = doc.get("relationships", true);
  if (isSeq(relationships)) {
    for (const r of relationships.items) {
      if (!isMap(r) || r.get("upstream") !== context) continue;
      const events = r.get("events", true);
      if (isSeq(events)) for (const e of events.items) if (isScalar(e) && e.value === from) replaceName(edit, e, from, to);
    }
  }
}

function renameGuard(doc: Document, context: string, aggregate: string, from: string, to: string, edit: Rewrite): void {
  if (!SNAKE.test(to)) throw new Error(`"${to}" must be snake_case`);
  const ctx = findContext(doc, context);
  const aggs = (ctx as unknown as { get: (k: string, keep: boolean) => unknown }).get("aggregates", true);
  if (!isSeq(aggs)) throw new Error(`Context ${context} has no aggregates`);
  const agg = aggs.items.find((a) => isMap(a) && a.get("name") === aggregate);
  if (!isMap(agg)) throw new Error(`Unknown aggregate ${aggregate}`);
  const guards = agg.get("state_guards", true);
  const guard = isSeq(guards) ? guards.items.find((g) => isMap(g) && g.get("name") === from) : undefined;
  if (!isMap(guard)) throw new Error(`${aggregate} has no state guard ${from}`);
  const nameNode = guard.get("name", true);
  if (!isScalar(nameNode)) throw new Error(`${aggregate}.${from} has no name`);
  if (to !== from && isSeq(guards) && guards.items.some((g) => isMap(g) && g.get("name") === to)) throw new Error(`${aggregate} already has a state guard ${to}`);
  replaceName(edit, nameNode, from, to);
  // require lists of the aggregate's operations
  visit(agg, {
    Scalar(_k, node: Scalar, path) {
      if (node === nameNode) return;
      if (typeof node.value === "string" && nearestKeys(path).includes("require")) replaceTokens(edit, node, from, to);
    },
  });
  // use case conditions / returns / args in the same context (receiver.guard(...) syntax)
  const useCases = (ctx as unknown as { get: (k: string, keep: boolean) => unknown }).get("use_cases", true);
  if (isSeq(useCases)) {
    visit(useCases, {
      Scalar(_k, node: Scalar, path) {
        if (typeof node.value !== "string") return;
        const keys = nearestKeys(path);
        const key = keys[keys.length - 1] ?? "";
        if (["condition", "return"].includes(key) || keys[keys.length - 2] === "args" || (key === "value" && keys[keys.length - 2] === "let")) {
          edit(node, (src) =>
            src.replace(/("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|\.([A-Za-z_][A-Za-z0-9_]*)\b/g, (m, str, name) => (str ? m : name === from ? `.${to}` : m)),
          );
        }
      },
    });
  }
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
