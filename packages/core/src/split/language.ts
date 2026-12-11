/**
 * Completion for the multi-file format (LSP): the names a model declares and the keywords of each file kind.
 * Hover, go-to-definition and rename read the symbol index (symbol-service.ts), as for the YAML format.
 */
import type { Path } from "../diagnostics.ts";
import type { ModelIR } from "../ir.ts";
import type { Loc, SourceKind } from "./assemble.ts";

export type SplitSymbolKind =
  | "context"
  | "error"
  | "enum"
  | "enumValue"
  | "valueObject"
  | "aggregate"
  | "entity"
  | "field"
  | "guard"
  | "factory"
  | "operation"
  | "event"
  | "extension"
  | "useCase"
  | "query"
  | "policy";

export interface SplitSymbol {
  name: string;
  kind: SplitSymbolKind;
  /** e.g. "aggregate CleaningStaffInvitation", "field email: EmailAddress". */
  detail: string;
  description?: string;
  context: string;
  loc?: Loc;
}

const KEYWORDS: Record<"domain" | "flow", string[]> = {
  domain: ["context", "glossary", "extension", "default", "value", "aggregate", "authorize", "invariant", "else", "on", "construct", "transition", "guard", "factory", "operation", "requires", "new", "change", "emit", "when", "entity", "and", "or", "not", "true", "false", "null"],
  flow: ["context", "flow", "let", "load", "else", "fail", "if", "save", "publish", "after", "commit", "return", "authorize", "query", "from", "where", "search", "on", "trigram", "prefix", "exact", "order", "by", "asc", "desc", "page", "max", "returns", "policy", "run", "and", "or", "not", "true", "false", "null", "clock", "ids", "principal", "event"],
};

export function splitKeywords(kind: SourceKind): string[] {
  return kind === "domain" || kind === "flow" ? KEYWORDS[kind] : [];
}

/** Every named element of the model with its declaration site. */
export function splitSymbols(model: ModelIR, locate: (path: Path) => Loc | undefined): SplitSymbol[] {
  const out: SplitSymbol[] = [];
  const add = (s: Omit<SplitSymbol, "loc">, path: Path) => out.push({ ...s, loc: locate(path) });
  for (const c of model.contexts) {
    const ctx = c.name;
    add({ name: c.name, kind: "context", detail: `context ${c.name}`, description: c.description, context: ctx }, c.path);
    for (const e of c.errors) add({ name: e.name, kind: "error", detail: `error ${e.name} (${e.code})`, description: e.description ?? e.message, context: ctx }, e.path);
    for (const e of c.enums) {
      add({ name: e.name, kind: "enum", detail: `enum ${e.name}: ${e.values.join(" | ")}`, description: e.description, context: ctx }, e.path);
      e.values.forEach((v, i) => add({ name: v, kind: "enumValue", detail: `${e.name}.${v}`, context: ctx }, [...e.path, "values", i]));
    }
    for (const v of c.valueObjects) {
      add({ name: v.name, kind: "valueObject", detail: `value object ${v.name}`, description: v.description, context: ctx }, v.path);
      for (const f of v.fields) add({ name: f.name, kind: "field", detail: `field ${v.name}.${f.name}: ${f.type}`, description: f.description, context: ctx }, f.path);
    }
    const events = new Set<string>();
    for (const a of c.aggregates) {
      add({ name: a.name, kind: "aggregate", detail: `aggregate ${a.name} (identity ${a.identity})`, description: a.description, context: ctx }, a.path);
      for (const f of a.fields) add({ name: f.name, kind: "field", detail: `field ${a.name}.${f.name}: ${f.type}${f.required ? "" : "?"}`, description: f.description, context: ctx }, f.path);
      for (const e of a.entities) {
        add({ name: e.name, kind: "entity", detail: `entity ${a.name}.${e.name}`, description: e.description, context: ctx }, e.path);
        for (const f of e.fields) add({ name: f.name, kind: "field", detail: `field ${e.name}.${f.name}: ${f.type}`, description: f.description, context: ctx }, f.path);
      }
      for (const g of a.stateGuards) add({ name: g.name, kind: "guard", detail: `guard ${a.name}.${g.name}: ${g.expression}`, description: g.description, context: ctx }, g.path);
      for (const f of a.factories) {
        add({ name: f.name, kind: "factory", detail: `factory ${a.name}.${f.name}(${f.parameters.map((p) => `${p.name}: ${p.type}`).join(", ")})`, description: f.description, context: ctx }, f.path);
        for (const e of f.emits) if (!events.has(e.name)) (events.add(e.name), add({ name: e.name, kind: "event", detail: `event ${e.name} (from ${a.name}.${f.name})`, context: ctx }, e.path));
      }
      for (const o of a.operations) {
        add({ name: o.name, kind: "operation", detail: `operation ${a.name}.${o.name}(${o.parameters.map((p) => `${p.name}: ${p.type}`).join(", ")})`, description: o.description, context: ctx }, o.path);
        for (const e of o.emits) if (!events.has(e.name)) (events.add(e.name), add({ name: e.name, kind: "event", detail: `event ${e.name} (from ${a.name}.${o.name})`, context: ctx }, e.path));
      }
    }
    for (const x of c.extensionPoints) add({ name: x.name, kind: "extension", detail: `extension ${x.name}(${x.parameters.map((p) => `${p.name}: ${p.type}`).join(", ")}) -> ${x.returns}`, description: x.description, context: ctx }, x.path);
    for (const u of c.useCases) add({ name: u.name, kind: "useCase", detail: `flow ${u.name} (rpc ${u.command})`, description: u.description, context: ctx }, u.path);
    for (const q of c.queries) add({ name: q.name, kind: "query", detail: `query ${q.name} from ${q.from}`, description: q.description, context: ctx }, q.path);
    for (const p of c.policies) add({ name: p.name, kind: "policy", detail: `policy ${p.name} on ${p.when}`, description: p.description, context: ctx }, p.path);
  }
  return out;
}

/** The identifier around `offset` (letters, digits, `_`), with its range. */
export function wordAt(text: string, offset: number): { word: string; from: number; to: number } | undefined {
  let from = offset;
  let to = offset;
  while (from > 0 && /[A-Za-z0-9_]/.test(text[from - 1]!)) from--;
  while (to < text.length && /[A-Za-z0-9_]/.test(text[to]!)) to++;
  if (from === to || /[0-9]/.test(text[from]!)) return undefined;
  return { word: text.slice(from, to), from, to };
}
