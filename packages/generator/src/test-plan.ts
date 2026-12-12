/**
 * What the generated tests check, as data both targets render: the derived query tests (paging, cursors, tenancy,
 * authorization) and the use cases' refusal and tenant isolation tests. Nothing here is target syntax; the values are
 * JSON-like scenario values and resolved principals.
 */
import {
  type AggregateIR,
  type AggregateScenarioIR,
  type ScenarioValue,
  type Type,
  roleNames,
  tenantIdType,
  DEFAULT_TENANT_IDS,
  isTenantScoped,
  makePrincipal,
  otherRoles,
  OTHER_TENANT_IDS,
  principalAuthorize,
  scenarioPrincipal,
  TENANT_FIELD,
  useCaseScope,
  usesPermissions,
  type QueryScenarioIR,
  type ResolvedPrincipal,
  type UseCaseIR,
  type UseCaseScenarioIR,
} from "@ddd/core";
import type { QueryPlan } from "./query-plan.ts";
import { describeThen, otherPrincipalId, otherValue, paramTypes, protectedQuery, scenarioDoc, scopeMembers, spaced, useCaseAuthorization, type ContextView } from "./shared.ts";

type Params = Record<string, unknown>;
type GivenRows = QueryScenarioIR["given"]["aggregates"];

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/** One call of the query under test: the stored rows, the input and (protected query) the caller. */
export interface QueryCall {
  readonly given: GivenRows;
  readonly params: Params;
  readonly principal: ResolvedPrincipal | undefined;
}

export interface QueryRefusals {
  readonly params: Params;
  /** `query.execute(input, null)` → Unauthenticated. */
  readonly tenantless: ResolvedPrincipal | undefined;
  /** A principal with the other roles: NotAuthorized naming `required`. */
  readonly lacking: { readonly principal: ResolvedPrincipal; readonly roles: string[]; readonly permissions: string[] } | undefined;
  /** A principal without a claim the rows are scoped by: NotAuthorized naming it. */
  readonly unscoped: { readonly member: string; readonly principal: ResolvedPrincipal }[];
}

/** A cursor continued with other input: the search text, or the first parameter, changed. */
export type CursorChange = { readonly kind: "search"; readonly params: Params } | { readonly kind: "param"; readonly param: QueryPlan["params"][number]; readonly value: unknown; readonly rest: Params };

export interface QueryPaging {
  /** The scenario returning at least two items, whose data the paging and cursor tests use. */
  readonly sample: QueryScenarioIR;
  readonly call: QueryCall;
  readonly change: CursorChange | undefined;
  /** The sample's caller in another tenant (tenant-scoped rows). */
  readonly otherTenant: ResolvedPrincipal | undefined;
  /** Another principal with the same roles and claims (protected query). */
  readonly otherPrincipal: ResolvedPrincipal | undefined;
}

export interface QueryTestPlan {
  readonly secured: boolean;
  /** The items carry the identity (scenario results compare ids). */
  readonly idProjected: boolean;
  readonly scenarios: { readonly scenario: QueryScenarioIR; readonly doc: string; readonly call: QueryCall }[];
  /** `limit` above the maximum is clamped, below 1 rejected. */
  readonly clamp: QueryCall;
  /** Tenant-scoped rows: the same data stored in another tenant is never read. */
  readonly tenantIsolation: QueryCall | undefined;
  readonly refusals: QueryRefusals | undefined;
  readonly paging: QueryPaging | undefined;
}

export function queryTestPlan(L: ContextView, plan: QueryPlan): QueryTestPlan {
  const q = plan.query;
  const sec = L.model.security;
  const secured = protectedQuery(L, plan);
  const caller = (sc: QueryScenarioIR | undefined) => (secured ? scenarioPrincipal(sec!, q, sc ?? { given: {} }) : undefined);
  const call = (sc: QueryScenarioIR | undefined): QueryCall => ({ given: sc?.given.aggregates ?? [], params: sc?.when.params ?? {}, principal: caller(sc) });
  const sample = q.scenarios.find((sc) => (sc.then.items?.length ?? 0) >= 2);
  const first = q.scenarios[0];
  return {
    secured,
    idProjected: plan.returns.includes(plan.aggregate.identity),
    scenarios: q.scenarios.map((scenario) => ({ scenario, doc: queryScenarioDoc(plan, scenario), call: call(scenario) })),
    clamp: call(sample ?? first),
    tenantIsolation: plan.table.tenant ? call(sample ?? first) : undefined,
    refusals: secured && (first || !plan.params.some((p) => p.type.k !== "optional")) ? queryRefusals(L, plan, first) : undefined,
    paging: sample && queryPaging(L, plan, sample, caller(sample)),
  };
}

