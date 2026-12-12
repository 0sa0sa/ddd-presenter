import { LineCounter, parseDocument, isMap, isNode, isScalar, isSeq, visit, type Document, type Node } from "yaml";
import { DiagnosticBag, type Diagnostic, type Path } from "./diagnostics.ts";
import type {
  AggregateIR,
  AggregateScenarioIR,
  AuthorizeIR,
  CheckTiming,
  Constraints,
  ContextIR,
  EntityIR,
  EnumIR,
  ErrorIR,
  EventEmissionIR,
  ExtensionPointIR,
  FactoryIR,
  FieldIR,
  InvariantIR,
  ModelIR,
  NormalizeStep,
  OperationIR,
  ParameterIR,
  PolicyIR,
  RelationshipIR,
  RelationshipPattern,
  RateLimitIR,
  RoleDefIR,
  TenancyIR,
  AggregateTenancy,
  ScenarioPrincipalIR,
  AggregateThenIR,
  UseCaseThenIR,
  SecurityIR,
  StateGuardIR,
  StepIR,
  UseCaseIR,
  UseCaseScenarioIR,
  ValueObjectIR,
} from "./ir.ts";
import {
  DEFAULT_MAX_PAGE_SIZE,
  DEFAULT_MIN_SIMILARITY,
  DEFAULT_PAGE_SIZE,
  QUERY_OPS,
  RELEVANCE,
  SEARCH_MODES,
  type QueryFilterIR,
  type QueryIR,
  type QueryOp,
  type QueryScenarioIR,
  type QuerySearchIR,
  type SearchMode,
} from "./ir.ts";
import { AGGREGATE_TENANCIES, API_CLIENTS, AUTH_SCHEMES, DEFAULT_CHECK_ON, GENERATION_TARGETS, TENANT_ID_TYPES, TENANT_ISOLATIONS, RATE_LIMIT_KEYS, RATE_LIMIT_UNITS, type ApiSettings, RELATIONSHIP_PATTERNS, SCHEMA_VERSION, SUBDOMAIN_KINDS, TEST_RUNNERS, type SubdomainKind } from "./ir.ts";

export interface ParseResult {
  model?: ModelIR;
  diagnostics: Diagnostic[];
  /** Resolves a YAML path to a 1-based line/column. */
  locate: (path: Path) => { line: number; column: number } | undefined;
  /** Character offsets [start, end) of the YAML node at `path` (value node), if it exists. */
  rangeOf: (path: Path) => [number, number] | undefined;
  /** Offsets [start, end) of the key scalar for a mapping entry at `path`, if it exists. */
  keyRangeOf: (path: Path) => [number, number] | undefined;
}

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Structural reader: turns loosely-typed YAML data into IR, reporting shape errors with paths. */
export class Reader {
  constructor(readonly bag: DiagnosticBag) {}

  obj(value: unknown, path: Path, what: string): Obj | undefined {
    if (isObj(value)) return value;
    this.bag.error("invalid-shape", `${what} must be a mapping`, path);
    return undefined;
  }

  keys(o: Obj, allowed: readonly string[], path: Path, what: string): void {
    for (const k of Object.keys(o)) {
      if (!allowed.includes(k)) {
        this.bag.error("unknown-key", `Unknown key "${k}" in ${what}`, [...path, k], {
          hint: `Allowed keys: ${allowed.join(", ")}`,
        });
      }
    }
  }

  str(o: Obj, key: string, path: Path, required: boolean): string | undefined {
    const v = o[key];
    if (v === undefined || v === null) {
      if (required) this.bag.error("missing-key", `Missing required key "${key}"`, path);
      return undefined;
    }
    if (typeof v === "string") return v;
    if (typeof v === "number" || typeof v === "boolean") return String(v);
    this.bag.error("invalid-shape", `"${key}" must be a string`, [...path, key]);
    return undefined;
  }

  bool(o: Obj, key: string, path: Path, fallback: boolean): boolean {
    const v = o[key];
    if (v === undefined || v === null) return fallback;
    if (typeof v === "boolean") return v;
    this.bag.error("invalid-shape", `"${key}" must be true or false`, [...path, key]);
    return fallback;
  }

  list(o: Obj, key: string, path: Path): { value: unknown; path: Path }[] {
    const v = o[key];
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v)) {
      this.bag.error("invalid-shape", `"${key}" must be a list`, [...path, key]);
      return [];
    }
    return v.map((value, i) => ({ value, path: [...path, key, i] }));
  }

  strList(o: Obj, key: string, path: Path): string[] {
    return this.list(o, key, path).flatMap(({ value, path: p }) => {
      if (typeof value === "string") return [value];
      if (typeof value === "number" || typeof value === "boolean") return [String(value)];
      this.bag.error("invalid-shape", `Items of "${key}" must be strings`, p);
      return [];
    });
  }

  /** `key: { name: expr }` mapping whose values are expressions (strings/scalars). */
  exprMap(o: Obj, key: string, path: Path): Record<string, string> {
    const v = o[key];
    if (v === undefined || v === null) return {};
    const m = this.obj(v, [...path, key], `"${key}"`);
    if (!m) return {};
    const out: Record<string, string> = {};
    for (const [k, val] of Object.entries(m)) {
      const e = exprText(val);
      if (e !== undefined) out[k] = e;
      else this.bag.error("invalid-shape", `"${key}.${k}" must be an expression string`, [...path, key, k]);
    }
    return out;
  }

  /**
   * A single expression value (scalar, or a YAML list such as `[]`). `nullLiteral: false` reads an empty value
   * (`when:`) as absent, for positions where the null literal could never be meant.
   */
  expr(o: Obj, key: string, path: Path, required: boolean, nullLiteral = true): string | undefined {
    const v = o[key];
    if (v === undefined || (v === null && !nullLiteral)) {
      if (required) this.bag.error("missing-key", `Missing required key "${key}"`, path);
      return undefined;
    }
    const e = exprText(v);
    if (e === undefined) this.bag.error("invalid-shape", `"${key}" must be an expression string`, [...path, key]);
    return e;
  }

  dataMap(o: Obj, key: string, path: Path): Record<string, unknown> {
    const v = o[key];
    if (v === undefined || v === null) return {};
    return this.obj(v, [...path, key], `"${key}"`) ?? {};
  }
}

/**
 * Expression source of a YAML value. A YAML list (`lines: []`, `tags: [a, b]`) is read as a list
 * literal so the empty list needs no quotes; its items are expressions.
 */
function exprText(v: unknown): string | undefined {
  if (typeof v === "number") return numberText(v);
  if (typeof v === "string" || typeof v === "boolean") return String(v);
  if (v === null) return "null";
  if (Array.isArray(v)) {
    const items = v.map(exprText);
    return items.every((x) => x !== undefined) ? `[${items.join(", ")}]` : undefined;
  }
  return undefined;
}

/**
 * Expression text of a YAML number, never in exponent form (`0.0000001`, not `1e-7`), which the expression
 * language has no syntax for. Integers beyond 2^53 are already rounded by YAML; the expression lexer rejects them.
 */
