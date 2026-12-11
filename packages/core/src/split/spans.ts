/**
 * Where the symbol sites of a multi-file model are in its files. A site in a `.domain` / `.flow` file maps through
 * the source map: a rule is the exact source text, a name is the token it was read from. The `.proto` files are
 * read on their own, because the contract messages (request / response) name types the model data does not carry.
 */
import { isMap, isScalar, parseDocument } from "yaml";
import type { SymbolId, SymbolIndex, SymbolSite } from "../symbols.ts";
import { identTokens, symbolId } from "../symbols.ts";
import { sourceKind, type SplitParseResult } from "./assemble.ts";
import { parseDomain } from "./behavior.ts";
import { lex, type Tok } from "./lexer.ts";
import { enumPrefix } from "./proto-names.ts";
import { findOption, parseProto, type ProtoEnum, type ProtoMessage } from "./proto.ts";

export interface SourceRange {
  file: string;
  from: number;
  to: number;
}

export interface SourceRef extends SourceRange {
  id: SymbolId;
  decl?: true;
}

/** A spelling derived from a symbol's name: the `ORDER_STATUS_` prefix of an enum's values in the .proto. */
export interface DerivedSpelling extends SourceRange {
  id: SymbolId;
  spell: (name: string) => string;
}

/**
 * The range of `name`'s `nth` occurrence in `source`, which was read as `model` (the same text, or the same
 * tokens written differently: quoted, folded, or a `.proto` type for a model type). Undefined when the tokens do
 * not line up, so a rename never guesses.
 */
export function occurrenceIn(source: string, model: string, name: string, nth: number): [number, number] | undefined {
  const src = identTokens(source);
  const mod = identTokens(model);
  const k = mod.findIndex((t, i) => t.v === name && mod.slice(0, i).filter((x) => x.v === name).length === nth);
  if (k < 0) return undefined;
  if (src.length === mod.length && src.every((t, i) => t.v === mod[i]!.v)) return [src[k]!.s, src[k]!.e];
  const same = src.filter((t) => t.v === name);
  if (same.length !== mod.filter((t) => t.v === name).length) return undefined;
  return [same[nth]!.s, same[nth]!.e];
}

/** The range of a site in a YAML text, given the range of its node (quotes stay; an alias names nothing new). */
export function yamlSiteRange(text: string, from: number, to: number, site: SymbolSite, name: string): [number, number] | "alias" | undefined {
  const raw = text.slice(from, to);
  if (raw.startsWith("*")) return "alias";
  const quoted = raw.length >= 2 && (raw[0] === '"' || raw[0] === "'");
  const body = quoted ? raw.slice(1, -1) : raw;
  const r = occurrenceIn(body, site.text, name, site.nth);
  const base = from + (quoted ? 1 : 0);
  return r && [base + r[0], base + r[1]];
}

