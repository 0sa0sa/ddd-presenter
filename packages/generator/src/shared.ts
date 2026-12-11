/**
 * Language-neutral parts of the generators, used by both targets: what the model means (bindings, ordering,
 * authorization predicates), the sample data generated tests use, and the English the generated docs say. Every
 * function returns data or prose, never target syntax; each target renders the result.
 */
import {
  claimType,
  leadingLoads,
  principalAuthorize,
  queryScope,
  requiresPrincipal,
  resolveType,
  SEMANTICS,
  tableOf,
  useCaseScope,
  walkExpr,
  type AggregateIR,
  type ColumnIR,
  type ContextAnalysis,
  type ModelIR,
  type PolicyInfo,
  type PolicyIR,
  type RelationshipIR,
  type ScenarioThenIR,
  type SecurityIR,
  type StepIR,
  type TableIR,
  type TExpr,
  type Type,
  type UseCaseIR,
} from "@ddd/core";
import { planQuery, type QueryPlan } from "./query-plan.ts";

/** What the shared functions read of a target's layout of one context. */
export interface ContextView {
  readonly model: ModelIR;
  readonly ca: ContextAnalysis;
}

// ---------------------------------------------------------------------------
// The model
// ---------------------------------------------------------------------------

/** Types of a member's parameters, an optional one wrapped (the model must be validated before generation). */
export function paramTypes(L: ContextView, owner: AggregateIR | undefined, params: { name: string; type: string; required: boolean }[]): Map<string, Type> {
  const m = new Map<string, Type>();
  for (const p of params) {
    const r = resolveType(p.type, { context: L.ca.ir, aggregate: owner?.name });
    if (!r.ok) throw new Error(`unresolved type ${p.type} (model must be validated before generation)`);
    m.set(p.name, p.required ? r.type : { k: "optional", inner: r.type });
  }
  return m;
}

/**
 * The operands of `and` / `or` as written: a child with the same operator associates freely, any other child at or
 * below `and` (precedence `andPrec`) is parenthesized for readability.
 */
export function logicalOperands(e: Extract<TExpr, { t: "binary" }>, emit: (x: TExpr) => [string, number], andPrec: number): [string, string] {
  const side = (x: TExpr) => {
    const [text, prec] = emit(x);
    return (x.t === "binary" && x.op === e.op) || prec > andPrec ? text : `(${text})`;
  };
  return [side(e.left), side(e.right)];
}

/** Where an error class is defined: the runtime (constraint violation, not found), the security module, or the context. */
export function errorHome(name: string): "runtime" | "security" | "errors" {
  if (name === "ConstraintViolation" || name === "AggregateNotFound") return "runtime";
  if (name === "NotAuthorized" || name === "Unauthenticated") return "security";
  return "errors";
}

/** What a use case's class is constructed with. */
export interface UseCaseDeps {
  /** Aggregates whose repositories the steps use. */
  readonly repos: string[];
  readonly clock: boolean;
  readonly ids: boolean;
  readonly extensions: boolean;
  readonly publisher: boolean;
  /** `transaction: required`: the steps commit once, at the end. */
  readonly transactional: boolean;
  /** The use case opens a unit of work (it uses a repository, a transaction or the idempotency store). */
  readonly unitOfWork: boolean;
  /** The use case declares an idempotency_key. */
  readonly idempotency: boolean;
  /** Cross-tenant use cases record each access (`CrossTenantAudit`). */
  readonly audit?: boolean;
}

export function useCaseDeps(L: ContextView, uc: UseCaseIR): UseCaseDeps {
  const info = L.ca.useCases.get(uc.name)!;
  const transactional = uc.transaction === "required";
  return {
    repos: info.repositories,
    clock: info.usesClock,
    ids: info.usesIds,
    extensions: info.extensions.length > 0,
    publisher: info.publishes.length > 0,
    transactional,
    unitOfWork: transactional || info.repositories.length > 0 || !!uc.idempotencyKey,
    idempotency: !!uc.idempotencyKey,
    ...(useCaseScope(L.model.security, L.ca.ir, uc) === "cross_tenant" ? { audit: true } : {}),
  };
}

export function isDecimal(t: Type | undefined): boolean {
  if (t?.k === "optional") return isDecimal(t.inner);
  return t?.k === "primitive" && t.name === "Decimal";
}

