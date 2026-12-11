/**
 * The policies of one context as data both targets render: which handler classes, runner and translator interfaces
 * exist, what each handler depends on, and what its generated test arranges and expects. Nothing here is target syntax.
 */
import { DEFAULT_TENANT_IDS, eventIsTenantScoped, pascal, tenantIdType, type Analysis, type PolicyIR, type ContextAnalysis, type EventInfo, type TExpr, type Type, type UseCaseIR } from "@ddd/core";
import { describeRelationship, policyArgExpr, resolvedPolicies, sampleValue, type ContextView, type ResolvedPolicy } from "./shared.ts";

/** The class or interface names, the same in both targets. */
export const policyClass = (p: PolicyIR) => `${pascal(p.name)}Policy`;
export const runnerName = (uc: UseCaseIR) => `${pascal(uc.name)}Runner`;
export const translatorName = (upstream: string) => `${upstream}Translator`;

/** A constructor dependency of a policy handler and its type. */
export interface PolicyDep {
  readonly dep: "useCase" | "clock" | "ids" | "translator";
  readonly type: string;
}

export interface PolicyPlan extends ResolvedPolicy {
  /** The event comes through an anticorruption layer: a translator rewrites the command. */
  readonly acl: boolean;
  /** The use case works on tenant-scoped data: the policy runs it in the tenant of its event (docs/09 §22). */
  readonly tenant: boolean;
  /** Constructor dependencies, in a stable order (shared with the tests). */
  readonly deps: PolicyDep[];
}

export interface PolicyFilePlan {
  readonly policies: PolicyPlan[];
  /** The use cases the policies run, each once. */
  readonly runners: { readonly useCase: UseCaseIR; readonly tenant: boolean }[];
  /** Anticorruption layers: one translator per upstream context, sorted. */
  readonly upstreams: { readonly context: string; readonly policies: PolicyPlan[] }[];
}

export function policyFilePlan(L: ContextView & { scopeOf(uc: UseCaseIR): string }): PolicyFilePlan | undefined {
  const policies = resolvedPolicies(L).map((r): PolicyPlan => {
    const acl = r.info.crossContext && r.info.relationship?.pattern === "anticorruption_layer";
    const deps: PolicyDep[] = [{ dep: "useCase", type: runnerName(r.useCase) }];
    if (r.info.usesClock) deps.push({ dep: "clock", type: "Clock" });
    if (r.info.usesIds) deps.push({ dep: "ids", type: "IdGenerator" });
    if (acl) deps.push({ dep: "translator", type: translatorName(r.info.event.context) });
    return { ...r, acl, tenant: L.scopeOf(r.useCase) === "tenant", deps };
  });
  if (!policies.length) return undefined;
  const runners = [...new Map(policies.map((r) => [r.useCase.name, { useCase: r.useCase, tenant: r.tenant }])).values()];
  const upstreams = [...new Set(policies.filter((r) => r.acl).map((r) => r.info.event.context))]
    .sort()
    .map((context) => ({ context, policies: policies.filter((r) => r.acl && r.info.event.context === context) }));
  return { policies, runners, upstreams };
}

/** The model's args as written (`input=expression`), inputs without an arg left out. */
function argsText(r: ResolvedPolicy): string[] {
  return r.useCase.input.filter((f) => r.policy.args[f.name] !== undefined).map((f) => `${f.name}=${r.policy.args[f.name]}`);
}