function queryScenarioDoc(plan: QueryPlan, sc: QueryScenarioIR): string {
  const then: string[] = [];
  if (sc.then.items) then.push(`items ${spaced(sc.then.items)}`);
  if (sc.then.nextCursor) then.push(`next_cursor ${sc.then.nextCursor}`);
  return [
    sc.description ?? "Scenario generated from the model.",
    "",
    `Given: ${sc.given.aggregates.length} ${plan.aggregate.name}`,
    `When: ${spaced(sc.when.params)}${sc.when.limit ? `, limit ${sc.when.limit}` : ""}, ${sc.when.pages} page(s)`,
    `Then: ${then.join("; ")}`,
  ].join("\n");
}

function queryRefusals(L: ContextView, plan: QueryPlan, first: QueryScenarioIR | undefined): QueryRefusals {
  const sec = L.model.security!;
  const auth = principalAuthorize(plan.query.authorize)!;
  const base = scenarioPrincipal(sec, plan.query, first ?? { given: {} });
  const tenant = base.tenant !== undefined ? { tenant: base.tenant } : {};
  const lacking = auth.roles.length || auth.permissions?.length ? otherRoles(sec, auth) : undefined;
  return {
    params: first?.when.params ?? {},
    tenantless: plan.table.tenant ? { ...base, tenant: null } : undefined,
    lacking: lacking && { principal: makePrincipal(sec, { id: base.id, roles: lacking, claims: base.claims, ...tenant }), roles: auth.roles, permissions: auth.permissions ?? [] },
    unscoped: scopeMembers(L, plan)
      .filter((m) => m.optional)
      .map((m) => ({ member: m.member, principal: makePrincipal(sec, { id: base.id, roles: base.roles, claims: { ...base.claims, [m.member]: null }, ...tenant }) })),
  };
}

function queryPaging(L: ContextView, plan: QueryPlan, sample: QueryScenarioIR, principal: ResolvedPrincipal | undefined): QueryPaging {
  const params = sample.when.params;
  let change: CursorChange | undefined;
  if (plan.search) {
    const text = params[plan.search.ir.param];
    change = { kind: "search", params: { ...params, [plan.search.ir.param]: `${typeof text === "string" ? text : ""}zz` } };
  } else if (plan.params[0]) {
    const param = plan.params[0];
    const rest = Object.fromEntries(Object.entries(params).filter(([k]) => k !== param.field.name));
    change = { kind: "param", param, value: otherValue(L, param.type, params[param.field.name]), rest };
  }
  const sec = L.model.security;
  const p = principal;
  return {
    sample,
    call: { given: sample.given.aggregates, params, principal },
    change,
    otherTenant: plan.table.tenant ? { ...scenarioPrincipal(sec!, plan.query, sample), tenant: OTHER_TENANT_IDS[tenantIdType(sec!)] } : undefined,
    otherPrincipal:
      p &&
      makePrincipal(sec!, { id: otherPrincipalId(sec!, p.id), roles: p.roles, claims: p.claims, ...(p.tenant !== undefined ? { tenant: p.tenant } : {}), ...(p.platformRoles ? { platformRoles: p.platformRoles } : {}) }),
  };
}

// ---------------------------------------------------------------------------
// Aggregates
// ---------------------------------------------------------------------------

/** What an aggregate scenario runs: the constructor with the given fields, or an operation or factory with arguments. */
export type AggregateCall =
  | { readonly kind: "construct"; readonly fields: Record<string, ScenarioValue> }
  | {
      readonly kind: "operation" | "factory";
      readonly member: string;
      /** A factory of a tenant-scoped aggregate takes the tenant it creates the aggregate in. */
      readonly tenant: string | undefined;
      /** The arguments the scenario sets, in parameter order. */
      readonly args: { readonly name: string; readonly value: ScenarioValue; readonly type: Type }[];
    };

export interface AggregateScenarioPlan {
  readonly doc: string;
  /** The stored aggregate the operation runs on. */
  readonly given: Record<string, ScenarioValue> | undefined;
  readonly call: AggregateCall;
  /** The error the call raises (nothing else is checked then). */
  readonly raises: string | undefined;
  /** The fields expected on the result (a list of states is checked elsewhere). */
  readonly state: Record<string, unknown> | undefined;
}

