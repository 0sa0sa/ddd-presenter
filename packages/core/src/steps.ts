/** The use case pass: inputs, steps (a dataflow over the variables and the unsaved changes), returns and access. */
import { makeEnv, nullFacts, type ExprEnv, type TExpr } from "./checker.ts";
import type { Path } from "./diagnostics.ts";
import type { AggregateIR, ParameterIR, StepIR, UseCaseIR } from "./ir.ts";
import { principalAuthorize, TENANT_FIELD } from "./ir.ts";
import { checkUseCaseAccess } from "./access.ts";
import { setTyped } from "./typed.ts";
import { closest, hasDuration, resolveType, sameType, T, typeToString, type Type } from "./types.ts";
import { walkExpr, type ContextValidator, type UseCaseInfo } from "./validate.ts";

export function checkUseCase(cv: ContextValidator, uc: UseCaseIR): void {
  const el = cv.el(uc.name);
  cv.checkSnake(uc.name, "Use case name", [...uc.path, "name"], el);
  // A cross-tenant use case's request carries the tenant as field 1 (not a model field).
  const firstNumber = principalAuthorize(uc.authorize)?.crossTenant && cv.security?.tenancy ? 2 : 1;
  const inputTypes = cv.checkFields(uc.command, uc.input, { element: el, firstNumber });
  for (const name of cv.brokenFields.get(uc.command) ?? []) cv.markBroken(cv.brokenNames, el, name);
  if (uc.idempotencyKey) {
    const kt = inputTypes.get(uc.idempotencyKey);
    if (!kt && !cv.brokenFields.get(uc.command)?.has(uc.idempotencyKey)) {
      cv.bag.error("unknown-field", `idempotency_key "${uc.idempotencyKey}" is not an input field`, [...uc.path, "idempotency_key"], { element: el });
    } else if (kt && !(kt.k === "ref" || (kt.k === "primitive" && ["String", "UUID", "Integer"].includes(kt.name)))) {
      // The generated use case stores results under str(<key>); only scalar keys have a stable text form.
      cv.bag.error("invalid-idempotency-key", `idempotency_key "${uc.idempotencyKey}" must be a required String, UUID, Integer or Ref input, got ${typeToString(kt)}`, [...uc.path, "idempotency_key"], {
        element: el,
        hint: "Add a request id input (e.g. request_id: UUID) that the caller repeats when it retries",
      });
    }
  }
  if (uc.retry && !uc.idempotencyKey) {
    // retry: true declares that callers re-send the same command; without a key every retry would run again.
    cv.bag.error("missing-idempotency-key", `Use case ${uc.name} may be retried but declares no idempotency_key`, [...uc.path, "retry"], {
      element: el,
      hint: "Add an input the caller repeats on retry (e.g. request_id: UUID) and name it in idempotency_key",
    });
  }
  if (cv.security) {
    for (const f of uc.input) {
      if (f.name === "principal") {
        cv.bag.error("reserved-name", '"principal" is the caller of the use case once security is declared', [...f.path, "name"], { element: el, hint: "Rename the input (e.g. principal_id)" });
      }
      if (f.name === TENANT_FIELD && cv.security.tenancy) {
        cv.bag.error("reserved-name", `"${TENANT_FIELD}" is never an input: the tenant comes from the caller's token (a cross_tenant use case gets it as the target tenant)`, [...f.path, "name"], { element: el });
      }
    }
  }
  if (uc.steps.length === 0) cv.bag.warning("empty-use-case", `Use case ${uc.name} has no steps`, [...uc.path, "steps"], { element: el });

  const info: UseCaseInfo = { usesClock: false, usesIds: false, repositories: [], extensions: [], publishes: [], idsCount: 0 };
  const returnTypes: { type: Type; path: Path }[] = [];
  const state: StepState = {
    locals: new Map(inputTypes),
    aggregates: new Map(),
    produced: new Set(),
    changed: new Set(),
    unsaved: new Map(),
    terminated: false,
    declared: new Set(),
  };
  checkSteps(cv, uc, uc.steps, state, info, returnTypes, el);
  if (!state.terminated) {
    for (const [v, p] of state.unsaved) {
      cv.bag.warning("unsaved-change", `"${v}" is changed but never saved`, p, { element: el, hint: `Add "- save: ${v}" after the change` });
    }
  }
  if (returnTypes.length) {
    const first = returnTypes[0]!;
    // Integer and Decimal returns unify to Decimal (the Integer is converted).
    const numeric = returnTypes.every((r) => r.type.k === "primitive" && (r.type.name === "Integer" || r.type.name === "Decimal"));
    let returnType = first.type;
    if (numeric && returnTypes.some((r) => sameType(r.type, T.Decimal))) returnType = T.Decimal;
    for (const r of returnTypes.slice(1)) {
      if (!numeric && !sameType(r.type, first.type)) {
        cv.bag.error("inconsistent-return", `Returns ${typeToString(r.type)} here but ${typeToString(first.type)} elsewhere`, r.path, { element: el });
      }
    }
    if (!allPathsTerminate(cv, uc.steps)) {
      cv.bag.error("missing-return", `Some paths through ${uc.name} end without "return" or "fail"`, [...uc.path, "steps"], {
        element: el,
        hint: "Add a return to every branch",
      });
    }
    info.returnType = returnType;
  }
  // Count aggregate instances (variables), not types: changing two orders is two consistency boundaries too.
  const touched = [...(state.aggregatesTouched ?? new Map<string, string>())];
  if (uc.transaction === "required" && touched.length > 1) {
    const list = touched.map(([v, ag]) => `${v}: ${ag}`).join(", ");
    cv.bag.warning("multi-aggregate-transaction", `Use case ${uc.name} changes several aggregates (${list}) in one transaction`, [...uc.path, "steps"], {
      element: el,
      hint: "Aggregates are consistency boundaries; prefer one aggregate per transaction and domain events for the rest",
    });
  }
  checkUseCaseAccess(cv, uc, inputTypes, el);
  info.repositories = uniqSorted(info.repositories);
  info.extensions = uniqSorted(info.extensions);
  info.publishes = uniqSorted(info.publishes);
  cv.useCases.set(uc.name, info);
}