function numberText(n: number): string {
  if (Number.isInteger(n)) return BigInt(n).toString();
  const s = String(n);
  const m = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/.exec(s);
  if (!m) return s;
  const [, sign, int, frac = "", exp] = m;
  const digits = int! + frac;
  const point = int!.length + Number(exp);
  if (point <= 0) return `${sign}0.${"0".repeat(-point)}${digits}`;
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

const CONSTRAINT_KEYS = [
  "min_length",
  "max_length",
  "pattern",
  "min",
  "max",
  "max_digits",
  "decimal_places",
  "min_items",
  "max_items",
] as const;

function readConstraints(r: Reader, o: Obj, path: Path): Constraints {
  const raw = o.constraints;
  if (raw === undefined || raw === null) return {};
  const c = r.obj(raw, [...path, "constraints"], "constraints");
  if (!c) return {};
  r.keys(c, CONSTRAINT_KEYS, [...path, "constraints"], "constraints");
  const out: Constraints = {};
  for (const k of CONSTRAINT_KEYS) {
    const v = c[k];
    if (v === undefined) continue;
    if (k === "pattern") {
      if (typeof v === "string") out.pattern = v;
      else r.bag.error("invalid-shape", "pattern must be a string", [...path, "constraints", k]);
    } else if (typeof v === "number" && Number.isFinite(v)) {
      out[k] = v;
    } else {
      r.bag.error("invalid-shape", `${k} must be a number`, [...path, "constraints", k]);
    }
  }
  return out;
}

function readField(r: Reader, value: unknown, path: Path): FieldIR | undefined {
  const o = r.obj(value, path, "field");
  if (!o) return undefined;
  r.keys(o, ["name", "type", "required", "description", "constraints", "number"], path, "field");
  const name = r.str(o, "name", path, true);
  if (Array.isArray(o.type)) {
    r.bag.error("invalid-shape", "Type expressions with brackets must be quoted in YAML", [...path, "type"], {
      hint: 'Write type: "List[EmailAddress]" — inside { ... } an unquoted [ starts a YAML list',
    });
    return undefined;
  }
  const type = r.str(o, "type", path, true);
  if (!name || !type) return undefined;
  let number: number | undefined;
  if (o.number !== undefined && o.number !== null) {
    if (typeof o.number === "number" && Number.isSafeInteger(o.number)) number = o.number;
    else r.bag.error("invalid-shape", '"number" must be a whole number', [...path, "number"]);
  }
  return {
    name,
    type,
    required: r.bool(o, "required", path, true),
    description: r.str(o, "description", path, false),
    constraints: readConstraints(r, o, path),
    ...(number !== undefined ? { number } : {}),
    path,
  };
}

function readFields(r: Reader, o: Obj, key: string, path: Path): FieldIR[] {
  return r.list(o, key, path).flatMap(({ value, path: p }) => readField(r, value, p) ?? []);
}

function readParameters(r: Reader, o: Obj, path: Path): ParameterIR[] {
  return r.list(o, "parameters", path).flatMap(({ value, path: p }) => {
    const po = r.obj(value, p, "parameter");
    if (!po) return [];
    r.keys(po, ["name", "type", "required", "description"], p, "parameter");
    const name = r.str(po, "name", p, true);
    const type = r.str(po, "type", p, true);
    if (!name || !type) return [];
    return [{ name, type, required: r.bool(po, "required", p, true), description: r.str(po, "description", p, false), path: p }];
  });
}

function readInvariants(r: Reader, o: Obj, path: Path): InvariantIR[] {
  return r.list(o, "invariants", path).flatMap(({ value, path: p }) => {
    const io = r.obj(value, p, "invariant");
    if (!io) return [];
    r.keys(io, ["name", "description", "expression", "error", "check_on"], p, "invariant");
    const name = r.str(io, "name", p, true);
    const expression = r.expr(io, "expression", p, true, false);
    const error = r.str(io, "error", p, true);
    if (!name || !expression || !error) return [];
    const checkOnRaw = io.check_on === undefined ? DEFAULT_CHECK_ON : r.strList(io, "check_on", p);
    if (Array.isArray(io.check_on) && io.check_on.length === 0) r.bag.error("invalid-value", "check_on must list at least one timing", [...p, "check_on"]);
    const timings: CheckTiming[] = [];
    checkOnRaw.forEach((t, i) => {
      if (t === "construct" || t === "transition") {
        if (!timings.includes(t)) timings.push(t);
      } else {
        r.bag.error("invalid-value", `check_on must be "construct" or "transition", got "${t}"`, [...p, "check_on", i]);
      }
    });
    // No valid timing is an error above; the invariant keeps the default so that it is still checked as a rule.
    const checkOn: InvariantIR["checkOn"] = timings.length ? (timings as InvariantIR["checkOn"]) : [...DEFAULT_CHECK_ON];
    return [{ name, description: r.str(io, "description", p, false), expression, error, checkOn, path: p }];
  });
}

function readEmits(r: Reader, o: Obj, path: Path): EventEmissionIR[] {
  return r.list(o, "emits", path).flatMap(({ value, path: p }) => {
    const eo = r.obj(value, p, "event emission");
    if (!eo) return [];
    r.keys(eo, ["name", "fields", "when"], p, "event emission");
    const name = r.str(eo, "name", p, true);
    if (!name) return [];
    const fields = r.list(eo, "fields", p).flatMap(({ value: fv, path: fp }) => {
      if (typeof fv === "string") return [{ name: fv, path: fp }];
      const fo = r.obj(fv, fp, "event field");
      if (!fo) return [];
      r.keys(fo, ["name", "value"], fp, "event field");
      const fname = r.str(fo, "name", fp, true);
      if (!fname) return [];
      return [{ name: fname, value: r.expr(fo, "value", fp, false), path: fp }];
    });
    return [{ name, fields, when: r.expr(eo, "when", p, false, false), path: p }];
  });
}

function readRequire(r: Reader, o: Obj, path: Path): string[] {
  const v = o.require;
  if (typeof v === "string") return [v];
  return r.strList(o, "require", path);
}

function readEntity(r: Reader, o: Obj, path: Path, extraKeys: readonly string[]): EntityIR | undefined {
  r.keys(o, ["name", "description", "identity", "fields", "invariants", ...extraKeys], path, "entity");
  const name = r.str(o, "name", path, true);
  const identity = r.str(o, "identity", path, true);
  if (!name || !identity) return undefined;
  return {
    name,
    description: r.str(o, "description", path, false),
    identity,
    fields: readFields(r, o, "fields", path),
    invariants: readInvariants(r, o, path),
    path,
  };
}

function readThen(r: Reader, value: unknown, path: Path, useCase: false): AggregateThenIR;
function readThen(r: Reader, value: unknown, path: Path, useCase: true): UseCaseThenIR;
function readThen(r: Reader, value: unknown, path: Path, useCase: boolean): AggregateThenIR | UseCaseThenIR {
  const then: { path: Path; raises?: string; returns?: { value: unknown }; state?: AggregateThenIR["state"] | UseCaseThenIR["state"]; emits?: AggregateThenIR["emits"] } = { path };
  const o = r.obj(value, path, "then");
  if (!o) return then as AggregateThenIR | UseCaseThenIR;
  r.keys(o, useCase ? ["raises", "state", "emits", "returns"] : ["raises", "state", "emits"], path, "then");
  then.raises = r.str(o, "raises", path, false);
  if (useCase && "returns" in o) then.returns = { value: o.returns };
  if (o.state !== undefined) {
    if (useCase) {
      then.state = r.list(o, "state", path).flatMap(({ value: sv, path: sp }) => {
        const so = r.obj(sv, sp, "expected state");
        if (!so) return [];
        r.keys(so, ["aggregate", "id", "fields"], sp, "expected state");
        const aggregate = r.str(so, "aggregate", sp, true);
        if (!aggregate) return [];
        if (so.id === undefined) r.bag.error("missing-key", 'Missing required key "id"', sp);
        return [{ aggregate, id: so.id, fields: r.dataMap(so, "fields", sp), path: sp }];
      });
    } else {
      then.state = r.dataMap(o, "state", path);
    }
  }
  if (o.emits !== undefined) {
    then.emits = r.list(o, "emits", path).flatMap(({ value: ev, path: ep }) => {
      if (typeof ev === "string") return [{ event: ev, fields: {}, path: ep }];
      const eo = r.obj(ev, ep, "expected event");
      if (!eo) return [];
      r.keys(eo, ["event", "fields"], ep, "expected event");
      const event = r.str(eo, "event", ep, true);
      if (!event) return [];
      return [{ event, fields: r.dataMap(eo, "fields", ep), path: ep }];
    });
  }
  return then as AggregateThenIR | UseCaseThenIR;
}

function readAggregateScenario(r: Reader, value: unknown, path: Path): AggregateScenarioIR | undefined {
  const o = r.obj(value, path, "scenario");
  if (!o) return undefined;
  r.keys(o, ["name", "description", "given", "when", "then"], path, "scenario");
  const name = r.str(o, "name", path, true);
  if (!name) return undefined;
  let given: AggregateScenarioIR["given"];
  if (o.given !== undefined) {
    const go = r.obj(o.given, [...path, "given"], "given");
    if (go) {
      r.keys(go, ["aggregate"], [...path, "given"], "given");
      given = { aggregate: r.dataMap(go, "aggregate", [...path, "given"]), path: [...path, "given", "aggregate"] };
    }
  }
  const wpath = [...path, "when"];
  const wo = o.when === undefined ? undefined : r.obj(o.when, wpath, "when");
  if (!wo) {
    if (o.when === undefined) r.bag.error("missing-key", 'Missing required key "when"', path);
    return undefined;
  }
  r.keys(wo, ["construct", "operation", "factory", "args"], wpath, "when");
  let when: AggregateScenarioIR["when"] | undefined;
  if (wo.construct !== undefined) {
    when = { kind: "construct", fields: r.dataMap(wo, "construct", wpath), path: [...wpath, "construct"] };
  } else if (wo.operation !== undefined) {
    const operation = r.str(wo, "operation", wpath, true);
    const args = r.dataMap(wo, "args", wpath);
    if (operation !== undefined) when = { kind: "operation", operation, args, path: wpath };
  } else if (wo.factory !== undefined) {
    const factory = r.str(wo, "factory", wpath, true);
    const args = r.dataMap(wo, "args", wpath);
    if (factory !== undefined) when = { kind: "factory", factory, args, path: wpath };
  } else {
    r.bag.error("invalid-scenario", 'when must contain one of "construct", "operation" or "factory"', wpath);
    return undefined;
  }
  if (o.then === undefined) r.bag.error("missing-key", 'Missing required key "then"', path);
  const description = r.str(o, "description", path, false);
  const then = readThen(r, o.then ?? {}, [...path, "then"], false);
  return when ? { name, description, given, when, then, path } : undefined;
}

function readAggregate(r: Reader, value: unknown, path: Path): AggregateIR | undefined {
  const o = r.obj(value, path, "aggregate");
  if (!o) return undefined;
  const base = readEntity(r, o, path, ["entities", "state_guards", "factories", "operations", "scenarios", "authorize", "rate_limit", "tenancy"]);
  if (!base) return undefined;
  const entities = r.list(o, "entities", path).flatMap(({ value: ev, path: ep }) => {
    const eo = r.obj(ev, ep, "entity");
    return eo ? readEntity(r, eo, ep, []) ?? [] : [];
  });
  const stateGuards: StateGuardIR[] = r.list(o, "state_guards", path).flatMap(({ value: gv, path: gp }) => {
    const go = r.obj(gv, gp, "state guard");
    if (!go) return [];
    r.keys(go, ["name", "description", "parameters", "expression", "error"], gp, "state guard");
    const name = r.str(go, "name", gp, true);
    const expression = r.expr(go, "expression", gp, true, false);
    const error = r.str(go, "error", gp, true);
    if (!name || !expression || !error) return [];
    return [{ name, description: r.str(go, "description", gp, false), parameters: readParameters(r, go, gp), expression, error, path: gp }];
  });
  const factories: FactoryIR[] = r.list(o, "factories", path).flatMap(({ value: fv, path: fp }) => {
    const fo = r.obj(fv, fp, "factory");
    if (!fo) return [];
    r.keys(fo, ["name", "description", "parameters", "require", "fields", "emits"], fp, "factory");
    const name = r.str(fo, "name", fp, true);
    if (!name) return [];
    return [
      {
        name,
        description: r.str(fo, "description", fp, false),
        parameters: readParameters(r, fo, fp),
        require: readRequire(r, fo, fp),
        fields: r.exprMap(fo, "fields", fp),
        emits: readEmits(r, fo, fp),
        path: fp,
      },
    ];
  });
  const operations: OperationIR[] = r.list(o, "operations", path).flatMap(({ value: ov, path: op }) => {
    const oo = r.obj(ov, op, "operation");
    if (!oo) return [];
    r.keys(oo, ["name", "description", "parameters", "require", "changes", "emits"], op, "operation");
    const name = r.str(oo, "name", op, true);
    if (!name) return [];
    return [
      {
        name,
        description: r.str(oo, "description", op, false),
        parameters: readParameters(r, oo, op),
        require: readRequire(r, oo, op),
        changes: r.exprMap(oo, "changes", op),
        emits: readEmits(r, oo, op),
        path: op,
      },
    ];
  });
  const scenarios = r.list(o, "scenarios", path).flatMap(({ value: sv, path: sp }) => readAggregateScenario(r, sv, sp) ?? []);
  const tenancy = r.str(o, "tenancy", path, false);
  if (tenancy !== undefined && !(AGGREGATE_TENANCIES as readonly string[]).includes(tenancy)) {
    r.bag.error("invalid-value", `Unknown aggregate tenancy "${tenancy}"`, [...path, "tenancy"], { hint: "Use tenant (rows belong to one tenant; the default with security.tenancy) or global (shared reference data)" });
  }
  const t = tenancy === "tenant" || tenancy === "global" ? { tenancy: tenancy as AggregateTenancy } : {};
  return { ...base, entities, stateGuards, factories, operations, scenarios, ...readAccess(r, o, path), ...t };
}

function readSteps(r: Reader, items: { value: unknown; path: Path }[]): StepIR[] {
  const steps: StepIR[] = [];
  for (const { value, path } of items) {
    const o = r.obj(value, path, "step");
    if (!o) continue;
    const keys = Object.keys(o);
    if (keys.length !== 1) {
      r.bag.error("invalid-step", "A step must have exactly one key (load, create, invoke, save, publish, publish_after_commit, if, let, fail, return)", path);
      continue;
    }
    const kind = keys[0]!;
    const body = o[kind];
    const bpath = [...path, kind];
    switch (kind) {
      case "load": {
        const b = r.obj(body, bpath, "load step");
        if (!b) break;
        r.keys(b, ["aggregate", "by", "as", "not_found"], bpath, "load step");
        const aggregate = r.str(b, "aggregate", bpath, true);
        const by = r.str(b, "by", bpath, true);
        const as = r.str(b, "as", bpath, true);
        if (aggregate && by && as) steps.push({ kind: "load", aggregate, by, as, notFound: r.str(b, "not_found", bpath, false), path: bpath });
        break;
      }
      case "create": {
        const b = r.obj(body, bpath, "create step");
        if (!b) break;
        r.keys(b, ["aggregate", "factory", "as", "args"], bpath, "create step");
        const aggregate = r.str(b, "aggregate", bpath, true);
        const factory = r.str(b, "factory", bpath, true);
        const as = r.str(b, "as", bpath, true);
        if (aggregate && factory && as) steps.push({ kind: "create", aggregate, factory, as, args: r.exprMap(b, "args", bpath), path: bpath });
        break;
      }
      case "invoke": {
        const b = r.obj(body, bpath, "invoke step");
        if (!b) break;
        r.keys(b, ["target", "operation", "args"], bpath, "invoke step");
        const target = r.str(b, "target", bpath, true);
        const operation = r.str(b, "operation", bpath, true);
        if (target && operation) steps.push({ kind: "invoke", target, operation, args: r.exprMap(b, "args", bpath), path: bpath });
        break;
      }
      case "save":
      case "publish":
      case "publish_after_commit":
      case "fail": {
        if (typeof body !== "string") {
          r.bag.error("invalid-shape", `"${kind}" step takes a name`, bpath);
          break;
        }
        if (kind === "save") steps.push({ kind: "save", target: body, path: bpath });
        else if (kind === "fail") steps.push({ kind: "fail", error: body, path: bpath });
        else steps.push({ kind: "publish", event: body, afterCommit: kind === "publish_after_commit", path: bpath });
        break;
      }
      case "return": {
        const value = exprText(body);
        if (value === undefined) {
          r.bag.error("invalid-shape", '"return" step takes an expression', bpath);
          break;
        }
        steps.push({ kind: "return", value, path: bpath });
        break;
      }
      case "let": {
        const b = r.obj(body, bpath, "let step");
        if (!b) break;
        r.keys(b, ["name", "value"], bpath, "let step");
        const name = r.str(b, "name", bpath, true);
        const value = r.expr(b, "value", bpath, true);
        if (name && value !== undefined) steps.push({ kind: "let", name, value, path: bpath });
        break;
      }
      case "if": {
        const b = r.obj(body, bpath, "if step");
        if (!b) break;
        r.keys(b, ["condition", "then", "else"], bpath, "if step");
        const condition = r.expr(b, "condition", bpath, true, false);
        if (!condition) break;
        steps.push({
          kind: "if",
          condition,
          then: readSteps(r, r.list(b, "then", bpath)),
          else: readSteps(r, r.list(b, "else", bpath)),
          path: bpath,
        });
        break;
      }
      default:
        r.bag.error("invalid-step", `Unknown step "${kind}"`, [...path, kind], {
          hint: "Use one of load, create, invoke, save, publish, publish_after_commit, if, let, fail, return",
        });
    }
  }
  return steps;
}

function readUseCaseScenario(r: Reader, value: unknown, path: Path): UseCaseScenarioIR | undefined {
  const o = r.obj(value, path, "scenario");
  if (!o) return undefined;
  r.keys(o, ["name", "description", "given", "when", "then"], path, "scenario");
  const name = r.str(o, "name", path, true);
  if (!name) return undefined;
  const gpath = [...path, "given"];
  const go = o.given === undefined ? {} : r.obj(o.given, gpath, "given") ?? {};
  r.keys(go, ["clock", "ids", "aggregates", "extensions", "principal"], gpath, "given");
  const principal = readScenarioPrincipal(r, go, gpath);
  const aggregates = r.list(go, "aggregates", gpath).flatMap(({ value: av, path: ap }) => {
    const ao = r.obj(av, ap, "given aggregate");
    if (!ao) return [];
    r.keys(ao, ["type", "fields"], ap, "given aggregate");
    const type = r.str(ao, "type", ap, true);
    if (!type) return [];
    return [{ type, fields: r.dataMap(ao, "fields", ap), path: [...ap, "fields"] }];
  });
  const wpath = [...path, "when"];
  const wo = o.when === undefined ? undefined : r.obj(o.when, wpath, "when");
  if (!wo) {
    if (o.when === undefined) r.bag.error("missing-key", 'Missing required key "when"', path);
    return undefined;
  }
  r.keys(wo, ["input"], wpath, "when");
  if (o.then === undefined) r.bag.error("missing-key", 'Missing required key "then"', path);
  return {
    name,
    description: r.str(o, "description", path, false),
    given: {
      clock: r.str(go, "clock", gpath, false),
      ids: r.strList(go, "ids", gpath),
      aggregates,
      extensions: r.dataMap(go, "extensions", gpath),
      ...(principal ? { principal } : {}),
      path: gpath,
    },
    when: { input: r.dataMap(wo, "input", wpath), path: [...wpath, "input"] },
    then: readThen(r, o.then ?? {}, [...path, "then"], true),
    path,
  };
}

function readUseCase(r: Reader, value: unknown, path: Path): UseCaseIR | undefined {
  const o = r.obj(value, path, "use case");
  if (!o) return undefined;
  r.keys(
    o,
    ["name", "description", "actor", "command", "input", "transaction", "idempotency_key", "retry", "authorize", "rate_limit", "steps", "scenarios"],
    path,
    "use case",
  );
  const name = r.str(o, "name", path, true);
  const command = r.str(o, "command", path, true);
  if (!name || !command) return undefined;
  const transaction = r.str(o, "transaction", path, false) ?? "required";
  if (transaction !== "required" && transaction !== "none") {
    r.bag.error("invalid-value", `transaction must be "required" or "none"`, [...path, "transaction"]);
  }
  return {
    name,
    description: r.str(o, "description", path, false),
    actor: r.str(o, "actor", path, false),
    command,
    input: readFields(r, o, "input", path),
    transaction: transaction === "none" ? "none" : "required",
    idempotencyKey: r.str(o, "idempotency_key", path, false),
    retry: r.bool(o, "retry", path, false),
    steps: readSteps(r, r.list(o, "steps", path)),
    scenarios: r.list(o, "scenarios", path).flatMap(({ value: sv, path: sp }) => readUseCaseScenario(r, sv, sp) ?? []),
    ...readAccess(r, o, path),
    path,
  };
}

function readContext(r: Reader, value: unknown, path: Path): ContextIR | undefined {
  const o = r.obj(value, path, "context");
  if (!o) return undefined;
  r.keys(
    o,
    ["name", "description", "subdomain", "glossary", "errors", "enums", "value_objects", "aggregates", "extension_points", "use_cases", "policies", "queries"],
    path,
    "context",
  );
  const name = r.str(o, "name", path, true);
  if (!name) return undefined;
  const glossary = r.list(o, "glossary", path).flatMap(({ value: gv, path: gp }) => {
    const go = r.obj(gv, gp, "glossary entry");
    if (!go) return [];
    r.keys(go, ["term", "definition"], gp, "glossary entry");
    const term = r.str(go, "term", gp, true);
    const definition = r.str(go, "definition", gp, true);
    return term && definition ? [{ term, definition }] : [];
  });
  const errors: ErrorIR[] = r.list(o, "errors", path).flatMap(({ value: ev, path: ep }) => {
    const eo = r.obj(ev, ep, "error");
    if (!eo) return [];
    r.keys(eo, ["name", "code", "message", "description", "details"], ep, "error");
    const ename = r.str(eo, "name", ep, true);
    const code = r.str(eo, "code", ep, true);
    const message = r.str(eo, "message", ep, true);
    if (!ename || !code || !message) return [];
    return [{ name: ename, code, message, description: r.str(eo, "description", ep, false), details: readFields(r, eo, "details", ep), path: ep }];
  });
  const enums: EnumIR[] = r.list(o, "enums", path).flatMap(({ value: ev, path: ep }) => {
    const eo = r.obj(ev, ep, "enum");
    if (!eo) return [];
    r.keys(eo, ["name", "description", "values"], ep, "enum");
    const ename = r.str(eo, "name", ep, true);
    if (!ename) return [];
    return [{ name: ename, description: r.str(eo, "description", ep, false), values: r.strList(eo, "values", ep), path: ep }];
  });
  const valueObjects: ValueObjectIR[] = r.list(o, "value_objects", path).flatMap(({ value: vv, path: vp }) => {
    const vo = r.obj(vv, vp, "value object");
    if (!vo) return [];
    r.keys(vo, ["name", "description", "fields", "normalize", "invariants"], vp, "value object");
    const vname = r.str(vo, "name", vp, true);
    if (!vname) return [];
    const normalize: Record<string, NormalizeStep[]> = {};
    const nm = r.dataMap(vo, "normalize", vp);
    for (const [field, steps] of Object.entries(nm)) {
      const npath = [...vp, "normalize", field];
      const arr = typeof steps === "string" ? [steps] : Array.isArray(steps) ? steps : undefined;
      if (!arr) {
        r.bag.error("invalid-shape", "normalize steps must be a list", npath);
        continue;
      }
      normalize[field] = [];
      arr.forEach((s, i) => {
        if (s === "strip" || s === "lower" || s === "upper") normalize[field]!.push(s);
        else r.bag.error("invalid-value", `Unknown normalize step "${String(s)}"`, [...npath, i], { hint: "Use strip, lower or upper" });
      });
    }
    return [
      {
        name: vname,
        description: r.str(vo, "description", vp, false),
        fields: readFields(r, vo, "fields", vp),
        normalize,
        invariants: readInvariants(r, vo, vp),
        path: vp,
      },
    ];
  });
  const extensionPoints: ExtensionPointIR[] = r.list(o, "extension_points", path).flatMap(({ value: xv, path: xp }) => {
    const xo = r.obj(xv, xp, "extension point");
    if (!xo) return [];
    r.keys(xo, ["name", "description", "parameters", "returns", "test_default"], xp, "extension point");
    const xname = r.str(xo, "name", xp, true);
    const returns = r.str(xo, "returns", xp, true);
    if (!xname || !returns) return [];
    return [
      {
        name: xname,
        description: r.str(xo, "description", xp, false),
        parameters: readParameters(r, xo, xp),
        returns,
        testDefault: xo.test_default,
        path: xp,
      },
    ];
  });
  const subdomain = r.str(o, "subdomain", path, false);
  if (subdomain !== undefined && !(SUBDOMAIN_KINDS as readonly string[]).includes(subdomain)) {
    r.bag.error("invalid-value", `Unknown subdomain "${subdomain}"`, [...path, "subdomain"], { hint: `Use one of ${SUBDOMAIN_KINDS.join(", ")}` });
  }
  return {
    name,
    description: r.str(o, "description", path, false),
    ...(subdomain && (SUBDOMAIN_KINDS as readonly string[]).includes(subdomain) ? { subdomain: subdomain as SubdomainKind } : {}),
    glossary,
    errors,
    enums,
    valueObjects,
    aggregates: r.list(o, "aggregates", path).flatMap(({ value: av, path: ap }) => readAggregate(r, av, ap) ?? []),
    extensionPoints,
    useCases: r.list(o, "use_cases", path).flatMap(({ value: uv, path: up }) => readUseCase(r, uv, up) ?? []),
    policies: r.list(o, "policies", path).flatMap(({ value: pv, path: pp }) => readPolicy(r, pv, pp) ?? []),
    queries: readQueries(r, o, path),
    path,
  };
}

function readPolicy(r: Reader, value: unknown, path: Path): PolicyIR | undefined {
  const o = r.obj(value, path, "policy");
  if (!o) return undefined;
  r.keys(o, ["name", "description", "when", "run", "args"], path, "policy");
  const name = r.str(o, "name", path, true);
  const when = r.str(o, "when", path, true);
  const run = r.str(o, "run", path, true);
  if (!name || !when || !run) return undefined;
  return { name, description: r.str(o, "description", path, false), when, run, args: r.exprMap(o, "args", path), path };
}

/** An HTTP base path: `/api`, `/v1/shop`, or `""` for none. */
const BASE_PATH = /^(\/[A-Za-z0-9._~-]+)*$/;

/** `generation.typescript.api`: `{ base_path, client }`; absent → no HTTP API is generated. */
function readApiSettings(r: Reader, bag: DiagnosticBag, value: unknown): ApiSettings | undefined {
  if (value === undefined || value === null) return undefined;
  const path = ["generation", "typescript", "api"];
  const o = r.obj(value, path, "generation.typescript.api");
  if (!o) return undefined;
  r.keys(o, ["base_path", "client", "connect"], path, "generation.typescript.api");
  const basePath = r.str(o, "base_path", path, false) ?? "/api";
  if (!BASE_PATH.test(basePath)) {
    bag.error("invalid-value", `Invalid API base path "${basePath}"`, [...path, "base_path"], {
      hint: 'Write a path starting with "/" without a trailing "/" (e.g. /api or /api/v1), or "" for none',
    });
  }
  const client = r.str(o, "client", path, false) ?? "tanstack-query";
  if (!(API_CLIENTS as readonly string[]).includes(client)) {
    bag.error("invalid-value", `Unknown API client "${client}"`, [...path, "client"], { hint: `Use one of ${API_CLIENTS.join(", ")} (default tanstack-query)` });
  }
  const connect = r.bool(o, "connect", path, false);
  return { basePath, client: "tanstack-query", ...(connect ? { connect } : {}) };
}

// ---------------------------------------------------------------------------
// Security (docs/09 §20): shapes only; meaning is checked by validate.ts / security.ts
// ---------------------------------------------------------------------------

function readSecurity(r: Reader, value: unknown): SecurityIR | undefined {
  if (value === undefined || value === null) return undefined;
  const path = ["security"];
  const o = r.obj(value, path, "security");
  if (!o) return undefined;
  r.keys(o, ["tenancy", "roles", "platform_roles", "principal", "authentication", "rate_limits"], path, "security");
  const ppath = [...path, "principal"];
  const po = o.principal === undefined || o.principal === null ? {} : r.obj(o.principal, ppath, "security.principal") ?? {};
  r.keys(po, ["id", "claims"], ppath, "security.principal");
  const idType = r.str(po, "id", ppath, false) ?? "String";
  if (idType !== "String" && idType !== "UUID") {
    r.bag.error("invalid-value", `principal.id must be String or UUID, got "${idType}"`, [...ppath, "id"], {
      hint: "The JWT subject (sub) is a string; declare UUID when your identity provider issues UUIDs",
    });
  }
  const claims = r.list(po, "claims", ppath).flatMap(({ value: cv, path: cp }) => {
    const co = r.obj(cv, cp, "principal claim");
    if (!co) return [];
    r.keys(co, ["name", "type", "required", "claim", "description"], cp, "principal claim");
    const name = r.str(co, "name", cp, true);
    const type = r.str(co, "type", cp, true);
    if (!name || !type) return [];
    const claim = r.str(co, "claim", cp, false);
    const description = r.str(co, "description", cp, false);
    return [
      {
        name,
        type,
        required: r.bool(co, "required", cp, true),
        ...(claim !== undefined ? { claim } : {}),
        ...(description !== undefined ? { description } : {}),
        path: cp,
      },
    ];
  });
  let authentication: SecurityIR["authentication"];
  if (o.authentication !== undefined && o.authentication !== null) {
    const apath = [...path, "authentication"];
    const ao = r.obj(o.authentication, apath, "security.authentication");
    if (ao) {
      r.keys(ao, ["scheme", "issuer", "audience", "algorithms", "roles_claim", "clock_tolerance"], apath, "security.authentication");
      const scheme = r.str(ao, "scheme", apath, false) ?? "bearer_jwt";
      if (!(AUTH_SCHEMES as readonly string[]).includes(scheme)) {
        r.bag.error("invalid-value", `Unknown authentication scheme "${scheme}"`, [...apath, "scheme"], {
          hint: `Use one of ${AUTH_SCHEMES.join(", ")} (custom: implement the Authenticator port yourself)`,
        });
      }
      const tolerance = ao.clock_tolerance ?? 30;
      if (typeof tolerance !== "number" || !Number.isInteger(tolerance) || tolerance < 0 || tolerance > 300) {
        r.bag.error("invalid-value", "clock_tolerance must be a whole number of seconds between 0 and 300", [...apath, "clock_tolerance"], {
          hint: "RFC 8725 recommends a small leeway; 30 seconds is the default",
        });
      }
      const issuer = r.str(ao, "issuer", apath, false);
      const audience = r.str(ao, "audience", apath, false);
      authentication = {
        scheme: scheme === "custom" ? "custom" : "bearer_jwt",
        ...(issuer !== undefined ? { issuer } : {}),
        ...(audience !== undefined ? { audience } : {}),
        algorithms: ao.algorithms === undefined ? ["RS256"] : r.strList(ao, "algorithms", apath),
        rolesClaim: r.str(ao, "roles_claim", apath, false) ?? "roles",
        clockTolerance: typeof tolerance === "number" && Number.isInteger(tolerance) ? tolerance : 30,
        path: apath,
      };
    }
  }
  const rateLimits: SecurityIR["rateLimits"] = {};
  if (o.rate_limits !== undefined && o.rate_limits !== null) {
    const rpath = [...path, "rate_limits"];
    const ro = r.obj(o.rate_limits, rpath, "security.rate_limits");
    if (ro) {
      r.keys(ro, ["default"], rpath, "security.rate_limits");
      if (ro.default !== undefined && ro.default !== null) {
        const d = readRateLimit(r, ro.default, [...rpath, "default"]);
        if (d === "none") r.bag.error("invalid-value", 'rate_limits.default cannot be "none"; leave it out for no default limit', [...rpath, "default"]);
        else if (d) rateLimits.default = d;
      }
    }
  }
  // roles: the list form (flat roles, exactly as before permissions existed) or the map form (inheritance, permissions).
  const rolesForm = isObj(o.roles) ? "map" : "list";
  const tenantRoles: RoleDefIR[] = isObj(o.roles)
    ? readRoleDefs(r, o.roles, [...path, "roles"], "role")
    : r.strList(o, "roles", path).map((name, i) => ({ name, inherits: [], permissions: [], path: [...path, "roles", i] }));
  let platformRoles: RoleDefIR[] = [];
  if (o.platform_roles !== undefined && o.platform_roles !== null) {
    const pr = r.obj(o.platform_roles, [...path, "platform_roles"], "security.platform_roles");
    if (pr) platformRoles = readRoleDefs(r, pr, [...path, "platform_roles"], "platform role");
  }
  let tenancy: TenancyIR | undefined;
  if (o.tenancy !== undefined && o.tenancy !== null) {
    const tpath = [...path, "tenancy"];
    const to = r.obj(o.tenancy, tpath, "security.tenancy");
    if (to) {
      r.keys(to, ["claim", "type", "isolation", "rls", "platform_roles_claim"], tpath, "security.tenancy");
      // rls: on | off (YAML 1.1 readers may give booleans).
      const rlsValue = to.rls === undefined || to.rls === null ? "on" : to.rls === true ? "on" : to.rls === false ? "off" : String(to.rls);
      if (rlsValue !== "on" && rlsValue !== "off") {
        r.bag.error("invalid-value", `tenancy.rls must be on or off, got "${rlsValue}"`, [...tpath, "rls"], { hint: "on (default): PostgreSQL row level security as defense in depth; off: the tenant filter of the generated statements only" });
      }
      const claim = r.str(to, "claim", tpath, true) ?? "tenant_id";
      const declared = r.str(to, "type", tpath, false);
      if (declared !== undefined && !(TENANT_ID_TYPES as readonly string[]).includes(declared)) {
        r.bag.error("invalid-value", `tenancy.type must be String or UUID, got "${declared}"`, [...tpath, "type"], { hint: "The tenant id is compared with the tenant_id column; use UUID when your identity provider issues UUID organization ids" });
      }
      const isolation = r.str(to, "isolation", tpath, false) ?? "row";
      if (!(TENANT_ISOLATIONS as readonly string[]).includes(isolation)) {
        r.bag.error("invalid-value", `Unknown tenant isolation "${isolation}"`, [...tpath, "isolation"], {
          hint: "Only row is supported (shared tables with a tenant_id column and PostgreSQL row level security); schema- or database-per-tenant is not generated",
        });
      }
      tenancy = { claim, ...(declared === "UUID" || declared === "String" ? { declaredType: declared } : {}), isolation: "row", rls: rlsValue !== "off", platformRolesClaim: r.str(to, "platform_roles_claim", tpath, false) ?? "platform_roles", path: tpath };
    }
  }
  return {
    tenantRoles,
    rolesForm,
    platformRoles,
    ...(tenancy ? { tenancy } : {}),
    principal: { idType: idType === "UUID" ? "UUID" : "String", claims, path: ppath },
    ...(authentication ? { authentication } : {}),
    rateLimits,
    path,
  };
}

/** `name: { inherits: [...], permissions: [...], description }` entries (a null value is a role without either). */
function readRoleDefs(r: Reader, o: Obj, path: Path, what: string): RoleDefIR[] {
  return Object.entries(o).flatMap(([name, value]) => {
    const p = [...path, name];
    if (value === null || value === undefined) return [{ name, inherits: [], permissions: [], path: p }];
    const d = r.obj(value, p, what);
    if (!d) return [];
    r.keys(d, ["inherits", "permissions", "description"], p, what);
    const description = r.str(d, "description", p, false);
    return [{ name, inherits: r.strList(d, "inherits", p), permissions: r.strList(d, "permissions", p), ...(description !== undefined ? { description } : {}), path: p }];
  });
}

/** `authorize` and `rate_limit` of a use case or aggregate (only the keys that are present). */
function readAccess(r: Reader, o: Obj, path: Path): { authorize?: AuthorizeIR; rateLimit?: RateLimitIR | "none" } {
  const out: { authorize?: AuthorizeIR; rateLimit?: RateLimitIR | "none" } = {};
  if (o.authorize !== undefined && o.authorize !== null) {
    const a = readAuthorize(r, o.authorize, [...path, "authorize"]);
    if (a) out.authorize = a;
  }
  if (o.rate_limit !== undefined && o.rate_limit !== null) {
    const l = readRateLimit(r, o.rate_limit, [...path, "rate_limit"]);
    if (l) out.rateLimit = l;
  }
  return out;
}

function readAuthorize(r: Reader, value: unknown, path: Path): AuthorizeIR | undefined {
  if (typeof value === "string") {
    if (value === "public" || value === "internal") return { kind: value, path };
    if (value === "authenticated") return { kind: "principal", roles: [], path };
    r.bag.error("invalid-value", `Unknown authorize value "${value}"`, path, { hint: "Use public, internal, authenticated, or { roles: [...], allow_if: <rule> }" });
    return undefined;
  }
  const o = r.obj(value, path, "authorize");
  if (!o) return undefined;
  r.keys(o, ["roles", "permissions", "allow_if", "cross_tenant"], path, "authorize");
  const allowIf = r.expr(o, "allow_if", path, false);
  const absent = (v: unknown) => v === undefined || v === null;
  const none = (v: unknown) => absent(v) || (Array.isArray(v) && v.length === 0);
  if (none(o.roles) && none(o.permissions) && allowIf === undefined) {
    // An emptied list would silently widen access to every authenticated caller.
    const emptied = !absent(o.roles) || !absent(o.permissions);
    r.bag.error(emptied ? "empty-authorize" : "invalid-value", emptied ? "authorize lists no roles or permissions" : "authorize needs roles, permissions or allow_if", path, {
      hint: 'Write "authorize: authenticated" for any authenticated principal',
    });
    return undefined;
  }
  const crossTenant = r.bool(o, "cross_tenant", path, false);
  return {
    kind: "principal",
    roles: r.strList(o, "roles", path),
    ...(o.permissions !== undefined ? { permissions: r.strList(o, "permissions", path) } : {}),
    ...(crossTenant ? { crossTenant } : {}),
    ...(allowIf !== undefined ? { allowIf } : {}),
    path,
  };
}

function readRateLimit(r: Reader, value: unknown, path: Path): RateLimitIR | "none" | undefined {
  if (value === "none") return "none";
  if (typeof value === "string") {
    r.bag.error("invalid-value", `Unknown rate_limit value "${value}"`, path, { hint: 'Use { requests: 5, per: minute, by: principal } or "none"' });
    return undefined;
  }
  const o = r.obj(value, path, "rate_limit");
  if (!o) return undefined;
  r.keys(o, ["requests", "per", "by"], path, "rate_limit");
  const requests = o.requests;
  if (typeof requests !== "number" || !Number.isInteger(requests) || requests < 1 || requests > 1_000_000_000) {
    r.bag.error("invalid-value", "rate_limit.requests must be a whole number of requests (at least 1)", requests === undefined ? path : [...path, "requests"]);
    return undefined;
  }
  const per = r.str(o, "per", path, true);
  if (per === undefined) return undefined;
  if (!(RATE_LIMIT_UNITS as readonly string[]).includes(per)) {
    r.bag.error("invalid-value", `Unknown rate limit unit "${per}"`, [...path, "per"], { hint: `Use one of ${RATE_LIMIT_UNITS.join(", ")}` });
    return undefined;
  }
  const by = r.str(o, "by", path, false) ?? "principal";
  if (!(RATE_LIMIT_KEYS as readonly string[]).includes(by)) {
    r.bag.error("invalid-value", `Unknown rate limit key "${by}"`, [...path, "by"], { hint: `Use one of ${RATE_LIMIT_KEYS.join(", ")}` });
    return undefined;
  }
  return { requests, per: per as RateLimitIR["per"], by: by as RateLimitIR["by"], path };
}

/** `given.principal`: `{ id, roles, claims }`, or `null` for an anonymous caller. */
function readScenarioPrincipal(r: Reader, go: Obj, gpath: Path): ScenarioPrincipalIR | undefined {
  if (!("principal" in go)) return undefined;
  const path = [...gpath, "principal"];
  if (go.principal === null) return { anonymous: true, path };
  const o = r.obj(go.principal, path, "given.principal");
  if (!o) return undefined;
  r.keys(o, ["id", "roles", "claims", "tenant", "platform_roles"], path, "given.principal");
  return {
    anonymous: false,
    ...(o.id !== undefined ? { id: o.id } : {}),
    roles: r.strList(o, "roles", path),
    claims: r.dataMap(o, "claims", path),
    ...("tenant" in o ? { tenant: o.tenant } : {}),
    ...(o.platform_roles !== undefined ? { platformRoles: r.strList(o, "platform_roles", path) } : {}),
    path,
  };
}

function readRelationship(r: Reader, value: unknown, path: Path): RelationshipIR | undefined {
  const o = r.obj(value, path, "relationship");
  if (!o) return undefined;
  r.keys(o, ["upstream", "downstream", "pattern", "events", "description"], path, "relationship");
  const upstream = r.str(o, "upstream", path, true);
  const downstream = r.str(o, "downstream", path, true);
  const pattern = r.str(o, "pattern", path, false) ?? "customer_supplier";
  if (!(RELATIONSHIP_PATTERNS as readonly string[]).includes(pattern)) {
    r.bag.error("invalid-value", `Unknown relationship pattern "${pattern}"`, [...path, "pattern"], { hint: `Use one of ${RELATIONSHIP_PATTERNS.join(", ")}` });
  }
  if (!upstream || !downstream) return undefined;
  return {
    upstream,
    downstream,
    pattern: (RELATIONSHIP_PATTERNS as readonly string[]).includes(pattern) ? (pattern as RelationshipPattern) : "customer_supplier",
    events: r.strList(o, "events", path),
    description: r.str(o, "description", path, false),
    path,
  };
}

/** Path of the innermost map entry / list item whose range contains `offset` (best effort; [] when none). */
function pathAt(doc: Document, offset: number): Path {
  const out: Path = [];
  const inRange = (n: unknown) => isNode(n) && !!n.range && n.range[0] <= offset && offset <= n.range[2];
  let node: unknown = doc.contents;
  for (let guard = 0; guard < 100 && (isMap(node) || isSeq(node)); guard++) {
    let next: unknown;
    if (isMap(node)) {
      for (const pair of node.items) {
        const key = isScalar(pair.key) ? pair.key.value : undefined;
        if (key === undefined || key === null) continue;
        if (inRange(pair.value) || inRange(pair.key)) {
          out.push(String(key));
          next = pair.value;
          break;
        }
      }
    } else {
      node.items.forEach((item, i) => {
        if (next === undefined && inRange(item)) {
          out.push(i);
          next = item;
        }
      });
    }
    if (next === undefined) break;
    node = next;
  }
  return out;
}

function makeRange(doc: Document) {
  return (path: Path): [number, number] | undefined => {
    const node = path.length === 0 ? doc.contents : doc.getIn(path, true);
    if (isNode(node) && node.range) return [node.range[0], node.range[1]];
    return undefined;
  };
}

function makeKeyRange(doc: Document) {
  return (path: Path): [number, number] | undefined => {
    if (path.length === 0) return undefined;
    const parent = path.length === 1 ? doc.contents : doc.getIn(path.slice(0, -1), true);
    if (!isMap(parent)) return undefined;
    const key = path[path.length - 1];
    const pair = parent.items.find((p) => isScalar(p.key) && String(p.key.value) === String(key));
    if (pair && isScalar(pair.key) && pair.key.range) return [pair.key.range[0], pair.key.range[1]];
    return undefined;
  };
}

function makeLocator(doc: Document, lc: LineCounter) {
  return (path: Path) => {
    // Walk up the path until a node with a range is found.
    for (let n = path.length; n >= 0; n--) {
      const node = n === 0 ? doc.contents : doc.getIn(path.slice(0, n), true);
      if (isNode(node) && node.range) {
        const pos = lc.linePos(node.range[0]);
        return { line: pos.line, column: pos.col };
      }
    }
    return undefined;
  };
}

/** Parses YAML model text into the canonical IR. Structural errors only; see `validateModel` for semantics. */
export function parseModel(text: string): ParseResult {
  const bag = new DiagnosticBag();
  const lc = new LineCounter();
  let doc: Document;
  try {
    doc = parseDocument(text, { lineCounter: lc, uniqueKeys: true, prettyErrors: false });
  } catch (e) {
    // The yaml library reports problems in doc.errors; anything thrown is still the input's fault, not ours.
    bag.error("yaml-syntax", `The YAML could not be read: ${(e as Error).message}`, [], { line: 1, column: 1 });
    const empty = parseDocument("");
    return { diagnostics: bag.items, locate: makeLocator(empty, lc), rangeOf: makeRange(empty), keyRangeOf: makeKeyRange(empty) };
  }
  const locate = makeLocator(doc, lc);
  const rangeOf = makeRange(doc);
  const keyRangeOf = makeKeyRange(doc);

  const reportedLines = new Set<number>();
  for (const err of doc.errors) {
    const pos = err.linePos?.[0] ?? lc.linePos(err.pos[0]);
    // Follow-up errors on the same line (the parser losing its place) add nothing.
    if (pos && reportedLines.has(pos.line)) continue;
    if (pos) reportedLines.add(pos.line);
    const path = pathAt(doc, err.pos[0]);
    const lineText = text.split("\n")[(pos?.line ?? 1) - 1] ?? "";
    if (/flow-seq-start/.test(err.message)) {
      // `{ name: tags, type: List[String] }`: inside { ... } an unquoted [ starts a YAML list.
      const at = (pos?.col ?? 1) - 1;
      const pair = [...lineText.matchAll(/([\w-]+):\s*([^,{}\s]*\[[^\]]*\][^,{}]*?)\s*(?=[,}]|$)/g)].find((m) => m.index! <= at && at <= m.index! + m[0].length);
      bag.error("yaml-syntax", 'Unquoted "[" inside { ... }: YAML reads it as the start of a list', path, {
        line: pos?.line,
        column: pos?.col,
        hint: pair ? `Write it quoted: ${pair[1]}: "${pair[2]}"` : 'Values containing [ ] must be quoted inside { ... }, e.g. type: "List[EmailAddress]"',
      });
      // The parser loses its place after this; whatever it reports next follows from the same mistake.
      break;
    }
    bag.error("yaml-syntax", err.message.split("\n")[0] ?? err.message, path, { line: pos?.line, column: pos?.col });
  }
  if (doc.errors.length > 0) return { diagnostics: bag.items, locate, rangeOf, keyRangeOf };

  let data: unknown;
  try {
    data = doc.toJS({ maxAliasCount: 50 });
  } catch (e) {
    // e.g. "Excessive alias count indicates a resource exhaustion attack" (a ReferenceError from the yaml library).
    const message = (e as Error).message;
    let alias: Node | undefined;
    visit(doc, { Alias: (_k, n) => ((alias = n), visit.BREAK) });
    const offset = (alias as Node | undefined)?.range?.[0];
    const pos = offset !== undefined ? lc.linePos(offset) : undefined;
    const aliases = /alias/i.test(message);
    bag.error(
      aliases ? "yaml-aliases" : "yaml-syntax",
      aliases ? "The YAML expands too many aliases (*name references to &name anchors)" : `The YAML could not be read: ${message}`,
      offset !== undefined ? pathAt(doc, offset) : [],
      {
        line: pos?.line ?? 1,
        column: pos?.col ?? 1,
        hint: aliases ? "Models do not need anchors and aliases; write the values out (at most 50 alias expansions are allowed)" : undefined,
      },
    );
    return { diagnostics: bag.items, locate, rangeOf, keyRangeOf };
  }
  const model = readModelData(data, bag);

  for (const d of bag.items) {
    if (d.line === undefined) {
      const loc = locate(d.path);
      if (loc) Object.assign(d, loc);
    }
  }
  return { model, diagnostics: bag.items, locate, rangeOf, keyRangeOf };
}

