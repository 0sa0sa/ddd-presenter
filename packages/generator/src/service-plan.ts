/**
 * What the model serves over the network (docs/13 §2.4), independent of the target language and the transport: the
 * procedures (the use cases and queries, the rpcs of the model's protobuf contract) with their request fields,
 * results and pages, who may call each, its rate limit and the HTTP status of each domain error it can raise; the
 * messages and enums they reach; field numbers exactly as the .proto writer (`protoFiles`, `ddd migrate --split`)
 * numbers them: a field's `number`, else its declaration order. Both targets serve the procedures through the same
 * flow: rate limits that count per client IP or for everyone, then (a principal procedure) authentication and the
 * active tenant, then rate limits per principal or tenant, then the request message, then the use case or query; a
 * domain error answers its status here (422 when not listed), anything else 500 / `internal`.
 */
import {
  aggregateScope,
  effectiveRateLimit,
  enumPrefix,
  principalAuthorize,
  procedurePath,
  protoPackage,
  queryRpc,
  rateLimitKey,
  requiresPrincipal,
  servedOverHttp,
  toSnake,
  useCaseRpc,
  useCaseScope,
  windowSeconds,
  type AccessScope,
  type AggregateIR,
  type Analysis,
  type AuthorizeIR,
  type ContextAnalysis,
  type ModelIR,
  type RateLimitIR,
  type StepIR,
  type Type,
  type UseCaseIR,
} from "@ddd/core";
import { planQuery, type QueryPlan } from "./query-plan.ts";
import { hasQueries, type ContextView } from "./shared.ts";

export type CType =
  | { t: "string" | "int64" | "bool" | "timestamp" }
  | { t: "enum"; context: string; name: string }
  | { t: "message"; name: string }
  | { t: "list"; item: CType };

/** A Connect type rendered by a target: one walk of the type, the target names each kind. */
export function renderCType(
  t: CType,
  r: { scalar(name: "string" | "int64" | "bool" | "timestamp"): string; enum(context: string, name: string): string; message(name: string): string; list(item: string): string },
): string {
  if (t.t === "enum") return r.enum(t.context, t.name);
  if (t.t === "message") return r.message(t.name);
  if (t.t === "list") return r.list(renderCType(t.item, r));
  return r.scalar(t.t);
}

export interface CField {
  no: number;
  name: string;
  type: CType;
  optional: boolean;
}

export interface Procedure {
  /** `/cleaning_staff.v1.CleaningStaffService/IssueInvitation` */
  path: string;
  ca: ContextAnalysis;
  /** The use case or query. */
  name: string;
  kind: "useCase" | "query";
  /** Who may call it (`public` without `security`). */
  auth: ProcedureAuth;
  rateLimit?: ProcedureRateLimit;
  /** Domain error code → HTTP status (the Connect code follows from the status). */
  errors: Map<string, ErrorStatus>;
  useCase?: UseCaseIR;
  plan?: QueryPlan;
  request: CField[];
  /** Use cases: the result's type (undefined: none). */
  result?: CType;
  /** Queries: the full name of the page item message. */
  item?: string;
}

export interface CMessage {
  name: string;
  fields: CField[];
}

export interface CEnum {
  ca: ContextAnalysis;
  name: string;
  prefix: string;
  values: string[];
}

export interface ServicePlan {
  procedures: Procedure[];
  messages: CMessage[];
  enums: CEnum[];
}

/** Full name of a model message: `cleaning_staff.v1.EmailAddress`, `ordering.v1.Order.OrderLine`. */
function messageName(ca: ContextAnalysis, name: string): string {
  const owner = ca.ir.aggregates.find((a) => a.entities.some((e) => e.name === name));
  return `${protoPackage(ca.ir)}.${owner ? `${owner.name}.` : ""}${name}`;
}

function typeOf(ca: ContextAnalysis, t: Type, used: Set<string>): CType {
  switch (t.k) {
    case "optional":
      return typeOf(ca, t.inner, used);
    case "primitive":
      return { t: t.name === "Integer" ? "int64" : t.name === "Boolean" ? "bool" : t.name === "DateTime" ? "timestamp" : "string" };
    case "enum":
      used.add(`enum:${t.name}`);
      return { t: "enum", context: ca.ir.name, name: t.name };
    case "vo":
    case "entity":
    case "aggregate":
      used.add(`message:${t.name}`);
      return { t: "message", name: messageName(ca, t.name) };
    case "ref": {
      const ag = ca.ir.aggregates.find((a) => a.name === t.target);
      const id = ag ? ca.fieldTypes.get(ag.name)?.get(ag.identity) : undefined;
      return { t: id?.k === "primitive" && id.name === "Integer" ? "int64" : "string" };
    }
    case "list":
      return { t: "list", item: typeOf(ca, t.item, used) };
    default:
      return { t: "string" };
  }
}

function field(ca: ContextAnalysis, no: number, name: string, t: Type | undefined, used: Set<string>, optional?: boolean): CField {
  return { no, name, type: t ? typeOf(ca, t, used) : { t: "string" }, optional: optional ?? t?.k === "optional" };
}