export function allPathsTerminate(cv: ContextValidator, steps: StepIR[]): boolean {
  for (const s of steps) {
    if (s.kind === "return" || s.kind === "fail") return true;
    if (s.kind === "if" && allPathsTerminate(cv, s.then) && allPathsTerminate(cv, s.else)) return true;
  }
  return false;
}

export function stepEnv(cv: ContextValidator, state: StepState): ExprEnv {
  return makeEnv(cv.ctx, { locals: state.locals, allowPorts: true, allowReceiverGuards: true, allowExtensions: true });
}

export function noteUsage(cv: ContextValidator, e: TExpr | undefined, info: UseCaseInfo): void {
  if (!e) return;
  walkExpr(e, (n) => {
    if (n.t === "port" && n.port === "clock") info.usesClock = true;
    if (n.t === "port" && n.port === "ids") {
      info.usesIds = true;
      info.idsCount++;
    }
    if (n.t === "extension") info.extensions.push(n.name);
  });
}

export function checkSteps(cv: ContextValidator, uc: UseCaseIR, steps: StepIR[], state: StepState, info: UseCaseInfo, returns: { type: Type; path: Path }[], el: string): void {
  for (const step of steps) {
    if (state.terminated) {
      cv.bag.error("unreachable-step", "This step can never run because a previous step returns or fails", step.path, { element: el });
      return;
    }
    switch (step.kind) {
      case "load": {
        const ag = cv.ctx.aggregates.find((a) => a.name === step.aggregate);
        if (!ag) {
          cv.unknownAggregate(step.aggregate, [...step.path, "aggregate"], el);
          break;
        }
        info.repositories.push(ag.name);
        const idType = cv.fieldTypes.get(ag.name)?.get(ag.identity);
        setTyped(step, { by: cv.expr(step.by, [...step.path, "by"], stepEnv(cv, state), idType, el) });
        if (step.notFound) cv.checkErrorRef(step.notFound, [...step.path, "not_found"], el);
        else {
          cv.bag.info("default-not-found", `No not_found error declared; the generic AggregateNotFound is raised`, step.path, { element: el });
        }
        bind(cv, step.as, ag.name, [...step.path, "as"], state, el);
        break;
      }
      case "create": {
        const ag = cv.ctx.aggregates.find((a) => a.name === step.aggregate);
        if (!ag) {
          cv.unknownAggregate(step.aggregate, [...step.path, "aggregate"], el);
          break;
        }
        info.repositories.push(ag.name);
        const f = ag.factories.find((x) => x.name === step.factory);
        if (!f) {
          cv.bag.error("unknown-member", `${ag.name} has no factory "${step.factory}"`, [...step.path, "factory"], {
            element: el,
            hint: ag.factories.length ? `Factories: ${ag.factories.map((x) => x.name).join(", ")}` : `Declare it under ${ag.name}.factories`,
          });
          break;
        }
        setTyped(step, { args: checkArgs(cv, ag, f.name, f.parameters, step.args, [...step.path, "args"], state, info, el) });
        for (const em of f.emits) state.produced.add(em.name);
        bind(cv, step.as, ag.name, [...step.path, "as"], state, el);
        state.changed.add(step.as);
        state.unsaved.set(step.as, step.path);
        (state.aggregatesTouched ??= new Map()).set(step.as, ag.name);
        break;
      }
      case "invoke": {
        const agName = state.aggregates.get(step.target);
        if (!agName) {
          cv.bag.error("unknown-variable", `"${step.target}" is not a loaded or created aggregate`, [...step.path, "target"], {
            element: el,
            hint: "Load it first with a load step",
          });
          break;
        }
        const ag = cv.ctx.aggregates.find((a) => a.name === agName)!;
        const op = ag.operations.find((o) => o.name === step.operation);
        if (!op) {
          const s = closest(step.operation, ag.operations.map((o) => o.name));
          cv.bag.error("unknown-member", `${ag.name} has no operation "${step.operation}"`, [...step.path, "operation"], {
            element: el,
            hint: s ? `Did you mean "${s}"?` : undefined,
          });
          break;
        }
        setTyped(step, { args: checkArgs(cv, ag, op.name, op.parameters, step.args, [...step.path, "args"], state, info, el) });
        for (const em of op.emits) state.produced.add(em.name);
        if (Object.keys(op.changes).length) {
          state.changed.add(step.target);
          state.unsaved.set(step.target, step.path);
        }
        (state.aggregatesTouched ??= new Map()).set(step.target, ag.name);
        break;
      }
      case "save": {
        if (!state.aggregates.has(step.target)) {
          cv.bag.error("unknown-variable", `"${step.target}" is not a loaded or created aggregate`, step.path, { element: el });
          break;
        }
        if (!state.changed.has(step.target)) {
          cv.bag.info("save-unchanged", `"${step.target}" is saved without being changed`, step.path, { element: el });
        }
        state.unsaved.delete(step.target);
        break;
      }
      case "publish": {
        if (!cv.events.has(step.event)) {
          const s = closest(step.event, [...cv.events.keys()]);
          cv.bag.error("unknown-event", `Event ${step.event} is not emitted by any operation or factory`, step.path, {
            element: el,
            hint: s ? `Did you mean "${s}"?` : "Declare it in an operation's emits",
          });
          break;
        }
        if (!state.produced.has(step.event)) {
          cv.bag.error("event-not-produced", `Event ${step.event} is published but no earlier step in this path emits it`, step.path, {
            element: el,
            hint: "Invoke the operation or factory that emits it before publishing",
          });
        }
        if (step.afterCommit && uc.transaction === "none") {
          cv.bag.error("publish-after-commit-without-transaction", "publish_after_commit requires transaction: required", step.path, { element: el });
        }
        info.publishes.push(step.event);
        break;
      }
      case "if": {
        const e = cv.expr(step.condition, [...step.path, "condition"], stepEnv(cv, state), T.Boolean, el);
        setTyped(step, { condition: e });
        noteUsage(cv, e, info);
        const a = cloneState(state);
        const b = cloneState(state);
        if (e) {
          narrowLocals(a, nullFacts(e, true));
          narrowLocals(b, nullFacts(e, false));
        }
        checkSteps(cv, uc, step.then, a, info, returns, el);
        checkSteps(cv, uc, step.else, b, info, returns, el);
        if (step.then.length === 0) cv.bag.warning("empty-branch", "The then-branch is empty", [...step.path, "then"], { element: el });
        mergeState(state, a, b);
        break;
      }
      case "let": {
        const vpath = [...step.path, "value"];
        const e = cv.expr(step.value, vpath, stepEnv(cv, state), undefined, el);
        setTyped(step, { value: e });
        noteUsage(cv, e, info);
        const ok = declareVariable(cv, step.name, [...step.path, "name"], state, el);
        if (!e || !ok) break;
        if (e.type.k === "aggregate") {
          cv.bag.error("invalid-let", `"${step.name}" would name the aggregate ${e.type.name}; aggregates are named by the "as" of a load or create step`, vpath, { element: el });
          break;
        }
        if (e.type.k === "null") {
          cv.bag.error("invalid-let", `The type of "${step.name}" cannot be inferred from null`, vpath, { element: el });
          break;
        }
        state.locals.set(step.name, e.type);
        break;
      }
      case "fail": {
        cv.checkErrorRef(step.error, step.path, el);
        state.terminated = true;
        break;
      }
      case "return": {
        const e = cv.expr(step.value, step.path, stepEnv(cv, state), undefined, el);
        setTyped(step, { value: e });
        noteUsage(cv, e, info);
        if (e) {
          if (e.type.k === "aggregate" || e.type.k === "entity") {
            cv.bag.error("invalid-return", "Use cases must not return aggregates or entities; return an identity or value", step.path, { element: el });
          } else if (hasDuration(e.type)) {
            cv.bag.error("invalid-return", "Use cases cannot return a Duration", step.path, { element: el, hint: "Return a DateTime (e.g. the deadline) or another declarable value" });
          } else {
            returns.push({ type: e.type, path: step.path });
          }
        }
        for (const [v, p] of state.unsaved) {
          cv.bag.warning("unsaved-change", `"${v}" is changed but not saved before return`, p, { element: el });
        }
        state.terminated = true;
        break;
      }
    }
  }
}