/**
 * Data (the YAML document as plain values, or the same shape assembled from the .proto / .domain / .flow sources)
 * → IR. Structural errors go to `bag` with model paths; the caller attaches source positions.
 */
export function readModelData(data: unknown, bag: DiagnosticBag): ModelIR | undefined {
  const r = new Reader(bag);
  const root = r.obj(data, [], "model");
  let model: ModelIR | undefined;
  if (root) {
    r.keys(root, ["schema_version", "project", "description", "generation", "security", "contexts", "relationships"], [], "model");
    const version = root.schema_version;
    if (version === undefined) {
      bag.error("missing-key", 'Missing required key "schema_version"', []);
    } else if (version !== SCHEMA_VERSION) {
      bag.error("unsupported-schema-version", `schema_version ${String(version)} is not supported by this version`, ["schema_version"], {
        hint: `This generator reads schema_version ${SCHEMA_VERSION}. Run "ddd migrate" to upgrade older models.`,
      });
    }
    const project = r.str(root, "project", [], true) ?? "";
    const gen = root.generation === undefined ? {} : r.obj(root.generation, ["generation"], "generation") ?? {};
    r.keys(gen, ["package", "src_dir", "tests_dir", "target", "typescript", "python", "property_tests"], ["generation"], "generation");
    const defaultPackage = project.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase() || "domain";
    const target = r.str(gen, "target", ["generation"], false) ?? "python";
    if (!(GENERATION_TARGETS as readonly string[]).includes(target)) {
      bag.error("invalid-value", `Unknown generation target "${target}"`, ["generation", "target"], { hint: `Use one of ${GENERATION_TARGETS.join(", ")} (default python)` });
    }
    const ts = gen.typescript === undefined ? {} : r.obj(gen.typescript, ["generation", "typescript"], "generation.typescript") ?? {};
    r.keys(ts, ["test_runner", "api"], ["generation", "typescript"], "generation.typescript");
    const testRunner = r.str(ts, "test_runner", ["generation", "typescript"], false) ?? "vitest";
    if (!(TEST_RUNNERS as readonly string[]).includes(testRunner)) {
      bag.error("invalid-value", `Unknown test runner "${testRunner}"`, ["generation", "typescript", "test_runner"], { hint: `Use one of ${TEST_RUNNERS.join(", ")} (default vitest)` });
    }
    const api = readApiSettings(r, bag, ts.api);
    const py = gen.python === undefined ? undefined : r.obj(gen.python, ["generation", "python"], "generation.python") ?? {};
    if (py) r.keys(py, ["connect", "base_path"], ["generation", "python"], "generation.python");
    const pyBase = py ? r.str(py, "base_path", ["generation", "python"], false) ?? "/api" : "/api";
    if (py && !BASE_PATH.test(pyBase)) {
      bag.error("invalid-value", `Invalid base path "${pyBase}"`, ["generation", "python", "base_path"], { hint: 'Write a path starting with "/" without a trailing "/" (e.g. /api), or "" for none' });
    }
    model = {
      schemaVersion: typeof version === "number" ? version : SCHEMA_VERSION,
      project,
      description: r.str(root, "description", [], false),
      generation: {
        package: r.str(gen, "package", ["generation"], false) ?? defaultPackage,
        srcDir: r.str(gen, "src_dir", ["generation"], false) ?? "src",
        testsDir: r.str(gen, "tests_dir", ["generation"], false) ?? "tests",
        ...(target === "typescript" || gen.typescript !== undefined
          ? { target: target === "typescript" ? "typescript" : "python", typescript: { testRunner: testRunner === "bun" ? "bun" : "vitest", ...(api ? { api } : {}) } }
          : { target: "python" }),
        ...(py ? { python: { connect: r.bool(py, "connect", ["generation", "python"], false), basePath: pyBase } } : {}),
        ...(r.bool(gen, "property_tests", ["generation"], false) ? { propertyTests: true } : {}),
      },
      contexts: r.list(root, "contexts", []).flatMap(({ value, path }) => readContext(r, value, path) ?? []),
      relationships: r.list(root, "relationships", []).flatMap(({ value, path }) => readRelationship(r, value, path) ?? []),
    };
    const security = readSecurity(r, root.security);
    if (security) model.security = security;
  }

  return model;
}

