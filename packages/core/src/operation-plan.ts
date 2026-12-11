/**
 * The checks a factory or an operation runs, in the order it runs them (docs/13 §2.4, `SEMANTICS.checkOrder`). Both
 * generators emit this sequence, their property tests declare the errors it can raise, and the proofs (the Z3
 * encoding and the Lean statements) turn it into obligations: one plan, so "proven" is about the code that runs.
 */
import { exprChildren, type TExpr } from "./checker.ts";
import type { AggregateIR, Constraints, EntityIR, EventEmissionIR, FactoryIR, FieldIR, InvariantIR, NormalizeStep, OperationIR, ValueObjectIR } from "./ir.ts";
import type { ProofSource, ProofSourceKind } from "./proofs.ts";
import { SEMANTICS } from "./semantics.ts";
import { expectTyped } from "./typed.ts";
import { parseTypeExpr, type Type } from "./types.ts";
import type { Path } from "./diagnostics.ts";
import type { ContextAnalysis } from "./validate.ts";

type Owner = ValueObjectIR | EntityIR | AggregateIR;

/** A check of a record, with the rule it stands for. */
export type RecordCheck =
  | { phase: "field-constraint"; field: FieldIR; source: ProofSource }
  | { phase: "construct-invariant" | "transition-invariant"; invariant: InvariantIR; source: ProofSource };

/** What building a value object, an entity or an aggregate root checks, in run order. */
export interface RecordPlan {
  /** Normalization of a value object's string fields (before the constraints). */
  normalize: Record<string, NormalizeStep[]>;
  /** The field constraints, then the construct invariants, then (a root after an operation) the transition-only ones. */
  checks: RecordCheck[];
  construct: InvariantIR[];
  /** A root's transition-only invariants, run after every operation. A value object's or an entity's never run. */
  transition: InvariantIR[];
}

/** The plan of an aggregate root (`root`: its checks after an operation too) or of a value object or entity it holds. */
export function recordPlan(owner: Owner, root: boolean): RecordPlan {
  const kind: ProofSourceKind = root ? "invariant" : "normalize" in owner ? "vo-invariant" : "entity-invariant";
  const construct = owner.invariants.filter((i) => i.checkOn.includes("construct"));
  const transition = root ? owner.invariants.filter((i) => i.checkOn.includes("transition") && !i.checkOn.includes("construct")) : [];
  return {
    normalize: "normalize" in owner ? owner.normalize : {},
    checks: [
      ...owner.fields.filter(isChecked).map((field): RecordCheck => ({ phase: "field-constraint", field, source: constraintSource(owner.name, field) })),
      ...construct.map((invariant): RecordCheck => ({ phase: "construct-invariant", invariant, source: invariantSource(owner.name, invariant, kind) })),
      ...transition.map((invariant): RecordCheck => ({ phase: "transition-invariant", invariant, source: invariantSource(owner.name, invariant, kind) })),
    ],
    construct,
    transition,
  };
}

/**
 * The invariants the generated code checks on a record, so the ones a proof may assume hold for any instance: all
 * of a root's (a transition-only one is checked after every operation, and a factory's new state is checked by the
 * `initial` obligation), only the construct ones of a value object or an internal entity (nothing ever runs their
 * transition-only invariants). In declaration order.
 */
export function enforcedInvariants<I extends { checkOn: string[] }>(owner: { invariants: I[] }, root: boolean): I[] {
  return root ? owner.invariants : owner.invariants.filter((i) => i.checkOn.includes("construct"));
}

/** An event a call emits: built from the checked new state, when `when` holds. */
export interface PlannedEvent {
  emission: EventEmissionIR;
  when?: TExpr;
  /**
   * Payload fields; without `value` the field copies the parameter or the new state's field of the same name. `range`:
   * the event's schema checks a computed Integer value against the Integer range (a copied one already passed it).
   */
  fields: { name: string; value?: TExpr; range?: ProofSource }[];
}

/** One factory or operation: its checks in the order the generated code runs them (`SEMANTICS.checkOrder`). */
export interface OperationPlan {
  aggregate: AggregateIR;
  kind: "factory" | "operation";
  member: FactoryIR | OperationIR;
  /** guard: the require guards (a factory has none: there is no state yet). */
  guards: TExpr[];
  /**
   * build: the new state's values (every field a factory sets, the fields an operation changes), in field order,
   * computed from the state before. The value objects and entities they build run their own `recordPlan` checks.
   */
  values: { field: FieldIR; expr: TExpr }[];
  /** field-constraint, construct-invariant, transition-invariant: the aggregate's checks on the new state. */
  state: RecordCheck[];
  /** A factory's transition-only invariants: not checked on the new state, so it may leave them false. */
  initial: InvariantIR[];
  /** event: built after the new state passed its checks. */
  events: PlannedEvent[];
  /** The value objects and entities the values and the events build (`construct`, `with`). */
  built: Owner[];
  /** Every domain error a call can raise (sorted): its guards', its checks', the built records' and ConstraintViolation. */
  errors: string[];
}

