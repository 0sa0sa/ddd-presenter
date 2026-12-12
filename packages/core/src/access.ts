/** The access pass: who may run a use case or read an aggregate (authorize, rate limits) and aggregate tenancy. */
import { makeEnv } from "./checker.ts";
import { parseExpr, type Expr } from "./expr.ts";
import { principalAuthorize, TENANT_FIELD, type AggregateIR, type StepIR, type UseCaseIR } from "./ir.ts";
import {
  aggregateScope,
  checkAggregateAuthorize,
  checkRateLimitUse,
  checkRoles,
  checkTenantRateLimit,
  isTenantScoped,
  leadingLoads,
  principalEnv,
  touchedAggregates,
  useCaseScope,
} from "./security.ts";
import { setTyped } from "./typed.ts";
import { T, type Type } from "./types.ts";
import type { ContextValidator } from "./validate.ts";


/** `authorize` / `rate_limit` of an aggregate (its read access); `allow_if` reads the aggregate's fields bare. */
export function checkAggregateAccess(cv: ContextValidator, ag: AggregateIR, types: Map<string, Type>, el: string): void {
  const sec = cv.security;
  if (!sec) return;
  if (!ag.authorize) {
    cv.bag.error("missing-authorize", `Aggregate ${ag.name} declares no authorize; with security declared, reading it is denied until you decide who may`, [...ag.path, "name"], {
      element: el,
      hint: "Add authorize: public, authenticated, or { roles: [...], allow_if: <rule over its fields> }",
    });
    return;
  }
  checkAggregateAuthorize(cv.bag, ag, el);
  const scope = aggregateScope(sec, ag);
  checkRoles(cv.bag, sec, ag.authorize, el, { kind: "aggregate", scope });
  checkRateLimitUse(cv.bag, ag, el);
  checkTenantRateLimit(cv.bag, sec, ag, scope, el);
  const rule = principalAuthorize(ag.authorize);
  if (rule?.allowIf !== undefined) {
    const env = makeEnv(cv.ctx, { self: { name: ag.name, fields: types }, principal: principalEnv(sec) });
    setTyped(rule, { allowIf: cv.expr(rule.allowIf, [...rule.path, "allow_if"], env, T.Boolean, el) });
  }
}

/**
 * `authorize` / `rate_limit` of a use case. Deny by default: with security declared every use case states who may
 * run it. `allow_if` may read the inputs and the variables of the leading load steps (the only steps that run before
 * it), so no generated path changes anything before authorization.
 */
export function checkUseCaseAccess(cv: ContextValidator, uc: UseCaseIR, inputTypes: Map<string, Type>, el: string): void {
  const sec = cv.security;
  if (!sec) return;
  const a = uc.authorize;
  if (!a) {
    cv.bag.error("missing-authorize", `Use case ${uc.name} declares no authorize; with security declared it is denied until you decide who may run it`, [...uc.path, "name"], {
      element: el,
      hint: "Add authorize: public, internal (policies and jobs only), authenticated, or { roles: [...], allow_if: <rule> }",
    });
    return;
  }
  const scope = useCaseScope(sec, cv.ctx, uc);
  const touched = touchedAggregates(uc);
  const isShared = (n: string) => {
    const ag = cv.ctx.aggregates.find((x) => x.name === n);
    return !!ag && !isTenantScoped(sec, ag);
  };
  const sharedSaves = [...touched.saved].filter(isShared);
  checkRoles(cv.bag, sec, a, el, { kind: "use case", scope, writesGlobal: sharedSaves.length > 0 });
  checkRateLimitUse(cv.bag, uc, el);
  checkTenantRateLimit(cv.bag, sec, uc, scope, el);
  if (sec.tenancy) {
    const touchesTenant = [...touched.all].some((n) => cv.ctx.aggregates.some((x) => x.name === n) && !isShared(n));
    if (principalAuthorize(a)?.crossTenant && !touchesTenant) {
      cv.bag.error("invalid-authorize", `Use case ${uc.name} touches no tenant-scoped aggregate, so there is no tenant to act in across tenants`, [...a.path, "cross_tenant"], { element: el, hint: "Remove cross_tenant" });
    }
    if ((scope === "tenant" || scope === "cross_tenant") && sharedSaves.length) {
      cv.bag.error("tenant-writes-global", `Use case ${uc.name} runs in a tenant but saves shared (tenancy: global) data: ${sharedSaves.join(", ")}`, [...uc.path, "name"], {
        element: el,
        hint: "Change shared data in a separate use case limited to platform roles (or internal)",
      });
    }
  }
  const rule = principalAuthorize(a);
  if (rule?.allowIf === undefined) return;
  const leading = leadingLoads(uc.steps);
  const locals = new Map(inputTypes);
  for (const l of leading) {
    if (cv.ctx.aggregates.some((x) => x.name === l.aggregate)) locals.set(l.as, { k: "aggregate", name: l.aggregate });
  }
  const path = [...a.path, "allow_if"];
  // A variable bound later (after a non-load step, by create / let, or inside a branch) is not available yet.
  const later = new Set<string>();
  const collect = (steps: StepIR[]) => {
    for (const s of steps) {
      if ((s.kind === "load" || s.kind === "create") && !locals.has(s.as)) later.add(s.as);
      if (s.kind === "let" && !locals.has(s.name)) later.add(s.name);
      if (s.kind === "if") {
        collect(s.then);
        collect(s.else);
      }
    }
  };
  collect(uc.steps);
  let ast: Expr | undefined;
  try {
    ast = parseExpr(rule.allowIf);
  } catch {
    ast = undefined;
  }
  const used = ast ? [...namesOf(ast)].filter((n) => later.has(n)) : [];
  if (used.length) {
    cv.bag.error("authorize-too-late", `allow_if uses ${used.map((n) => `"${n}"`).join(", ")}, which a later step binds; authorization runs before every step that is not a leading load`, path, {
      element: el,
      hint: "Move the load steps it needs to the start of steps, or check the condition with an if + fail step instead",
    });
    return;
  }
  setTyped(rule, { allowIf: cv.expr(rule.allowIf, path, makeEnv(cv.ctx, { locals, allowReceiverGuards: true, principal: principalEnv(sec) }), T.Boolean, el) });
}