/** Orders `items` so that each comes after the items it depends on (cycles are cut where they close). */
export function topoSort<T extends { name: string }>(items: T[], deps: (t: T) => string[]): T[] {
  const byName = new Map(items.map((i) => [i.name, i]));
  const out: T[] = [];
  const seen = new Set<string>();
  const visit = (t: T, stack: Set<string>) => {
    if (seen.has(t.name) || stack.has(t.name)) return;
    stack.add(t.name);
    for (const d of deps(t)) {
      const x = byName.get(d);
      if (x) visit(x, stack);
    }
    seen.add(t.name);
    out.push(t);
  };
  for (const i of items) visit(i, new Set());
  return out;
}

/** The value objects and entities that fields of these types are made of. */
export function namedDeps(types: Map<string, Type>): string[] {
  const out: string[] = [];
  const walk = (t: Type) => {
    if (t.k === "optional") walk(t.inner);
    else if (t.k === "list") walk(t.item);
    else if (t.k === "vo" || t.k === "entity") out.push(t.name);
  };
  types.forEach(walk);
  return out;
}

/** Use case variable → aggregate, for every `load` and `create` step (also inside `if`). */
export function bindings(steps: StepIR[], out = new Map<string, string>()): Map<string, string> {
  for (const s of steps) {
    if (s.kind === "load" || s.kind === "create") out.set(s.as, s.aggregate);
    if (s.kind === "if") {
      bindings(s.then, out);
      bindings(s.else, out);
    }
  }
  return out;
}

/** How a use case is authorized (only when `security` is declared and it needs a principal). */
export interface UseCaseAuthorization {
  roles: string[];
  /** Permissions any of which admits the principal (map-form roles). */
  permissions: string[];
  /** The typed `allow_if`, if any. */
  rule?: TExpr;
  /** The leading load after which `allow_if` runs; undefined → first, before any step. */
  after?: StepIR;
}

export function useCaseAuthorization(L: ContextView, uc: UseCaseIR): UseCaseAuthorization | undefined {
  if (!L.model.security || !requiresPrincipal(uc)) return undefined;
  const a = principalAuthorize(uc.authorize)!;
  const permissions = a.permissions ?? [];
  if (a.allowIf === undefined) return { roles: a.roles, permissions };
  const rule = a.typed?.allowIf;
  if (!rule) throw new Error(`missing typed allow_if of ${uc.name}`);
  const used = new Set<string>();
  walkExpr(rule, (n) => {
    if (n.t === "local") used.add(n.name);
  });
  let after: StepIR | undefined;
  for (const l of leadingLoads(uc.steps)) if (used.has(l.as)) after = l;
  return { roles: a.roles, permissions, rule, ...(after ? { after } : {}) };
}

export interface ResolvedPolicy {
  policy: PolicyIR;
  info: PolicyInfo;
  useCase: UseCaseIR;
}

/** The context's policies whose event and use case the checker resolved. */
export function resolvedPolicies(L: ContextView): ResolvedPolicy[] {
  return L.ca.ir.policies.flatMap((policy) => {
    const info = L.ca.policies.get(policy.name);
    const useCase = L.ca.ir.useCases.find((u) => u.name === policy.run);
    return info && useCase ? [{ policy, info, useCase }] : [];
  });
}

/** The typed expression of a policy's argument for the use case input `input`. */
export function policyArgExpr(L: ContextView, p: PolicyIR, input: string): TExpr {
  const e = p.typed?.args[input];
  if (!e) throw new Error(`missing typed policy argument ${p.name}.${input}`);
  return e;
}

/** The resolved queries of the context. */
export function contextQueryPlans(L: ContextView): QueryPlan[] {
  return (L.ca.ir.queries ?? []).map((q) => planQuery(L.ca.ir, L.ca.fieldTypes, q, L.model.security)!);
}

/** The read side and PostgreSQL persistence are generated only for contexts that declare queries (docs/09 §19). */
export function hasQueries(L: ContextView): boolean {
  return (L.ca.ir.queries ?? []).length > 0;
}

/** Tables of every aggregate of the context (a context with queries persists all of them). */
export function contextTables(L: ContextView): TableIR[] {
  return L.ca.ir.aggregates.map((a) => tableOf(L.ca.ir, L.ca.fieldTypes, a, L.model.security));
}

/** A row read back as the object it stores: a leaf is one column, a branch the columns of a value object. */
export type RowNode = { readonly name: string; readonly column: ColumnIR } | { readonly name: string; readonly children: RowNode[] };

