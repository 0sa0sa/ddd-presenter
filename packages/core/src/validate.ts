import { BUILTIN_FUNCTIONS, checkExpression, exprChildren, makeEnv, referencedFields, type ExprEnv, type TExpr } from "./checker.ts";
import { DiagnosticBag, hasErrors, sortDiagnostics, type Diagnostic, type Path } from "./diagnostics.ts";
import { stateMachineDiagnostics } from "./statemachine.ts";
import { checkAggregateScenario, checkUseCaseScenario, checkValue } from "./scenarios.ts";
import { checkUseCase } from "./steps.ts";
import { setTyped, typedExprs } from "./typed.ts";
import type {
  AggregateIR,
  ContextIR,
  EntityIR,
  EventEmissionIR,
  FieldIR,
  InvariantIR,
  ModelIR,
  ParameterIR,
  PolicyIR,
  RelationshipIR,
  SecurityIR,
  StepIR,
  UseCaseIR,
  ValueObjectIR,
} from "./ir.ts";
import { fieldNumbers, MAX_FIELD_NUMBER, principalAuthorize, RESERVED_FIELD_NUMBERS, TENANT_FIELD } from "./ir.ts";
import { parseModel, type ParseResult } from "./parse.ts";
import { parseExpr, type Expr } from "./expr.ts";
import {
  checkAggregateAuthorize,
  checkRateLimitUse,
  checkRoles,
  checkSecurityBlock,
  leadingLoads,
  principalEnv,
  SECURITY_TYPE_NAMES,
  RBAC_TYPE_NAMES,
  aggregateScope,
  checkTenantRateLimit,
  isTenantScoped,
  touchedAggregates,
  useCaseScope,
  eventIsTenantScoped,


} from "./security.ts";
import { checkQueries } from "./queries.ts";
import { PASCAL, pascal, SNAKE, toSnake } from "./names.ts";
import { assignable, closest, hasDuration, resolveType, sameType, T, typeToString, unwrap, type Type } from "./types.ts";

// ---------------------------------------------------------------------------
// Analysis result
// ---------------------------------------------------------------------------

export interface EventInfo {
  name: string;
  fields: { name: string; type: Type }[];
  sources: { aggregate: string; member: string; kind: "operation" | "factory" }[];
}

export interface UseCaseInfo {
  returnType?: Type;
  usesClock: boolean;
  usesIds: boolean;
  repositories: string[];
  extensions: string[];
  publishes: string[];
  idsCount: number;
}

export interface PolicyInfo {
  /** The consumed event, resolved to its owning context. */
  event: { context: string; name: string };
  /** The event comes from another context (through `relationship`). */
  crossContext: boolean;
  relationship?: RelationshipIR;
  usesClock: boolean;
  usesIds: boolean;
}

export interface ContextAnalysis {
  ir: ContextIR;
  /** owner name → field name → resolved type (optional wrapped). Owners: VOs, entities, aggregates, commands, errors. */
  fieldTypes: Map<string, Map<string, Type>>;
  /**
   * formatPath(path) → typed expression, derived from the `typed` of the IR elements.
   * @deprecated Read `typed` on the element instead; this view goes in the next release.
   */
  readonly exprs: Map<string, TExpr>;
  events: Map<string, EventInfo>;
  useCases: Map<string, UseCaseInfo>;
  /** Policies whose event and use case resolved. Typed args are on the policy (`typed.args`). */
  policies: Map<string, PolicyInfo>;
}

export interface Analysis {
  model: ModelIR;
  contexts: Map<string, ContextAnalysis>;
  diagnostics: Diagnostic[];
}

export interface ValidateResult {
  model?: ModelIR;
  analysis?: Analysis;
  diagnostics: Diagnostic[];
  ok: boolean;
}

// ---------------------------------------------------------------------------
// Naming rules
// ---------------------------------------------------------------------------

const PY_KEYWORDS = new Set(
  "False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case type".split(
    " ",
  ),
);
/** Attribute names that would shadow Pydantic BaseModel API or generated helpers. */
const RESERVED_MEMBERS = new Set([
  "copy",
  "dict",
  "json",
  "schema",
  "schema_json",
  "validate",
  "construct",
  "fields",
  "parse_obj",
  "parse_raw",
  "parse_file",
  "from_orm",
  "update_forward_refs",
  "self",
  "cls",
  "replace",
  "events",
  "aggregate",
  "identity",
  "identity_field",
  "same_state_as",
]);
const RESERVED_TYPES = new Set([
  "DomainError",
  "ConstraintViolation",
  "AggregateNotFound",
  "DomainEvent",
  "AnyEvent",
  "Transition",
  "StateGuard",
  "BaseModel",
  "ConfigDict",
  "Field",
  "Enum",
  "UUID",
  "Decimal",
  "Protocol",
  "Exception",
  "Clock",
  "IdGenerator",
  "EventPublisher",
  "UnitOfWork",
  "Extensions",
  "EventHandler",
  "Callable",
  "List",
  "Optional",
  "Ref",
  "String",
  "Integer",
  "Boolean",
  "DateTime",
  "Date",
]);

/**
 * Type names the TypeScript target cannot give to model types: JavaScript globals and runtime / test-double names the
 * generated modules use unqualified next to the model's types.
 */
const TS_RESERVED_TYPES = new Set([
  "Array",
  "Error",
  "Function",
  "JSON",
  "Map",
  "Math",
  "Number",
  "Object",
  "Omit",
  "ErrorOptions",
  "Partial",
  "Promise",
  "Readonly",
  "ReadonlyArray",
  "ReadonlyMap",
  "Record",
  "Set",
  "Symbol",
  "TypeError",
  "AggregateRoot",
  "Awaitable",
  "CapturingEventPublisher",
  "ConstraintIssue",
  "Duration",
  "Entity",
  "ErrorDetails",
  "EventType",
  "FakeUnitOfWork",
  "FixedClock",
  "Id",
  "IdempotencyStore",
  "InMemoryIdempotencyStore",
  "InMemoryRepository",
  "Instant",
  "InstantSchema",
  "LocalDate",
  "LocalDateSchema",
  "RecordedResult",
  "Rule",
  "SequentialIds",
  "StubExtensions",
  "Subscriptions",
]);

/** A relative directory inside the project: plain segments only (no absolute, drive-letter, `~`, empty or `..` parts). */
export function isSafeRelativeDir(dir: string): boolean {
  if (dir === ".") return true;
  const parts = dir.replace(/\/+$/, "").split("/");
  return parts.every((p) => /^[A-Za-z0-9_.-]+$/.test(p) && p !== "." && p !== "..");
}

// ---------------------------------------------------------------------------
// Validator
// ---------------------------------------------------------------------------

class Validator {
  readonly bag = new DiagnosticBag();
  readonly contexts = new Map<string, ContextAnalysis>();

  constructor(readonly model: ModelIR) {}

