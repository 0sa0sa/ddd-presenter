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
import { nonOptional, type Type } from "./types.ts";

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
      out.push({ v: text.slice(s, i), s, e: i, member: prev === ".", call: text[j] === "(" });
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
    for (const u of c.useCases) declare(ctx, "useCase", u.name, u.path, [...u.path, "name"]);
    for (const q of c.queries) declare(ctx, "query", q.name, q.path, [...q.path, "name"]);
    for (const p of c.policies) declare(ctx, "policy", p.name, p.path, [...p.path, "name"]);
  }
  // Events are declared by their first emission; every emission names the event.
  for (const c of model.contexts) {
    for (const a of c.aggregates) for (const m of [...a.factories, ...a.operations]) for (const em of m.emits) declare(c.name, "event", em.name, em.path, [...em.path, "name"]);
  }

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
        exprChildren(e).forEach(walk);
      };
      if (t) walk(t);
      const tokens = identTokens(src);
      tokens.forEach((tok, i) => {
        const nth = occurrence(tokens, i);
        const prev = tokens[i - 1];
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
        const field = fieldOwner && symbolId(ctx, "field", tok.v, fieldOwner);
        if (field && decls.has(field)) site(field, path, src, nth);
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

    for (const e of c.errors) fields(e.details);
    for (const v of c.valueObjects) {
      fields(v.fields);
      invariants(v.invariants, undefined, v.name);
    }
    for (const a of c.aggregates) {
      fields(a.fields);
      invariants(a.invariants, a, a.name);
      for (const en of a.entities) {
        fields(en.fields);
        invariants(en.invariants, a, en.name);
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
        emissions(f.emits, a);
      }
      for (const o of a.operations) {
        params(o.parameters);
        requires(o.path, o.require, a);
        record([...o.path, "changes"], Object.keys(o.changes), a);
        emissions(o.emits, a);
      }
      authorize(a.authorize, a);
      for (const s of a.scenarios) {
        if (s.when.kind === "operation") named(member("operation", a.name, s.when.operation), [...s.when.path, "operation"]);
        if (s.when.kind === "factory") named(member("factory", a.name, s.when.factory), [...s.when.path, "factory"]);
        scenarioThen(s.then);
      }
    }
    for (const x of c.extensionPoints) {
      params(x.parameters);
      typeText([...x.path, "returns"]);
    }

    function scenarioThen(then: { path: Path; raises?: string; emits?: { event: string; path: Path }[]; state?: unknown }) {
      if (then.raises) named(errorId(then.raises), [...then.path, "raises"]);
      for (const e of then.emits ?? []) named(eventId(e.event), typeof at(e.path) === "string" ? e.path : [...e.path, "event"]);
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
      for (const s of u.scenarios) {
        for (const g of s.given.aggregates) named(aggregateId(g.type), [...g.path.slice(0, -1), "type"]);
        for (const name of Object.keys(s.given.extensions)) {
          const id = extensionId(name);
          if (id) sites.push({ id, path: [...s.given.path, "extensions", name], text: name, nth: 0, key: true });
        }
        scenarioThen(s.then);
      }
    }
    for (const q of c.queries) {
      named(aggregateId(q.from), [...q.path, "from"]);
      fields(q.params);
      authorize(q.authorize, undefined);
      for (const s of q.scenarios) for (const g of s.given.aggregates) if (g.type) named(aggregateId(g.type), [...g.path.slice(0, -1), "type"]);
    }
    for (const p of c.policies) {
      record([...p.path, "args"], Object.keys(p.args), undefined);
      eventRef([...p.path, "when"], ctx);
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