export function checkArgs(cv: ContextValidator, 
  ag: AggregateIR,
  member: string,
  params: ParameterIR[],
  args: Record<string, string>,
  path: Path,
  state: StepState,
  info: UseCaseInfo,
  el: string,
): Record<string, TExpr> {
  const typed: Record<string, TExpr> = {};
  for (const k of Object.keys(args)) {
    if (!params.some((p) => p.name === k)) {
      cv.bag.error("unknown-argument", `${ag.name}.${member} has no parameter "${k}"`, [...path, k], { element: el });
    }
  }
  for (const p of params) {
    const src = args[p.name];
    if (src === undefined) {
      if (p.required) cv.bag.error("missing-argument", `Missing argument "${p.name}" for ${ag.name}.${member}`, path, { element: el });
      continue;
    }
    const r = resolveType(p.type, { context: cv.ctx, aggregate: ag.name });
    if (!r.ok) continue;
    const t: Type = p.required ? r.type : { k: "optional", inner: r.type };
    const e = cv.expr(src, [...path, p.name], stepEnv(cv, state), t, el);
    noteUsage(cv, e, info);
    if (e) typed[p.name] = e;
  }
  return typed;
}

export function bind(cv: ContextValidator, name: string, aggregate: string, path: Path, state: StepState, el: string): void {
  if (!declareVariable(cv, name, path, state, el)) return;
  state.locals.set(name, { k: "aggregate", name: aggregate });
  state.aggregates.set(name, aggregate);
}

