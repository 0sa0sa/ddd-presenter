/** The scenario pass: the literal values of aggregate and use case scenarios against the declared types. */
import type { Path } from "./diagnostics.ts";
import type { AggregateIR, AggregateScenarioIR, KnownPrincipalIR, ParameterIR, ScenarioThenIR, UseCaseIR, UseCaseScenarioIR } from "./ir.ts";
import { principalAuthorize, TENANT_FIELD } from "./ir.ts";
import { roleNames, tenantIdType, claimType, requiresPrincipal } from "./security.ts";
import { closest, resolveType, T, typeToString, type Type } from "./types.ts";
import type { ContextValidator } from "./validate.ts";

/** `given.principal` of a use case scenario: declared roles, an id and claims of the declared types. */
export function checkScenarioPrincipal(cv: ContextValidator, uc: UseCaseIR, sc: UseCaseScenarioIR, el: string): void {
  const sec = cv.security;
  if (!sec) return;
  const p = sc.given.principal;
  const needs = requiresPrincipal(uc);
  if (sc.then.raises === "Unauthenticated" && !p?.anonymous) {
    cv.bag.error("invalid-scenario", "Only an anonymous caller (given.principal: null) is Unauthenticated", [...sc.then.path, "raises"], { element: el });
  }
  if (!p) return;
  if (!needs) {
    cv.bag.warning("unused-principal", `Use case ${uc.name} is ${uc.authorize?.kind ?? "not authorized"}: it runs without a principal, so given.principal is ignored`, p.path, { element: el });
    return;
  }
  if (p.anonymous) {
    if (sc.then.raises !== "Unauthenticated") {
      cv.bag.error("invalid-scenario", `${uc.name} needs an authenticated principal; an anonymous caller raises Unauthenticated`, [...sc.then.path], { element: el, hint: "Expect raises: Unauthenticated" });
    }
    return;
  }
  checkGivenPrincipal(cv, p, el);
}

/** A given principal: an id of the declared type, declared roles, declared claims of their types. */
export function checkGivenPrincipal(cv: ContextValidator, p: KnownPrincipalIR, el: string): void {
  const sec = cv.security;
  if (!sec) return;
  if (p.id !== undefined) checkValue(cv, p.id, sec.principal.idType === "UUID" ? T.UUID : T.String, [...p.path, "id"], el);
  if (!sec.tenancy && (p.tenant !== undefined || p.platformRoles !== undefined)) {
    cv.bag.error("tenancy-not-declared", "given.principal.tenant and platform_roles need security.tenancy", p.path, { element: el });
  }
  if (sec.tenancy && p.tenant !== undefined && p.tenant !== null) checkValue(cv, p.tenant, tenantIdType(sec) === "UUID" ? T.UUID : T.String, [...p.path, "tenant"], el);
  const platformNames = sec.platformRoles.map((d) => d.name);
  (p.platformRoles ?? []).forEach((r, i) => {
    if (platformNames.includes(r)) return;
    const s = closest(r, platformNames);
    cv.bag.error("unknown-role", `Unknown platform role "${r}"`, [...p.path, "platform_roles", i], { element: el, hint: s ? `Did you mean "${s}"?` : `Declared platform roles: ${platformNames.join(", ") || "none"}` });
  });
  p.roles.forEach((r, i) => {
    if (!roleNames(sec).includes(r)) {
      const s = closest(r, roleNames(sec));
      cv.bag.error("unknown-role", `Unknown role "${r}"`, [...p.path, "roles", i], { element: el, hint: s ? `Did you mean "${s}"?` : `Declared roles: ${roleNames(sec).join(", ")}` });
    }
  });
  for (const [k, v] of Object.entries(p.claims)) {
    const c = sec.principal.claims.find((x) => x.name === k);
    const t = c ? claimType(c.type) : undefined;
    if (!c) {
      const s = closest(k, sec.principal.claims.map((x) => x.name));
      cv.bag.error("unknown-field", `The principal has no claim "${k}"`, [...p.path, "claims", k], { element: el, hint: s ? `Did you mean "${s}"?` : "Declare it under security.principal.claims" });
    } else if (t) checkValue(cv, v, c.required ? t : { k: "optional", inner: t }, [...p.path, "claims", k], el);
  }
}

