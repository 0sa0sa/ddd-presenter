/** The checked expressions the analysis put on the IR (`typed`), with the source path of each. */
import type { TExpr } from "./checker.ts";
import { formatPath, type Path } from "./diagnostics.ts";
import { type AggregateIR, type AuthorizeIR, type ContextIR, type EventEmissionIR, type InvariantIR, principalAuthorize, type StepIR } from "./ir.ts";

type Entry = [Path, TExpr];

function* invariants(list: InvariantIR[]): Generator<Entry> {
  for (const inv of list) if (inv.typed?.expression) yield [[...inv.path, "expression"], inv.typed.expression];
}

function* authorize(owner: AuthorizeIR | undefined): Generator<Entry> {
  const a = principalAuthorize(owner);
  if (a?.typed?.allowIf) yield [[...a.path, "allow_if"], a.typed.allowIf];
}

function* emissions(list: EventEmissionIR[]): Generator<Entry> {
  for (const em of list) {
    for (const fd of em.fields) if (fd.typed?.value) yield [[...fd.path, "value"], fd.typed.value];
    if (em.typed?.when) yield [[...em.path, "when"], em.typed.when];
  }
}

function* record(path: Path, typed: Record<string, TExpr> | undefined): Generator<Entry> {
  for (const [k, e] of Object.entries(typed ?? {})) yield [[...path, k], e];
}

/** Every checked expression of an aggregate: invariants (its entities' too), state guards, factories, operations, authorize. */
export function* aggregateExprs(ag: AggregateIR): Generator<Entry> {
  yield* invariants(ag.invariants);
  for (const en of ag.entities) yield* invariants(en.invariants);
  for (const g of ag.stateGuards) if (g.typed?.expression) yield [[...g.path, "expression"], g.typed.expression];
  for (const f of ag.factories) {
    yield* record([...f.path, "fields"], f.typed?.fields);
    yield* emissions(f.emits);
  }
  for (const op of ag.operations) {
    for (const [i, e] of (op.typed?.require ?? []).entries()) if (e) yield [[...op.path, "require", i], e];
    yield* record([...op.path, "changes"], op.typed?.changes);
    yield* emissions(op.emits);
  }
  yield* authorize(ag.authorize);
}

function* steps(list: StepIR[]): Generator<Entry> {
  for (const s of list) {
    if (s.kind === "load" && s.typed?.by) yield [[...s.path, "by"], s.typed.by];
    if (s.kind === "create" || s.kind === "invoke") yield* record([...s.path, "args"], s.typed?.args);
    if (s.kind === "if") {
      if (s.typed?.condition) yield [[...s.path, "condition"], s.typed.condition];
      yield* steps(s.then);
      yield* steps(s.else);
    }
    if (s.kind === "let" && s.typed?.value) yield [[...s.path, "value"], s.typed.value];
    if (s.kind === "return" && s.typed?.value) yield [s.path, s.typed.value];
  }
}

/** Every checked expression of a context, by the path of its source. */
export function* contextExprs(ctx: ContextIR): Generator<Entry> {
  for (const vo of ctx.valueObjects) yield* invariants(vo.invariants);
  for (const ag of ctx.aggregates) yield* aggregateExprs(ag);
  for (const uc of ctx.useCases) {
    yield* authorize(uc.authorize);
    yield* steps(uc.steps);
  }
  for (const p of ctx.policies) yield* record([...p.path, "args"], p.typed?.args);
}

/**
 * Puts the checked expressions on an IR element. Not enumerable: the IR still serializes, clones and compares as the
 * plain data that was written, and only code that asks for `typed` sees it.
 */
export function setTyped<N extends { typed?: object }>(node: N, typed: NonNullable<N["typed"]>): NonNullable<N["typed"]> {
  Object.defineProperty(node, "typed", { value: typed, enumerable: false, writable: true, configurable: true });
  return typed;
}

/** The checked expression of an element of a model without errors (generation and proofs run only on those). */
export function expectTyped(e: TExpr | undefined, path: Path): TExpr {
  if (!e) throw new Error(`missing typed expression at ${formatPath(path)}`);
  return e;
}

/** `formatPath(path)` → checked expression: the side table the analysis used to return, derived from the IR. */
export function typedExprs(ctx: ContextIR): Map<string, TExpr> {
  return new Map([...contextExprs(ctx)].map(([p, e]) => [formatPath(p), e]));
}