export function aggregateScenarioPlan(L: ContextView, ag: AggregateIR, sc: AggregateScenarioIR): AggregateScenarioPlan {
  const w = sc.when;
  const whenText = w.kind === "construct" ? `construct ${ag.name}` : w.kind === "operation" ? `${ag.name}.${w.operation}(...)` : `${ag.name}.${w.factory}(...)`;
  const doc = scenarioDoc(sc, [...(sc.given ? ["Given: an existing aggregate"] : []), `When: ${whenText}`, `Then: ${describeThen(sc.then).join("; ")}`]);
  let call: AggregateCall;
  if (w.kind === "construct") call = { kind: "construct", fields: w.fields };
  else {
    const member = w.kind === "operation" ? ag.operations.find((o) => o.name === w.operation)! : ag.factories.find((f) => f.name === w.factory)!;
    const types = paramTypes(L, ag, member.parameters);
    const sec = L.model.security;
    call = {
      kind: w.kind,
      member: member.name,
      tenant: w.kind === "factory" && isTenantScoped(sec, ag) ? DEFAULT_TENANT_IDS[tenantIdType(sec!)] : undefined,
      args: member.parameters.filter((p) => p.name in w.args).map((p) => ({ name: p.name, value: w.args[p.name]!, type: types.get(p.name)! })),
    };
  }
  const state = sc.then.state && !Array.isArray(sc.then.state) ? sc.then.state : undefined;
  return { doc, given: sc.given?.aggregate, call, raises: sc.then.raises, state };
}

// ---------------------------------------------------------------------------
// Use cases
// ---------------------------------------------------------------------------

export type RefusalKind = "anonymous" | "no-tenant" | "tenant-roles-across-tenants" | "missing-role-or-permission" | "missing-role";

/** A caller a use case refuses before it touches a repository, and the error details it raises. */
export interface UseCaseRefusal {
  readonly kind: RefusalKind;
  readonly doc: string;
  /** null: no principal. */
  readonly principal: ResolvedPrincipal | null;
  readonly error: "Unauthenticated" | "NotAuthorized";
  /** The details after `action`: `error: missing_tenant` (Unauthenticated), or the requirement it names (NotAuthorized). */
  readonly details: { readonly missingTenant?: true; readonly requiredRoles?: string[]; readonly requiredPermissions?: string[] };
}

/**
 * Who runs a use case scenario: no one to pass (no security), a tenant context (an internal use case on tenant data
 * runs in the tenant it is given, as a policy would pass it), no principal, or the scenario's principal.
 */
export type ScenarioCaller =
  | { readonly kind: "none" }
  | { readonly kind: "tenant"; readonly tenant: string }
  | { readonly kind: "anonymous" }
  | { readonly kind: "principal"; readonly principal: ResolvedPrincipal };

export function scenarioCaller(L: ContextView, uc: UseCaseIR, sc: UseCaseScenarioIR): ScenarioCaller {
  const sec = L.model.security;
  const auth = useCaseAuthorization(L, uc);
  if (sec?.tenancy && !auth && useCaseScope(sec, L.ca.ir, uc) === "tenant") return { kind: "tenant", tenant: DEFAULT_TENANT_IDS[tenantIdType(sec)] };
  if (!sec || !auth) return { kind: "none" };
  const principal = scenarioPrincipal(sec, uc, sc);
  return principal.anonymous ? { kind: "anonymous" } : { kind: "principal", principal };
}