export function servicePlan(analysis: Analysis): ServicePlan {
  const model = analysis.model;
  const procedures: Procedure[] = [];
  const messages: CMessage[] = [];
  const enums: CEnum[] = [];
  for (const ca of analysis.contexts.values()) {
    const view: ContextView = { model, ca };
    const used = new Set<string>();
    for (const uc of ca.ir.useCases.filter(servedOverHttp)) {
      const request: CField[] = [];
      if (principalAuthorize(uc.authorize)?.crossTenant && model.security?.tenancy) request.push({ no: 1, name: "tenant_id", type: { t: "string" }, optional: false });
      for (const f of uc.input) request.push(field(ca, f.number ?? request.length + 1, f.name, ca.fieldTypes.get(uc.command)?.get(f.name), used));
      const ret = ca.useCases.get(uc.name)?.returnType;
      const inner = ret?.k === "optional" ? ret.inner : ret;
      const result = inner && inner.k !== "null" && inner.k !== "duration" && inner.k !== "event" ? typeOf(ca, inner, used) : undefined;
      const scope = useCaseScope(model.security, ca.ir, uc);
      const security = procedureSecurity(model, uc, scope);
      procedures.push({ path: procedurePath(ca.ir, useCaseRpc(uc)), ca, name: uc.name, kind: "useCase", ...security, errors: useCaseErrors(view, uc), useCase: uc, request, ...(result ? { result } : {}) });
    }
    for (const q of ca.ir.queries) {
      const plan = planQuery(ca.ir, ca.fieldTypes, q, model.security);
      if (!plan) continue;
      const request = q.params.map((p, i) => field(ca, i + 1, p.name, plan.params.find((x) => x.field.name === p.name)?.type, used));
      if (plan.search) request.push({ no: request.length + 1, name: plan.search.ir.param, type: { t: "string" }, optional: true });
      request.push({ no: request.length + 1, name: "limit", type: { t: "int64" }, optional: true });
      request.push({ no: request.length + 1, name: "cursor", type: { t: "string" }, optional: true });
      const item = `${protoPackage(ca.ir)}.${queryRpc(q)}Response.Item`;
      const names = plan.aggregate.fields.map((f) => f.name);
      const returned = q.returns ? q.returns.filter((r) => names.includes(r)) : names;
      messages.push({ name: item, fields: returned.map((n, i) => field(ca, i + 1, n, ca.fieldTypes.get(plan.aggregate.name)?.get(n), used)) });
      const security = procedureSecurity(model, q, aggregateScope(model.security, plan.aggregate));
      procedures.push({ path: procedurePath(ca.ir, queryRpc(q)), ca, name: q.name, kind: "query", ...security, errors: queryErrors(view, plan), plan, request, item });
    }
    // Messages the procedures reach, and the messages those reach.
    const done = new Set<string>();
    for (let changed = true; changed; ) {
      changed = false;
      for (const key of [...used]) {
        if (!key.startsWith("message:") || done.has(key)) continue;
        done.add(key);
        changed = true;
        const name = key.slice("message:".length);
        const owner = ca.ir.valueObjects.find((v) => v.name === name) ?? ca.ir.aggregates.find((a) => a.name === name) ?? ca.ir.aggregates.flatMap((a) => a.entities).find((e) => e.name === name);
        if (owner) messages.push({ name: messageName(ca, name), fields: owner.fields.map((f, i) => field(ca, f.number ?? i + 1, f.name, ca.fieldTypes.get(name)?.get(f.name), used)) });
      }
    }
    for (const e of ca.ir.enums) if (used.has(`enum:${e.name}`)) enums.push({ ca, name: e.name, prefix: enumPrefix(e.name), values: e.values });
  }
  return { procedures, messages, enums };
}

// ---------------------------------------------------------------------------
// Who may call a procedure, its rate limit, and the status of its errors
// ---------------------------------------------------------------------------

/** A procedure anyone may call (no principal; a token is not read), or one that needs a principal. */
export type ProcedureAuth = { kind: "public" } | { kind: "principal"; roles: string[]; permissions: string[]; /** It runs in the token's active tenant. */ tenant: boolean };

/** A rate limit as the transport applies it: `by` already falls back where there is no tenant or principal (`rateLimitKey`). */
export interface ProcedureRateLimit {
  name: string;
  requests: number;
  windowSeconds: number;
  by: RateLimitIR["by"];
}

/** The auth and rate limit of an endpoint of `owner` (a use case, a query or an aggregate's read) in `scope`. */
export function procedureSecurity(model: ModelIR, owner: { name: string; authorize?: AuthorizeIR; rateLimit?: RateLimitIR | "none" }, scope: AccessScope, name = owner.name): { auth: ProcedureAuth; rateLimit?: ProcedureRateLimit } {
  const a = model.security ? principalAuthorize(owner.authorize) : undefined;
  const auth: ProcedureAuth = a ? { kind: "principal", roles: a.roles, permissions: a.permissions ?? [], tenant: scope === "tenant" } : { kind: "public" };
  const declared = model.security ? effectiveRateLimit(model, owner) : undefined;
  if (!declared) return { auth };
  // `by: tenant` counts per tenant only where there is one (else per principal, or per IP without one).
  const by = model.security!.tenancy ? rateLimitKey(declared, scope, owner.authorize?.kind === "principal") : declared.by;
  return { auth, rateLimit: { name, requests: declared.requests, windowSeconds: windowSeconds(declared), by } };
}