/** The plan of a factory or an operation of a model without errors. */
export function operationPlan(ca: ContextAnalysis, ag: AggregateIR, member: FactoryIR | OperationIR, kind: "factory" | "operation"): OperationPlan {
  const root = recordPlan(ag, true);
  const op = kind === "operation" ? (member as OperationIR) : undefined;
  const f = kind === "factory" ? (member as FactoryIR) : undefined;
  const guards = op ? op.require.map((_, i) => expectTyped(op.typed?.require[i], [...op.path, "require", i])) : [];
  const given = op ? op.changes : f!.fields;
  const typedValues = (op ? op.typed?.changes : f!.typed?.fields) ?? {};
  const values = ag.fields.filter((fd) => given[fd.name] !== undefined).map((field) => ({ field, expr: expectTyped(typedValues[field.name], [...member.path, op ? "changes" : "fields", field.name]) }));
  const events = member.emits.map((emission): PlannedEvent => ({
    emission,
    ...(emission.when !== undefined ? { when: expectTyped(emission.typed?.when, [...emission.path, "when"]) } : {}),
    fields: emission.fields.map((fd) => {
      if (fd.value === undefined) return { name: fd.name };
      const value = expectTyped(fd.typed?.value, [...fd.path, "value"]);
      return { name: fd.name, value, ...(typeHoldsIntegers(value.type) ? { range: rangeSource(emission.name, fd.name, fd.path) } : {}) };
    }),
  }));
  const state = op ? root.checks : root.checks.filter((c) => c.phase !== "transition-invariant");
  const built = builtRecords(ca, ag, [...values.map((v) => v.expr), ...events.flatMap((e) => e.fields.flatMap((x) => (x.value ? [x.value] : [])))]);

  const errors = new Set<string>([SEMANTICS.divisionByZero, "ConstraintViolation"]);
  for (const g of guards) for (const name of guardCalls(g)) {
    const sg = ag.stateGuards.find((s) => s.name === name);
    if (sg) errors.add(sg.error);
  }
  for (const c of state) if (c.phase !== "field-constraint") errors.add(c.invariant.error);
  for (const owner of built) for (const inv of recordPlan(owner, false).construct) errors.add(inv.error);
  return { aggregate: ag, kind, member, guards, values, state, initial: op ? [] : root.transition, events, built, errors: [...errors].sort() };
}

/** Every factory's and operation's plan, factories first. */
export function operationPlans(ca: ContextAnalysis, ag: AggregateIR): OperationPlan[] {
  return [...ag.factories.map((x) => operationPlan(ca, ag, x, "factory")), ...ag.operations.map((x) => operationPlan(ca, ag, x, "operation"))];
}

function guardCalls(e: TExpr, out: string[] = []): string[] {
  if (e.t === "guard" && !e.receiver) out.push(e.guard);
  exprChildren(e).forEach((c) => guardCalls(c, out));
  return out;
}

/** The value objects and entities `exprs` build, in first-built order. */
function builtRecords(ca: ContextAnalysis, ag: AggregateIR, exprs: TExpr[]): Owner[] {
  const names = new Set<string>();
  const walk = (e: TExpr) => {
    if (e.t === "construct") names.add(e.name);
    if (e.t === "with") {
      const t = e.target.type.k === "optional" ? e.target.type.inner : e.target.type;
      if (t.k === "entity" || t.k === "vo") names.add(t.name);
    }
    exprChildren(e).forEach(walk);
  };
  exprs.forEach(walk);
  return [...names].flatMap((name) => ca.ir.valueObjects.find((v) => v.name === name) ?? ag.entities.find((v) => v.name === name) ?? []);
}

/** The constraints as written (`min: 1, max_length: 40`). */
export function constraintText(c: Constraints): string {
  return Object.entries(c)
    .filter(([, x]) => x !== undefined)
    .map(([k, x]) => `${k}: ${x}`)
    .join(", ");
}

/**
 * Whether the field holds Integers (itself, an optional one or the items of a list). The code checks each against the
 * Integer range (`SEMANTICS.integer`), so the field has a constraint check even with no constraint written.
 */
export function holdsIntegers(f: FieldIR): boolean {
  const e = parseTypeExpr(f.type);
  const item = e && (e.name === "List" || e.name === "Optional") ? e.args[0] : e;
  return item?.name === "Integer" && !item.args.length;
}

function typeHoldsIntegers(t: Type): boolean {
  const item = t.k === "list" ? t.item : t.k === "optional" ? t.inner : t;
  return item.k === "primitive" && item.name === "Integer";
}

const RANGE_TEXT = `Integer: ±${SEMANTICS.integer.max}`;

function rangeSource(owner: string, name: string, path: Path): ProofSource {
  return { kind: "constraint", owner, name, error: "ConstraintViolation", expression: RANGE_TEXT, path };
}

/** Whether building the record checks the field's value: it has constraints, or it holds Integers. */
function isChecked(f: FieldIR): boolean {
  return Object.values(f.constraints).some((x) => x !== undefined) || holdsIntegers(f);
}

export function constraintSource(owner: string, f: FieldIR): ProofSource {
  const range = holdsIntegers(f) ? [RANGE_TEXT] : [];
  const expression = [constraintText(f.constraints), ...range].filter(Boolean).join(", ");
  return { kind: "constraint", owner, name: f.name, error: "ConstraintViolation", expression, path: f.path };
}

export function invariantSource(owner: string, inv: InvariantIR, kind: ProofSourceKind): ProofSource {
  return { kind, owner, name: inv.name, error: inv.error, ...(inv.description ? { description: inv.description } : {}), expression: inv.expression, path: inv.path };
}