/** The refusal tests of a use case (needs a scenario for the command input). */
export function useCaseRefusals(L: ContextView, uc: UseCaseIR): UseCaseRefusal[] {
  const sec = L.model.security;
  const auth = useCaseAuthorization(L, uc);
  if (!sec || !auth || !uc.scenarios[0]) return [];
  const out: UseCaseRefusal[] = [];
  const required = { ...(auth.roles.length ? { requiredRoles: auth.roles } : {}), ...(auth.permissions.length ? { requiredPermissions: auth.permissions } : {}) };
  if (!uc.scenarios.some((s) => s.given.principal?.anonymous)) {
    out.push({ kind: "anonymous", doc: `Without a principal ${uc.name} raises Unauthenticated before it touches a repository.`, principal: null, error: "Unauthenticated", details: {} });
  }
  const scope = useCaseScope(sec, L.ca.ir, uc);
  if (sec.tenancy && scope === "tenant") {
    out.push({
      kind: "no-tenant",
      doc: `A principal whose token names no tenant (and so holds no tenant role) cannot act on tenant data: ${uc.name} raises Unauthenticated (missing_tenant) before it touches a repository.`,
      principal: { ...scenarioPrincipal(sec, uc, { given: {} }), tenant: null },
      error: "Unauthenticated",
      details: { missingTenant: true },
    });
  }
  if (sec.tenancy && scope === "cross_tenant") {
    // Every tenant role, in the caller's own tenant: tenant roles never act across tenants.
    out.push({
      kind: "tenant-roles-across-tenants",
      doc: `A principal holding every tenant role (${roleNames(sec).join(", ")}) but no platform role cannot run cross-tenant ${uc.name}: NotAuthorized before the access is recorded or anything is loaded.`,
      principal: makePrincipal(sec, { roles: [...roleNames(sec)], claims: {} }),
      error: "NotAuthorized",
      details: required,
    });
  } else if (usesPermissions(sec) && (auth.roles.length || auth.permissions.length)) {
    const roles = otherRoles(sec, auth);
    out.push({
      kind: "missing-role-or-permission",
      doc: `A principal with ${roles.length ? `only the other roles (${roles.join(", ")})` : "no role"} lacks ${[...auth.roles, ...auth.permissions].join(" / ")}: ${uc.name} raises NotAuthorized naming the requirement, before it touches a repository.`,
      principal: makePrincipal(sec, { roles, claims: {} }),
      error: "NotAuthorized",
      details: required,
    });
  } else if (auth.roles.length) {
    const roles = otherRoles(sec, auth);
    out.push({
      kind: "missing-role",
      doc: `A principal with ${roles.length ? `only the other roles (${roles.join(", ")})` : "no role"} lacks ${auth.roles.join(" / ")}: ${uc.name} raises NotAuthorized naming the required roles, before it touches a repository.`,
      principal: makePrincipal(sec, { roles, claims: {} }),
      error: "NotAuthorized",
      details: { requiredRoles: auth.roles },
    });
  }
  return out;
}

/**
 * Tenant isolation of a use case (docs/09 §22): the first successful scenario that loads stored data, run by the same
 * principal in another tenant, finds nothing (not found, no existence leak) and commits nothing.
 */
export interface OtherTenantCase {
  readonly scenario: UseCaseScenarioIR;
  /** The aggregate the use case loads first. */
  readonly aggregate: string;
  readonly error: string;
  /** The scenario's principal in another tenant. */
  readonly principal: ResolvedPrincipal;
}

export function otherTenantCase(L: ContextView, uc: UseCaseIR): OtherTenantCase | undefined {
  const sec = L.model.security;
  if (!sec?.tenancy || useCaseScope(sec, L.ca.ir, uc) !== "tenant" || !useCaseAuthorization(L, uc)) return undefined;
  const first = uc.steps[0];
  if (first?.kind !== "load" || !isTenantScoped(sec, L.ca.ir.aggregates.find((a) => a.name === first.aggregate)!)) return undefined;
  const scenario = uc.scenarios.find((s) => !s.then.raises && s.given.aggregates.some((a) => a.type === first.aggregate) && !s.given.principal?.anonymous && s.given.principal?.tenant === undefined);
  if (!scenario) return undefined;
  return { scenario, aggregate: first.aggregate, error: first.notFound ?? "AggregateNotFound", principal: { ...scenarioPrincipal(sec, uc, scenario), tenant: OTHER_TENANT_IDS[tenantIdType(sec)] } };
}

/** The tenant a use case scenario's data lives in: the target tenant of a cross-tenant use case, else the default. */
export function scenarioTenant(L: ContextView, uc: UseCaseIR, sc: UseCaseScenarioIR): string | undefined {
  const tenancy = L.model.security?.tenancy;
  if (!tenancy) return undefined;
  const target = sc.when.input[TENANT_FIELD];
  return principalAuthorize(uc.authorize)?.crossTenant && target !== undefined && target !== null ? String(target) : DEFAULT_TENANT_IDS[tenantIdType(L.model.security!)];
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

/** Field values of every aggregate the context's scenarios mention (for the row mapping tests). */
export function sampleAggregates(L: ContextView): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  for (const q of L.ca.ir.queries ?? []) for (const sc of q.scenarios) for (const a of sc.given.aggregates) if (!out.has(q.from)) out.set(q.from, a.fields);
  for (const uc of L.ca.ir.useCases) for (const sc of uc.scenarios) for (const a of sc.given.aggregates) if (!out.has(a.type)) out.set(a.type, a.fields);
  for (const ag of L.ca.ir.aggregates) for (const sc of ag.scenarios) if (sc.given && !out.has(ag.name)) out.set(ag.name, sc.given.aggregate);
  return out;
}
