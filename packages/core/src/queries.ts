/**
 * Validation of the read side of a bounded context (`queries:`): list / search / paging over one aggregate.
 * The IR is in ir.ts, the reader in parse.ts and the relational mapping in sql.ts.
 *
 * Design and sources: docs/09 §19; DSL: docs/10 §10; contract: docs/05 §9.
 */
import type { DiagnosticBag, Path } from "./diagnostics.ts";
import {
  MAX_PAGE_SIZE_LIMIT,
  PG_TRGM_DEFAULT_THRESHOLD,
  RELEVANCE,
  RESERVED_QUERY_PARAMS,
  TENANT_FIELD,
  type AggregateIR,
  type ContextIR,
  type FieldIR,
  type QueryFilterIR,
  type QueryIR,
  type QueryScenarioIR,
  type ScenarioPrincipalIR,
  type SecurityIR,
} from "./ir.ts";
import { toSnake } from "./names.ts";
import { columnAt, MAX_IDENTIFIER_LENGTH, tableOf, VERSION_COLUMN, type ColumnIR } from "./sql.ts";
import { assignable, closest, nonOptional, resolveType, sameType, T, typeToString, type Type } from "./types.ts";
import { aggregateScope, checkRateLimitUse, checkRoles, checkTenantRateLimit, isTenantScoped, principalMembers, satisfies, scenarioPrincipal } from "./security.ts";


// ---------------------------------------------------------------------------
// Validation (called from the context validator)
// ---------------------------------------------------------------------------

/** What the query checks need from the context validator (structurally satisfied by it). */
export interface QueryValidationHost {
  readonly bag: DiagnosticBag;
  readonly ctx: ContextIR;
  readonly fieldTypes: Map<string, Map<string, Type>>;
  readonly typeNames: Map<string, { kind: string; path: Path }>;
  el(...parts: (string | undefined)[]): string;
  checkSnake(name: string, what: string, path: Path, element?: string): void;
  checkValue(value: unknown, t: Type, path: Path, el: string, aggregate?: string): void;
  checkRecord(rec: Record<string, unknown>, fields: Map<string, Type>, path: Path, el: string, owner: string, complete: boolean): void;
  checkFields(ownerName: string, fields: FieldIR[], opts: { aggregate?: string; element: string; firstNumber?: number }): Map<string, Type>;
  /** `security` of the model (undefined when not declared). */
  readonly security?: SecurityIR;
  /** Checks a scenario's `given.principal` (declared roles, id and claim types). */
  checkGivenPrincipal(p: ScenarioPrincipalIR, el: string): void;
}

/** Names of the generated classes / types of a query (`SearchInvitations` + suffix). */
export function queryClassNames(name: string): string[] {
  const base = name
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join("");
  return ["Query", "Reader", "Item", "Input", "Page", "Params", "ItemSchema", "InputSchema", "ItemJson", "PageJson"].map((s) => base + s);
}

/** Owner key of a query's parameters in the field type table. */
export function queryParamsOwner(name: string): string {
  return `query:${name}`;
}

/** Test / module names the generators already use per context; a query cannot be named like them. */
const RESERVED_QUERY_NAMES = new Set(["policies", "invariants", "api", "persistence", "queries", "testing", "rows", "postgres"]);

const ORDERABLE_FOR_RANGE = new Set(["String", "Integer", "Decimal", "DateTime", "Date"]);