// ---------------------------------------------------------------------------
// Queries (`queries:` of a context; docs/09 §19)
// ---------------------------------------------------------------------------

export const QUERY_KEYS = ["name", "description", "from", "authorize", "rate_limit", "params", "where", "search", "order_by", "page", "returns", "scenarios"] as const;

export function readQueries(r: Reader, context: Obj, path: Path): QueryIR[] {
  return r.list(context, "queries", path).flatMap(({ value, path: qp }) => readQuery(r, value, qp) ?? []);
}

function intValue(r: Reader, o: Obj, key: string, path: Path, fallback: number): number {
  const v = o[key];
  if (v === undefined || v === null) return fallback;
  if (typeof v === "number" && Number.isInteger(v)) return v;
  r.bag.error("invalid-shape", `"${key}" must be an integer`, [...path, key]);
  return fallback;
}

function readQuery(r: Reader, value: unknown, path: Path): QueryIR | undefined {
  const o = r.obj(value, path, "query");
  if (!o) return undefined;
  r.keys(o, QUERY_KEYS, path, "query");
  const name = r.str(o, "name", path, true);
  const from = r.str(o, "from", path, true);
  if (!name || !from) return undefined;
  const where = r.list(o, "where", path).flatMap(({ value: wv, path: wp }) => {
    const wo = r.obj(wv, wp, "filter");
    if (!wo) return [];
    r.keys(wo, ["field", "op", "param", "value", "principal"], wp, "filter");
    const field = r.str(wo, "field", wp, true);
    const op = r.str(wo, "op", wp, false) ?? "eq";
    if (!(QUERY_OPS as readonly string[]).includes(op)) {
      r.bag.error("invalid-value", `Unknown filter operator "${op}"`, [...wp, "op"], { hint: `Use one of ${QUERY_OPS.join(", ")}` });
    }
    if (!field) return [];
    const filter: QueryFilterIR = { field, op: (QUERY_OPS as readonly string[]).includes(op) ? (op as QueryOp) : "eq", path: wp };
    const param = r.str(wo, "param", wp, false);
    if (param !== undefined) filter.param = param;
    if ("value" in wo) filter.value = wo.value;
    const principal = r.str(wo, "principal", wp, false);
    if (principal !== undefined) filter.principal = principal;
    return [filter];
  });
  let search: QuerySearchIR | undefined;
  if (o.search !== undefined && o.search !== null) {
    const sp = [...path, "search"];
    const so = r.obj(o.search, sp, "search");
    if (so) {
      r.keys(so, ["param", "fields", "mode", "min_similarity"], sp, "search");
      const param = r.str(so, "param", sp, false) ?? "q";
      const mode = r.str(so, "mode", sp, false) ?? "trigram";
      if (!(SEARCH_MODES as readonly string[]).includes(mode)) {
        r.bag.error("invalid-value", `Unknown search mode "${mode}"`, [...sp, "mode"], { hint: `Use one of ${SEARCH_MODES.join(", ")}` });
      }
      const ms = so.min_similarity;
      let minSimilarity = DEFAULT_MIN_SIMILARITY;
      if (ms !== undefined && ms !== null) {
        if (typeof ms === "number" && Number.isFinite(ms)) minSimilarity = ms;
        else r.bag.error("invalid-shape", '"min_similarity" must be a number', [...sp, "min_similarity"]);
      }
      search = { param, fields: r.strList(so, "fields", sp), mode: (SEARCH_MODES as readonly string[]).includes(mode) ? (mode as SearchMode) : "trigram", minSimilarity, path: sp };
      if (ms !== undefined && mode !== "trigram") {
        r.bag.error("invalid-value", '"min_similarity" applies to mode: trigram only', [...sp, "min_similarity"], { hint: "Remove it, or use mode: trigram" });
      }
    }
  }
  const orderBy = r.list(o, "order_by", path).flatMap(({ value: ov, path: op }) => {
    if (typeof ov === "string") return [{ field: ov, direction: ov === RELEVANCE ? ("desc" as const) : ("asc" as const), path: op }];
    const oo = r.obj(ov, op, "order");
    if (!oo) return [];
    r.keys(oo, ["field", "direction"], op, "order");
    const field = r.str(oo, "field", op, true);
    const direction = r.str(oo, "direction", op, false) ?? (field === RELEVANCE ? "desc" : "asc");
    if (direction !== "asc" && direction !== "desc") {
      r.bag.error("invalid-value", `direction must be "asc" or "desc"`, [...op, "direction"]);
    }
    if (!field) return [];
    return [{ field, direction: direction === "desc" ? ("desc" as const) : ("asc" as const), path: op }];
  });
  const pp = [...path, "page"];
  const po = o.page === undefined || o.page === null ? {} : r.obj(o.page, pp, "page") ?? {};
  r.keys(po, ["size", "max_size"], pp, "page");
  const size = intValue(r, po, "size", pp, DEFAULT_PAGE_SIZE);
  const page = { size, maxSize: intValue(r, po, "max_size", pp, Math.max(DEFAULT_MAX_PAGE_SIZE, size)), path: pp };
  // Parameters are optional unless `required: true` (an absent optional parameter disables its filters).
  const required = new Set(
    (Array.isArray(o.params) ? o.params : []).flatMap((p: unknown) => (p !== null && typeof p === "object" && (p as Obj).required === true ? [String((p as Obj).name)] : [])),
  );
  const query: QueryIR = {
    name,
    description: r.str(o, "description", path, false),
    from,
    params: readFields(r, o, "params", path).map((f) => ({ ...f, required: required.has(f.name) })),
    where,
    orderBy,
    page,
    scenarios: r.list(o, "scenarios", path).flatMap(({ value: sv, path: sp }) => readQueryScenario(r, sv, sp) ?? []),
    path,
    ...readAccess(r, o, path),
  };
  if (search) query.search = search;
  if (o.returns !== undefined && o.returns !== null) query.returns = r.strList(o, "returns", path);
  return query;
}