/** Checks a literal scenario value against a type. */
export function checkValue(cv: ContextValidator, value: unknown, t: Type, path: Path, el: string, aggregate?: string): void {
  const bad = (msg: string, hint?: string) => cv.bag.error("invalid-scenario-value", msg, path, { element: el, hint });
  if (t.k === "optional") {
    if (value === null) return;
    return checkValue(cv, value, t.inner, path, el, aggregate);
  }
  if (value === null || value === undefined) return bad(`Expected ${typeToString(t)}, got null`);
  switch (t.k) {
    case "primitive":
      switch (t.name) {
        case "String":
          if (typeof value !== "string") bad(`Expected a string, got ${JSON.stringify(value)}`);
          return;
        case "Integer":
          if (typeof value !== "number" || !Number.isInteger(value)) bad(`Expected an integer, got ${JSON.stringify(value)}`);
          return;
        case "Decimal":
          if (!(typeof value === "number" || (typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value)))) bad(`Expected a decimal, got ${JSON.stringify(value)}`);
          return;
        case "Boolean":
          if (typeof value !== "boolean") bad(`Expected true or false, got ${JSON.stringify(value)}`);
          return;
        case "UUID":
          if (typeof value !== "string" || !UUID_RE.test(value)) bad(`Expected a UUID string, got ${JSON.stringify(value)}`);
          return;
        case "DateTime":
          if (typeof value !== "string" || !isDateTime(value)) {
            bad(`Expected a valid ISO-8601 date-time with UTC offset, got ${JSON.stringify(value)}`, 'e.g. "2026-01-01T10:00:00+00:00". A UTC offset is required so comparisons are unambiguous');
          }
          return;
        case "Date":
          if (typeof value !== "string" || !isDate(value)) bad(`Expected a valid date (YYYY-MM-DD), got ${JSON.stringify(value)}`);
          return;
      }
      return;
    case "ref":
      if (typeof value !== "string" || !UUID_RE.test(value)) bad(`Expected a UUID string for Ref[${t.target}]`);
      return;
    case "enum": {
      const en = cv.ctx.enums.find((e) => e.name === t.name)!;
      if (typeof value !== "string" || !en.values.includes(value)) bad(`Expected one of ${en.values.join(", ")} (${t.name}), got ${JSON.stringify(value)}`);
      return;
    }
    case "list":
      if (!Array.isArray(value)) return bad(`Expected a list, got ${JSON.stringify(value)}`);
      value.forEach((v, i) => checkValue(cv, v, t.item, [...path, i], el, aggregate));
      return;
    case "vo":
    case "entity": {
      if (typeof value !== "object" || Array.isArray(value)) return bad(`Expected a mapping for ${t.name}`);
      const fields = cv.fieldTypes.get(t.name) ?? new Map<string, Type>();
      checkRecord(cv, value as Record<string, unknown>, fields, path, el, `${t.name}`, true);
      return;
    }
    default:
      bad(`Values of type ${typeToString(t)} cannot be written in scenarios`);
  }
}

export function checkRecord(cv: ContextValidator, rec: Record<string, unknown>, fields: Map<string, Type>, path: Path, el: string, owner: string, complete: boolean): void {
  for (const [k, v] of Object.entries(rec)) {
    const t = fields.get(k);
    if (!t) {
      if (cv.isBroken(owner, k)) continue;
      const s = closest(k, [...fields.keys()]);
      cv.bag.error("unknown-field", `${owner} has no field "${k}"`, [...path, k], { element: el, hint: s ? `Did you mean "${s}"?` : undefined });
      continue;
    }
    checkValue(cv, v, t, [...path, k], el);
  }
  if (complete) {
    for (const [k, t] of fields) {
      if (t.k !== "optional" && !(k in rec)) {
        cv.bag.error("incomplete-scenario", `Missing value for required field ${owner}.${k}`, path, {
          element: el,
          hint: "Scenarios must state every required value so the expected result is unambiguous",
        });
      }
    }
  }
}