export function checkQueries(h: QueryValidationHost): void {
  const ctx = h.ctx;
  const queries = ctx.queries ?? [];
  if (!queries.length) return;
  const seen = new Set<string>();
  const taken = new Map<string, string>([
    ...ctx.useCases.map((u) => [u.name, `use case ${u.name}`] as [string, string]),
    ...ctx.aggregates.map((a) => [toSnake(a.name), `aggregate ${a.name}`] as [string, string]),
  ]);
  for (const q of queries) {
    const el = h.el(`query ${q.name}`);
    h.checkSnake(q.name, "Query name", [...q.path, "name"], el);
    if (seen.has(q.name)) h.bag.error("duplicate-name", `Duplicate query "${q.name}"`, [...q.path, "name"], { element: el });
    seen.add(q.name);
    const clash = taken.get(q.name);
    if (clash) {
      h.bag.error("duplicate-name", `Query "${q.name}" has the same name as ${clash} (their generated tests would share a file)`, [...q.path, "name"], { element: el, hint: "Rename the query, e.g. search_" + q.name });
    }
    const readPolicy = h.security ? ctx.aggregates.find((a) => `read_${toSnake(a.name)}` === q.name) : undefined;
    if (readPolicy) {
      h.bag.error("duplicate-name", `Query "${q.name}" has the name of the rate limit of reading ${readPolicy.name} by identity (they would share a bucket)`, [...q.path, "name"], { element: el, hint: "Rename the query, e.g. list_" + toSnake(readPolicy.name) });
    }
    if (RESERVED_QUERY_NAMES.has(q.name)) {
      h.bag.error("reserved-name", `"${q.name}" is used by generated modules of the context`, [...q.path, "name"], { element: el, hint: "Rename the query" });
    }
    for (const cls of queryClassNames(q.name)) {
      const prev = h.typeNames.get(cls);
      if (prev) h.bag.error("duplicate-name", `The generated ${cls} clashes with the ${prev.kind} ${cls}`, [...q.path, "name"], { element: el, hint: "Rename the query or the type" });
    }
    checkQuery(h, q, el);
  }
  // Every aggregate of a context with queries gets a table: its columns must not clash.
  for (const ag of ctx.aggregates) checkTable(h, ag);
}

function checkTable(h: QueryValidationHost, ag: AggregateIR): void {
  const table = tableOf(h.ctx, h.fieldTypes, ag, h.security);
  const el = h.el(ag.name);
  const byName = new Map<string, string>();
  for (const c of table.columns) {
    const field = c.path.join(".");
    const prev = byName.get(c.name);
    if (prev) {
      h.bag.error("column-clash", `Fields ${prev} and ${field} of ${ag.name} both map to the column "${c.name}"`, ag.path, { element: el, hint: "Rename one of the fields (value object fields are flattened as <field>_<subfield>)" });
    }
    byName.set(c.name, field);
    if (c.name === VERSION_COLUMN) {
      h.bag.error("reserved-name", `Field ${field} of ${ag.name} maps to the column "version", which holds the optimistic-locking version`, ag.path, { element: el, hint: "Rename the field, e.g. revision" });
    }
    if (table.tenant && c.name === table.tenant.name) {
      h.bag.error("reserved-name", `Field ${field} of ${ag.name} maps to the column "${c.name}", which holds the tenant`, ag.path, { element: el, hint: "Rename the field" });
    }
    if (c.name.length > MAX_IDENTIFIER_LENGTH) {
      h.bag.error("invalid-name", `Column "${c.name}" of ${ag.name} is longer than PostgreSQL's ${MAX_IDENTIFIER_LENGTH}-byte identifier limit`, ag.path, { element: el, hint: "Use shorter field names" });
    }
  }
}