export function splitRanges(files: Record<string, string>, parsed: SplitParseResult, index: SymbolIndex) {
  const lineStarts = new Map<string, number[]>();
  const offsetOf = (file: string, line: number, column: number) => {
    let starts = lineStarts.get(file);
    if (!starts) {
      starts = [0];
      const t = files[file] ?? "";
      for (let i = 0; i < t.length; i++) if (t[i] === "\n") starts.push(i + 1);
      lineStarts.set(file, starts);
    }
    return (starts[line - 1] ?? 0) + column - 1;
  };

  /** The range of an IR site; "skip" for one in a .proto (read below). */
  const range = (site: SymbolSite): SourceRange | "skip" | undefined => {
    const name = index.decls.get(site.id)!.name;
    const span = parsed.spanOf(site.path, site.key ? "key" : "value");
    const file = span?.file ?? parsed.locate(site.path)?.file;
    if (!file) return undefined;
    const kind = sourceKind(file);
    if (kind === "proto") return "skip";
    if (!span) return undefined;
    const text = files[span.file]!;
    if (kind === "manifest" || kind === "scenarios") {
      const r = yamlSiteRange(text, span.from, span.to, site, name);
      return r === "alias" ? "skip" : r && { file, from: r[0], to: r[1] };
    }
    // A rule or a name is the source text itself; a type was written with spaces the model drops (`Map<A, B>`).
    const exact = text.slice(span.from, span.from + site.text.length) === site.text;
    const lineEnd = text.indexOf("\n", span.from);
    const source = exact ? site.text : text.slice(span.from, lineEnd < 0 ? text.length : lineEnd);
    const r = occurrenceIn(source, site.text, name, site.nth);
    return r && { file, from: span.from + r[0], to: span.from + r[1] };
  };

  const extras: SourceRef[] = [];
  const derived: DerivedSpelling[] = [];
  const has = (id: SymbolId) => index.decls.has(id);
  for (const [file, text] of Object.entries(files)) {
    const kind = sourceKind(file);
    if (kind === "proto") protoRefs(file, text, has, extras, derived);
    else if (kind === "domain") {
      // `aggregate X {`, `value X {` and `entity X {` name the declarations their rules belong to.
      const { ast } = parseDomain(text);
      if (!ast) continue;
      const ctx = ast.context;
      const add = (id: SymbolId, tok: Tok) => has(id) && text.slice(tok.s, tok.e) === tok.v && extras.push({ id, file, from: tok.s, to: tok.e });
      for (const v of ast.values) add(symbolId(ctx, "valueObject", v.name), v.tok);
      for (const a of ast.aggregates) {
        add(symbolId(ctx, "aggregate", a.name), a.tok);
        for (const e of a.entities) add(symbolId(ctx, "entity", e.name, a.name), e.tok);
      }
    } else if (kind === "scenarios") {
      // `aggregates: { Order: [...] }`: scenarios are filed under their aggregate's name.
      const doc = parseDocument(text);
      const ctx = doc.get("context");
      const section = doc.get("aggregates", true);
      if (typeof ctx !== "string" || !isMap(section)) continue;
      for (const pair of section.items) {
        if (!isScalar(pair.key) || typeof pair.key.value !== "string" || !pair.key.range) continue;
        const id = symbolId(ctx, "aggregate", pair.key.value);
        if (has(id)) extras.push({ id, file, from: pair.key.range[0], to: pair.key.range[1] });
      }
    }
  }
  return { range, extras, derived };
}