export function checkThenCommon(cv: ContextValidator, then: ScenarioThenIR, el: string, securityErrors = false): void {
  const builtin = ["ConstraintViolation", "AggregateNotFound", ...(securityErrors ? ["NotAuthorized", "Unauthenticated"] : [])];
  if (then.raises !== undefined && !builtin.includes(then.raises)) cv.checkErrorRef(then.raises, [...then.path, "raises"], el);
  const empty = then.raises === undefined && then.state === undefined && then.emits === undefined && !("returns" in then && then.returns);
  if (empty) {
    cv.bag.error("ambiguous-scenario", "then states no expected result", then.path, {
      element: el,
      hint: "Specify at least one of raises, state, emits, returns",
    });
  }
  for (const e of then.emits ?? []) {
    const ev = cv.events.get(e.event);
    if (!ev) {
      cv.bag.error("unknown-event", `Unknown event ${e.event}`, [...e.path], { element: el });
      continue;
    }
    const fm = new Map(ev.fields.map((f) => [f.name, f.type]));
    checkRecord(cv, e.fields, fm, [...e.path, "fields"], el, ev.name, false);
  }
}

export function checkAggregateScenario(cv: ContextValidator, ag: AggregateIR, sc: AggregateScenarioIR): void {
  const el = cv.el(ag.name, `scenario ${sc.name}`);
  cv.checkSnake(sc.name, "Scenario name", [...sc.path, "name"], el);
  const fields = cv.fieldTypes.get(ag.name) ?? new Map<string, Type>();
  if (sc.given) checkRecord(cv, sc.given.aggregate, fields, sc.given.path, el, ag.name, true);
  const w = sc.when;
  if (w.kind === "construct") {
    if (sc.given) cv.bag.error("invalid-scenario", "A construct scenario must not have a given aggregate", sc.given.path, { element: el });
    checkRecord(cv, w.fields, fields, w.path, el, ag.name, true);
  } else {
    const member =
      w.kind === "operation" ? ag.operations.find((o) => o.name === w.operation) : ag.factories.find((f) => f.name === w.factory);
    const mname = w.kind === "operation" ? w.operation : w.factory;
    if (!member) {
      cv.bag.error("unknown-member", `${ag.name} has no ${w.kind} "${mname}"`, [...w.path, w.kind], { element: el });
    } else {
      if (w.kind === "operation" && !sc.given) {
        cv.bag.error("incomplete-scenario", "An operation scenario needs given.aggregate", sc.path, { element: el });
      }
      if (w.kind === "factory" && sc.given) cv.bag.error("invalid-scenario", "A factory scenario must not have a given aggregate", sc.given.path, { element: el });
      const pm = paramTypes(cv, member.parameters, ag.name);
      checkRecord(cv, w.args, pm, [...w.path, "args"], el, `${ag.name}.${mname}`, true);
    }
  }
  const then = sc.then;
  checkThenCommon(cv, then, el);
  if (then.state !== undefined) {
    if (then.raises) cv.bag.error("invalid-scenario", "A failing scenario has no resulting state; remove then.state", [...then.path, "state"], { element: el });
    checkRecord(cv, then.state, fields, [...then.path, "state"], el, ag.name, false);
  }
  if (then.emits && w.kind === "construct" && then.emits.length) {
    cv.bag.error("invalid-scenario", "Direct construction does not emit events; use a factory", [...then.path, "emits"], { element: el });
  }
}

export function paramTypes(cv: ContextValidator, params: ParameterIR[], aggregate?: string): Map<string, Type> {
  const m = new Map<string, Type>();
  for (const p of params) {
    const r = resolveType(p.type, { context: cv.ctx, aggregate });
    if (r.ok) m.set(p.name, p.required ? r.type : { k: "optional", inner: r.type });
  }
  return m;
}