function checkQuery(h: QueryValidationHost, q: QueryIR, el: string): void {
  const ctx = h.ctx;
  const ag = ctx.aggregates.find((a) => a.name === q.from);
  if (q.description !== undefined && !q.description.trim()) h.bag.warning("empty-description", "description is empty", [...q.path, "description"], { element: el });
  // Parameters.
  const params = h.checkFields(queryParamsOwner(q.name), q.params, { element: el });
  for (const p of q.params) {
    if (p.number !== undefined) h.bag.error("invalid-key", `A query parameter has no field number: the request numbers its fields in declaration order`, [...p.path, "number"], { element: el });
  }
  for (const p of q.params) {
    const t = params.get(p.name);
    if (!t) continue;
    const b = nonOptional(t);
    if (!(b.k === "primitive" || b.k === "enum" || b.k === "ref")) {
      h.bag.error("invalid-type", `Query parameter "${p.name}" must be a primitive, an enum or a Ref, got ${typeToString(b)}`, [...p.path, "type"], { element: el, hint: "Filter on a value object's field path instead (e.g. field: email.value with a String parameter)" });
    }
    if ((RESERVED_QUERY_PARAMS as readonly string[]).includes(p.name)) {
      h.bag.error("reserved-name", `"${p.name}" is reserved for paging (the HTTP API reads ?cursor= and ?limit=)`, [...p.path, "name"], { element: el, hint: "Rename the parameter" });
    }
    if (q.search && p.name === q.search.param) {
      h.bag.error("duplicate-name", `Parameter "${p.name}" is also the search parameter`, [...p.path, "name"], { element: el, hint: "The search parameter is declared by search.param; remove it from params" });
    }
  }
  if (!ag) {
    const s = closest(q.from, ctx.aggregates.map((a) => a.name));
    h.bag.error("unknown-aggregate", `Unknown aggregate "${q.from}"`, [...q.path, "from"], { element: el, hint: s ? `Did you mean "${s}"?` : `Aggregates of ${ctx.name}: ${ctx.aggregates.map((a) => a.name).join(", ") || "none"}` });
    return;
  }
  const table = tableOf(ctx, h.fieldTypes, ag);
  const aggFields = h.fieldTypes.get(ag.name) ?? new Map<string, Type>();

  /** Resolves a field path for a purpose; reports and returns undefined when it cannot be used. */
  const resolvePath = (field: string, path: Path, purpose: "filter" | "search" | "order"): { column: ColumnIR; type: Type } | undefined => {
    const segs = field.split(".");
    let fields = aggFields;
    let owner = ag.name;
    let t: Type | undefined;
    for (const [i, seg] of segs.entries()) {
      t = fields.get(seg);
      if (!t) {
        const s = closest(seg, [...fields.keys()]);
        h.bag.error("unknown-field", `${owner} has no field "${seg}"`, path, { element: el, hint: s ? `Did you mean "${segs.slice(0, i).concat(s).join(".")}"?` : undefined });
        return undefined;
      }
      if (i < segs.length - 1) {
        const b = nonOptional(t);
        if (b.k !== "vo") {
          h.bag.error("invalid-reference", `"${segs.slice(0, i + 1).join(".")}" is ${typeToString(t)}, which has no fields to select`, path, { element: el });
          return undefined;
        }
        fields = h.fieldTypes.get(b.name) ?? new Map();
        owner = b.name;
      }
    }
    const at = columnAt(table, segs);
    const leaf = nonOptional(t!);
    if (!("column" in at) && leaf.k === "vo" && at.error === "none") {
      const first = [...(h.fieldTypes.get(leaf.name)?.keys() ?? ["value"])][0];
      h.bag.error("invalid-type", `"${field}" is the value object ${leaf.name}; select one of its fields`, path, { element: el, hint: `e.g. ${field}.${first}` });
      return undefined;
    }
    if (!("column" in at)) {
      h.bag.error("unqueryable-field", `"${field}" is stored as JSON (jsonb) and cannot be used in ${purpose === "order" ? "order_by" : purpose === "search" ? "search" : "where"}`, path, {
        element: el,
        hint: "Only scalar fields and fields of required value objects get their own column (an optional value object, a list or an entity is one jsonb column)",
      });
      return undefined;
    }
    return { column: at.column, type: t! };
  };

  // Authorization (docs/09 §21): who may run it, before the filters that scope rows to the caller.
  const members = checkQueryAccess(h, q, el);

  // Filters.
  q.where.forEach((f) => {
    const r = resolvePath(f.field, [...f.path, "field"], "filter");
    const sources = [f.param, f.value, f.principal].filter((x) => x !== undefined).length;
    if (sources === 0) {
      h.bag.error("missing-key", 'A filter needs "param" (compare with a parameter), "value" (compare with a literal) or "principal" (compare with the caller)', f.path, { element: el });
    }
    if (sources > 1) {
      h.bag.error("invalid-shape", 'A filter has one of "param", "value" or "principal", not several', [...f.path, f.principal !== undefined ? "principal" : "value"], { element: el });
    }
    if (!r) return;
    const ft = nonOptional(r.type);
    const rangeOk = ft.k === "primitive" && ORDERABLE_FOR_RANGE.has(ft.name);
    if (f.op !== "eq" && f.op !== "ne" && !rangeOk) {
      h.bag.error("invalid-operator", `"${f.op}" needs an ordered field (String, Integer, Decimal, DateTime, Date), but ${f.field} is ${typeToString(ft)}`, [...f.path, "op"], { element: el, hint: "Use eq or ne" });
    }
    if (f.param !== undefined) {
      const pt = params.get(f.param);
      if (!pt) {
        const s = closest(f.param, [...params.keys()]);
        h.bag.error("unknown-parameter", `Unknown parameter "${f.param}"`, [...f.path, "param"], { element: el, hint: s ? `Did you mean "${s}"?` : `Declare it in params: - { name: ${f.param}, type: ${typeToString(ft)} }` });
      } else if (!assignable(nonOptional(pt), ft) && !sameType(nonOptional(pt), ft)) {
        h.bag.error("type-mismatch", `Parameter ${f.param} is ${typeToString(nonOptional(pt))}, but ${f.field} is ${typeToString(ft)}`, [...f.path, "param"], { element: el });
      }
    } else if (f.value !== undefined) {
      h.checkValue(f.value, ft, [...f.path, "value"], el);
    } else if (f.principal !== undefined && members) {
      checkPrincipalFilter(h, f, ft, members, el);
    }
  });
  // Unused parameters are almost always a mistake (the query ignores them).
  for (const p of q.params) {
    if (!q.where.some((f) => f.param === p.name)) {
      h.bag.warning("unused-parameter", `Parameter "${p.name}" is not used by any filter`, [...p.path, "name"], { element: el, hint: `Add a filter: - { field: <field>, op: eq, param: ${p.name} }` });
    }
  }

  // Search.
  const s = q.search;
  if (s) {
    h.checkSnake(s.param, "Search parameter", [...s.path, "param"], el);
    if ((RESERVED_QUERY_PARAMS as readonly string[]).includes(s.param)) {
      h.bag.error("reserved-name", `"${s.param}" is reserved for paging`, [...s.path, "param"], { element: el, hint: "Use q" });
    }
    if (!s.fields.length) h.bag.error("missing-key", "search.fields must list at least one String field", s.path, { element: el, hint: "e.g. fields: [email.value]" });
    const fseen = new Set<string>();
    s.fields.forEach((f, i) => {
      const p = [...s.path, "fields", i];
      if (fseen.has(f)) h.bag.error("duplicate-name", `Field ${f} is listed twice`, p, { element: el });
      fseen.add(f);
      const r = resolvePath(f, p, "search");
      if (!r) return;
      const ft = nonOptional(r.type);
      if (!(ft.k === "primitive" && ft.name === "String")) {
        h.bag.error("invalid-type", `Searched fields must be String (or a String field of a value object), but ${f} is ${typeToString(ft)}`, p, { element: el, hint: ft.k === "vo" ? `Search one of its fields, e.g. ${f}.${[...(h.fieldTypes.get(ft.name)?.keys() ?? ["value"])][0]}` : "Filter it with where instead" });
      }
    });
    if (s.mode === "trigram") {
      if (!(s.minSimilarity > 0 && s.minSimilarity <= 1)) {
        h.bag.error("invalid-value", `min_similarity must be greater than 0 and at most 1, got ${s.minSimilarity}`, [...s.path, "min_similarity"], { element: el, hint: "pg_trgm's default threshold is 0.3" });
      } else if (s.minSimilarity < PG_TRGM_DEFAULT_THRESHOLD) {
        h.bag.warning("trigram-threshold-below-default", `min_similarity ${s.minSimilarity} is below pg_trgm's default similarity_threshold (${PG_TRGM_DEFAULT_THRESHOLD}): the generated SQL cannot use the trigram index (% operator) and filters every row with similarity()`, [...s.path, "min_similarity"], {
          element: el,
          hint: "Use 0.3 or more, or accept a sequential scan (fine for small tables)",
        });
      }
    }
  }

  // Order.
  const oseen = new Set<string>();
  q.orderBy.forEach((o, i) => {
    const p = [...o.path];
    if (oseen.has(o.field)) h.bag.error("duplicate-name", `order_by lists ${o.field} twice`, p, { element: el });
    oseen.add(o.field);
    if (o.field === RELEVANCE) {
      if (!s) h.bag.error("invalid-order", "relevance needs a search (it orders by the search score)", p, { element: el, hint: "Add search: { param: q, fields: [...] } or order by a field" });
      else if (s.mode !== "trigram") h.bag.error("invalid-order", `relevance needs mode: trigram (mode ${s.mode} has no score)`, p, { element: el });
      if (o.direction !== "desc") h.bag.error("invalid-order", "relevance is ordered highest first (desc)", p, { element: el, hint: "Remove direction, or write direction: desc" });
      return;
    }
    const r = resolvePath(o.field, p, "order");
    if (!r) return;
    if (r.column.nullable) {
      h.bag.error("invalid-order", `${o.field} is optional; order_by needs required fields (NULLs have no place in a keyset)`, p, { element: el, hint: "Order by a required field (the identity is appended automatically as the tie-breaker)" });
    }
    const ft = nonOptional(r.type);
    if (!(ft.k === "primitive" || ft.k === "enum" || ft.k === "ref")) {
      h.bag.error("invalid-order", `${o.field} (${typeToString(ft)}) cannot be ordered`, p, { element: el });
    }
    if (r.column.name === table.identity.name && i < q.orderBy.length - 1) {
      h.bag.warning("redundant-order", `The identity ${o.field} is unique: the keys after it never decide the order`, p, { element: el, hint: "Move it last or remove the keys after it" });
    }
  });

  // Page.
  const pg = q.page;
  if (pg.size < 1) h.bag.error("invalid-value", `page.size must be at least 1, got ${pg.size}`, [...pg.path, "size"], { element: el });
  if (pg.maxSize < pg.size) h.bag.error("invalid-value", `page.max_size (${pg.maxSize}) is smaller than page.size (${pg.size})`, [...pg.path, "max_size"], { element: el });
  if (pg.maxSize > MAX_PAGE_SIZE_LIMIT) h.bag.error("invalid-value", `page.max_size must be at most ${MAX_PAGE_SIZE_LIMIT}, got ${pg.maxSize}`, [...pg.path, "max_size"], { element: el, hint: "Page through large results instead of fetching them at once" });

  // Projection.
  if (q.returns) {
    if (!q.returns.length) h.bag.error("invalid-value", "returns must list at least one field (leave it out to return every field)", [...q.path, "returns"], { element: el });
    const rseen = new Set<string>();
    q.returns.forEach((f, i) => {
      const p = [...q.path, "returns", i];
      if (rseen.has(f)) h.bag.error("duplicate-name", `returns lists ${f} twice`, p, { element: el });
      rseen.add(f);
      if (!aggFields.has(f)) {
        const sug = closest(f, [...aggFields.keys()]);
        h.bag.error("unknown-field", `${ag.name} has no field "${f}"${f.includes(".") ? " (returns lists top-level fields)" : ""}`, p, { element: el, hint: sug ? `Did you mean "${sug}"?` : undefined });
      }
    });
  }

  // Scenarios.
  const sseen = new Set<string>();
  const returned = q.returns ? new Map([...aggFields].filter(([k]) => q.returns!.includes(k))) : aggFields;
  const paramTypes = new Map<string, Type>(params);
  if (s) paramTypes.set(s.param, { k: "optional", inner: T.String });
  const idType = aggFields.get(ag.identity);
  for (const sc of q.scenarios) {
    const sel = h.el(`query ${q.name}`, `scenario ${sc.name}`);
    h.checkSnake(sc.name, "Scenario name", [...sc.path, "name"], sel);
    if (sseen.has(sc.name)) h.bag.error("duplicate-name", `Duplicate scenario "${sc.name}"`, [...sc.path, "name"], { element: sel });
    sseen.add(sc.name);
    const ids = new Set<string>();
    for (const a of sc.given.aggregates) {
      if (a.type !== undefined && a.type !== ag.name) {
        h.bag.error("invalid-scenario", `Query ${q.name} reads ${ag.name}; given.aggregates can only hold ${ag.name} (got ${a.type})`, a.path, { element: sel, hint: "Remove type (it defaults to the query's aggregate)" });
        continue;
      }
      h.checkRecord(a.fields, aggFields, a.path, sel, ag.name, true);
      const id = a.fields[ag.identity];
      const key = typeof id === "string" ? id.toLowerCase() : JSON.stringify(id);
      if (id !== undefined && ids.has(key)) h.bag.error("invalid-scenario", `Two given aggregates have the identity ${JSON.stringify(id)}`, a.path, { element: sel });
      ids.add(key);
    }
    checkQueryScenarioPrincipal(h, q, sc, sel);
    h.checkRecord(sc.when.params, paramTypes, [...sc.when.path, "params"], sel, `${q.name} params`, true);
    if (sc.when.limit !== undefined && (sc.when.limit < 1 || sc.when.limit > pg.maxSize)) {
      h.bag.error("invalid-value", `when.limit must be between 1 and page.max_size (${pg.maxSize}), got ${sc.when.limit}`, [...sc.when.path, "limit"], { element: sel });
    }
    if (sc.when.pages < 1) h.bag.error("invalid-value", `when.pages must be at least 1, got ${sc.when.pages}`, [...sc.when.path, "pages"], { element: sel });
    if (sc.then.items === undefined && sc.then.nextCursor === undefined) {
      h.bag.error("ambiguous-scenario", "then states no expected result", sc.then.path, { element: sel, hint: "Specify items (identities or partial items, in order) and/or next_cursor: present | absent" });
    }
    (sc.then.items ?? []).forEach((it, i) => {
      const p = [...sc.then.path, "items", i];
      if (it !== null && typeof it === "object" && !Array.isArray(it)) h.checkRecord(it as Record<string, unknown>, returned, p, sel, `${q.name} item`, false);
      else if (!returned.has(ag.identity)) {
        h.bag.error("invalid-scenario", `Items of ${q.name} do not include the identity ${ag.identity}; expect partial items ({ field: value }) instead`, p, { element: sel, hint: `Or add ${ag.identity} to returns` });
      } else if (idType) h.checkValue(it, idType, p, sel);
    });
  }
}