  run(): void {
    const m = this.model;
    if (!m.project.trim()) this.bag.error("missing-key", "project must not be empty", ["project"]);
    // The project name is written into generated file headers and string literals; a line break there would end them.
    else if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(m.project)) {
      this.bag.error("invalid-name", "project must not contain control characters or line breaks", ["project"]);
    }
    if (!/^[a-z_][a-z0-9_]*$/.test(m.generation.package) || PY_KEYWORDS.has(m.generation.package)) {
      this.bag.error("invalid-name", `generation.package "${m.generation.package}" is not a valid lowercase Python package name`, ["generation", "package"], {
        hint: "Use lowercase letters, digits and underscores, e.g. cleaning_platform",
      });
    }
    for (const dir of ["srcDir", "testsDir"] as const) {
      const v = m.generation[dir];
      if (!isSafeRelativeDir(v)) {
        this.bag.error("invalid-path", `generation.${dir === "srcDir" ? "src_dir" : "tests_dir"} must be a relative path inside the project`, ["generation", dir === "srcDir" ? "src_dir" : "tests_dir"]);
      }
    }
    if (m.contexts.length === 0) this.bag.warning("empty-model", "The model has no bounded contexts", ["contexts"]);
    const seen = new Map<string, Path>();
    for (const ctx of m.contexts) {
      if (!PASCAL.test(ctx.name)) this.bag.error("invalid-name", `Context name "${ctx.name}" must be PascalCase`, [...ctx.path, "name"]);
      const snake = toSnake(ctx.name);
      if (seen.has(snake)) this.bag.error("duplicate-name", `Duplicate context "${ctx.name}"`, [...ctx.path, "name"]);
      seen.set(snake, ctx.path);
      this.contexts.set(ctx.name, new ContextValidator(this.bag, ctx, m.security).run());
    }
    // Context map and policies need every context's events and use cases.
    this.checkRelationships();
    for (const ctx of m.contexts) this.checkPolicies(ctx);
    this.checkPolicyCycles();
    this.checkContractUsage();
    checkSecurityBlock(this.bag, m);
    this.checkEventTenancy();
    // Claims become attributes of the generated Principal: the same naming rules as fields (keywords, Pydantic members).
    for (const c of m.security?.principal.claims ?? []) {
      if (SNAKE.test(c.name) && !["id", "roles"].includes(c.name)) checkSnakeName(this.bag, c.name, "Claim name", [...c.path, "name"], "Security");
    }
    if (m.generation.target === "typescript") this.checkTypeScriptNames();
  }

  /** An event is emitted by tenant-scoped or by shared aggregates, not both (its tenant_id is always present or never). */
  checkEventTenancy(): void {
    const sec = this.model.security;
    if (!sec?.tenancy) return;
    for (const ca of this.contexts.values()) {
      for (const ev of ca.events.values()) {
        const kinds = new Set(ev.sources.map((s) => ca.ir.aggregates.find((a) => a.name === s.aggregate)).filter((a): a is AggregateIR => !!a).map((a) => isTenantScoped(sec, a)));
        if (kinds.size > 1) {
          const ag = ca.ir.aggregates.find((a) => a.name === ev.sources[0]!.aggregate)!;
          this.bag.error("mixed-event-tenancy", `Event ${ev.name} is emitted by tenant-scoped and by shared (tenancy: global) aggregates`, [...ag.path, "name"], {
            element: `${ca.ir.name} › ${ev.name}`,
            hint: "Use separate events: a tenant-scoped event carries the tenant_id, a shared one does not",
          });
        }
      }
    }
  }

  // -- context map ------------------------------------------------------------

  relEl(r: RelationshipIR): string {
    return `Context map › ${r.upstream} → ${r.downstream}`;
  }

  unknownContext(name: string, path: Path, element: string): void {
    const s = closest(name, this.model.contexts.map((c) => c.name));
    this.bag.error("unknown-context", `Unknown context "${name}"`, path, { element, hint: s ? `Did you mean "${s}"?` : `Contexts: ${this.model.contexts.map((c) => c.name).join(", ") || "none"}` });
  }

  checkRelationships(): void {
    const pairs = new Set<string>();
    for (const r of this.model.relationships) {
      const el = this.relEl(r);
      const up = this.contexts.get(r.upstream);
      if (!up) this.unknownContext(r.upstream, [...r.path, "upstream"], el);
      if (!this.contexts.has(r.downstream)) this.unknownContext(r.downstream, [...r.path, "downstream"], el);
      if (r.upstream === r.downstream) {
        this.bag.error("self-relationship", `A context cannot be upstream of itself (${r.upstream})`, [...r.path, "downstream"], {
          element: el,
          hint: "Policies inside one context need no relationship; relationships connect two different contexts",
        });
      }
      const key = `${r.upstream}→${r.downstream}`;
      if (pairs.has(key)) {
        this.bag.error("duplicate-relationship", `Relationship ${r.upstream} → ${r.downstream} is declared more than once`, r.path, {
          element: el,
          hint: "Declare one relationship per upstream/downstream pair and list every contract event in its events",
        });
      }
      pairs.add(key);
      if (r.pattern === "separate_ways" && r.events.length) {
        this.bag.error("separate-ways-with-events", "separate_ways means the contexts do not integrate, so it cannot carry an event contract", [...r.path, "events"], {
          element: el,
          hint: "Remove the events, or choose a pattern that integrates (e.g. customer_supplier, conformist, anticorruption_layer)",
        });
      }
      const seen = new Set<string>();
      r.events.forEach((e, i) => {
        if (seen.has(e)) this.bag.error("duplicate-name", `Event ${e} is listed twice`, [...r.path, "events", i], { element: el });
        seen.add(e);
        if (up && !up.events.has(e)) {
          const s = closest(e, [...up.events.keys()]);
          this.bag.error("unknown-event", `Event ${e} is not emitted in upstream context ${r.upstream}`, [...r.path, "events", i], {
            element: el,
            hint: s ? `Did you mean "${s}"?` : up.events.size ? `Events of ${r.upstream}: ${[...up.events.keys()].join(", ")}` : `${r.upstream} emits no events yet`,
          });
        }
      });
    }
  }

  // -- policies -------------------------------------------------------------

  checkPolicies(ctx: ContextIR): void {
    const ca = this.contexts.get(ctx.name);
    if (!ca || !ctx.policies.length) return;
    const seen = new Set<string>();
    for (const p of ctx.policies) {
      if (seen.has(p.name)) this.bag.error("duplicate-name", `Duplicate policy "${p.name}"`, [...p.path, "name"], { element: this.el(ctx, p) });
      seen.add(p.name);
    }
    // tests/generated/test_<context>_policies.py must not collide with a use case or aggregate test file.
    for (const clash of [...ctx.useCases.map((u) => u.name), ...ctx.aggregates.map((a) => toSnake(a.name))].filter((n) => n === "policies")) {
      this.bag.error("reserved-name", `"${clash}" clashes with the generated policy tests of ${ctx.name}`, [...ctx.policies[0]!.path, "name"], { element: ctx.name, hint: "Rename the use case or aggregate" });
    }
    for (const p of ctx.policies) this.checkPolicy(ctx, ca, p);
  }

  el(ctx: ContextIR, p: PolicyIR): string {
    return `${ctx.name} › ${p.name}`;
  }

  checkPolicy(ctx: ContextIR, ca: ContextAnalysis, p: PolicyIR): void {
    const el = this.el(ctx, p);
    checkSnakeName(this.bag, p.name, "Policy name", [...p.path, "name"], el);
    const wpath = [...p.path, "when"];
    const ref = parseEventRef(p.when);
    let event: EventInfo | undefined;
    let evCtx: ContextAnalysis | undefined;
    if (!ref) {
      this.bag.error("invalid-reference", `"when" must name an event: Event (this context) or Context.Event, got "${p.when}"`, wpath, { element: el });
    } else {
      evCtx = this.contexts.get(ref.context ?? ctx.name);
      if (!evCtx) this.unknownContext(ref.context!, wpath, el);
      else {
        event = evCtx.events.get(ref.name);
        if (!event) {
          const elsewhere = [...this.contexts.values()].find((c) => c !== evCtx && c.events.has(ref.name));
          const s = closest(ref.name, [...evCtx.events.keys()]);
          this.bag.error("unknown-event", `Event ${ref.name} is not emitted in context ${evCtx.ir.name}`, wpath, {
            element: el,
            hint: elsewhere ? `It is emitted by ${elsewhere.ir.name}; write when: ${elsewhere.ir.name}.${ref.name}` : s ? `Did you mean "${s}"?` : "Events are declared in the emits of an operation or factory",
          });
        }
      }
    }
    const uc = ctx.useCases.find((u) => u.name === p.run);
    if (!uc) {
      const s = closest(p.run, ctx.useCases.map((u) => u.name));
      this.bag.error("unknown-use-case", `Unknown use case "${p.run}" in context ${ctx.name}`, [...p.path, "run"], {
        element: el,
        hint: s ? `Did you mean "${s}"?` : "A policy runs a use case of its own context; declare it under use_cases",
      });
    }
    if (!event || !evCtx) return;
    const cross = evCtx.ir.name !== ctx.name;
    let relationship: RelationshipIR | undefined;
    if (cross) {
      const up = evCtx.ir.name;
      const rels = this.model.relationships.filter((r) => r.upstream === up && r.downstream === ctx.name);
      relationship = rels.find((r) => r.events.includes(event!.name));
      if (!rels.length) {
        this.bag.error("missing-relationship", `Policy ${p.name} consumes ${up}.${event.name} from another context, but no relationship ${up} → ${ctx.name} declares that event contract`, wpath, {
          element: el,
          hint: `Cross-context integration needs an explicit contract. Add at the top level:\nrelationships:\n  - { upstream: ${up}, downstream: ${ctx.name}, pattern: customer_supplier, events: [${event.name}] }`,
        });
      } else if (!relationship) {
        const r = rels[0]!;
        this.bag.error("event-not-in-contract", `Relationship ${up} → ${ctx.name} does not list ${event.name} in its events`, wpath, {
          element: el,
          hint: `Add it to the contract: events: [${[...r.events, event.name].join(", ")}] (relationships[${this.model.relationships.indexOf(r)}])`,
        });
      }
    }
    const sec = this.model.security;
    if (sec?.tenancy && uc && useCaseScope(sec, ctx, uc) === "tenant" && !eventIsTenantScoped(sec, evCtx.ir, event.sources)) {
      this.bag.error("policy-without-tenant", `Policy ${p.name} runs ${uc.name}, which works on tenant-scoped data, but ${event.name} comes from shared (tenancy: global) data and carries no tenant`, wpath, {
        element: el,
        hint: "React to an event of a tenant-scoped aggregate, or make the use case touch only shared data",
      });
    }
    const info: PolicyInfo = { event: { context: evCtx.ir.name, name: event.name }, crossContext: cross, relationship, usesClock: false, usesIds: false };
    if (uc) this.checkPolicyArgs(ctx, ca, p, uc, event, evCtx, info, el);
    ca.policies.set(p.name, info);
  }

  checkPolicyArgs(ctx: ContextIR, ca: ContextAnalysis, p: PolicyIR, uc: UseCaseIR, event: EventInfo, evCtx: ContextAnalysis, info: PolicyInfo, el: string): void {
    const inputs = ca.fieldTypes.get(uc.command) ?? new Map<string, Type>();
    const eventFields = event.fields.map((f) => f.name);
    const args: Record<string, TExpr> = {};
    setTyped(p, { args });
    for (const k of Object.keys(p.args)) {
      if (!uc.input.some((f) => f.name === k)) {
        const s = closest(k, uc.input.map((f) => f.name));
        this.bag.error("unknown-argument", `Use case ${uc.name} has no input "${k}"`, [...p.path, "args", k], {
          element: el,
          hint: s ? `Did you mean "${s}"?` : uc.input.length ? `Inputs: ${uc.input.map((f) => f.name).join(", ")}` : `${uc.name} takes no input`,
        });
      }
    }
    for (const f of uc.input) {
      const t = inputs.get(f.name);
      const src = p.args[f.name];
      if (src === undefined) {
        if (f.required) {
          const same = event.fields.find((x) => x.name === f.name) ?? (f.name.endsWith("_id") ? event.fields.find((x) => x.name === "id") : undefined);
          this.bag.error("missing-argument", `Missing argument "${f.name}" for use case ${uc.name}`, Object.keys(p.args).length ? [...p.path, "args"] : p.path, {
            element: el,
            hint: same ? `Map it from the event: args: { ${f.name}: event.${same.name} }` : `Use event.<field> (${eventFields.join(", ") || "the event has no fields"}), clock.now, ids.new or a literal`,
          });
        }
        continue;
      }
      if (!t) continue;
      const apath = [...p.path, "args", f.name];
      const m = /^\s*event((?:\s*\.\s*[A-Za-z_][A-Za-z0-9_]*)*)\s*$/.exec(src);
      if (m) {
        const segs = m[1]!.split(".").map((x) => x.trim()).filter(Boolean);
        const e = this.eventPath(event, evCtx, segs, apath, el);
        if (!e) continue;
        if (info.crossContext && crossesAsModelType(e.type)) {
          this.bag.error("cross-context-type", `event.${segs.join(".")} is ${typeToString(e.type)}, a type of ${evCtx.ir.name} that ${ctx.name} cannot hold`, apath, {
            element: el,
            hint: "Across contexts pass values only (String, Integer, UUID, DateTime, …): pick a field of the value object, e.g. event.email.value",
          });
          continue;
        }
        if (!assignable(e.type, t)) {
          this.bag.error("type-mismatch", `event.${segs.join(".")} is ${typeToString(e.type)} but input "${f.name}" of ${uc.name} is ${typeToString(t)}`, apath, {
            element: el,
            hint: e.type.k === "optional" ? "The event field may be null; make the input optional (required: false)" : undefined,
          });
          continue;
        }
        args[f.name] = e;
        continue;
      }
      const r = checkExpression(src, makeEnv(ctx, { allowPorts: true }), t);
      for (const err of r.errors) {
        this.bag.error("invalid-expression", err.message, apath, {
          element: el,
          hint: /\bevent\b/.test(src) ? "Write event.<field> alone as the argument; policies do not compute with event fields" : err.hint ?? `in "${src}" at column ${err.start + 1}`,
        });
      }
      if (!r.expr) continue;
      walk(r.expr, (n) => {
        if (n.t === "port" && n.port === "clock") info.usesClock = true;
        if (n.t === "port" && n.port === "ids") info.usesIds = true;
      });
      args[f.name] = r.expr;
    }
  }

  /** Resolves `event.a.b` against the event payload and the upstream context's value objects. */
  eventPath(event: EventInfo, evCtx: ContextAnalysis, segs: string[], path: Path, el: string): TExpr | undefined {
    if (!segs.length) {
      this.bag.error("invalid-expression", "Pass a field of the event, not the event itself", path, { element: el, hint: `e.g. event.${event.fields[0]?.name ?? "id"}` });
      return undefined;
    }
    let cur: TExpr = { t: "local", name: "event", type: { k: "event", name: event.name } };
    let fields = new Map(event.fields.map((f) => [f.name, f.type]));
    let owner = event.name;
    for (const [i, seg] of segs.entries()) {
      const ft = fields.get(seg);
      if (!ft) {
        const s = closest(seg, [...fields.keys()]);
        this.bag.error("unknown-field", `${owner} has no field "${seg}"`, path, { element: el, hint: s ? `Did you mean "${s}"?` : `Fields: ${[...fields.keys()].join(", ") || "none"}` });
        return undefined;
      }
      cur = { t: "field", name: seg, owner: cur, type: ft };
      if (i === segs.length - 1) break;
      if (ft.k === "optional") {
        this.bag.error("invalid-expression", `${owner}.${seg} may be null, so its fields cannot be read here`, path, { element: el });
        return undefined;
      }
      if (ft.k !== "vo" && ft.k !== "entity") {
        this.bag.error("invalid-expression", `${owner}.${seg} is ${typeToString(ft)} and has no fields`, path, { element: el });
        return undefined;
      }
      fields = evCtx.fieldTypes.get(ft.name) ?? new Map();
      owner = ft.name;
    }
    return cur;
  }

  /** A use case that publishes the event its own policy consumes (directly or through other policies) loops forever. */
  checkPolicyCycles(): void {
    const deps = new Map<string, string[]>();
    const via = new Map<string, { ctx: ContextIR; policy: PolicyIR }>();
    for (const ctx of this.model.contexts) {
      const ca = this.contexts.get(ctx.name);
      if (!ca) continue;
      for (const p of ctx.policies) {
        const info = ca.policies.get(p.name);
        const uc = ca.useCases.get(p.run);
        if (!info || !uc) continue;
        const from = `${info.event.context}.${info.event.name}`;
        const to = uc.publishes.map((e) => `${ctx.name}.${e}`);
        deps.set(from, [...(deps.get(from) ?? []), ...to]);
        for (const t of to) if (!via.has(`${from}→${t}`)) via.set(`${from}→${t}`, { ctx, policy: p });
      }
    }
    for (const cycle of findCycles(deps)) {
      const steps = cycle.map((n, i) => ({ node: n, by: via.get(`${n}→${cycle[(i + 1) % cycle.length]}`) }));
      const first = steps[0]!.by;
      if (!first) continue;
      const chain = steps.map((s) => `${s.node} → (${s.by ? `${s.by.ctx.name}.${s.by.policy.name}` : "?"})`).join(" → ");
      this.bag.warning("policy-cycle", `Policies form a loop: ${chain} → ${cycle[0]}`, [...first.policy.path, "when"], {
        element: this.el(first.ctx, first.policy),
        hint: "Each event runs a use case that publishes an event of the loop again. Stop the chain with a condition in a use case, or split the reaction",
      });
    }
  }

  /**
   * Names the TypeScript target cannot emit: type names that the generated modules also use unqualified (JavaScript
   * globals, runtime exports, generated companions such as `OrderInput`), and class fields named `constructor`.
   */
  checkTypeScriptNames(): void {
    for (const ca of this.contexts.values()) {
      const ctx = ca.ir;
      const types: { name: string; kind: string; path: Path }[] = [
        ...ctx.errors.map((e) => ({ name: e.name, kind: "error", path: [...e.path, "name"] })),
        ...ctx.enums.map((e) => ({ name: e.name, kind: "enum", path: [...e.path, "name"] })),
        ...ctx.valueObjects.map((v) => ({ name: v.name, kind: "value object", path: [...v.path, "name"] })),
        ...ctx.aggregates.flatMap((a) => [
          { name: a.name, kind: "aggregate", path: [...a.path, "name"] },
          ...a.entities.map((en) => ({ name: en.name, kind: "entity", path: [...en.path, "name"] })),
        ]),
        ...ctx.useCases.map((u) => ({ name: u.command, kind: "command", path: [...u.path, "command"] })),
        ...[...ca.events.values()].map((e) => ({ name: e.name, kind: "event", path: [...ctx.path, "name"] })),
      ];
      // Companions the TypeScript target declares next to the model's types (one module namespace per context).
      const companions = new Map<string, string>();
      const add = (name: string, of: string) => companions.set(name, of);
      for (const e of ctx.errors) if (e.details.length) add(`${e.name}Details`, `the details type of ${e.name}`);
      for (const e of ctx.enums) add(`${e.name}Schema`, `the schema of ${e.name}`);
      for (const v of ctx.valueObjects) {
        add(`${v.name}Input`, `the input type of ${v.name}`);
        add(`${v.name}Schema`, `the schema of ${v.name}`);
      }
      for (const a of ctx.aggregates) {
        for (const x of [a, ...a.entities]) {
          add(`${x.name}Props`, `the props type of ${x.name}`);
          add(`${x.name}Input`, `the input type of ${x.name}`);
        }
        add(`InMemory${a.name}Repository`, `the test repository of ${a.name}`);
      }
      for (const u of ctx.useCases) {
        add(`${u.command}Input`, `the input type of ${u.command}`);
        add(`${pascal(u.name)}Runner`, `the runner interface of ${u.name}`);
      }
      for (const e of ca.events.values()) {
        add(`${e.name}Input`, `the payload type of ${e.name}`);
        add(`${e.name}Schema`, `the schema of ${e.name}`);
      }
      if (ca.events.size) {
        add(`${ctx.name}Event`, `the union of the events of ${ctx.name}`);
        add(`${ctx.name}EventSchema`, `the schema of the events of ${ctx.name}`);
      }
      for (const p of ca.policies.values()) {
        if (p.crossContext) {
          add(`${p.event.context}Translator`, `the translator interface from ${p.event.context}`);
          add(`PassThrough${p.event.context}Translator`, `the pass-through translator from ${p.event.context}`);
        }
      }
      for (const t of types) {
        if (TS_RESERVED_TYPES.has(t.name)) {
          this.bag.error("reserved-name", `"${t.name}" cannot name a ${t.kind} when generating TypeScript: the generated code uses it`, t.path, {
            element: `${ctx.name} › ${t.name}`,
            hint: "It is a JavaScript global or a name of the generated runtime; rename the type",
          });
        } else if (companions.has(t.name)) {
          this.bag.error("reserved-name", `"${t.name}" clashes with ${companions.get(t.name)} in the generated TypeScript`, t.path, {
            element: `${ctx.name} › ${t.name}`,
            hint: "Rename the type",
          });
        }
      }
      // `type` is the discriminator of every generated event ("<Context>.<Event>").
      for (const a of ctx.aggregates) {
        for (const m of [...a.factories, ...a.operations]) {
          for (const em of m.emits) {
            for (const f of em.fields) {
              if (f.name === "type") {
                this.bag.error("reserved-name", `An event field cannot be named "type" when generating TypeScript (it holds "<Context>.<Event>")`, [...f.path, "name"], {
                  element: `${ctx.name} › ${em.name}`,
                  hint: "Rename the field, e.g. kind",
                });
              }
            }
          }
        }
      }
      for (const x of ctx.aggregates.flatMap((a) => [a, ...a.entities])) {
        for (const f of x.fields) {
          if (f.name === "constructor") {
            this.bag.error("reserved-name", `A field cannot be named "constructor" when generating TypeScript (it is not a valid class field)`, [...f.path, "name"], {
              element: `${ctx.name} › ${x.name}`,
            });
          }
        }
      }
    }
  }

  checkContractUsage(): void {
    for (const r of this.model.relationships) {
      const down = this.contexts.get(r.downstream);
      const up = this.contexts.get(r.upstream);
      if (!down || !up || r.pattern === "separate_ways") continue;
      r.events.forEach((e, i) => {
        const consumed = [...down.policies.values()].some((p) => p.event.context === r.upstream && p.event.name === e);
        if (!consumed && up.events.has(e)) {
          this.bag.info("unused-contract-event", `${r.downstream} has no policy that consumes ${r.upstream}.${e}`, [...r.path, "events", i], {
            element: this.relEl(r),
            hint: `Add a policy to ${r.downstream} with when: ${r.upstream}.${e}, or remove the event from the contract`,
          });
        }
      });
    }
  }
}