export function checkUseCaseScenario(cv: ContextValidator, uc: UseCaseIR, sc: UseCaseScenarioIR): void {
  const el = cv.el(uc.name, `scenario ${sc.name}`);
  cv.checkSnake(sc.name, "Scenario name", [...sc.path, "name"], el);
  const info = cv.useCases.get(uc.name);
  const g = sc.given;
  if (g.clock !== undefined) checkValue(cv, g.clock, T.DateTime, [...g.path, "clock"], el);
  if (info?.usesClock && g.clock === undefined) {
    cv.bag.error("incomplete-scenario", `Use case ${uc.name} reads clock.now; given.clock is required`, g.path, { element: el });
  }
  g.ids.forEach((id, i) => checkValue(cv, id, T.UUID, [...g.path, "ids", i], el));
  if (info?.usesIds && g.ids.length === 0 && sc.then.raises === undefined) {
    cv.bag.error("incomplete-scenario", `Use case ${uc.name} generates ids; list them in given.ids`, g.path, { element: el });
  }
  for (const a of g.aggregates) {
    const ag = cv.ctx.aggregates.find((x) => x.name === a.type);
    if (!ag) {
      cv.unknownAggregate(a.type, a.path, el);
      continue;
    }
    checkRecord(cv, a.fields, cv.fieldTypes.get(ag.name) ?? new Map(), a.path, el, ag.name, true);
  }
  for (const [name, v] of Object.entries(g.extensions)) {
    const x = cv.ctx.extensionPoints.find((e) => e.name === name);
    if (!x) {
      cv.bag.error("unknown-extension", `Unknown extension point "${name}"`, [...g.path, "extensions", name], { element: el });
      continue;
    }
    const rt = resolveType(x.returns, { context: cv.ctx });
    if (rt.ok) checkValue(cv, v, rt.type, [...g.path, "extensions", name], el);
  }
  for (const name of info?.extensions ?? []) {
    const x = cv.ctx.extensionPoints.find((e) => e.name === name);
    if (x && x.testDefault === undefined && !(name in g.extensions)) {
      cv.bag.error("incomplete-scenario", `Use case ${uc.name} calls extension ${name}; stub it in given.extensions or declare test_default`, g.path, { element: el });
    }
  }
  const inputFields = cv.fieldTypes.get(uc.command) ?? new Map<string, Type>();
  // A cross_tenant use case also takes the target tenant (the implicit tenant_id input).
  const tenancy = cv.security?.tenancy;
  const withTenant = principalAuthorize(uc.authorize)?.crossTenant && tenancy ? new Map([...inputFields, [TENANT_FIELD, tenantIdType(cv.security!) === "UUID" ? T.UUID : T.String]]) : inputFields;
  checkRecord(cv, sc.when.input, withTenant, sc.when.path, el, uc.command, true);
  const then = sc.then;
  checkThenCommon(cv, then, el, !!cv.security && requiresPrincipal(uc));
  checkScenarioPrincipal(cv, uc, sc, el);
  if (then.returns) {
    if (!info?.returnType) cv.bag.error("invalid-scenario", `Use case ${uc.name} returns nothing`, [...then.path, "returns"], { element: el });
    else if (then.raises) cv.bag.error("invalid-scenario", "A failing scenario cannot also expect a return value", [...then.path, "returns"], { element: el });
    else checkValue(cv, then.returns.value, info.returnType, [...then.path, "returns"], el);
  } else if (info?.returnType && then.raises === undefined) {
    cv.bag.warning("unchecked-return", `Scenario does not check the value returned by ${uc.name}`, then.path, { element: el });
  }
  for (const e of then.emits ?? []) {
    if (info && cv.events.has(e.event) && !info.publishes.includes(e.event)) {
      cv.bag.error("invalid-scenario", `Use case ${uc.name} never publishes ${e.event}`, e.path, {
        element: el,
        hint: info.publishes.length ? `It publishes: ${info.publishes.join(", ")}` : "Add a publish or publish_after_commit step",
      });
    }
  }
  if (then.state) {
    for (const s of then.state) {
      const ag = cv.ctx.aggregates.find((x) => x.name === s.aggregate);
      if (!ag) {
        cv.unknownAggregate(s.aggregate, [...s.path, "aggregate"], el);
        continue;
      }
      const fields = cv.fieldTypes.get(ag.name) ?? new Map<string, Type>();
      const idType = fields.get(ag.identity);
      if (idType) checkValue(cv, s.id, idType, [...s.path, "id"], el);
      checkRecord(cv, s.fields, fields, [...s.path, "fields"], el, ag.name, false);
    }
  }
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?(?:Z|[+-](\d{2}):(\d{2}))$/;

/** A real calendar day (`2026-02-30` is not), so a scenario fails here and not when the generated test parses it. */
function isDate(s: string): boolean {
  const m = DATE_RE.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return mo >= 1 && mo <= 12 && d >= 1 && d <= new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

function isDateTime(s: string): boolean {
  const m = DATETIME_RE.exec(s);
  if (!m || !isDate(m[1]!)) return false;
  const [h, mi, sec = "0", oh = "0", om = "0"] = m.slice(2);
  return Number(h) < 24 && Number(mi) < 60 && Number(sec) < 60 && Number(oh) * 60 + Number(om) <= 14 * 60 && Number(om) < 60;
}