// ---------------------------------------------------------------------------
// Authorization of queries (docs/09 §21)
// ---------------------------------------------------------------------------

/** The principal members a filter may compare with: `id` and the declared scalar claims (with their types). */
function scopeMembers(sec: SecurityIR): Map<string, Type> {
  return new Map([...principalMembers(sec)].filter(([name, t]) => name !== "roles" && nonOptional(t).k !== "list"));
}

/** Members a query's filters scope rows by (`where: { principal: … }`), in declaration order without duplicates. */
export function queryScope(q: QueryIR): string[] {
  return [...new Set(q.where.flatMap((f) => (f.principal !== undefined ? [f.principal] : [])))];
}

/**
 * `authorize` / `rate_limit` of a query. Deny by default like use cases: with `security` declared every query states
 * who may run it. `internal` and `allow_if` do not apply (a query is a read endpoint; a per-row rule would break the
 * keyset paging). Returns the members principal filters may use when they are allowed at all.
 */
function checkQueryAccess(h: QueryValidationHost, q: QueryIR, el: string): Map<string, Type> | undefined {
  const sec = h.security;
  if (!sec) return undefined;
  const scoped = q.where.filter((f) => f.principal !== undefined);
  const a = q.authorize;
  if (!a) {
    h.bag.error("missing-authorize", `Query ${q.name} declares no authorize; with security declared it is denied until you decide who may run it`, [...q.path, "name"], {
      element: el,
      hint: "Add authorize: public, authenticated, or { roles: [...] } (scope rows to the caller with where: { field, op: eq, principal: <id or claim> })",
    });
    return undefined;
  }
  if (a.kind === "internal") {
    h.bag.error("invalid-authorize", "authorize: internal applies to use cases only", a.path, {
      element: el,
      hint: "A query is a read endpoint: limit it with roles (e.g. roles: [admin]); in-process code can call its reader directly",
    });
  }
  if (a.allowIf !== undefined) {
    h.bag.error("invalid-authorize", "allow_if does not apply to queries: a rule per row would drop rows after the page is cut, breaking the keyset paging", [...a.path, "allow_if"], {
      element: el,
      hint: "Scope the rows in where with the caller instead: - { field: company_id, op: eq, principal: company_id }",
    });
  }
  const from = h.ctx.aggregates.find((x) => x.name === q.from);
  const scope = from ? aggregateScope(sec, from) : "none";
  checkRoles(h.bag, sec, a, el, { kind: "query", scope });
  checkRateLimitUse(h.bag, q, el);
  checkTenantRateLimit(h.bag, sec, q, scope, el);
  if (a.kind === "public") {
    for (const f of scoped) {
      h.bag.error("invalid-principal-filter", `A public query has no principal to compare ${f.field} with`, [...f.path, "principal"], { element: el, hint: "Use authorize: authenticated or { roles: [...] }" });
    }
    return undefined;
  }
  return scopeMembers(sec);
}