/**
 * Checks a new use case variable (`as` or `let`). Names are unique in the whole use case, even across
 * if-branches, because each becomes one typed Python local. Returns false for a duplicate.
 */
export function declareVariable(cv: ContextValidator, name: string, path: Path, state: StepState, el: string): boolean {
  cv.checkSnake(name, "Variable name", path, el);
  if (state.locals.has(name) || state.declared.has(name)) {
    cv.bag.error("duplicate-name", `"${name}" is already defined in this use case`, path, {
      element: el,
      hint: state.locals.has(name) ? undefined : "Variables of different if-branches also need different names",
    });
    return false;
  }
  state.declared.add(name);
  if (name === "clock" || name === "ids") cv.bag.error("reserved-name", `"${name}" is reserved for ports`, path, { element: el });
  else if (name === "principal" && cv.security) cv.bag.error("reserved-name", '"principal" is the caller of the use case once security is declared', path, { element: el });
  else if (USE_CASE_RESERVED.has(name)) cv.bag.error("reserved-name", `"${name}" is reserved by the generated use case code`, path, { element: el });
  else cv.checkLocalName(name, "Variable name", path, el);
  return true;
}

export interface StepState {
  locals: Map<string, Type>;
  aggregates: Map<string, string>;
  produced: Set<string>;
  /** Aggregate variables changed (created or invoked with changes) on this path. */
  changed: Set<string>;
  /** Aggregate variables changed since their last save on this path → where the change happened. */
  unsaved: Map<string, Path>;
  terminated: boolean;
  /** Aggregate variables changed (created or invoked) so far → their aggregate type. */
  aggregatesTouched?: Map<string, string>;
  /** Every variable name declared so far in the use case (shared by all branches). */
  declared: Set<string>;
}