/** The top-level `fields` of a table as a tree, in column order (value objects rebuilt from their columns). */
export function rowTree(table: TableIR, fields: string[]): RowNode[] {
  const build = (prefix: string[], only?: string[]): RowNode[] => {
    const nodes: RowNode[] = [];
    const seen = new Set<string>();
    for (const c of table.columns) {
      if (!(c.path.length > prefix.length && prefix.every((p, i) => c.path[i] === p))) continue;
      const name = c.path[prefix.length]!;
      if (seen.has(name) || (only && !only.includes(name))) continue;
      seen.add(name);
      nodes.push(c.path.length === prefix.length + 1 ? { name, column: c } : { name, children: build([...prefix, name]) });
    }
    return nodes;
  };
  return build([], fields);
}

/** Lines of a row tree as a nested literal, `key: value,` per column and `key: {` … `},` per value object: the
 * braces are the same in a Python dict and a TypeScript object; the keys, the decoding and the indent are the target's. */
export function rowLines(nodes: RowNode[], key: (name: string) => string, value: (c: ColumnIR) => string, step: string, indent = ""): string[] {
  return nodes.flatMap((n) =>
    "column" in n ? [`${indent}${key(n.name)}: ${value(n.column)},`] : [`${indent}${key(n.name)}: {`, ...rowLines(n.children, key, value, step, indent + step), `${indent}},`],
  );
}

/** How a column's values are read back (the in-memory readers compare by this kind). */
export function valueKind(c: ColumnIR): string {
  return ({ text: "text", bigint: "integer", numeric: "decimal", boolean: "boolean", uuid: "uuid", timestamptz: "instant", date: "date", jsonb: "text" } as const)[c.sql];
}

// ---------------------------------------------------------------------------
// Authorization
// ---------------------------------------------------------------------------

export function protectedQuery(L: ContextView, plan: QueryPlan): boolean {
  return !!L.model.security && requiresPrincipal(plan.query);
}

/** The principal members a protected query's rows are scoped by; a claim the token may omit is optional. */
export function scopeMembers(L: ContextView, plan: QueryPlan): { member: string; optional: boolean }[] {
  const sec = L.model.security;
  if (!sec) return [];
  return queryScope(plan.query).map((member) => ({ member, optional: member !== "id" && !sec.principal.claims.find((c) => c.name === member)?.required }));
}

export function protectedAggregates(L: ContextView): AggregateIR[] {
  return L.model.security ? L.ca.ir.aggregates.filter(requiresPrincipal) : [];
}

export function rolesText(roles: string[]): string {
  if (!roles.length) return "any authenticated principal";
  return roles.length === 1 ? `the role ${roles[0]}` : `one of the roles ${roles.join(", ")}`;
}

export function requirementText(roles: string[], permissions: string[]): string {
  if (!permissions.length) return rolesText(roles);
  const p = permissions.length === 1 ? `the permission ${permissions[0]}` : `one of the permissions ${permissions.join(", ")}`;
  return roles.length ? `${rolesText(roles)} or ${p}` : p;
}

// ---------------------------------------------------------------------------
// Sample data for generated tests
// ---------------------------------------------------------------------------

/** A plausible value of `t` (JSON-like: strings for Decimal, UUID and times) for a field called `name`. */
export function sampleValue(t: Type, name: string, fieldTypes: (owner: string) => Map<string, Type>, enumValues: (e: string) => string[], depth = 0): unknown {
  if (t.k === "optional") return sampleValue(t.inner, name, fieldTypes, enumValues, depth);
  switch (t.k) {
    case "primitive":
      switch (t.name) {
        case "String":
          return name.includes("email") ? "user@example.com" : `sample ${name}`;
        case "Integer":
          return 1;
        case "Decimal":
          return "1.00";
        case "Boolean":
          return true;
        case "UUID":
          return "00000000-0000-0000-0000-0000000000e1";
        case "DateTime":
          return "2026-01-02T09:00:00+00:00";
        case "Date":
          return "2026-01-02";
      }
      break;
    case "ref":
      return "00000000-0000-0000-0000-0000000000e2";
    case "enum":
      return enumValues(t.name)[0];
    case "list":
      return depth > 2 ? [] : [sampleValue(t.item, name, fieldTypes, enumValues, depth + 1)];
    case "vo":
    case "entity": {
      const out: Record<string, unknown> = {};
      for (const [k, ft] of fieldTypes(t.name)) if (ft.k !== "optional" || depth < 2) out[k] = sampleValue(ft, `${name}.${k}`, fieldTypes, enumValues, depth + 1);
      return out;
    }
  }
  return null;
}

const OTHER_UUID = "00000000-0000-0000-0000-00000000ffff";

/**
 * A value of `t` different from `avoid` (for "a cursor reused with other parameters"), JSON-like as `sampleValue`;
 * null for a type without one.
 */