/** `where: { field, op, principal: <id or claim> }`: the member exists and has the field's type. */
function checkPrincipalFilter(h: QueryValidationHost, f: QueryFilterIR, field: Type, members: Map<string, Type>, el: string): void {
  const name = f.principal!;
  const p = [...f.path, "principal"];
  const t = members.get(name);
  if (!t) {
    const list = name === "roles" || principalMembers(h.security!).has(name);
    const s = closest(name, [...members.keys()]);
    h.bag.error("unknown-field", list ? `principal.${name} is a list; a filter compares with one value` : `The principal has no member "${name}"`, p, {
      element: el,
      hint: s && !list ? `Did you mean "${s}"?` : `Compare with id or a declared claim: ${[...members.keys()].join(", ")}`,
    });
    return;
  }
  const mt = nonOptional(t);
  // A Ref is stored as its target's identity: compare the claim with that type.
  let target = field;
  if (field.k === "ref") {
    const ag = h.ctx.aggregates.find((a) => a.name === field.target);
    const id = ag ? h.fieldTypes.get(ag.name)?.get(ag.identity) : undefined;
    if (id) target = nonOptional(id);
  }
  if (!assignable(mt, target) && !sameType(mt, target)) {
    h.bag.error("type-mismatch", `principal.${name} is ${typeToString(mt)}, but ${f.field} is ${typeToString(field)}`, p, {
      element: el,
      hint: name === "id" ? "Declare security.principal.id: UUID (or String) to match the field" : "Declare the claim with the field's type",
    });
  }
}