function cloneState(s: StepState): StepState {
  return {
    locals: new Map(s.locals),
    aggregates: new Map(s.aggregates),
    produced: new Set(s.produced),
    changed: new Set(s.changed),
    unsaved: new Map(s.unsaved),
    terminated: s.terminated,
    aggregatesTouched: new Map(s.aggregatesTouched ?? []),
    declared: s.declared,
  };
}

/** After an if-step: continue with what holds on all non-terminated branches. */
function mergeState(target: StepState, a: StepState, b: StepState): void {
  const live = [a, b].filter((s) => !s.terminated);
  target.aggregatesTouched = new Map([...(a.aggregatesTouched ?? []), ...(b.aggregatesTouched ?? [])]);
  if (live.length === 0) {
    target.terminated = true;
    return;
  }
  const [first, ...rest] = live as [StepState, ...StepState[]];
  // Variables bound inside a branch are scoped to that branch.
  target.unsaved = new Map();
  for (const s of live) {
    for (const v of s.changed) if (target.locals.has(v)) target.changed.add(v);
    for (const [v, p] of s.unsaved) if (target.locals.has(v) && !target.unsaved.has(v)) target.unsaved.set(v, p);
  }
  target.produced = new Set([...first.produced].filter((e) => rest.every((s) => s.produced.has(e))));
  // A null check whose other branch returns or fails narrows the rest of the use case (`if x == null then fail`).
  for (const [v, t] of target.locals) {
    if (t.k === "optional" && live.every((s) => s.locals.get(v)?.k !== "optional")) target.locals.set(v, t.inner);
  }
}

function narrowLocals(s: StepState, facts: string[]): void {
  for (const f of facts) {
    const name = /^local\.(\w+)$/.exec(f)?.[1];
    const t = name === undefined ? undefined : s.locals.get(name);
    if (t?.k === "optional") s.locals.set(name!, t.inner);
  }
}

const USE_CASE_RESERVED = new Set(["command", "emitted", "after_commit", "self"]);

function uniqSorted(xs: string[]): string[] {
  return [...new Set(xs)].sort();
}