/** The declarations of a .proto and every type name that refers to one, resolved the way protoc scopes names. */
function protoRefs(file: string, text: string, has: (id: SymbolId) => boolean, out: SourceRef[], derived: DerivedSpelling[]): void {
  const { ast } = parseProto(text);
  const ctxOpt = findOption(ast.options, "ddd.v1.context")?.value;
  const nameField = ctxOpt?.k === "msg" ? ctxOpt.fields.find((f) => f.name === "name")?.value : undefined;
  if (nameField?.k !== "str") return;
  const ctx = nameField.v;
  const toks = lex(text);
  type Decl = { kind: "message"; m: ProtoMessage; parent?: ProtoMessage } | { kind: "enum"; e: ProtoEnum; parent?: ProtoMessage };
  const idOf = (d: Decl): SymbolId | undefined => {
    let id: SymbolId | undefined;
    if (d.kind === "enum") id = d.parent ? undefined : symbolId(ctx, "enum", d.e.name);
    else if (d.parent) id = findOption(d.m.options, "ddd.v1.entity") ? symbolId(ctx, "entity", d.m.name, d.parent.name) : undefined;
    else {
      const o = (n: string) => !!findOption(d.m.options, n);
      const kind = o("ddd.v1.error") ? "error" : o("ddd.v1.value_object") ? "valueObject" : o("ddd.v1.aggregate") ? "aggregate" : undefined;
      id = kind && symbolId(ctx, kind, d.m.name);
    }
    return id && has(id) ? id : undefined;
  };
  const add = (id: SymbolId | undefined, from: number, to: number, decl = false) => {
    if (id) out.push({ id, file, from, to, ...(decl ? { decl: true as const } : {}) });
  };
  const top = new Map<string, Decl>();
  for (const d of ast.decls) {
    if (d.kind === "message") top.set(d.message.name, { kind: "message", m: d.message });
    if (d.kind === "enum") top.set(d.enum.name, { kind: "enum", e: d.enum });
  }
  const nested = (m: ProtoMessage, name: string): Decl | undefined => {
    const sub = m.messages.find((x) => x.name === name);
    if (sub) return { kind: "message", m: sub, parent: m };
    const en = m.enums.find((x) => x.name === name);
    return en && { kind: "enum", e: en, parent: m };
  };
  /** The declaration each segment of a type name refers to (protoc: innermost scope first). */
  const resolve = (segments: string[], scopes: ProtoMessage[]): (Decl | undefined)[] => {
    let first: Decl | undefined;
    for (let i = scopes.length - 1; i >= 0 && !first; i--) first = nested(scopes[i]!, segments[0]!);
    first ??= top.get(segments[0]!);
    const out: (Decl | undefined)[] = [first];
    let cur = first;
    for (const s of segments.slice(1)) {
      cur = cur?.kind === "message" ? nested(cur.m, s) : undefined;
      out.push(cur);
    }
    return out;
  };
  const stringRefs = (tok: Tok, value: string) => {
    // `(ddd.v1.ref) = "Order"`, `(ddd.v1.type_expr) = "List[Ref[Order]]"`: model types written as strings.
    if (text.slice(tok.s + 1, tok.e - 1) !== value) return;
    for (const t of identTokens(value)) {
      const d = top.get(t.v);
      add(d && idOf(d), tok.s + 1 + t.s, tok.s + 1 + t.e);
    }
  };
  const enumDecl = (e: ProtoEnum, parent?: ProtoMessage) => {
    const id = idOf({ kind: "enum", e, parent });
    add(id, e.tok.s, e.tok.e, true);
    if (!id) return;
    const prefix = enumPrefix(e.name);
    for (const v of e.values) if (v.name.startsWith(prefix)) derived.push({ id, file, from: v.tok.s, to: v.tok.s + prefix.length, spell: enumPrefix });
  };
  const message = (m: ProtoMessage, scopes: ProtoMessage[]) => {
    const own = idOf({ kind: "message", m, parent: scopes[scopes.length - 1] });
    add(own, m.tok.s, m.tok.e, true);
    const inner = [...scopes, m];
    for (const f of m.fields) {
      const field = symbolId(ctx, "field", f.name, m.name);
      if (own && has(field)) add(field, f.tok.s, f.tok.e, true);
      let type = f.type.replace(/^\./, "");
      // A name qualified with this file's own package is a local name.
      if (ast.package && type.startsWith(`${ast.package}.`)) type = type.slice(ast.package.length + 1);
      const segments = type.split(".");
      const decls = resolve(segments, inner);
      const ids = toks.filter((t) => t.k === "id" && t.s >= f.typeTok.s && t.e <= f.tok.s);
      // The type's tokens end with its segments (a package prefix comes first).
      const segToks = ids.slice(ids.length - segments.length);
      segments.forEach((s, i) => {
        const t = segToks[i];
        const d = decls[i];
        if (t && t.v === s && d) add(idOf(d), t.s, t.e);
      });
      for (const o of f.options) if (["ddd.v1.ref", "ddd.v1.type_expr"].includes(o.name.replace(/^\./, "")) && o.value.k === "str") stringRefs(o.value.tok, o.value.v);
    }
    m.messages.forEach((x) => message(x, inner));
    m.enums.forEach((e) => enumDecl(e, m));
  };
  for (const d of ast.decls) {
    if (d.kind === "message") message(d.message, []);
    if (d.kind === "enum") enumDecl(d.enum);
  }
}