function readQueryScenario(r: Reader, value: unknown, path: Path): QueryScenarioIR | undefined {
  const o = r.obj(value, path, "scenario");
  if (!o) return undefined;
  r.keys(o, ["name", "description", "given", "when", "then"], path, "scenario");
  const name = r.str(o, "name", path, true);
  if (!name) return undefined;
  const gp = [...path, "given"];
  const go = o.given === undefined || o.given === null ? {} : r.obj(o.given, gp, "given") ?? {};
  r.keys(go, ["aggregates", "principal"], gp, "given");
  const principal = readScenarioPrincipal(r, go, gp);
  const aggregates = r.list(go, "aggregates", gp).flatMap(({ value: av, path: ap }) => {
    const ao = r.obj(av, ap, "given aggregate");
    if (!ao) return [];
    r.keys(ao, ["type", "fields"], ap, "given aggregate");
    const type = r.str(ao, "type", ap, false);
    return [{ ...(type ? { type } : {}), fields: r.dataMap(ao, "fields", ap), path: [...ap, "fields"] }];
  });
  const wp = [...path, "when"];
  const wo = o.when === undefined || o.when === null ? {} : r.obj(o.when, wp, "when") ?? {};
  r.keys(wo, ["params", "limit", "pages"], wp, "when");
  const when: QueryScenarioIR["when"] = { params: r.dataMap(wo, "params", wp), pages: intValue(r, wo, "pages", wp, 1), path: wp };
  if (wo.limit !== undefined && wo.limit !== null) when.limit = intValue(r, wo, "limit", wp, 1);
  const tp = [...path, "then"];
  if (o.then === undefined) r.bag.error("missing-key", 'Missing required key "then"', path);
  const to = o.then === undefined || o.then === null ? {} : r.obj(o.then, tp, "then") ?? {};
  r.keys(to, ["items", "next_cursor"], tp, "then");
  const then: QueryScenarioIR["then"] = { path: tp };
  if (to.items !== undefined) {
    if (Array.isArray(to.items)) then.items = to.items;
    else r.bag.error("invalid-shape", '"items" must be a list', [...tp, "items"]);
  }
  const nc = r.str(to, "next_cursor", tp, false);
  if (nc !== undefined) {
    if (nc === "present" || nc === "absent") then.nextCursor = nc;
    else r.bag.error("invalid-value", 'next_cursor must be "present" or "absent"', [...tp, "next_cursor"]);
  }
  return { name, description: r.str(o, "description", path, false), given: { aggregates, ...(principal ? { principal } : {}), path: gp }, when, then, path };
}
