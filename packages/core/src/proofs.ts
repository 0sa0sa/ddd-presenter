/**
 * Proofs about the model (docs/09 §29): for every factory and operation of an aggregate, whether each check that can
 * reject it (an invariant, a value object's invariant, a field constraint) can fail once its `require` guards hold.
 * The solver (packages/verify, Z3) produces a `ProofReport`; this module holds its types, its ids and the scenario a
 * counterexample becomes. It never runs a solver. The report in words (questions, warnings, Markdown) is `@ddd/review`.
 */
import { exprChildren, type TExpr } from "./checker.ts";
import type { Path } from "./diagnostics.ts";
import type { AggregateIR, ContextIR } from "./ir.ts";
import { aggregateExprs } from "./typed.ts";
import type { ContextAnalysis } from "./validate.ts";

/** What can reject a factory or an operation. */
export type ProofSourceKind =
  /** An invariant of the aggregate root. */
  | "invariant"
  /** An invariant of an internal entity built or copied by the change (`OrderLine(...)`, `with(item, ...)`). */
  | "entity-invariant"
  /** An invariant of a value object built by the change (`Money(amount=..., ...)`). */
  | "vo-invariant"
  /** A field constraint (`min`, `max`, `max_length`, `max_items`, …) of the new state or a built object. */
  | "constraint"
  /** A transition-only invariant that a factory may leave false (it is checked only after the next operation). */
  | "initial"
  /** A Decimal division whose divisor may be zero (the generated code raises ConstraintViolation). */
  | "division";

export interface ProofSource {
  kind: ProofSourceKind;
  /** The aggregate, entity or value object the check belongs to. */
  owner: string;
  /** Invariant name, or the constrained field. */
  name: string;
  /** Error raised when the check fails (`ConstraintViolation` for constraints). */
  error: string;
  description?: string;
  /** The invariant's expression, or the constraint (`max: 100`). */
  expression: string;
  /** YAML path of the invariant or the field. */
  path: Path;
}

export type ProofOutcome =
  /** The check never fails (for lists of at most `bound` elements when `bound` is set). */
  | "proven"
  /** An example where the guards hold and the check fails. */
  | "counterexample"
  /** The solver gave up (time limit) or the expressions use something the encoding does not cover. */
  | "unknown";

/** Concrete values of a counterexample or witness, as scenario data (decimals and instants are strings). */
export interface ProofExample {
  /** The aggregate before the operation (absent for a factory). */
  state?: Record<string, unknown>;
  args: Record<string, unknown>;
  /** The candidate state the failing check saw. */
  after?: Record<string, unknown>;
  /** State fields that matter (read by the check, the guards or the changes); the text shows only these. */
  focus?: string[];
}

export interface ProofResult {
  /** `proof:<Context>.<Aggregate>.<factory|operation>.<source>:<fingerprint>`; changes when what is proven changes. */
  id: string;
  context: string;
  aggregate: string;
  kind: "factory" | "operation";
  /** The factory or operation. */
  name: string;
  source: ProofSource;
  outcome: ProofOutcome;
  /** Lists were checked with at most this many elements (absent: no list is involved, the proof is complete). */
  bound?: number;
  /** Why the outcome is unknown, or a remark on a bounded proof. */
  note?: string;
  example?: ProofExample;
  /**
   * For a counterexample: steps from a factory that reach it (`open`, `add_line`, `remove_line`), when one was found
   * within the search depth. Absent: the starting state was not shown to be reachable (an invariant may be missing).
   */
  trace?: string[];
  /** YAML path of the factory or operation. */
  path: Path;
  /**
   * A Lean 4 proof of the same statement for lists of any length (`ddd verify --lean … --prove`): written by a prover
   * (Claude), checked by Lean, resting only on Lean's standard axioms.
   */
  lean?: { status: "proven" | "failed"; attempts: number; error?: string };
}

/** Whether an operation (or factory) can succeed at all. */
export interface ProofRun {
  context: string;
  aggregate: string;
  kind: "factory" | "operation";
  name: string;
  /** false: no state and arguments get through every guard and check; undefined: not decided. */
  canSucceed: boolean | undefined;
  bound?: number;
  note?: string;
  /** A successful call (when `canSucceed`). */
  witness?: ProofExample;
  path: Path;
}

export interface ProofReport {
  results: ProofResult[];
  runs: ProofRun[];
  /** What the proofs assume (shown with them: "verified" is only as good as these). */
  assumptions: string[];
  solver: string;
  elapsedMs: number;
  /** The overall time budget ran out or the run was aborted: some results are "unknown" without having been asked. */
  partial?: boolean;
}

