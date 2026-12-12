/**
 * The symbol index of a model: every declaration, and every place in the model data that names one. It is built
 * from the IR, so the YAML format and the multi-file format share it; each format then maps a site (a model path
 * and which occurrence of the name in that scalar) to a range of its own source text.
 *
 * Names resolve the way the analysis resolves them: types, events and extensions in the context that uses them,
 * guards, factories and operations in their aggregate (the receiver's type, from the checked expression).
 */
import { exprChildren, type TExpr } from "./checker.ts";
import { formatPath, type Path } from "./diagnostics.ts";
import { principalAuthorize, type AggregateIR, type AuthorizeIR, type ContextIR, type EventEmissionIR, type InvariantIR, type ModelIR, type ParameterIR, type StepIR } from "./ir.ts";
import { contextExprs } from "./typed.ts";
import { nonOptional, typeToString, type Type } from "./types.ts";

export type SymbolKind =
  | "context"
  | "error"
  | "enum"
  | "enumValue"
  | "valueObject"
  | "aggregate"
  | "entity"
  | "event"
  | "field"
  | "guard"
  | "factory"
  | "operation"
  | "extension"
  | "useCase"
  /** The command (input type) of a use case; in the multi-file form, its rpc. */
  | "command"
  | "query"
  | "policy";

/** `Context:kind:Name`, or `Context:kind:Owner.name` for a member of an aggregate, enum or type. */
export type SymbolId = string & { readonly __symbol: unique symbol };

export function symbolId(context: string, kind: SymbolKind, name: string, owner?: string): SymbolId {
  return `${context}:${kind}:${owner ? `${owner}.` : ""}${name}` as SymbolId;
}

/** The parts of a symbol id. */
export function symbolParts(id: SymbolId): { context: string; kind: SymbolKind; name: string; owner?: string } {
  const [context, kind, rest] = id.split(":") as [string, SymbolKind, string];
  const dot = rest.lastIndexOf(".");
  return dot < 0 ? { context, kind, name: rest } : { context, kind, owner: rest.slice(0, dot), name: rest.slice(dot + 1) };
}

export interface SymbolDecl {
  id: SymbolId;
  kind: SymbolKind;
  name: string;
  context: string;
  /** The aggregate of a guard, factory, operation or entity; the enum of a value; the type of a field. */
  owner?: string;
  /** The declaring element (diagnostics and the outline use the same path). */
  path: Path;
}

/**
 * A place that names a symbol: the scalar at `path` (or, with `key`, the mapping key), whose model text is `text`,
 * and the `nth` identifier token in it that equals the name (0 for the first).
 */
export interface SymbolSite {
  id: SymbolId;
  path: Path;
  text: string;
  nth: number;
  key?: true;
  /** The site that declares the symbol. */
  decl?: true;
  /**
   * An event field written by name alone (`fields: [status]`) that copies the field being named: a rename keeps the
   * event field's name and writes the field as its value.
   */
  copies?: true;
  /**
   * The value of an event field that copies a field under another name (`{ name: id, value: ident }`): renaming the
   * field to the event field's name writes the event field by name alone again (`id`).
   */
  collapses?: string;
}

/** A name that could mean more than one symbol (two aggregates' guards of the same name, an unchecked receiver). */
export interface AmbiguousSite {
  candidates: SymbolId[];
  path: Path;
  text: string;
  nth: number;
}

export interface SymbolIndex {
  decls: Map<SymbolId, SymbolDecl>;
  sites: SymbolSite[];
  ambiguous: AmbiguousSite[];
}

export interface IdentToken {
  v: string;
  s: number;
  e: number;
  /** Preceded by `.` (a member: `order.is_open`, `Status.open`). */
  member: boolean;
  /** Followed by `(` (a call). */
  call: boolean;
  /** Followed by `=` but not `==`: a field named in `Money(amount=x)` or `with(item, quantity=q)`. */
  assign: boolean;
}