export type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 422;

function walk(steps: StepIR[], fn: (s: StepIR) => void): void {
  for (const s of steps) {
    fn(s);
    if (s.kind === "if") {
      walk(s.then, fn);
      walk(s.else, fn);
    }
  }
}

export function errorCode(L: ContextView, name: string): string {
  if (name === "AggregateNotFound") return "aggregate_not_found";
  if (name === "ConstraintViolation") return "constraint_violation";
  return L.ca.ir.errors.find((e) => e.name === name)?.code ?? toSnake(name);
}

/**
 * Domain error code → HTTP status for one use case: 400 constraint violations, 404 the load steps' not-found errors,
 * 409 the state guards its operations and factories require, 422 every other domain error it can raise (explicit
 * `fail`, invariants of the aggregates it changes and of the value objects in its input). The first status wins.
 */
export function useCaseErrors(L: ContextView, uc: UseCaseIR): Map<string, ErrorStatus> {
  const out = new Map<string, ErrorStatus>([["constraint_violation", 400]]);
  if (L.model.security && requiresPrincipal(uc)) {
    out.set("unauthenticated", 401);
    out.set("not_authorized", 403);
  }
  const add = (name: string, status: ErrorStatus) => {
    const code = errorCode(L, name);
    if (!out.has(code)) out.set(code, status);
  };
  const changed: AggregateIR[] = [];
  const vars = new Map<string, string>();
  const guardErrors = (ag: AggregateIR, require: string[]) => {
    for (const r of require) {
      const g = ag.stateGuards.find((x) => x.name === r.replace(/\(.*$/s, "").trim());
      if (g) add(g.error, 409);
    }
  };
  walk(uc.steps, (s) => {
    if (s.kind === "load") {
      vars.set(s.as, s.aggregate);
      add(s.notFound ?? "AggregateNotFound", 404);
    }
  });
  walk(uc.steps, (s) => {
    if (s.kind === "invoke") {
      const ag = L.ca.ir.aggregates.find((a) => a.name === vars.get(s.target));
      const op = ag?.operations.find((o) => o.name === s.operation);
      if (ag && op) {
        guardErrors(ag, op.require);
        changed.push(ag);
      }
    }
    if (s.kind === "create") {
      const ag = L.ca.ir.aggregates.find((a) => a.name === s.aggregate);
      const f = ag?.factories.find((x) => x.name === s.factory);
      if (ag && f) {
        guardErrors(ag, f.require);
        changed.push(ag);
      }
    }
  });
  walk(uc.steps, (s) => {
    if (s.kind === "fail") add(s.error, 422);
  });
  for (const ag of changed) for (const o of [ag, ...ag.entities]) for (const inv of o.invariants) add(inv.error, 422);
  const seen = new Set<string>();
  const voInvariants = (t: Type) => {
    if (t.k === "optional") voInvariants(t.inner);
    else if (t.k === "list") voInvariants(t.item);
    else if (t.k === "vo" && !seen.has(t.name)) {
      seen.add(t.name);
      for (const inv of L.ca.ir.valueObjects.find((v) => v.name === t.name)?.invariants ?? []) add(inv.error, 422);
      L.ca.fieldTypes.get(t.name)?.forEach(voInvariants);
    }
  };
  L.ca.fieldTypes.get(uc.command)?.forEach(voInvariants);
  // A context with queries gets PostgreSQL repositories: saving may lose an optimistic-locking race (409).
  let saves = false;
  walk(uc.steps, (s) => {
    if (s.kind === "save") saves = true;
  });
  if (saves && hasQueries(L)) add("ConcurrencyConflict", 409);
  return out;
}

/** The errors of a query: invalid parameters or cursor (400), and the caller's when it needs a principal. */
export function queryErrors(L: ContextView, plan: QueryPlan): Map<string, ErrorStatus> {
  const out = new Map<string, ErrorStatus>([["constraint_violation", 400], ["invalid_cursor", 400]]);
  if (L.model.security && requiresPrincipal(plan.query)) {
    out.set("unauthenticated", 401);
    out.set("not_authorized", 403);
  }
  return out;
}

/** The errors of reading an aggregate by its identity (an HTTP endpoint without an rpc). */
export function readErrors(model: ModelIR, ag: AggregateIR): Map<string, ErrorStatus> {
  const out = new Map<string, ErrorStatus>([["constraint_violation", 400]]);
  if (model.security && requiresPrincipal(ag)) {
    out.set("unauthenticated", 401);
    out.set("not_authorized", 403);
  }
  out.set("aggregate_not_found", 404);
  return out;
}