/** Parses a policy's `when`: `Event` or `Context.Event`. */
export function parseEventRef(src: string): { context?: string; name: string } | undefined {
  const m = /^\s*(?:([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(src);
  if (!m) return undefined;
  return m[1] ? { context: m[1], name: m[2]! } : { name: m[2]! };
}

/** Enum / value object / entity types are classes of one context and cannot cross a context boundary. */
function crossesAsModelType(t: Type): boolean {
  const b = unwrap(t);
  return b.k === "enum" || b.k === "vo" || b.k === "entity" || b.k === "aggregate";
}

/** Python built-ins (and the loop variable) that generated expressions refer to by bare name. */
const PY_EXPR_NAMES = new Set(["len", "sum", "min", "max", "any", "all", "tuple", "item_"]);
/** Bare names inside a generated use case method. */

function checkSnakeName(bag: DiagnosticBag, name: string, what: string, path: Path, element?: string): void {
  if (!SNAKE.test(name)) {
    bag.error("invalid-name", `${what} "${name}" must be snake_case`, path, { element, hint: `e.g. ${toSnake(name)}` });
  } else if (PY_KEYWORDS.has(name)) {
    bag.error("reserved-name", `${what} "${name}" is a Python keyword`, path, { element, hint: `e.g. ${name}_` });
  } else if (name.startsWith("model_") || RESERVED_MEMBERS.has(name)) {
    bag.error("reserved-name", `${what} "${name}" clashes with a generated or Pydantic member name`, path, { element });
  }
}

class ContextValidator {
  readonly fieldTypes = new Map<string, Map<string, Type>>();
  readonly events = new Map<string, EventInfo>();
  readonly useCases = new Map<string, UseCaseInfo>();
  readonly policies = new Map<string, PolicyInfo>();
  /** Names that become Python classes in the context namespace. */
  readonly typeNames = new Map<string, { kind: string; path: Path }>();
  /**
   * Fields (by owner) and parameters / inputs (by element) whose declared type is already reported as an error.
   * Later references to them are not reported again ("Unknown name", "has no field"): one mistake, one diagnostic.
   */
  readonly brokenFields = new Map<string, Set<string>>();
  readonly brokenNames = new Map<string, Set<string>>();

  markBroken(map: Map<string, Set<string>>, key: string, name: string): void {
    map.set(key, (map.get(key) ?? new Set()).add(name));
  }

  /** True when `name` of `owner` (a type, or "Aggregate.member" for parameters) has a declared type in error. */
  isBroken(owner: string, name: string): boolean {
    if (this.brokenFields.get(owner)?.has(name)) return true;
    const dot = owner.indexOf(".");
    return dot > 0 && !!this.brokenNames.get(`${this.el(owner.slice(0, dot))} › ${owner.slice(dot + 1)}`)?.has(name);
  }

  constructor(
    readonly bag: DiagnosticBag,
    readonly ctx: ContextIR,
    readonly security?: SecurityIR,
  ) {}

  el(...parts: (string | undefined)[]): string {
    return [this.ctx.name, ...parts.filter(Boolean)].join(" › ");
  }

  run(): ContextAnalysis {
    this.registerTypes();
    this.checkErrors();
    this.checkEnums();
    for (const vo of this.ctx.valueObjects) this.checkValueObject(vo);
    this.checkValueObjectCycles();
    for (const ag of this.ctx.aggregates) this.checkAggregate(ag);
    this.checkExtensionPoints();
    for (const uc of this.ctx.useCases) checkUseCase(this, uc);
    this.checkDuplicateSnake(
      this.ctx.useCases.map((u) => ({ name: u.name, path: [...u.path, "name"] })),
      "use case",
    );
    for (const ag of this.ctx.aggregates) {
      this.checkDuplicateSnake(ag.scenarios.map((s) => ({ name: s.name, path: [...s.path, "name"] })), "scenario", this.el(ag.name));
      for (const sc of ag.scenarios) checkAggregateScenario(this, ag, sc);
    }
    for (const uc of this.ctx.useCases) {
      this.checkDuplicateSnake(uc.scenarios.map((s) => ({ name: s.name, path: [...s.path, "name"] })), "scenario", this.el(uc.name));
      for (const sc of uc.scenarios) checkUseCaseScenario(this, uc, sc);
    }
    checkQueries(this);
    const ir = this.ctx;
    return {
      ir,
      fieldTypes: this.fieldTypes,
      get exprs() {
        return typedExprs(ir);
      },
      events: this.events,
      useCases: this.useCases,
      policies: this.policies,
    };
  }

  unknownAggregate(name: string, path: Path, el: string): void {
    const s = closest(name, this.ctx.aggregates.map((a) => a.name));
    this.bag.error("unknown-aggregate", `Unknown aggregate "${name}"`, path, { element: el, hint: s ? `Did you mean "${s}"?` : undefined });
  }

  // -- registration & naming ------------------------------------------------

  registerTypes(): void {
    const reg = (name: string, kind: string, path: Path) => {
      if (!PASCAL.test(name)) {
        this.bag.error("invalid-name", `${kind} name "${name}" must be PascalCase`, path, { element: this.el(name) });
      }
      if (this.security && (SECURITY_TYPE_NAMES as readonly string[]).includes(name)) {
        this.bag.error("reserved-name", `"${name}" is defined by the generated security code`, path, { element: this.el(name), hint: `Rename the ${kind}` });
      }
      if ((this.security?.tenancy || this.security?.roleDefs) && (RBAC_TYPE_NAMES as readonly string[]).includes(name)) {
        this.bag.error("reserved-name", `"${name}" is defined by the generated security code (permissions / tenancy)`, path, { element: this.el(name), hint: `Rename the ${kind}` });
      }
      if (RESERVED_TYPES.has(name)) {
        this.bag.error("reserved-name", `"${name}" is reserved by the generator`, path, { element: this.el(name), hint: `Rename the ${kind}` });
      }
      const prev = this.typeNames.get(name);
      if (prev) {
        this.bag.error("duplicate-name", `"${name}" is already defined as a ${prev.kind}`, path, { element: this.el(name) });
        return;
      }
      this.typeNames.set(name, { kind, path });
    };
    for (const e of this.ctx.errors) reg(e.name, "error", [...e.path, "name"]);
    for (const e of this.ctx.enums) reg(e.name, "enum", [...e.path, "name"]);
    for (const v of this.ctx.valueObjects) reg(v.name, "value object", [...v.path, "name"]);
    for (const a of this.ctx.aggregates) {
      reg(a.name, "aggregate", [...a.path, "name"]);
      reg(`${a.name}Repository`, "repository", [...a.path, "name"]);
      for (const en of a.entities) reg(en.name, "entity", [...en.path, "name"]);
    }
    for (const u of this.ctx.useCases) {
      reg(u.command, "command", [...u.path, "command"]);
      reg(`${pascal(u.name)}UseCase`, "use case class", [...u.path, "name"]);
    }
    for (const p of this.ctx.policies) reg(`${pascal(p.name)}Policy`, "policy class", [...p.path, "name"]);
    // Events are registered once each (possibly emitted from several places).
    const eventSeen = new Set<string>();
    for (const a of this.ctx.aggregates) {
      for (const m of [...a.factories, ...a.operations]) {
        for (const e of m.emits) {
          if (!eventSeen.has(e.name)) {
            eventSeen.add(e.name);
            reg(e.name, "event", [...e.path, "name"]);
          }
        }
      }
    }
  }

  checkSnake(name: string, what: string, path: Path, element?: string): void {
    checkSnakeName(this.bag, name, what, path, element);
  }

  /** Parameters and use case variables become bare Python names; they must not shadow names the generated expressions use. */
  checkLocalName(name: string, what: string, path: Path, element: string): void {
    if (PY_EXPR_NAMES.has(name)) {
      this.bag.error("reserved-name", `${what} "${name}" would hide the Python built-in ${name}() used by generated rules`, path, { element, hint: `e.g. ${name}_value` });
    }
  }

  checkDuplicateSnake(items: { name: string; path: Path }[], what: string, element?: string): void {
    const seen = new Set<string>();
    for (const it of items) {
      if (seen.has(it.name)) this.bag.error("duplicate-name", `Duplicate ${what} "${it.name}"`, it.path, { element });
      seen.add(it.name);
    }
  }

  resolve(typeSrc: string, path: Path, aggregate?: string, element?: string): Type | undefined {
    const r = resolveType(typeSrc, { context: this.ctx, aggregate });
    if (!r.ok) {
      this.bag.error("unknown-type", r.message, path, { hint: r.hint, element });
      return undefined;
    }
    return r.type;
  }

  // -- fields ---------------------------------------------------------------

  checkFields(
    ownerName: string,
    fields: FieldIR[],
    opts: { aggregate?: string; element: string; allowAggregateTypes?: boolean; allowEntity?: boolean; firstNumber?: number },
  ): Map<string, Type> {
    const types = new Map<string, Type>();
    this.checkDuplicateSnake(fields.map((f) => ({ name: f.name, path: [...f.path, "name"] })), "field", opts.element);
    this.checkFieldNumbers(ownerName, fields, opts.firstNumber ?? 1, opts.element);
    for (const f of fields) {
      this.checkSnake(f.name, "Field name", [...f.path, "name"], opts.element);
      const t = this.resolve(f.type, [...f.path, "type"], opts.aggregate, opts.element);
      if (!t) {
        this.markBroken(this.brokenFields, ownerName, f.name);
        continue;
      }
      const base = t.k === "list" ? t.item : t;
      if (base.k === "aggregate") {
        this.bag.error("aggregate-boundary", `Field "${f.name}" holds aggregate ${base.name} directly`, [...f.path, "type"], {
          element: opts.element,
          hint: `Reference other aggregates by identity: Ref[${base.name}]`,
        });
        this.markBroken(this.brokenFields, ownerName, f.name);
        continue;
      }
      if (base.k === "entity" && !opts.allowEntity) {
        this.bag.error("aggregate-boundary", `Field "${f.name}" of ${ownerName} cannot hold entity ${base.name}`, [...f.path, "type"], {
          element: opts.element,
          hint: "Value objects, commands and events may only contain values, not entities",
        });
        this.markBroken(this.brokenFields, ownerName, f.name);
        continue;
      }
      if (t.k === "optional") {
        this.bag.error("invalid-type", `Use "required: false" instead of Optional[...]`, [...f.path, "type"], { element: opts.element });
        continue;
      }
      this.checkConstraints(f, t, opts.element);
      types.set(f.name, f.required ? t : { k: "optional", inner: t });
    }
    this.fieldTypes.set(ownerName, types);
    return types;
  }

  checkConstraints(f: FieldIR, t: Type, element: string): void {
    const c = f.constraints;
    const p = [...f.path, "constraints"];
    const isStr = t.k === "primitive" && t.name === "String";
    const isNum = t.k === "primitive" && (t.name === "Integer" || t.name === "Decimal");
    const isDec = t.k === "primitive" && t.name === "Decimal";
    const isList = t.k === "list";
    const need = (keys: (keyof typeof c)[], ok: boolean, what: string) => {
      for (const k of keys) {
        if (c[k] !== undefined && !ok) {
          this.bag.error("invalid-constraint", `Constraint "${k}" applies only to ${what}, but "${f.name}" is ${typeToString(t)}`, [...p, k], { element });
        }
      }
    };
    need(["min_length", "max_length", "pattern"], isStr, "String fields");
    need(["min", "max"], isNum, "Integer or Decimal fields");
    need(["max_digits", "decimal_places"], isDec, "Decimal fields");
    need(["min_items", "max_items"], isList, "List fields");
    const pairs: [keyof typeof c, keyof typeof c][] = [
      ["min_length", "max_length"],
      ["min", "max"],
      ["min_items", "max_items"],
    ];
    for (const [lo, hi] of pairs) {
      const a = c[lo] as number | undefined;
      const b = c[hi] as number | undefined;
      if (a !== undefined && b !== undefined && a > b) {
        this.bag.error("invalid-constraint", `${lo} (${a}) is greater than ${hi} (${b})`, [...p, lo], { element });
      }
    }
    for (const k of ["min_length", "max_length", "min_items", "max_items", "max_digits", "decimal_places"] as const) {
      const v = c[k];
      if (v !== undefined && (!Number.isInteger(v) || v < 0)) {
        this.bag.error("invalid-constraint", `${k} must be a non-negative integer`, [...p, k], { element });
      }
    }
    if (c.pattern !== undefined) {
      try {
        new RegExp(c.pattern);
      } catch {
        this.bag.error("invalid-constraint", `pattern is not a valid regular expression`, [...p, "pattern"], { element });
      }
      if (/\(\?<[A-Za-z]/.test(c.pattern)) {
        this.bag.warning("portability", "Named groups differ between JavaScript and Python; prefer plain groups", [...p, "pattern"], { element });
      }
    }
  }

  // -- errors & enums -------------------------------------------------------

  checkErrors(): void {
    const codes = new Map<string, Path>();
    for (const e of this.ctx.errors) {
      const el = this.el(e.name);
      if (!SNAKE.test(e.code)) this.bag.error("invalid-name", `Error code "${e.code}" must be snake_case`, [...e.path, "code"], { element: el });
      if (codes.has(e.code)) this.bag.error("duplicate-name", `Error code "${e.code}" is used by more than one error`, [...e.path, "code"], { element: el });
      codes.set(e.code, e.path);
      if (!e.message.trim()) this.bag.error("missing-key", "Error message must not be empty", [...e.path, "message"], { element: el });
      const details = this.checkFields(e.name, e.details, { element: el });
      for (const n of details.keys()) {
        if (["message", "code", "details", "args"].includes(n)) {
          this.bag.error("reserved-name", `Error detail "${n}" clashes with the exception API`, [...e.path, "details"], { element: el });
        }
      }
    }
  }

  checkEnums(): void {
    for (const e of this.ctx.enums) {
      const el = this.el(e.name);
      if (e.values.length === 0) this.bag.error("empty-enum", `Enum ${e.name} has no values`, [...e.path, "values"], { element: el });
      const seen = new Set<string>();
      e.values.forEach((v, i) => {
        if (!SNAKE.test(v)) this.bag.error("invalid-name", `Enum value "${v}" must be snake_case`, [...e.path, "values", i], { element: el });
        if (seen.has(v)) this.bag.error("duplicate-name", `Duplicate enum value "${v}"`, [...e.path, "values", i], { element: el });
        seen.add(v);
      });
    }
  }

  // -- value objects --------------------------------------------------------

  checkValueObject(vo: ValueObjectIR): void {
    const el = this.el(vo.name);
    if (vo.fields.length === 0) this.bag.error("empty-value-object", `Value object ${vo.name} has no fields`, [...vo.path, "fields"], { element: el });
    const types = this.checkFields(vo.name, vo.fields, { element: el });
    for (const [field, steps] of Object.entries(vo.normalize)) {
      const t = types.get(field);
      const np = [...vo.path, "normalize", field];
      if (!vo.fields.some((f) => f.name === field)) {
        this.bag.error("unknown-field", `normalize refers to unknown field "${field}"`, np, { element: el });
      } else if (t && !(t.k === "primitive" && t.name === "String") && !(t.k === "optional" && sameType(t.inner, T.String))) {
        this.bag.error("invalid-normalize", `normalize applies only to String fields; "${field}" is ${typeToString(t)}`, np, { element: el });
      }
      if (steps.includes("lower") && steps.includes("upper")) {
        this.bag.warning("invalid-normalize", `normalize for "${field}" has both lower and upper; the last one wins`, np, { element: el });
      }
    }
    this.checkInvariants(vo.invariants, makeEnv(this.ctx, { self: { name: vo.name, fields: types } }), el, types, "value object");
  }

  checkValueObjectCycles(): void {
    const deps = new Map<string, string[]>();
    for (const vo of this.ctx.valueObjects) {
      const t = this.fieldTypes.get(vo.name) ?? new Map();
      deps.set(
        vo.name,
        [...t.values()].flatMap((x) => {
          const b = unwrap(x);
          return b.k === "vo" ? [b.name] : [];
        }),
      );
    }
    for (const cycle of findCycles(deps)) {
      const vo = this.ctx.valueObjects.find((v) => v.name === cycle[0])!;
      this.bag.error("circular-dependency", `Value objects form a cycle: ${cycle.join(" → ")} → ${cycle[0]}`, [...vo.path, "fields"], {
        element: this.el(vo.name),
        hint: "Break the cycle; value objects must be finite values",
      });
    }
  }

  // -- invariants / guards --------------------------------------------------

  checkInvariants(invariants: InvariantIR[], env: ExprEnv, el: string, fields: Map<string, Type>, owner: "aggregate" | "entity" | "value object"): void {
    for (const inv of invariants) {
      const iel = `${el} › ${inv.name}`;
      this.checkSnake(inv.name, "Invariant name", [...inv.path, "name"], iel);
      if (fields.has(inv.name)) this.bag.error("duplicate-name", `Invariant "${inv.name}" has the same name as a field`, [...inv.path, "name"], { element: iel });
      this.checkErrorRef(inv.error, [...inv.path, "error"], iel);
      if (owner !== "aggregate" && inv.checkOn.length > 0 && !inv.checkOn.includes("construct")) {
        this.bag.error("never-checked", `Invariant ${inv.name} is never checked: the generated code runs ${owner === "entity" ? "an entity's" : "a value object's"} invariants only when it is built`, [...inv.path, "check_on"], {
          element: iel,
          hint: "Add construct to check_on, or leave check_on out",
        });
      }
      if (owner === "aggregate" && inv.checkOn.length === 1 && inv.checkOn[0] === "construct") {
        this.bag.info(
          "construct-implies-transition",
          "With immutable replacement every transition constructs a new instance, so this invariant is also checked after transitions",
          [...inv.path, "check_on"],
          { element: iel },
        );
      }
      const e = this.expr(inv.expression, [...inv.path, "expression"], env, T.Boolean, iel);
      setTyped(inv, { expression: e });
      if (e && referencedFields(e).size === 0) {
        this.bag.warning("constant-rule", `Invariant ${inv.name} does not reference any field`, [...inv.path, "expression"], { element: iel });
      }
    }
  }

  expr(src: string, path: Path, env: ExprEnv, expected: Type | undefined, element: string): TExpr | undefined {
    const r = checkExpression(src, env, expected);
    for (const err of r.errors) {
      const unknown = err.kind?.code === "unknown-name" ? err.kind.name : undefined;
      if (unknown && (this.brokenFields.get(env.self?.name ?? "")?.has(unknown) || this.brokenNames.get(element)?.has(unknown))) continue;
      const shadow = err.kind?.code === "type-mismatch" ? shadowedEnumValue(src, env) : undefined;
      if (shadow) {
        this.bag.error("invalid-expression", `${err.message}: "${shadow.name}" is the ${shadow.kind} ${shadow.name} (${typeToString(shadow.type)}), not the enum value ${shadow.enumName}.${shadow.name}`, path, {
          element,
          hint: `A bare name means the ${shadow.kind} when one exists. Write ${shadow.enumName}.${shadow.name} for the enum value (or rename the ${shadow.kind})`,
        });
        continue;
      }
      this.bag.error("invalid-expression", err.message, path, {
        element,
        hint: err.hint ?? `in "${src}" at column ${err.start + 1}`,
      });
    }
    if (r.expr && r.nodeCount > 25) {
      this.bag.warning("complex-rule", `Expression is complex (${r.nodeCount} nodes)`, path, {
        element,
        hint: "Split it into several named rules so each one can be reviewed and tested separately",
      });
    }
    return r.expr;
  }

  checkErrorRef(name: string, path: Path, element: string): void {
    if (this.ctx.errors.some((e) => e.name === name)) return;
    const s = closest(name, this.ctx.errors.map((e) => e.name));
    this.bag.error("unknown-error", `Unknown domain error "${name}"`, path, {
      element,
      hint: s ? `Did you mean "${s}"?` : `Declare it under contexts[].errors`,
    });
  }

  params(params: ParameterIR[], el: string, aggregate?: string): Map<string, Type> {
    const m = new Map<string, Type>();
    this.checkDuplicateSnake(params.map((p) => ({ name: p.name, path: [...p.path, "name"] })), "parameter", el);
    for (const p of params) {
      this.checkSnake(p.name, "Parameter name", [...p.path, "name"], el);
      this.checkLocalName(p.name, "Parameter name", [...p.path, "name"], el);
      const t = this.resolve(p.type, [...p.path, "type"], aggregate, el);
      if (t) m.set(p.name, p.required ? t : { k: "optional", inner: t });
      else this.markBroken(this.brokenNames, el, p.name);
    }
    return m;
  }

  // -- aggregates -----------------------------------------------------------

  checkEntityBase(en: EntityIR, aggregate: string): Map<string, Type> {
    const el = this.el(aggregate === en.name ? en.name : `${aggregate} › ${en.name}`);
    const types = this.checkFields(en.name, en.fields, { aggregate, element: el, allowEntity: true });
    const id = en.fields.find((f) => f.name === en.identity);
    if (!id) {
      this.bag.error("unknown-field", `Identity field "${en.identity}" is not defined`, [...en.path, "identity"], { element: el, hint: `Add a field named ${en.identity}` });
    } else {
      const t = types.get(id.name);
      if (!id.required) this.bag.error("invalid-identity", "The identity field must be required", [...id.path, "required"], { element: el });
      if (t && !(t.k === "primitive" && ["UUID", "String", "Integer"].includes(t.name))) {
        this.bag.error("invalid-identity", `Identity must be UUID, String or Integer, got ${typeToString(t)}`, [...id.path, "type"], { element: el });
      }
    }
    return types;
  }

  checkAggregate(ag: AggregateIR): void {
    const el = this.el(ag.name);
    const types = this.checkEntityBase(ag, ag.name);
    for (const en of ag.entities) {
      const et = this.checkEntityBase(en, ag.name);
      this.checkInvariants(en.invariants, makeEnv(this.ctx, { self: { name: en.name, fields: et }, scopeAggregate: ag.name }), this.el(`${ag.name} › ${en.name}`), et, "entity");
    }
    // Entity cycles within the aggregate
    const deps = new Map<string, string[]>();
    for (const en of [ag, ...ag.entities]) {
      const t = this.fieldTypes.get(en.name) ?? new Map();
      deps.set(en.name, [...t.values()].flatMap((x) => (unwrap(x).k === "entity" ? [(unwrap(x) as { name: string }).name] : [])));
    }
    for (const cycle of findCycles(deps)) {
      this.bag.error("circular-dependency", `Entities form a cycle: ${cycle.join(" → ")} → ${cycle[0]}`, [...ag.path, "entities"], { element: el });
    }
    // Unused internal entity
    const used = new Set([...deps.values()].flat());
    for (const en of ag.entities) {
      if (!used.has(en.name)) {
        this.bag.warning("unused-entity", `Entity ${en.name} is not reachable from aggregate root ${ag.name}`, [...en.path, "name"], {
          element: el,
          hint: "Internal entities must be held by the root (directly or via another entity)",
        });
      }
    }
    // Size heuristics — diagnose only, never split automatically.
    const size = ag.fields.length + ag.entities.reduce((n, e) => n + e.fields.length, 0);
    if (size > 25 || ag.entities.length > 5 || ag.operations.length > 15) {
      this.bag.warning("large-aggregate", `Aggregate ${ag.name} is large (${size} fields, ${ag.entities.length} entities, ${ag.operations.length} operations)`, [...ag.path, "name"], {
        element: el,
        hint: "Consider whether all of it must be consistent in one transaction; split candidates are yours to decide",
      });
    }

    // Member names become methods on the same class.
    const members: { name: string; path: Path }[] = [
      ...ag.invariants.map((x) => ({ name: x.name, path: [...x.path, "name"] })),
      ...ag.stateGuards.map((x) => ({ name: x.name, path: [...x.path, "name"] })),
      ...ag.factories.map((x) => ({ name: x.name, path: [...x.path, "name"] })),
      ...ag.operations.map((x) => ({ name: x.name, path: [...x.path, "name"] })),
    ];
    this.checkDuplicateSnake(members, "member (invariant / guard / factory / operation)", el);
    for (const m of members) {
      if (types.has(m.name)) this.bag.error("duplicate-name", `"${m.name}" is both a field and a member of ${ag.name}`, m.path, { element: el });
    }

    const selfEnv = () => makeEnv(this.ctx, { self: { name: ag.name, fields: types, aggregate: ag } });
    this.checkInvariants(ag.invariants, selfEnv(), el, types, "aggregate");
    this.checkAggregateAccess(ag, types, el);
    this.checkAggregateTenancy(ag, el);

    for (const g of ag.stateGuards) {
      const gel = `${el} › ${g.name}`;
      this.checkSnake(g.name, "State guard name", [...g.path, "name"], gel);
      this.checkErrorRef(g.error, [...g.path, "error"], gel);
      const params = this.params(g.parameters, gel, ag.name);
      const env = selfEnv();
      env.params = params;
      setTyped(g, { expression: this.expr(g.expression, [...g.path, "expression"], env, T.Boolean, gel) });
    }

    for (const f of ag.factories) {
      const fel = `${el} › ${f.name}`;
      this.checkSnake(f.name, "Factory name", [...f.path, "name"], fel);
      const params = this.params(f.parameters, fel, ag.name);
      this.checkEntityParameters(ag, "Factory", f.name, f.parameters, params, fel);
      if (f.require.length) {
        this.bag.error("invalid-require", "Factories cannot require state guards because no state exists yet", [...f.path, "require"], {
          element: fel,
          hint: "Express creation preconditions as invariants (checked on construct)",
        });
      }
      const env = makeEnv(this.ctx, { params, scopeAggregate: ag.name });
      const typedFields = setTyped(f, { fields: {} }).fields;
      for (const [field, src] of Object.entries(f.fields)) {
        const t = types.get(field);
        if (!t) {
          if (!this.isBroken(ag.name, field)) this.bag.error("unknown-field", `${ag.name} has no field "${field}"`, [...f.path, "fields", field], { element: fel });
          continue;
        }
        const e = this.expr(src, [...f.path, "fields", field], env, t, fel);
        if (e) typedFields[field] = e;
      }
      for (const fd of ag.fields) {
        if (fd.required && !(fd.name in f.fields)) {
          this.bag.error("missing-field", `Factory ${f.name} does not set required field "${fd.name}"`, [...f.path, "fields"], { element: fel });
        }
      }
      this.checkEmits(ag, f.name, "factory", f.emits, params, types, fel);
    }

    for (const op of ag.operations) {
      const oel = `${el} › ${op.name}`;
      this.checkSnake(op.name, "Operation name", [...op.path, "name"], oel);
      const params = this.params(op.parameters, oel, ag.name);
      this.checkEntityParameters(ag, "Operation", op.name, op.parameters, params, oel);
      for (const p of params.keys()) {
        if (types.has(p)) {
          this.bag.warning("shadowed-field", `Parameter "${p}" shadows field ${ag.name}.${p} inside ${op.name}`, [...op.path, "parameters"], {
            element: oel,
            hint: "Rename the parameter so rules are unambiguous",
          });
        }
      }
      const typed = setTyped(op, { require: [], changes: {} });
      op.require.forEach((src, i) => {
        const env = selfEnv();
        env.params = params;
        env.allowSelfGuards = true;
        const e = this.expr(src, [...op.path, "require", i], env, T.Boolean, oel);
        if (e && !(e.t === "guard" && !e.receiver)) {
          this.bag.error("invalid-require", `require entries must name a state guard of ${ag.name}, e.g. "pending_until_expiry(at)"`, [...op.path, "require", i], {
            element: oel,
            hint: "Write general conditions as a named state guard so the rule has a name and an error",
          });
        } else typed.require[i] = e;
      });
      const env = selfEnv();
      env.params = params;
      for (const [field, src] of Object.entries(op.changes)) {
        const t = types.get(field);
        if (!t) {
          if (this.isBroken(ag.name, field)) continue;
          this.bag.error("unknown-field", `${ag.name} has no field "${field}"`, [...op.path, "changes", field], {
            element: oel,
            hint: closest(field, [...types.keys()]) ? `Did you mean "${closest(field, [...types.keys()])}"?` : undefined,
          });
          continue;
        }
        if (field === ag.identity) {
          this.bag.error("identity-change", `Operation ${op.name} must not change the identity field "${field}"`, [...op.path, "changes", field], { element: oel });
          continue;
        }
        const e = this.expr(src, [...op.path, "changes", field], env, t, oel);
        if (e) typed.changes[field] = e;
      }
      if (Object.keys(op.changes).length === 0 && op.emits.length === 0) {
        this.bag.warning("noop-operation", `Operation ${op.name} neither changes state nor emits events`, [...op.path, "name"], { element: oel });
      }
      this.checkEmits(ag, op.name, "operation", op.emits, params, types, oel);
    }
  }

  /**
   * Entity-typed parameters validate, but a use case can only pass entities it already holds (fields of a loaded
   * aggregate): command inputs carry values and expressions cannot create entities.
   */
  checkEntityParameters(ag: AggregateIR, kind: string, member: string, decl: ParameterIR[], params: Map<string, Type>, el: string): void {
    for (const p of decl) {
      const t = params.get(p.name);
      let base = t;
      while (base && (base.k === "optional" || base.k === "list")) base = base.k === "optional" ? base.inner : base.item;
      if (!t || base?.k !== "entity") continue;
      this.bag.warning("entity-parameter", `${kind} ${member} takes entity ${typeToString(t)} as "${p.name}", which a use case cannot create`, [...p.path, "type"], {
        element: el,
        hint: `Use cases can only pass entities already held by a loaded ${ag.name} (e.g. ${toSnake(ag.name)}.${p.name}); command inputs carry values and expressions cannot build entities. If callers supply new items, take their values (plain fields or a value object) as parameters; otherwise call ${member} only from hand-written code`,
      });
    }
  }

  checkEmits(
    ag: AggregateIR,
    member: string,
    kind: "operation" | "factory",
    emits: EventEmissionIR[],
    params: Map<string, Type>,
    fieldTypes: Map<string, Type>,
    el: string,
  ): void {
    const seen = new Set<string>();
    for (const em of emits) {
      if (seen.has(em.name)) {
        this.bag.error("duplicate-event", `Event ${em.name} is emitted more than once by ${member}`, [...em.path, "name"], { element: el });
      }
      seen.add(em.name);
      const payload: { name: string; type: Type }[] = [];
      const fieldNames = new Set<string>();
      // Event payload expressions see the post-transition state and the parameters.
      const env = makeEnv(this.ctx, { self: { name: ag.name, fields: fieldTypes, aggregate: ag }, params });
      for (const fd of em.fields) {
        if (fieldNames.has(fd.name)) this.bag.error("duplicate-name", `Duplicate event field "${fd.name}"`, fd.path, { element: el });
        fieldNames.add(fd.name);
        this.checkSnake(fd.name, "Event field", fd.path, el);
        if (fd.name === "event_type") {
          this.bag.error("reserved-name", `Event field "event_type" clashes with the tag every generated event carries`, fd.path, {
            element: el,
            hint: "Rename the field, e.g. { name: kind, value: event_type }",
          });
        }
        if (fd.value !== undefined) {
          const e = this.expr(fd.value, [...fd.path, "value"], env, undefined, el);
          setTyped(fd, { value: e });
          if (e && hasDuration(e.type)) {
            this.bag.error("invalid-event-field", `Event field "${fd.name}" carries a Duration; events carry declarable values`, [...fd.path, "value"], {
              element: el,
              hint: "Publish the resulting DateTime instead (e.g. placed_at + hours(24))",
            });
            continue;
          }
          if (e) payload.push({ name: fd.name, type: e.type });
          continue;
        }
        const pt = params.get(fd.name);
        const ft = fieldTypes.get(fd.name);
        if (pt && ft && !sameType(pt, ft)) {
          this.bag.error("ambiguous-event-field", `Event field "${fd.name}" matches both a parameter and a field with different types`, fd.path, {
            element: el,
            hint: `Use { name: ${fd.name}, value: <expression> } to choose explicitly`,
          });
          continue;
        }
        const t = pt ?? ft;
        if (t && (unwrap(t).k === "entity" || unwrap(t).k === "aggregate")) {
          this.bag.error("invalid-event-field", `Event field "${fd.name}" carries ${typeToString(t)}; events must carry values`, fd.path, {
            element: el,
            hint: "Put the identity or a value object in the event instead of an entity",
          });
          continue;
        }
        if (!t) {
          this.bag.error("unknown-field", `Event field "${fd.name}" is neither a parameter of ${member} nor a field of ${ag.name}`, fd.path, {
            element: el,
            hint: `Use { name: ${fd.name}, value: <expression> } for computed values`,
          });
          continue;
        }
        payload.push({ name: fd.name, type: t });
      }
      if (em.when !== undefined) setTyped(em, { when: this.expr(em.when, [...em.path, "when"], env, T.Boolean, el) });

      const existing = this.events.get(em.name);
      if (!existing) {
        this.events.set(em.name, { name: em.name, fields: payload, sources: [{ aggregate: ag.name, member, kind }] });
      } else {
        const same =
          existing.fields.length === payload.length &&
          existing.fields.every((f, i) => f.name === payload[i]!.name && sameType(f.type, payload[i]!.type));
        if (!same) {
          this.bag.error("event-contract-mismatch", `Event ${em.name} is emitted with a different payload than in ${existing.sources[0]!.aggregate}.${existing.sources[0]!.member}`, [...em.path, "fields"], {
            element: el,
            hint: "An event name defines one contract; use the same fields everywhere or rename the event",
          });
        }
        existing.sources.push({ aggregate: ag.name, member, kind });
      }
    }
  }

  // -- authorization (docs/09 §20) ---------------------------------------------

  /** `authorize` / `rate_limit` of an aggregate (its read access); `allow_if` reads the aggregate's fields bare. */
  checkAggregateAccess(ag: AggregateIR, types: Map<string, Type>, el: string): void {
    const sec = this.security;
    if (!sec) return;
    if (!ag.authorize) {
      this.bag.error("missing-authorize", `Aggregate ${ag.name} declares no authorize; with security declared, reading it is denied until you decide who may`, [...ag.path, "name"], {
        element: el,
        hint: "Add authorize: public, authenticated, or { roles: [...], allow_if: <rule over its fields> }",
      });
      return;
    }
    checkAggregateAuthorize(this.bag, ag, el);
    const scope = aggregateScope(sec, ag);
    checkRoles(this.bag, sec, ag.authorize, el, { kind: "aggregate", scope });
    checkRateLimitUse(this.bag, ag, el);
    checkTenantRateLimit(this.bag, sec, ag, scope, el);
    const rule = principalAuthorize(ag.authorize);
    if (rule?.allowIf !== undefined) {
      const env = makeEnv(this.ctx, { self: { name: ag.name, fields: types }, principal: principalEnv(sec) });
      setTyped(rule, { allowIf: this.expr(rule.allowIf, [...rule.path, "allow_if"], env, T.Boolean, el) });
    }
  }

  /**
   * `authorize` / `rate_limit` of a use case. Deny by default: with security declared every use case states who may
   * run it. `allow_if` may read the inputs and the variables of the leading load steps (the only steps that run before
   * it), so no generated path changes anything before authorization.
   */
  checkUseCaseAccess(uc: UseCaseIR, inputTypes: Map<string, Type>, el: string): void {
    const sec = this.security;
    if (!sec) return;
    const a = uc.authorize;
    if (!a) {
      this.bag.error("missing-authorize", `Use case ${uc.name} declares no authorize; with security declared it is denied until you decide who may run it`, [...uc.path, "name"], {
        element: el,
        hint: "Add authorize: public, internal (policies and jobs only), authenticated, or { roles: [...], allow_if: <rule> }",
      });
      return;
    }
    const scope = useCaseScope(sec, this.ctx, uc);
    const touched = touchedAggregates(uc);
    const isShared = (n: string) => {
      const ag = this.ctx.aggregates.find((x) => x.name === n);
      return !!ag && !isTenantScoped(sec, ag);
    };
    const sharedSaves = [...touched.saved].filter(isShared);
    checkRoles(this.bag, sec, a, el, { kind: "use case", scope, writesGlobal: sharedSaves.length > 0 });
    checkRateLimitUse(this.bag, uc, el);
    checkTenantRateLimit(this.bag, sec, uc, scope, el);
    if (sec.tenancy) {
      const touchesTenant = [...touched.all].some((n) => this.ctx.aggregates.some((x) => x.name === n) && !isShared(n));
      if (principalAuthorize(a)?.crossTenant && !touchesTenant) {
        this.bag.error("invalid-authorize", `Use case ${uc.name} touches no tenant-scoped aggregate, so there is no tenant to act in across tenants`, [...a.path, "cross_tenant"], { element: el, hint: "Remove cross_tenant" });
      }
      if ((scope === "tenant" || scope === "cross_tenant") && sharedSaves.length) {
        this.bag.error("tenant-writes-global", `Use case ${uc.name} runs in a tenant but saves shared (tenancy: global) data: ${sharedSaves.join(", ")}`, [...uc.path, "name"], {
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
      if (this.ctx.aggregates.some((x) => x.name === l.aggregate)) locals.set(l.as, { k: "aggregate", name: l.aggregate });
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
      this.bag.error("authorize-too-late", `allow_if uses ${used.map((n) => `"${n}"`).join(", ")}, which a later step binds; authorization runs before every step that is not a leading load`, path, {
        element: el,
        hint: "Move the load steps it needs to the start of steps, or check the condition with an if + fail step instead",
      });
      return;
    }
    setTyped(rule, { allowIf: this.expr(rule.allowIf, path, makeEnv(this.ctx, { locals, allowReceiverGuards: true, principal: principalEnv(sec) }), T.Boolean, el) });
  }

  /**
   * Multi-tenancy of an aggregate (docs/09 §22): `tenancy:` needs security.tenancy; tenant_id is the implicit tenant
   * field; shared (global) data cannot point at one tenant's data.
   */
  checkAggregateTenancy(ag: AggregateIR, el: string): void {
    const sec = this.security;
    if (ag.tenancy !== undefined && !sec?.tenancy) {
      this.bag.error("tenancy-not-declared", "tenancy needs security.tenancy", [...ag.path, "tenancy"], { element: el, hint: "Declare security.tenancy (claim, type) first" });
    }
    if (!sec?.tenancy) return;
    for (const en of [ag, ...ag.entities]) {
      for (const f of en.fields) {
        if (f.name === TENANT_FIELD) {
          this.bag.error("reserved-name", `"${TENANT_FIELD}" is the implicit tenant field once tenancy is declared`, [...f.path, "name"], {
            element: el,
            hint: "Tenant-scoped aggregates get tenant_id automatically (set from the caller's tenant); remove or rename the field",
          });
        }
      }
    }
    for (const m of [...ag.factories, ...ag.operations]) {
      for (const prm of m.parameters) {
        if (prm.name === TENANT_FIELD) this.bag.error("reserved-name", `"${TENANT_FIELD}" is set from the caller's tenant, never passed in`, [...prm.path, "name"], { element: el });
      }
      for (const e of m.emits) {
        for (const f of e.fields) {
          if (f.name === TENANT_FIELD) this.bag.error("reserved-name", `"${TENANT_FIELD}" is added to the events of tenant-scoped aggregates automatically`, f.path, { element: el });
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
        collect(this.fieldTypes.get(en.name)?.get(f.name));
        for (const target of refs) {
          const other = this.ctx.aggregates.find((a) => a.name === target);
          if (other && isTenantScoped(sec, other)) {
            this.bag.error("global-references-tenant", `Shared aggregate ${ag.name} (tenancy: global) references tenant-scoped ${target}`, [...f.path, "type"], {
              element: el,
              hint: `Make ${ag.name} tenant-scoped, or reference it from the tenant side (a field of ${target} of type Ref[${ag.name}])`,
            });
          }
        }
      }
    }
  }

  // -- extension points -----------------------------------------------------

  checkExtensionPoints(): void {
    this.checkDuplicateSnake(this.ctx.extensionPoints.map((x) => ({ name: x.name, path: [...x.path, "name"] })), "extension point");
    for (const x of this.ctx.extensionPoints) {
      const el = this.el(x.name);
      this.checkSnake(x.name, "Extension point name", [...x.path, "name"], el);
      if ((BUILTIN_FUNCTIONS as readonly string[]).includes(x.name)) {
        this.bag.error("reserved-name", `"${x.name}" is a built-in rule function`, [...x.path, "name"], { element: el });
      }
      if (this.security && x.name === "has_role") {
        this.bag.error("reserved-name", '"has_role" is the built-in role check of authorization rules', [...x.path, "name"], { element: el });
      }
      if ((this.security?.roleDefs || this.security?.tenancy) && x.name === "has_permission") {
        this.bag.error("reserved-name", '"has_permission" is the built-in permission check of authorization rules', [...x.path, "name"], { element: el });
      }
      this.params(x.parameters, el);
      const rt = this.resolve(x.returns, [...x.path, "returns"], undefined, el);
      if (rt && (rt.k === "aggregate" || rt.k === "entity")) {
        this.bag.error("invalid-type", "Extension points must return values, not aggregates or entities", [...x.path, "returns"], { element: el });
      }
      if (rt && x.testDefault !== undefined) checkValue(this, x.testDefault, rt, [...x.path, "test_default"], el);
    }
  }

  /** Wire numbers: in protobuf's range, and one field per number (numbers below `first` belong to implicit fields). */
  checkFieldNumbers(ownerName: string, fields: FieldIR[], first: number, element: string): void {
    const taken = new Map<number, string>();
    fieldNumbers(fields, first).forEach((n, i) => {
      const f = fields[i]!;
      const path = f.number === undefined ? [...f.path, "name"] : [...f.path, "number"];
      if (f.number !== undefined && (n < first || n > MAX_FIELD_NUMBER || (n >= RESERVED_FIELD_NUMBERS.from && n <= RESERVED_FIELD_NUMBERS.to))) {
        const range = `${first} to ${MAX_FIELD_NUMBER}, except ${RESERVED_FIELD_NUMBERS.from} to ${RESERVED_FIELD_NUMBERS.to}`;
        this.bag.error("invalid-value", `Field number ${n} of ${ownerName}.${f.name} is not in ${range}`, path, { element });
        return;
      }
      const other = taken.get(n);
      if (other !== undefined) {
        this.bag.error("duplicate-field-number", `${ownerName}.${f.name} and ${other} are both field ${n}`, path, {
          element,
          hint: f.number === undefined ? `A field without number is numbered by its position (${n}); give it a number of its own` : "Give each field its own number",
        });
      } else taken.set(n, f.name);
    });
  }

  // -- use cases ------------------------------------------------------------

  // -- scenarios ------------------------------------------------------------

}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------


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




/**
 * A bare name in `src` that is both a field / parameter / input and a value of an enum (`status == authorized` while
 * the aggregate also has a field `authorized`). Bare names resolve to the field first, which makes the type error
 * that follows confusing; the qualified form `PaymentStatus.authorized` always means the enum value.
 */
function shadowedEnumValue(src: string, env: ExprEnv): { name: string; kind: string; type: Type; enumName: string } | undefined {
  const bare = [...src.replace(/"[^"]*"|'[^']*'/g, '""').matchAll(/(?<![\w.])([A-Za-z_]\w*)(?![\w.(])/g)].map((m) => m[1]!);
  const lookup = (n: string): { kind: string; type: Type } | undefined => {
    const p = env.params.get(n) ?? env.locals.get(n);
    if (p) return { kind: env.params.has(n) ? "parameter" : "input", type: p };
    const f = env.self?.fields.get(n);
    return f ? { kind: "field", type: f } : undefined;
  };
  const enumsInPlay = new Set(
    bare.flatMap((n) => {
      const t = lookup(n)?.type;
      const u = t?.k === "optional" ? t.inner : t;
      return u?.k === "enum" ? [u.name] : [];
    }),
  );
  for (const name of bare) {
    const hit = lookup(name);
    if (!hit) continue;
    const enums = env.context.enums.filter((e) => e.values.includes(name));
    const en = enums.find((e) => enumsInPlay.has(e.name)) ?? enums[0];
    const u = hit.type.k === "optional" ? hit.type.inner : hit.type;
    if (en && !(u.k === "enum" && u.name === en.name)) return { name, ...hit, enumName: en.name };
  }
  return undefined;
}

function walk(e: TExpr, fn: (n: TExpr) => void): void {
  fn(e);
  for (const c of exprChildren(e)) walk(c, fn);
}

export { walk as walkExpr };
/** The context checks the passes (steps.ts, scenarios.ts, queries.ts) share. */
export type { ContextValidator };



function findCycles(deps: Map<string, string[]>): string[][] {
  const cycles: string[][] = [];
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const reported = new Set<string>();
  const visit = (n: string) => {
    state.set(n, 1);
    stack.push(n);
    for (const d of deps.get(n) ?? []) {
      if (!deps.has(d)) continue;
      if (state.get(d) === 1) {
        const cycle = stack.slice(stack.indexOf(d));
        const key = [...cycle].sort().join(",");
        if (!reported.has(key)) {
          reported.add(key);
          cycles.push(cycle);
        }
      } else if (!state.get(d)) visit(d);
    }
    stack.pop();
    state.set(n, 2);
  };
  for (const n of deps.keys()) if (!state.get(n)) visit(n);
  return cycles;
}





export { pascal, toSnake };

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Semantic validation of a parsed model. `keep` drops diagnostics after they are located (the multi-file format
 * drops those of the parts a syntax error cut short); the state-machine check runs when no kept error remains.
 */
export function analyzeModel(model: ModelIR, parsed?: Pick<ParseResult, "locate">, keep: (d: Diagnostic) => boolean = () => true): Analysis {
  const v = new Validator(model);
  v.run();
  const located = (ds: Diagnostic[]) => {
    for (const d of ds) {
      const loc = parsed && d.line === undefined ? parsed.locate(d.path) : undefined;
      if (loc) Object.assign(d, loc);
    }
    return ds.filter(keep);
  };
  const diagnostics = located(v.bag.items);
  // State machines are read from the checked expressions, so only a model without errors gets them.
  if (!hasErrors(diagnostics)) diagnostics.push(...located(stateMachineDiagnostics({ model, contexts: v.contexts, diagnostics: [] })));
  return { model, contexts: v.contexts, diagnostics: sortDiagnostics(diagnostics) };
}

/**
 * Whether the reader's diagnostics leave a model too incomplete to analyse. An unknown key (a typo such as
 * `descripton:`) is ignored by the reader, so the model is still complete and its semantic errors are worth showing.
 * Other shape errors drop elements, and analysing the rest would cascade.
 */
export function blocksAnalysis(diagnostics: readonly Diagnostic[]): boolean {
  return diagnostics.some((d) => d.severity === "error" && d.code !== "unknown-key");
}

/**
 * The errors of `after` that `before` does not have, for refusing an edit that breaks the model. With `renamed`, an
 * error that differs only by spelling the new name instead of the old one is not new.
 */
export function addedErrors(before: readonly Diagnostic[], after: readonly Diagnostic[], renamed?: { from: string; to: string }): Diagnostic[] {
  const key = (d: Diagnostic, rename?: { from: string; to: string }) =>
    `${d.code}\u0000${rename ? d.message.replace(new RegExp(`\\b${rename.to}\\b`, "g"), rename.from) : d.message}`;
  const had = new Set(before.filter((d) => d.severity === "error").map((d) => key(d)));
  return after.filter((d) => d.severity === "error" && !had.has(key(d, renamed)));
}

/** Parse + semantic validation. Same function is used by the CLI and the Web server. */
export function validateModelText(text: string): ValidateResult & { locate: ParseResult["locate"] } {
  const parsed = parseModel(text);
  const locate = parsed.locate;
  if (!parsed.model || blocksAnalysis(parsed.diagnostics)) {
    return { model: parsed.model, diagnostics: sortDiagnostics(parsed.diagnostics), ok: false, locate };
  }
  const analysis = analyzeModel(parsed.model, parsed);
  const diagnostics = sortDiagnostics([...parsed.diagnostics, ...analysis.diagnostics]);
  return { model: parsed.model, analysis, diagnostics, ok: !diagnostics.some((d) => d.severity === "error"), locate };
}