/** `given.principal` of a query scenario: protected queries run as it (default: their roles, claims defaulted). */
function checkQueryScenarioPrincipal(h: QueryValidationHost, q: QueryIR, sc: QueryScenarioIR, el: string): void {
  const sec = h.security;
  const p = sc.given.principal;
  if (!sec || !q.authorize) return;
  if (q.authorize.kind !== "principal") {
    if (p) h.bag.warning("unused-principal", `Query ${q.name} is ${q.authorize.kind}: it runs without a principal, so given.principal is ignored`, p.path, { element: el });
    return;
  }
  if (p?.anonymous) {
    h.bag.error("invalid-scenario", `${q.name} needs an authenticated principal; an anonymous caller raises Unauthenticated (the generated tests check that)`, p.path, { element: el, hint: "Give a principal with a required role, or leave given.principal out" });
    return;
  }
  if (p) h.checkGivenPrincipal(p, el);
  const resolved = scenarioPrincipal(sec, q, sc);
  const roles = q.authorize.roles;
  const from = h.ctx.aggregates.find((x) => x.name === q.from);
  const scope = from ? aggregateScope(sec, from) : "none";
  if (p && scope === "tenant" && resolved.tenant === null) {
    h.bag.error("invalid-scenario", `${q.name} reads tenant-scoped data; a principal without a tenant raises Unauthenticated (the generated tests check that)`, p.path, { element: el, hint: "Leave given.principal.tenant out (the default test tenant) or give one" });
  }
  if (p && (roles.length || q.authorize.permissions?.length) && !satisfies(sec, q.authorize, resolved, scope)) {
    const required = [...roles, ...(q.authorize.permissions ?? [])];
    h.bag.error("invalid-scenario", `The principal holds none of ${required.join(", ")}: ${q.name} raises NotAuthorized (the generated tests check that)`, [...p.path, "roles"], { element: el, hint: q.authorize.permissions?.length ? `Give it a role granting one of ${required.join(", ")}` : `Give it one of the roles ${roles.join(", ")}` });
  }
  const members = scopeMembers(sec);
  for (const member of queryScope(q)) {
    // id is always there; unknown members are reported on the filter.
    if (member === "id" || !members.has(member)) continue;
    if (resolved.claims[member] === null || resolved.claims[member] === undefined) {
      h.bag.error("invalid-scenario", `${q.name} scopes rows by principal.${member}, which this scenario's principal does not have (NotAuthorized)`, p?.path ?? sc.given.path, {
        element: el,
        hint: `Add given: { principal: { claims: { ${member}: <value> } } }`,
      });
    }
  }
}