/** The identifiers of a rule, a type or a name, outside string literals. */
export function identTokens(text: string): IdentToken[] {
  const out: IdentToken[] = [];
  let i = 0;
  let prev = "";
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '"' || ch === "'") {
      i++;
      while (i < text.length && text[i] !== ch) i += text[i] === "\\" ? 2 : 1;
      i++;
      prev = ch;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      while (i < text.length && /[0-9A-Za-z_.]/.test(text[i]!)) i++;
      prev = "0";
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const s = i;
      while (i < text.length && /[A-Za-z0-9_]/.test(text[i]!)) i++;
      let j = i;
      while (j < text.length && /\s/.test(text[j]!)) j++;
      out.push({ v: text.slice(s, i), s, e: i, member: prev === ".", call: text[j] === "(", assign: text[j] === "=" && text[j + 1] !== "=" });
      prev = "a";
      continue;
    }
    if (!/\s/.test(ch)) prev = ch;
    i++;
  }
  return out;
}

/** A guard's receiver as it is written (`order`, `order.customer`), when it is a name or a path of fields. */
function receiverText(e: TExpr): string | undefined {
  if (e.t === "local" || e.t === "param") return e.name;
  if (e.t === "item") return "item";
  if (e.t === "field") {
    if (!e.owner) return e.name;
    const owner = receiverText(e.owner);
    return owner === undefined ? undefined : `${owner}.${e.name}`;
  }
  return undefined;
}

/** The aggregate, entity or value object whose fields a value of this type has. */
function ownerType(t: Type): string | undefined {
  const b = nonOptional(t);
  return b.k === "aggregate" || b.k === "entity" || b.k === "vo" ? b.name : undefined;
}

/** The occurrence number of `tokens[i]` among the tokens with the same text. */
const occurrence = (tokens: IdentToken[], i: number) => tokens.slice(0, i).filter((t) => t.v === tokens[i]!.v).length;

/** Kinds that share a context's type namespace (a type, event or error name is unique in its context). */
const TYPE_KINDS = new Set<SymbolKind>(["error", "enum", "valueObject", "aggregate", "entity", "event"]);

type DataAt = (path: Path) => unknown;

function getIn(data: unknown, path: Path): unknown {
  let cur = data;
  for (const p of path) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string | number, unknown>)[p];
  }
  return cur;
}

/**
 * Indexes a model. `data` is the model data the IR was read from (the YAML document, or the data the split files
 * assemble to): a few positions take either a name or a mapping (`emits: [Opened]` or `[{ event: Opened }]`).
 * The IR should come from validation, so that checked expressions resolve guard receivers.
 */