/** Integer and string literals of the aggregate's rules: property tests try values near them to find boundaries sooner. */
export function aggregateLiterals(ca: ContextAnalysis, ag: AggregateIR): { ints: number[]; strings: string[] } {
  const ints = new Set<number>();
  const strings = new Set<string>();
  const walk = (e: TExpr) => {
    if (e.t === "lit" && e.kind === "integer" && typeof e.value === "number") [e.value - 1, e.value, e.value + 1].forEach((n) => ints.add(n));
    if (e.t === "lit" && e.kind === "string" && typeof e.value === "string" && e.value.length <= 40) strings.add(e.value);
    exprChildren(e).forEach(walk);
  };
  for (const [, e] of aggregateExprs(ag)) walk(e);
  for (const f of [...ag.fields, ...ag.entities.flatMap((x) => x.fields)]) {
    for (const n of [f.constraints.min, f.constraints.max, f.constraints.min_length, f.constraints.max_length]) if (typeof n === "number" && Number.isInteger(n)) [n - 1, n, n + 1].forEach((x) => ints.add(x));
  }
  return { ints: [...ints].filter((n) => Math.abs(n) <= 1_000_000).sort((a, b) => a - b).slice(0, 40), strings: [...strings].sort().slice(0, 20) };
}

/**
 * Strings the property tests of both generators always try next to random ASCII text: case mapping that changes the
 * length ("ß", "İ"), a character outside the BMP (two UTF-16 units), surrounding spaces (strip).
 */
export const TRICKY_STRINGS = ["ß", "İ", "😀", " a "];

/** FNV-1a (32-bit) of `text`, 8 hex digits. */
export function proofFingerprint(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/**
 * The id of a result: element names plus a fingerprint of the statement (`statement`: the obligation's standalone
 * solver query, which holds the guards, the changes, every assumed invariant and constraint and the checked rule, and
 * not their layout) and the error it names, so an answer stays with the statement it was given for.
 */
export function proofId(context: string, aggregate: string, kind: "factory" | "operation", name: string, source: ProofSource, statement: string): string {
  const src = `${source.kind}.${source.owner}.${source.name}`;
  return `proof:${context}.${aggregate}.${name}.${src}:${proofFingerprint(`${kind}\u0000${source.error}\u0000${statement}`)}`;
}

/** A scenario name made of `parts` (snake_case, at most 60 characters) that is not in `taken`. */
function scenarioName(parts: string[], taken: Set<string>): string {
  const base = parts
    .join("_")
    .replace(/[^A-Za-z0-9_]/g, "_")
    .replace(/_+/g, "_")
    .toLowerCase()
    .slice(0, 60)
    .replace(/_$/, "");
  let name = base;
  for (let i = 2; taken.has(name); i++) name = `${base}_${i}`;
  return name;
}

/** Scenario data without absent (null) optional values. */
function present(r: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(r).filter(([, v]) => v !== null));
}

/**
 * The counterexample as an aggregate scenario (`given` the state, `when` the call, `then` raises the error), to add
 * under the aggregate's `scenarios`: the generated tests then check the generated code rejects exactly this case.
 * Undefined for constraint checks (they raise ConstraintViolation, which a scenario cannot name) and initial-state
 * results (nothing is rejected).
 */
export function proofScenario(model: { contexts: ContextIR[] }, r: ProofResult): { path: Path; value: Record<string, unknown> } | undefined {
  if (r.outcome !== "counterexample" || !r.example || r.source.kind === "constraint" || r.source.kind === "division" || r.source.kind === "initial") return undefined;
  const ctx = model.contexts.find((c) => c.name === r.context);
  const ag = ctx?.aggregates.find((a) => a.name === r.aggregate);
  if (!ag) return undefined;
  const taken = new Set(ag.scenarios.map((s) => s.name));
  const name = scenarioName([r.name, "rejects", r.source.name], taken);
  const description = `Z3 の反例: ${r.name} が ${r.source.owner}.${r.source.name} を守れない場合は ${r.source.error} で断る。`;
  const value: Record<string, unknown> =
    r.kind === "operation"
      ? { name, description, given: { aggregate: present(r.example.state ?? {}) }, when: { operation: r.name, args: present(r.example.args) }, then: { raises: r.source.error } }
      : { name, description, when: { factory: r.name, args: present(r.example.args) }, then: { raises: r.source.error } };
  return { path: [...ag.path, "scenarios"], value };
}