/**
 * Multi-tenancy of an aggregate (docs/09 §22): `tenancy:` needs security.tenancy; tenant_id is the implicit tenant
 * field; shared (global) data cannot point at one tenant's data.
 */
export function checkAggregateTenancy(cv: ContextValidator, ag: AggregateIR, el: string): void {
  const sec = cv.security;
  if (ag.tenancy !== undefined && !sec?.tenancy) {
    cv.bag.error("tenancy-not-declared", "tenancy needs security.tenancy", [...ag.path, "tenancy"], { element: el, hint: "Declare security.tenancy (claim, type) first" });
  }
  if (!sec?.tenancy) return;
  for (const en of [ag, ...ag.entities]) {
    for (const f of en.fields) {
      if (f.name === TENANT_FIELD) {
        cv.bag.error("reserved-name", `"${TENANT_FIELD}" is the implicit tenant field once tenancy is declared`, [...f.path, "name"], {
          element: el,
          hint: "Tenant-scoped aggregates get tenant_id automatically (set from the caller's tenant); remove or rename the field",
        });
      }
    }
  }
  for (const m of [...ag.factories, ...ag.operations]) {
    for (const prm of m.parameters) {
      if (prm.name === TENANT_FIELD) cv.bag.error("reserved-name", `"${TENANT_FIELD}" is set from the caller's tenant, never passed in`, [...prm.path, "name"], { element: el });
    }
    for (const e of m.emits) {
      for (const f of e.fields) {
        if (f.name === TENANT_FIELD) cv.bag.error("reserved-name", `"${TENANT_FIELD}" is added to the events of tenant-scoped aggregates automatically`, f.path, { element: el });
      }
    }
  }
  if (isTenantScoped(sec, ag)) return;
  // Shared data must not reference one tenant's data: every tenant would see the reference.
  for (const en of [ag, ...ag.entities]) {
    for (const f of en.fields) {
      const refs: string[] = [];
      const collect = (x: Type | undefined) => {
        if (!x) return;
        if (x.k === "ref") refs.push(x.target);
        else if (x.k === "optional") collect(x.inner);
        else if (x.k === "list") collect(x.item);
      };
      collect(cv.fieldTypes.get(en.name)?.get(f.name));
      for (const target of refs) {
        const other = cv.ctx.aggregates.find((a) => a.name === target);
        if (other && isTenantScoped(sec, other)) {
          cv.bag.error("global-references-tenant", `Shared aggregate ${ag.name} (tenancy: global) references tenant-scoped ${target}`, [...f.path, "type"], {
            element: el,
            hint: `Make ${ag.name} tenant-scoped, or reference it from the tenant side (a field of ${target} of type Ref[${ag.name}])`,
          });
        }
      }
    }
  }
}

/** Bare names an expression refers to (not member names, not named-argument keys). */
function namesOf(e: Expr, out = new Set<string>()): Set<string> {
  switch (e.t) {
    case "name":
      out.add(e.name);
      break;
    case "member":
      namesOf(e.object, out);
      break;
    case "call":
      namesOf(e.callee, out);
      e.args.forEach((a) => namesOf(a, out));
      e.named?.forEach((a) => namesOf(a.value, out));
      break;
    case "not":
    case "neg":
      namesOf(e.operand, out);
      break;
    case "list":
      e.items.forEach((a) => namesOf(a, out));
      break;
    case "binary":
      namesOf(e.left, out);
      namesOf(e.right, out);
      break;
    case "lit":
      break;
  }
  return out;
}