export function indexModel(model: ModelIR, data: unknown): SymbolIndex {
  const at: DataAt = (p) => getIn(data, p);
  const decls = new Map<SymbolId, SymbolDecl>();
  const sites: SymbolSite[] = [];
  const ambiguous: AmbiguousSite[] = [];
  const types = new Map<string, Map<string, SymbolId>>();

  const declare = (ctx: string, kind: SymbolKind, name: string, path: Path, site: Path | undefined, owner?: string): SymbolId => {
    const id = symbolId(ctx, kind, name, owner);
    if (decls.has(id)) {
      // A second declaration of the same name (a duplicate-name error, or an event emitted again): a reference.
      if (site) sites.push({ id, path: site, text: name, nth: 0 });
      return id;
    }
    decls.set(id, { id, kind, name, context: ctx, ...(owner ? { owner } : {}), path });
    if (site) sites.push({ id, path: site, text: name, nth: 0, decl: true });
    if (TYPE_KINDS.has(kind)) {
      const m = types.get(ctx) ?? new Map<string, SymbolId>();
      if (!m.has(name)) m.set(name, id);
      types.set(ctx, m);
    }
    return id;
  };
  const site = (id: SymbolId, path: Path, text: string, nth = 0) => sites.push({ id, path, text, nth });
  /** A scalar that is exactly a name. */
  const named = (id: SymbolId | undefined, path: Path) => {
    const v = at(path);
    if (!id || typeof v !== "string") return;
    const tokens = identTokens(v);
    const i = tokens.findIndex((t) => t.v === decls.get(id)!.name);
    if (i >= 0) site(id, path, v, occurrence(tokens, i));
  };

  // Declarations first: references may come before the declaration in model order.
  for (const c of model.contexts) {
    const ctx = c.name;
    declare(ctx, "context", ctx, c.path, [...c.path, "name"]);
    for (const e of c.errors) {
      declare(ctx, "error", e.name, e.path, [...e.path, "name"]);
      for (const f of e.details) declare(ctx, "field", f.name, f.path, [...f.path, "name"], e.name);
    }
    for (const e of c.enums) {
      declare(ctx, "enum", e.name, e.path, [...e.path, "name"]);
      e.values.forEach((v, i) => declare(ctx, "enumValue", v, [...e.path, "values", i], [...e.path, "values", i], e.name));
    }
    for (const v of c.valueObjects) {
      declare(ctx, "valueObject", v.name, v.path, [...v.path, "name"]);
      for (const f of v.fields) declare(ctx, "field", f.name, f.path, [...f.path, "name"], v.name);
    }
    for (const a of c.aggregates) {
      declare(ctx, "aggregate", a.name, a.path, [...a.path, "name"]);
      for (const f of a.fields) declare(ctx, "field", f.name, f.path, [...f.path, "name"], a.name);
      for (const en of a.entities) {
        declare(ctx, "entity", en.name, en.path, [...en.path, "name"], a.name);
        for (const f of en.fields) declare(ctx, "field", f.name, f.path, [...f.path, "name"], en.name);
      }
      for (const g of a.stateGuards) declare(ctx, "guard", g.name, g.path, [...g.path, "name"], a.name);
      for (const f of a.factories) declare(ctx, "factory", f.name, f.path, [...f.path, "name"], a.name);
      for (const o of a.operations) declare(ctx, "operation", o.name, o.path, [...o.path, "name"], a.name);
    }
    for (const x of c.extensionPoints) declare(ctx, "extension", x.name, x.path, [...x.path, "name"]);
    for (const u of c.useCases) {
      declare(ctx, "useCase", u.name, u.path, [...u.path, "name"]);
      declare(ctx, "command", u.command, u.path, [...u.path, "command"]);
    }
    for (const q of c.queries) declare(ctx, "query", q.name, q.path, [...q.path, "name"]);
    for (const p of c.policies) declare(ctx, "policy", p.name, p.path, [...p.path, "name"]);
  }
  // Events are declared by their first emission; every emission names the event.
  for (const c of model.contexts) {
    for (const a of c.aggregates) for (const m of [...a.factories, ...a.operations]) for (const em of m.emits) declare(c.name, "event", em.name, em.path, [...em.path, "name"]);
  }

  /** Per context, what policy arguments of any context need: event payloads, and the types their paths go through. */
  const scopes = new Map<string, { eventFields: Map<string, Map<string, string>>; fieldPath: (path: Path, from: string, skip?: number) => void; data: (path: Path, type: string | undefined) => void; record: (path: Path, keys: Iterable<string>, aggregate: undefined) => void }>();
  for (const c of model.contexts) {
    const ctx = c.name;
    const typeIds = types.get(ctx) ?? new Map<string, SymbolId>();
    const typeId = (name: string) => typeIds.get(name);
    const typeOf = (kind: SymbolKind) => (name: string) => {
      const id = typeIds.get(name);
      return id && decls.get(id)!.kind === kind ? id : undefined;
    };
    const errorId = typeOf("error");
    const eventId = typeOf("event");
    const aggregateId = typeOf("aggregate");
    const member = (kind: "guard" | "factory" | "operation", aggregate: string | undefined, name: string) => {
      if (!aggregate) return undefined;
      const id = symbolId(ctx, kind, name, aggregate);
      return decls.has(id) ? id : undefined;
    };
    const extensionId = (name: string) => (decls.has(symbolId(ctx, "extension", name)) ? symbolId(ctx, "extension", name) : undefined);
    const typed = new Map([...contextExprs(c)].map(([p, e]) => [formatPath(p), e]));
    const known = (id: SymbolId) => (decls.has(id) ? id : undefined);
    const fieldId = (owner: string, name: string) => known(symbolId(ctx, "field", name, owner));
    const enumValueId = (enumName: string, value: string) => known(symbolId(ctx, "enumValue", value, enumName));
    /** The declared fields of each type that has fields (aggregates, entities, value objects, errors) → field → type text. */
    const fieldTypes = new Map<string, Map<string, string>>();
    for (const o of [...c.errors.map((e) => ({ name: e.name, fields: e.details })), ...c.valueObjects, ...c.aggregates, ...c.aggregates.flatMap((a) => a.entities)]) {
      fieldTypes.set(o.name, new Map(o.fields.map((f) => [f.name, f.type])));
    }
    const enumNames = new Set(c.enums.map((e) => e.name));
    /** Each event's payload field → its type: a value's checked type, else the parameter or field it copies. */
    const eventFields = new Map<string, Map<string, string>>();
    for (const a of c.aggregates) {
      for (const m of [...a.factories, ...a.operations]) {
        for (const em of m.emits) {
          const payload = eventFields.get(em.name) ?? new Map<string, string>();
          for (const f of em.fields) {
            const checked = f.value !== undefined ? typed.get(formatPath([...f.path, "value"]))?.type : undefined;
            const type = checked ? typeToString(checked) : (m.parameters.find((p) => p.name === f.name)?.type ?? fieldTypes.get(a.name)?.get(f.name));
            if (type && !payload.has(f.name)) payload.set(f.name, type);
          }
          eventFields.set(em.name, payload);
        }
      }
    }
    /** What values of a type written as text hold: an enum's values, or a type's fields (`Ref[X]` is an id, neither). */
    const valueKind = (type: string | undefined): { enum: string } | { owner: string } | undefined => {
      const tokens = type === undefined ? [] : identTokens(type);
      if (tokens[0]?.v === "Ref") return undefined;
      for (const t of [...tokens].reverse()) {
        if (enumNames.has(t.v)) return { enum: t.v };
        if (fieldTypes.has(t.v)) return { owner: t.v };
      }
      return undefined;
    };
    /** Literal data (scenario values) of a type: the enum values it names and the field names its maps use as keys. */
    const data = (path: Path, type: string | undefined) => {
      const kind = valueKind(type);
      const v = at(path);
      if (!kind) return;
      if (Array.isArray(v)) return v.forEach((_, i) => data([...path, i], type));
      if ("enum" in kind) return void (typeof v === "string" && named(enumValueId(kind.enum, v), path));
      dataRecord(path, kind.owner);
    };
    /** A map whose keys are fields of `owner` (scenario state, `fields:` of a factory), and the data under them. */
    const dataRecord = (path: Path, owner: string) => {
      const v = at(path);
      if (v === null || typeof v !== "object" || Array.isArray(v)) return;
      for (const k of Object.keys(v)) {
        const id = fieldId(owner, k);
        if (!id) continue;
        sites.push({ id, path: [...path, k], text: k, nth: 0, key: true });
        data([...path, k], fieldTypes.get(owner)!.get(k));
      }
    };
    /** Data keyed by parameter names (`when.args`, `when.input`): only the values name symbols. */
    const dataArgs = (path: Path, list: { name: string; type: string }[]) => {
      const v = at(path);
      if (v === null || typeof v !== "object" || Array.isArray(v)) return;
      for (const k of Object.keys(v)) data([...path, k], list.find((p) => p.name === k)?.type);
    };
    /** A field path of a query (`status`, `email.value`): each segment is a field of the type before it. */
    /** `skip`: leading segments that are not fields of `from` (`event.email` before `.value`). */
    const fieldPath = (path: Path, from: string, skip = 0) => {
      const v = at(path);
      if (typeof v !== "string") return;
      let owner: string | undefined = from;
      identTokens(v).forEach((t, i, all) => {
        if (i < skip) return;
        const id = owner ? fieldId(owner, t.v) : undefined;
        if (id) site(id, path, v, occurrence(all, i));
        const next = valueKind(owner ? fieldTypes.get(owner)?.get(t.v) : undefined);
        owner = next && "owner" in next ? next.owner : undefined;
      });
    };

    /** A type written as text (`List[LineItem]`, `Ref[Order]`, `Money?`). */
    const typeText = (path: Path) => {
      const v = at(path);
      if (typeof v !== "string") return;
      identTokens(v).forEach((t, i, all) => {
        const id = typeId(t.v);
        if (id) site(id, path, v, occurrence(all, i));
      });
    };
    const params = (list: ParameterIR[]) => list.forEach((p) => typeText([...p.path, "type"]));

    /**
     * A rule. `aggregate` is the aggregate whose guards a bare name calls, `self` the type whose fields a bare name
     * reads; `typedPath` is where the checked expression is kept when it differs from where the text is (a single
     * `require: name`).
     */
    const expression = (path: Path, aggregate: AggregateIR | undefined, typedPath: Path = path, self = aggregate?.name) => {
      const v = at(path);
      const src = typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : undefined;
      if (src === undefined) return;
      const t = typed.get(formatPath(typedPath));
      // The guards the checked expression calls, by the receiver as written (`order.is_open`) and by name alone.
      const guards = new Map<string, Set<string>>();
      const extensions = new Set<string>();
      // The fields it reads, by the path as written (`staff.id`, or `status` of the element itself) → owning type.
      const fields = new Map<string, string>();
      const walk = (e: TExpr) => {
        if (e.t === "field") {
          const owner = e.owner ? ownerType(e.owner.type) : self;
          const key = e.owner ? receiverText(e.owner) : "";
          if (owner && key !== undefined) fields.set(key ? `${key}.${e.name}` : e.name, owner);
        }
        if (e.t === "guard") {
          const receiver = e.receiver ? receiverText(e.receiver) : "";
          for (const k of [e.guard, ...(receiver !== undefined ? [`${receiver}.${e.guard}`] : [])]) guards.set(k, (guards.get(k) ?? new Set()).add(e.aggregate));
        }
        if (e.t === "extension") extensions.add(e.name);
        // `Money(amount=x)`, `with(item, quantity=q)`: the fields of the type built or copied.
        const built = e.t === "construct" ? e.name : e.t === "with" ? ownerType(e.target.type) : undefined;
        if (built && (e.t === "construct" || e.t === "with")) for (const f of e.fields) assigned.set(f.name, (assigned.get(f.name) ?? new Set()).add(built));
        // A value written without its enum (`status == open`).
        if (e.t === "enumValue") enumValues.set(e.value, (enumValues.get(e.value) ?? new Set()).add(e.enumName));
        exprChildren(e).forEach(walk);
      };
      const assigned = new Map<string, Set<string>>();
      const enumValues = new Map<string, Set<string>>();
      if (t) walk(t);
      const tokens = identTokens(src);
      tokens.forEach((tok, i) => {
        const nth = occurrence(tokens, i);
        const prev = tokens[i - 1];
        if (tok.assign && !tok.member) {
          const owners = assigned.get(tok.v);
          const id = owners?.size === 1 ? fieldId([...owners][0]!, tok.v) : undefined;
          if (id) site(id, path, src, nth);
          return;
        }
        if (tok.member) {
          // `Status.open`: a value of an enum of this context.
          const en = prev && !prev.member ? typeOf("enum")(prev.v) : undefined;
          if (en) {
            const id = symbolId(ctx, "enumValue", tok.v, prev!.v);
            if (decls.has(id)) site(id, path, src, nth);
            return;
          }
          let start = i - 1;
          while (start > 0 && tokens[start]!.member) start--;
          const receiver = tokens.slice(start, i).map((x) => x.v).join(".");
          // `staff.id`: a field of the receiver's type.
          const fieldOwner = fields.get(`${receiver}.${tok.v}`);
          if (fieldOwner) {
            const id = symbolId(ctx, "field", tok.v, fieldOwner);
            if (decls.has(id)) site(id, path, src, nth);
            return;
          }
          // `order.is_open`: a guard of the receiver's aggregate.
          const owners = c.aggregates.filter((a) => a.stateGuards.some((g) => g.name === tok.v)).map((a) => a.name);
          if (!owners.length) return;
          const used = guards.get(`${receiver}.${tok.v}`) ?? guards.get(tok.v);
          const candidates = t ? [...(used ?? [])] : owners;
          if (candidates.length === 1) site(symbolId(ctx, "guard", tok.v, candidates[0]!), path, src, nth);
          else if (candidates.length > 1) ambiguous.push({ candidates: candidates.map((a) => symbolId(ctx, "guard", tok.v, a)), path, text: src, nth });
          return;
        }
        const type = typeId(tok.v);
        if (type) return void site(type, path, src, nth);
        const guard = member("guard", aggregate?.name, tok.v);
        if (guard && (t ? guards.get(tok.v)?.has(aggregate!.name) : true)) return void site(guard, path, src, nth);
        const ext = extensionId(tok.v);
        if (ext && (t ? extensions.has(tok.v) : tok.call)) return void site(ext, path, src, nth);
        const fieldOwner = fields.get(tok.v);
        const field = fieldOwner && fieldId(fieldOwner, tok.v);
        if (field) return void site(field, path, src, nth);
        const enums = enumValues.get(tok.v);
        const value = enums?.size === 1 ? enumValueId([...enums][0]!, tok.v) : undefined;
        if (value) site(value, path, src, nth);
      });
    };
    const invariants = (list: InvariantIR[], aggregate: AggregateIR | undefined, self: string | undefined) => {
      for (const inv of list) {
        expression([...inv.path, "expression"], aggregate, [...inv.path, "expression"], self);
        named(errorId(inv.error), [...inv.path, "error"]);
      }
    };
    const record = (path: Path, keys: Iterable<string>, aggregate: AggregateIR | undefined) => {
      for (const k of keys) expression([...path, k], aggregate);
    };
    const authorize = (a: AuthorizeIR | undefined, aggregate: AggregateIR | undefined) => {
      const p = principalAuthorize(a);
      if (p?.allowIf !== undefined) expression([...p.path, "allow_if"], aggregate);
    };
    const requires = (path: Path, list: string[], aggregate: AggregateIR) => {
      // `require: is_open` (one name) or a list of guard calls.
      if (typeof at([...path, "require"]) === "string") expression([...path, "require"], aggregate, [...path, "require", 0]);
      else list.forEach((_, i) => expression([...path, "require", i], aggregate));
    };
    const emissions = (list: EventEmissionIR[], aggregate: AggregateIR) => {
      for (const em of list) {
        for (const f of em.fields) if (f.value !== undefined) expression([...f.path, "value"], aggregate);
        if (em.when !== undefined) expression([...em.path, "when"], aggregate);
      }
    };
    const fields = (list: { path: Path }[]) => list.forEach((f) => typeText([...f.path, "type"]));
    /** Mapping keys that name fields of `owner` (`fields:` of a factory, `changes:` of an operation). */
    const fieldKeys = (path: Path, keys: Iterable<string>, owner: string) => {
      for (const k of keys) {
        const id = fieldId(owner, k);
        if (id) sites.push({ id, path: [...path, k], text: k, nth: 0, key: true });
      }
    };
    /** Event fields written by name alone copy a parameter or, when no parameter has the name, a field. */
    const copies = (list: EventEmissionIR[], a: AggregateIR, parameters: ParameterIR[]) => {
      for (const em of list) {
        for (const f of em.fields) {
          const id = f.value === undefined && !parameters.some((p) => p.name === f.name) ? fieldId(a.name, f.name) : undefined;
          if (id) sites.push({ id, path: f.path, text: f.name, nth: 0, copies: true });
          const value = f.value?.trim();
          if (value && /^[a-z_][a-z0-9_]*$/.test(value) && value !== f.name && !parameters.some((p) => p.name === value)) {
            const valuePath = formatPath([...f.path, "value"]);
            const site = sites.find((s) => s.id === fieldId(a.name, value) && formatPath(s.path) === valuePath);
            if (site) site.collapses = f.name;
          }
        }
      }
    };

    for (const e of c.errors) fields(e.details);
    for (const v of c.valueObjects) {
      fields(v.fields);
      invariants(v.invariants, undefined, v.name);
      fieldKeys([...v.path, "normalize"], Object.keys(v.normalize), v.name);
    }
    for (const a of c.aggregates) {
      fields(a.fields);
      invariants(a.invariants, a, a.name);
      named(fieldId(a.name, a.identity), [...a.path, "identity"]);
      for (const en of a.entities) {
        fields(en.fields);
        invariants(en.invariants, a, en.name);
        named(fieldId(en.name, en.identity), [...en.path, "identity"]);
      }
      for (const g of a.stateGuards) {
        params(g.parameters);
        expression([...g.path, "expression"], a);
        named(errorId(g.error), [...g.path, "error"]);
      }
      for (const f of a.factories) {
        params(f.parameters);
        requires(f.path, f.require, a);
        record([...f.path, "fields"], Object.keys(f.fields), a);
        fieldKeys([...f.path, "fields"], Object.keys(f.fields), a.name);
        emissions(f.emits, a);
        copies(f.emits, a, f.parameters);
      }
      for (const o of a.operations) {
        params(o.parameters);
        requires(o.path, o.require, a);
        record([...o.path, "changes"], Object.keys(o.changes), a);
        fieldKeys([...o.path, "changes"], Object.keys(o.changes), a.name);
        emissions(o.emits, a);
        copies(o.emits, a, o.parameters);
      }
      authorize(a.authorize, a);
      for (const s of a.scenarios) {
        if (s.given) dataRecord(s.given.path, a.name);
        if (s.when.kind === "operation") named(member("operation", a.name, s.when.operation), [...s.when.path, "operation"]);
        if (s.when.kind === "factory") named(member("factory", a.name, s.when.factory), [...s.when.path, "factory"]);
        const when = s.when;
        if (when.kind === "construct") dataRecord(when.path, a.name);
        else {
          const m = when.kind === "operation" ? a.operations.find((o) => o.name === when.operation) : a.factories.find((f) => f.name === when.factory);
          dataArgs([...when.path, "args"], m?.parameters ?? []);
        }
        scenarioThen(s.then);
        if (s.then.state) dataRecord([...s.then.path, "state"], a.name);
      }
    }
    for (const x of c.extensionPoints) {
      params(x.parameters);
      typeText([...x.path, "returns"]);
    }

    function scenarioThen(then: { path: Path; raises?: string; emits?: { event: string; path: Path }[]; state?: unknown }) {
      if (then.raises) named(errorId(then.raises), [...then.path, "raises"]);
      for (const e of then.emits ?? []) {
        named(eventId(e.event), typeof at(e.path) === "string" ? e.path : [...e.path, "event"]);
        const payload = eventFields.get(e.event);
        if (payload) dataArgs([...e.path, "fields"], [...payload].map(([name, type]) => ({ name, type })));
      }
      if (Array.isArray(then.state)) for (const st of then.state as { aggregate: string; path: Path }[]) named(aggregateId(st.aggregate), [...st.path, "aggregate"]);
    }

    for (const u of c.useCases) {
      fields(u.input);
      authorize(u.authorize, undefined);
      const bound = new Map<string, string>();
      const steps = (list: StepIR[], scope: Map<string, string>) => {
        const vars = new Map(scope);
        for (const s of list) {
          switch (s.kind) {
            case "load":
              named(aggregateId(s.aggregate), [...s.path, "aggregate"]);
              expression([...s.path, "by"], undefined);
              if (s.notFound) named(errorId(s.notFound), [...s.path, "not_found"]);
              vars.set(s.as, s.aggregate);
              break;
            case "create":
              named(aggregateId(s.aggregate), [...s.path, "aggregate"]);
              named(member("factory", s.aggregate, s.factory), [...s.path, "factory"]);
              record([...s.path, "args"], Object.keys(s.args), undefined);
              vars.set(s.as, s.aggregate);
              break;
            case "invoke":
              named(member("operation", vars.get(s.target), s.operation), [...s.path, "operation"]);
              record([...s.path, "args"], Object.keys(s.args), undefined);
              break;
            case "publish":
              named(eventId(s.event), s.path);
              break;
            case "fail":
              named(errorId(s.error), s.path);
              break;
            case "if":
              expression([...s.path, "condition"], undefined);
              steps(s.then, vars);
              steps(s.else, vars);
              break;
            case "let":
              expression([...s.path, "value"], undefined);
              break;
            case "return":
              expression(s.path, undefined);
              break;
            case "save":
              break;
          }
        }
      };
      steps(u.steps, bound);
      // The type of what the use case returns (`then.returns` of its scenarios is a value of it).
      const flat = (list: StepIR[]): StepIR[] => list.flatMap((s) => (s.kind === "if" ? [s, ...flat(s.then), ...flat(s.else)] : [s]));
      const returned = flat(u.steps).flatMap((s) => (s.kind === "return" ? [typed.get(formatPath(s.path))?.type] : [])).find((t) => t !== undefined);
      for (const s of u.scenarios) {
        for (const g of s.given.aggregates) {
          named(aggregateId(g.type), [...g.path.slice(0, -1), "type"]);
          dataRecord(g.path, g.type);
        }
        for (const name of Object.keys(s.given.extensions)) {
          const id = extensionId(name);
          if (id) sites.push({ id, path: [...s.given.path, "extensions", name], text: name, nth: 0, key: true });
          data([...s.given.path, "extensions", name], c.extensionPoints.find((x) => x.name === name)?.returns);
        }
        dataArgs(s.when.path, u.input);
        scenarioThen(s.then);
        for (const st of s.then.state ?? []) dataRecord([...st.path, "fields"], st.aggregate);
        if (s.then.returns && returned) data([...s.then.path, "returns"], typeToString(returned));
      }
    }
    for (const q of c.queries) {
      named(aggregateId(q.from), [...q.path, "from"]);
      fields(q.params);
      authorize(q.authorize, undefined);
      q.where.forEach((w, i) => {
        fieldPath([...q.path, "where", i, "field"], q.from);
        // A literal compared with the field (`value: left`) is data of the field's type.
        let type: string | undefined = q.from;
        for (const seg of w.field.split(".")) {
          const k: ReturnType<typeof valueKind> = valueKind(type);
          type = k && "owner" in k ? fieldTypes.get(k.owner)?.get(seg.trim()) : undefined;
        }
        if (w.value !== undefined) data([...q.path, "where", i, "value"], type);
      });
      q.search?.fields.forEach((_, i) => fieldPath([...q.path, "search", "fields", i], q.from));
      q.orderBy.forEach((_, i) => fieldPath(typeof at([...q.path, "order_by", i]) === "string" ? [...q.path, "order_by", i] : [...q.path, "order_by", i, "field"], q.from));
      q.returns?.forEach((_, i) => fieldPath([...q.path, "returns", i], q.from));
      for (const s of q.scenarios) {
        for (const g of s.given.aggregates) {
          if (g.type) named(aggregateId(g.type), [...g.path.slice(0, -1), "type"]);
          dataRecord(g.path, g.type ?? q.from);
        }
        dataArgs([...s.when.path, "params"], q.params);
        s.then.items?.forEach((_, i) => dataRecord([...s.then.path, "items", i], q.from));
      }
    }
    scopes.set(ctx, { eventFields, fieldPath, data, record });
  }
  for (const c of model.contexts) {
    const ctx = c.name;
    const own = scopes.get(ctx)!;
    for (const p of c.policies) {
      const run = symbolId(ctx, "useCase", p.run);
      if (decls.has(run)) named(run, [...p.path, "run"]);
      own.record([...p.path, "args"], Object.keys(p.args), undefined);
      eventRef([...p.path, "when"], ctx);
      // `event.email.value`: a payload field of the event, then fields of the event's context; a bare name is a value of the input's enum.
      const when = p.when.split(".");
      const evCtx = when.length === 2 ? when[0]! : ctx;
      const payload = scopes.get(evCtx)?.eventFields.get(when[when.length - 1]!);
      const input = c.useCases.find((u) => u.name === p.run)?.input ?? [];
      for (const [k, src] of Object.entries(p.args)) {
        const path = [...p.path, "args", k];
        const segs = /^\s*event\s*\./.test(src) ? identTokens(src) : [];
        const first = segs[1] && payload?.get(segs[1].v);
        if (first) {
          const owner = identTokens(first).pop()?.v;
          if (owner) scopes.get(evCtx)!.fieldPath(path, owner, 2);
        } else if (/^[a-z_][a-z0-9_]*$/.test(src.trim())) own.data(path, input.find((f) => f.name === k)?.type);
      }
    }
  }

  /** `Event` or `Context.Event` (a policy's trigger). */
  function eventRef(path: Path, ownContext: string) {
    const v = at(path);
    if (typeof v !== "string") return;
    const tokens = identTokens(v);
    const last = tokens[tokens.length - 1];
    if (!last || tokens.length > 2) return;
    const ctx = tokens.length === 2 ? tokens[0]!.v : ownContext;
    const id = symbolId(ctx, "event", last.v);
    if (decls.has(id)) site(id, path, v, occurrence(tokens, tokens.length - 1));
  }
  model.relationships.forEach((r, i) => {
    r.events.forEach((e, j) => {
      const id = symbolId(r.upstream, "event", e);
      const path = ["relationships", i, "events", j];
      if (decls.has(id) && at(path) === e) site(id, path, e);
    });
  });

  return { decls, sites, ambiguous };
}