export function otherValue(L: ContextView, t: Type, avoid: unknown): unknown {
  const b = t.k === "optional" ? t.inner : t;
  const unless = (value: string, otherwise: string) => (avoid === value ? otherwise : value);
  if (b.k === "enum") {
    const values = L.ca.ir.enums.find((e) => e.name === b.name)!.values;
    return values.find((v) => v !== avoid) ?? values[0];
  }
  if (b.k === "ref") return unless(OTHER_UUID, "00000000-0000-0000-0000-00000000fffe");
  if (b.k !== "primitive") return null;
  switch (b.name) {
    case "Integer":
      return typeof avoid === "number" ? avoid + 1 : 1;
    case "Decimal":
      return unless("1", "2");
    case "Boolean":
      return avoid !== true;
    case "UUID":
      return unless(OTHER_UUID, "00000000-0000-0000-0000-00000000fffe");
    case "DateTime":
      return unless("2000-01-01T00:00:00+00:00", "2000-01-02T00:00:00+00:00");
    case "Date":
      return unless("2000-01-01", "2000-01-02");
    default:
      return `${typeof avoid === "string" ? avoid : ""}~other`;
  }
}

/** An id of the principal's type other than `id` (for "a cursor of another principal"). */
export function otherPrincipalId(sec: SecurityIR, id: string): string {
  if (sec.principal.idType === "UUID") return id === "00000000-0000-4000-8000-0000000000ff" ? "00000000-0000-4000-8000-0000000000fe" : "00000000-0000-4000-8000-0000000000ff";
  return id === "other-principal" ? "another-principal" : "other-principal";
}

/** A value of a claim's declared type for tokens in generated tests. */
export function sampleClaim(type: string): unknown {
  const t = claimType(type);
  if (t?.k === "list") return ["sample"];
  if (t?.k === "primitive" && t.name === "UUID") return "00000000-0000-4000-8000-0000000000c1";
  if (t?.k === "primitive" && t.name === "Integer") return 7;
  if (t?.k === "primitive" && t.name === "Boolean") return true;
  return "sample";
}

// ---------------------------------------------------------------------------
// Prose of generated docs and test docstrings
// ---------------------------------------------------------------------------

export function describeRelationship(rel: RelationshipIR | undefined, info: PolicyInfo): string {
  if (!info.crossContext) return "this context";
  return `${info.event.context}, ${rel?.pattern ?? "customer_supplier"}`;
}

export function describeThen(t: ScenarioThenIR): string[] {
  const out: string[] = [];
  if (t.raises) out.push(`raises ${t.raises}`);
  if ("returns" in t && t.returns) out.push(`returns ${spacedJson(t.returns.value)}`);
  if (t.state) out.push(`state ${spacedJson(t.state)}`);
  if (t.emits) out.push(t.emits.length ? `emits ${t.emits.map((e) => e.event).join(", ")}` : "emits nothing");
  return out;
}

/** JSON with a space after `,` and `:`, without the checker's `path` keys. */
export function spacedJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(spacedJson).join(", ")}]`;
  if (v && typeof v === "object") {
    const entries = Object.entries(v).filter(([k, x]) => k !== "path" && x !== undefined);
    return `{${entries.map(([k, x]) => `${JSON.stringify(k)}: ${spacedJson(x)}`).join(", ")}}`;
  }
  return JSON.stringify(v ?? null);
}

/** JSON with a space after `,` and `:` (query scenario parameters). */
export function spaced(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(spaced).join(", ")}]`;
  if (v && typeof v === "object") return `{${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}: ${spaced(x)}`).join(", ")}}`;
  return JSON.stringify(v ?? null);
}

export function scenarioDoc(sc: { description?: string }, lines: string[]): string {
  return [sc.description ?? "Scenario generated from the model.", "", ...lines].join("\n");
}

/** Greedy word wrap at `width` (a word longer than `width` gets a line of its own). */
export function wrapWords(text: string, width: number): string[] {
  const out: string[] = [];
  let cur = "";
  for (const w of text.split(" ")) {
    if (cur && cur.length + 1 + w.length > width) {
      out.push(cur);
      cur = w;
    } else {
      cur = cur ? `${cur} ${w}` : w;
    }
  }
  out.push(cur);
  return out;
}

/** A rounding mode of `SEMANTICS.decimal` as the constant decimal.js (`Decimal.ROUND_HALF_UP`) and Python's decimal module share. */
export const ROUNDING_CONSTANT = { "half-up": "ROUND_HALF_UP", "half-even": "ROUND_HALF_EVEN" } as const;

/** `round(x, places)`'s rounding constant. */
export const ROUND = ROUNDING_CONSTANT[SEMANTICS.decimal.round];