/** The handler class's doc; `translatedBy` is the target's name of the translator method. */
export function policyDoc(r: PolicyPlan, translatedBy: string | undefined): string {
  const args = argsText(r);
  return [
    r.policy.description ?? `Policy ${r.policy.name}.`,
    "",
    `When: ${r.info.crossContext ? `${r.info.event.context}.` : ""}${r.info.event.name} (${describeRelationship(r.info.relationship, r.info)})`,
    `Run: ${r.useCase.name}`,
    ...(args.length ? [`Args: ${args.join(", ")}`] : []),
    ...(translatedBy ? [`Translated by: ${translatedBy}`] : []),
    ...(r.tenant ? ["Tenant: the event's (the use case runs in the tenant the event belongs to)"] : []),
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Generated tests
// ---------------------------------------------------------------------------

export const POLICY_SAMPLE_NOW = "2026-01-01T10:00:00+00:00";
const SAMPLE_ID = "00000000-0000-0000-0000-00000000e001";

/** What the test expects in one field of the command: a value of the sample event, a generated id, or the expression re-emitted. */
export type PolicyExpected =
  | { readonly kind: "sample"; readonly value: unknown; readonly type: Type }
  | { readonly kind: "id"; readonly id: string }
  | { readonly kind: "expr"; readonly expr: TExpr };

export interface PolicyTestCase {
  readonly policy: PolicyPlan;
  /** The context that publishes the event. */
  readonly upstream: ContextAnalysis;
  readonly event: EventInfo;
  /** The sample event's fields. */
  readonly sample: Record<string, unknown>;
  /** The ids the sequential generator hands out (a clock-using policy reads POLICY_SAMPLE_NOW). */
  readonly ids: string[];
  /** The tenant the event carries (tenant-scoped events). */
  readonly tenantId: string | undefined;
  readonly expected: { readonly input: string; readonly value: PolicyExpected }[];
  /** How many policies consume the same event type: every sample of it reaches each of them. */
  readonly sameType: number;
}

export function policyTestCase(L: ContextView, analysis: Analysis, all: PolicyPlan[], r: PolicyPlan): PolicyTestCase {
  const upstream = analysis.contexts.get(r.info.event.context)!;
  const event = upstream.events.get(r.info.event.name)!;
  const fieldTypes = (owner: string) => upstream.fieldTypes.get(owner) ?? new Map<string, Type>();
  const enumValues = (e: string) => upstream.ir.enums.find((x) => x.name === e)?.values ?? [];
  const sample: Record<string, unknown> = {};
  for (const f of event.fields) sample[f.name] = sampleValue(f.type, f.name, fieldTypes, enumValues);
  const mapped = r.useCase.input.filter((f) => r.policy.args[f.name] !== undefined).map((f) => ({ input: f.name, expr: policyArgExpr(L, r.policy, f.name) }));

  const ids: string[] = [];
  if (r.info.usesIds) {
    const n = mapped.filter((m) => m.expr.t === "port").length || 1;
    for (let i = 0; i < n; i++) ids.push(SAMPLE_ID.slice(0, -1) + String(i + 1));
  }
  const sec = L.model.security;
  const tenantId = eventIsTenantScoped(sec, upstream.ir, event.sources) ? DEFAULT_TENANT_IDS[tenantIdType(sec!)] : undefined;

  // Expected command fields: event paths navigate the sample; ports and literals are re-emitted.
  let idIndex = 0;
  const expected = mapped.map(({ input, expr: e }) => {
    if (e.t === "field" || (e.t === "local" && e.name === "event")) {
      const segs: string[] = [];
      for (let x: TExpr | undefined = e; x && x.t === "field"; x = x.owner) segs.unshift(x.name);
      let v: unknown = sample;
      for (const s of segs) v = (v as Record<string, unknown>)[s];
      return { input, value: { kind: "sample", value: v, type: e.type } as const };
    }
    if (e.t === "port" && e.port === "ids") return { input, value: { kind: "id", id: ids[idIndex++]! } as const };
    return { input, value: { kind: "expr", expr: e } as const };
  });
  const sameType = all.filter((x) => x.info.event.context === r.info.event.context && x.info.event.name === r.info.event.name).length;
  return { policy: r, upstream, event, sample, ids, tenantId, expected, sameType };
}

/** The doc of a policy's test. */
export function policyTestDoc(r: ResolvedPolicy): string {
  const p = r.policy;
  return [
    p.description ?? `Policy ${p.name}.`,
    "",
    `Given: a ${r.info.crossContext ? `${r.info.event.context}.` : ""}${r.info.event.name} event`,
    "When: the policy handles it",
    `Then: ${r.useCase.name} runs once with the input mapped from the event`,
  ].join("\n");
}
