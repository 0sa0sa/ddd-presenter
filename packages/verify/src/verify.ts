/**
 * Proofs about the aggregates of a model with Z3 (docs/09 §29).
 *
 * For every factory and operation, each check that can reject it — a field constraint, an invariant of the new state,
 * the constraints and invariants of the value objects and entities it builds, a division by zero — is an obligation:
 * "once the require guards hold, this check is never the first one to fail". The checks are kept in the order the
 * generated code runs them, so an obligation assumes exactly the checks that run before it. The starting state is any
 * state that satisfies every invariant and constraint the code enforces, with its state fields at reachable values (an
 * inductive check: what holds before every operation holds after it). A satisfiable negation is a counterexample
 * (concrete values); unsatisfiable is a proof.
 *
 * Lists are slots that are present or not: a proof with lists covers lists of at most N elements (N is reported).
 * Counterexamples are then searched from the factories (a few operations deep) to tell a reachable one from one that
 * starts in a state the model never produces (then an invariant is missing).
 */
import {
  aggregateStateMachines,
  exprChildren,
  formatPath,
  PROOF_ASSUMPTIONS,
  proofId,
  referencedFields,
  resolveType,
  type AggregateIR,
  type Analysis,
  type ContextAnalysis,
  type FactoryIR,
  type InvariantIR,
  type OperationIR,
  type ProofExample,
  type ProofReport,
  type ProofResult,
  type ProofRun,
  type ProofSource,
  type TExpr,
  type Type,
} from "@ddd/core";
import { constraintSource, Encoder, hasConstraints, invariantSource, PARAM, Unsupported, unwrap, type Check, type V, type ZBool } from "./encode.ts";
import { Session, Smt, standaloneScript, z3Version, type T } from "./smt.ts";

export interface VerifyOptions {
  /** Time limit of one solver query (ms). */
  timeoutMs?: number;
  /** Largest number of list elements to check (the bound grows with the numbers a model compares list sizes with). */
  maxListElements?: number;
  /** Operations after a factory to search for a counterexample's starting state (0 = do not search). */
  traceDepth?: number;
  /** Time for the whole reachability search (ms). */
  traceBudgetMs?: number;
  /**
   * Time for the whole verification (ms). Once it is spent, the obligations not yet asked are "unknown" and the report
   * is `partial`.
   */
  deadlineMs?: number;
  /** Stops the verification like an exhausted `deadlineMs` (the query running in Z3 finishes first). */
  signal?: AbortSignal;
  /** Receives every obligation as a standalone SMT-LIB script (to re-check with another solver). */
  onQuery?: (name: string, script: string) => void;
}

type Rec = Extract<V, { k: "rec" }>;

/** One source's obligation: some check of this source is the first one to fail. */
interface Group {
  source: ProofSource;
  fail: ZBool;
}

/** One factory or operation, encoded: its guards, its obligations, every check passing, and the new state. */
interface Encoded {
  requires: ZBool;
  groups: Group[];
  /** Every check passes (the call succeeds once the guards hold). */
  passes: ZBool[];
  post: Rec;
  params: Map<string, V>;
}

type Status = "sat" | "unsat" | "unknown";
interface Answer {
  status: Status;
  values?: Map<string, string>;
  /** Why the status is unknown when it is not Z3's time limit. */
  note?: string;
}

const SMALL = 2;
const STOPPED = "時間切れ（全体）: この検証に使える時間を使い切った";

export async function verifyModel(analysis: Analysis, options: VerifyOptions = {}): Promise<ProofReport> {
  const started = Date.now();
  const timeoutMs = options.timeoutMs ?? 4000;
  const maxList = options.maxListElements ?? 60;
  const deadline = options.deadlineMs !== undefined ? started + options.deadlineMs : Infinity;
  let partial = false;
  const stopped = () => {
    if (options.signal?.aborted || Date.now() >= deadline) partial = true;
    return partial;
  };
  const results: ProofResult[] = [];
  const runs: ProofRun[] = [];
  for (const ca of analysis.contexts.values()) {
    for (const ag of ca.ir.aggregates) {
      if (!ag.factories.length && !ag.operations.length) continue;
      const v = new AggregateVerifier(ca, ag, { timeoutMs, maxList, stopped, ...(options.onQuery ? { onQuery: options.onQuery } : {}) });
      await v.run(results, runs);
      if ((options.traceDepth ?? 2) > 0 && !stopped()) await v.traces(options.traceDepth ?? 2, options.traceBudgetMs ?? 8_000);
    }
  }
  return { results, runs, assumptions: PROOF_ASSUMPTIONS, solver: await z3Version(), elapsedMs: Date.now() - started, ...(partial ? { partial } : {}) };
}

/**
 * Largest integer a model compares the size of each list with (`count(lines) <= 50` → 50, `max_items: 3` → 3), by
 * `Owner.field` for the fields of the root, its entities and the value objects, and `PARAM.name` for parameters.
 */
function listThresholds(ca: ContextAnalysis, ag: AggregateIR): Map<string, number> {
  const out = new Map<string, number>();
  const note = (key: string, n: number) => out.set(key, Math.max(out.get(key) ?? 0, n));
  const sizeOf = (e: TExpr, owner: string): string | undefined => {
    if (e.t === "builtin" && (e.fn === "count" || e.fn === "length") && e.args.length === 1) {
      const a = e.args[0]!;
      if (a.t === "field" && !a.owner) return `${owner}.${a.name}`;
      if (a.t === "param") return `${PARAM}.${a.name}`;
    }
    return undefined;
  };
  const walk = (e: TExpr, owner: string) => {
    if (e.t === "binary") {
      const l = sizeOf(e.left, owner);
      const r = sizeOf(e.right, owner);
      if (l && e.right.t === "lit" && typeof e.right.value === "number") note(l, e.right.value);
      if (r && e.left.t === "lit" && typeof e.left.value === "number") note(r, e.left.value);
    }
    for (const c of exprChildren(e)) walk(c, owner);
  };
  const owners = [ag, ...ag.entities, ...ca.ir.valueObjects];
  const exprs: [string, TExpr | undefined][] = [
    ...owners.flatMap((o) => o.invariants.map((i): [string, TExpr | undefined] => [o.name, i.typed?.expression])),
    ...ag.stateGuards.map((g): [string, TExpr | undefined] => [ag.name, g.typed?.expression]),
    ...ag.operations.flatMap((o) => [...o.require.map((_, i) => o.typed?.require[i]), ...Object.keys(o.changes).map((f) => o.typed?.changes[f])].map((e): [string, TExpr | undefined] => [ag.name, e])),
  ];
  for (const [owner, e] of exprs) if (e) walk(e, owner);
  for (const o of owners) {
    for (const f of o.fields) {
      if (f.constraints.max_items !== undefined) note(`${o.name}.${f.name}`, f.constraints.max_items);
      if (f.constraints.min_items !== undefined) note(`${o.name}.${f.name}`, f.constraints.min_items);
    }
  }
  return out;
}

const sameSource = (a: ProofSource, b: ProofSource) => a.kind === b.kind && a.owner === b.owner && a.name === b.name;

class AggregateVerifier {
  private thresholds: Map<string, number>;
  /** A list parameter may become any list field of the root: it gets the largest size the root's lists are compared with. */
  private rootThreshold: number;
  private machines;
  /** Counterexamples of operations to look for from the factories. */
  private open: { result: ProofResult; op: string; source: ProofSource }[] = [];

  constructor(
    private ca: ContextAnalysis,
    private ag: AggregateIR,
    private opts: { timeoutMs: number; maxList: number; stopped: () => boolean; onQuery?: (name: string, script: string) => void },
  ) {
    this.thresholds = listThresholds(ca, ag);
    this.rootThreshold = Math.max(0, ...[...this.thresholds].filter(([k]) => k.startsWith(`${ag.name}.`)).map(([, n]) => n));
    this.machines = aggregateStateMachines(ca, ag);
  }

  /** Slots for every list: `small`, or enough to show the largest size the model compares that list with. */
  private bounds(small: boolean) {
    return {
      list: (owner: string, field: string) => {
        if (small) return SMALL;
        const n = Math.max(this.thresholds.get(`${owner}.${field}`) ?? 0, owner === PARAM ? this.rootThreshold : 0);
        return Math.min(this.opts.maxList, Math.max(SMALL + 1, n + 1));
      },
    };
  }

  private type(src: string, required = true): Type {
    const r = resolveType(src, { context: this.ca.ir, aggregate: this.ag.name });
    if (!r.ok) throw new Unsupported(r.message);
    return required ? r.type : { k: "optional", inner: r.type };
  }

  private expr(e: TExpr | undefined, path: (string | number)[]): TExpr {
    if (!e) throw new Unsupported(`${formatPath(path)} did not type-check`);
    return e;
  }

  private encoder(small: boolean): Encoder {
    return new Encoder(new Smt(), this.ca, this.bounds(small), { name: this.ag.name, path: this.ag.path });
  }

  /** A valid state of the aggregate: invariants and constraints hold, state fields are reachable. */
  private freshState(enc: Encoder, prefix: string): Rec {
    const types = enc.fieldTypes(this.ag.name);
    const fields = new Map<string, V>();
    for (const f of this.ag.fields) fields.set(f.name, enc.fresh(types.get(f.name)!, `${prefix}.${f.name}`, true, enc.bounds.list(this.ag.name, f.name)));
    const rec: Rec = { k: "rec", name: this.ag.name, kind: "aggregate", fields };
    enc.assumeValid(rec);
    for (const sm of this.machines) {
      const v = unwrap(fields.get(sm.field)!);
      if (v.k !== "enum") continue;
      const allowed = sm.reachable.map((s) => sm.states.indexOf(s));
      enc.facts.push(allowed.length ? enc.z.Or(...allowed.map((i) => v.e.eq(i))) : enc.z.Bool.val(false));
    }
    return rec;
  }

  private freshParams(enc: Encoder, params: { name: string; type: string; required: boolean }[], prefix: string): Map<string, V> {
    const out = new Map<string, V>();
    for (const p of params) out.set(p.name, enc.fresh(this.type(p.type, p.required), `${prefix}${p.name}`, true, enc.bounds.list(PARAM, p.name)));
    return out;
  }

  /**
   * The obligations of `checks` (in the order the code runs them), one per source: an instance of the source fails and
   * every check before it passed. A source checked twice (a value object built in `changes` and again for an event)
   * fails if either instance is the first failure.
   */
  private group(enc: Encoder, checks: Check[]): { groups: Group[]; passes: ZBool[] } {
    const z = enc.z;
    const passes = checks.map((c) => z.Implies(c.when, c.ok));
    const groups: { source: ProofSource; fails: ZBool[] }[] = [];
    checks.forEach((c, i) => {
      let g = groups.find((x) => sameSource(x.source, c.source));
      if (!g) groups.push((g = { source: c.source, fails: [] }));
      g.fails.push(z.And(...passes.slice(0, i), c.when, z.Not(c.ok)));
    });
    return { groups: groups.map((g) => ({ source: g.source, fail: z.Or(...g.fails) })), passes };
  }

  /** The aggregate's own checks on a new state: constraints of `fields`, then invariants reading them (construct, then transition). */
  private stateChecks(enc: Encoder, post: Rec, fields: Set<string> | "all", timing: "factory" | "operation"): Check[] {
    const z = enc.z;
    const out: Check[] = [];
    const touched = (inv: InvariantIR) => {
      if (fields === "all") return true;
      const e = inv.typed?.expression;
      return !e || [...referencedFields(e)].some((f) => fields.has(f));
    };
    for (const f of this.ag.fields) {
      if (fields !== "all" && !fields.has(f.name)) continue;
      if (!hasConstraints(f.constraints)) continue;
      out.push({ source: constraintSource(this.ag.name, f), ok: enc.constraint(f.constraints, post.fields.get(f.name)!), when: z.Bool.val(true) });
    }
    const construct = this.ag.invariants.filter((i) => i.checkOn.includes("construct"));
    const transition = this.ag.invariants.filter((i) => i.checkOn.includes("transition") && !i.checkOn.includes("construct"));
    for (const inv of construct) if (touched(inv)) out.push({ source: invariantSource(this.ag.name, inv, "invariant"), ok: enc.invariant(this.ag, inv, post), when: z.Bool.val(true) });
    if (timing === "operation") for (const inv of transition) if (touched(inv)) out.push({ source: invariantSource(this.ag.name, inv, "invariant"), ok: enc.invariant(this.ag, inv, post), when: z.Bool.val(true) });
    return out;
  }

  /**
   * Checks of building the events' payloads (`Money(amount=..., ...)` in an emitted field, a division): they run after
   * the new state is checked, for the events whose `when` holds.
   */
  private eventChecks(enc: Encoder, x: FactoryIR | OperationIR, post: Rec, params: Map<string, V>): Check[] {
    const out: Check[] = [];
    for (const em of x.emits) {
      enc.checks = [];
      const when = em.when !== undefined ? enc.bool(enc.evalIn(this.expr(em.typed?.when, [...em.path, "when"]), post, params)) : enc.z.Bool.val(true);
      out.push(...enc.checks);
      for (const fd of em.fields) {
        if (fd.value === undefined) continue;
        enc.checks = [];
        enc.evalIn(this.expr(fd.typed?.value, [...fd.path, "value"]), post, params, when);
        out.push(...enc.checks);
      }
    }
    enc.checks = [];
    return out;
  }

  /** The require guards, and the checks evaluating them runs (a division by zero in a guard). */
  private guards(enc: Encoder, x: FactoryIR | OperationIR, pre: Rec | undefined, params: Map<string, V>): { requires: ZBool; checks: Check[] } {
    enc.checks = [];
    const requires = x.require.map((_, i) => enc.bool(enc.evalIn(this.expr(x.typed && "require" in x.typed ? x.typed.require[i] : undefined, [...x.path, "require", i]), pre, params)));
    const checks = enc.checks;
    enc.checks = [];
    return { requires: requires.length ? enc.z.And(...requires) : enc.z.Bool.val(true), checks };
  }

  private encodeOperation(enc: Encoder, op: OperationIR, pre: Rec, prefix: string): Encoded {
    const params = this.freshParams(enc, op.parameters, prefix);
    const { requires, checks: guarded } = this.guards(enc, op, pre, params);
    const fields = new Map(pre.fields);
    const types = enc.fieldTypes(this.ag.name);
    for (const f of this.ag.fields) {
      if (op.changes[f.name] === undefined) continue;
      fields.set(f.name, enc.coerce(enc.evalIn(this.expr(op.typed?.changes[f.name], [...op.path, "changes", f.name]), pre, params), types.get(f.name)!));
    }
    const built = enc.checks;
    enc.checks = [];
    const post: Rec = { ...pre, fields };
    const checks = [...guarded, ...built, ...this.stateChecks(enc, post, new Set(Object.keys(op.changes)), "operation"), ...this.eventChecks(enc, op, post, params)];
    return { requires, ...this.group(enc, checks), post, params };
  }

  private encodeFactory(enc: Encoder, f: FactoryIR, prefix: string): Encoded {
    const params = this.freshParams(enc, f.parameters, prefix);
    const { requires, checks: guarded } = this.guards(enc, f, undefined, params);
    const types = enc.fieldTypes(this.ag.name);
    const fields = new Map<string, V>();
    for (const fd of this.ag.fields) {
      const src = f.fields[fd.name];
      fields.set(fd.name, src === undefined ? { k: "null" } : enc.coerce(enc.evalIn(this.expr(f.typed?.fields[fd.name], [...f.path, "fields", fd.name]), undefined, params), types.get(fd.name)!));
    }
    const built = enc.checks;
    enc.checks = [];
    const post: Rec = { k: "rec", name: this.ag.name, kind: "aggregate", fields };
    const checks = [...guarded, ...built, ...this.stateChecks(enc, post, "all", "factory"), ...this.eventChecks(enc, f, post, params)];
    return { requires, ...this.group(enc, checks), post, params };
  }

  /** Transition-only invariants a factory's new state must satisfy for the inductive assumption to start (once it succeeded). */
  private initialGroups(enc: Encoder, e: Encoded): Group[] {
    const z = enc.z;
    return this.ag.invariants
      .filter((i) => i.checkOn.includes("transition") && !i.checkOn.includes("construct"))
      .map((inv) => ({ source: invariantSource(this.ag.name, inv, "initial"), fail: z.And(...e.passes, z.Not(enc.invariant(this.ag, inv, e.post))) }));
  }

  /** State fields that matter to a result: read by the failing check, the guards and the changes, or changed. */
  private focus(x: FactoryIR | OperationIR, kind: "factory" | "operation", source: ProofSource): string[] {
    const out = new Set<string>();
    const read = (e: TExpr | undefined) => {
      if (!e) return;
      referencedFields(e, out);
      const guards = (n: TExpr) => {
        if (n.t === "guard" && !n.receiver) {
          const g = this.ag.stateGuards.find((y) => y.name === n.guard);
          read(g?.typed?.expression);
        }
        exprChildren(n).forEach(guards);
      };
      guards(e);
    };
    if (kind === "operation") {
      const op = x as OperationIR;
      op.require.forEach((_, i) => read(op.typed?.require[i]));
      for (const f of Object.keys(op.changes)) {
        out.add(f);
        read(op.typed?.changes[f]);
      }
    }
    if (source.owner === this.ag.name) {
      if (source.kind === "constraint") out.add(source.name);
      else if (source.kind !== "division") read(this.ag.invariants.find((i) => i.name === source.name)?.typed?.expression);
    }
    // A value object built for an event (or a division in one): the fields its payload reads.
    if (source.owner !== this.ag.name || source.kind === "division") for (const em of x.emits) for (const fd of em.fields) read(fd.typed?.value);
    return this.ag.fields.map((f) => f.name).filter((f) => out.has(f));
  }

  private sessions = new WeakMap<Encoder, Session>();

  /** Checks the encoder's facts plus `extra`; when satisfiable, the values of `read`'s leaves. */
  private async check(enc: Encoder, extra: ZBool[], read: V[] = [], name?: string, timeoutMs = this.opts.timeoutMs): Promise<Answer> {
    if (this.opts.stopped()) return { status: "unknown", note: STOPPED };
    let s = this.sessions.get(enc);
    if (!s) {
      s = await Session.open(enc.z, timeoutMs);
      this.sessions.set(enc, s);
    }
    const terms: T[] = read.flatMap((v) => enc.leaves(v));
    if (name && this.opts.onQuery) this.opts.onQuery(name, standaloneScript(enc.z, extra));
    const t0 = Date.now();
    try {
      const r = await s.check(extra, terms);
      if (process.env.DDD_VERIFY_DEBUG) console.error(`[z3] ${r.status} ${Date.now() - t0}ms ${name ?? ""}`);
      return r;
    } catch (err) {
      // An error reply means Z3 dropped part of the query: whatever it answered would not be about this obligation.
      this.done(enc);
      return { status: "unknown", note: `Z3 のエラー: ${(err as Error).message.slice(0, 200)}` };
    }
  }

  private done(enc: Encoder): void {
    this.sessions.get(enc)?.close();
    this.sessions.delete(enc);
  }

  /**
   * The obligations of one factory or operation, at one list bound (`only`: just these sources, by `sourceKey`). Each
   * result carries the fingerprint of its standalone query: it changes exactly when what is proven changes.
   */
  private async obligations(kind: "factory" | "operation", x: FactoryIR | OperationIR, small: boolean, only?: Set<string>) {
    const enc = this.encoder(small);
    try {
      const pre = kind === "operation" ? this.freshState(enc, "pre") : undefined;
      const e = kind === "operation" ? this.encodeOperation(enc, x as OperationIR, pre!, "") : this.encodeFactory(enc, x as FactoryIR, "");
      const groups = kind === "factory" ? [...e.groups, ...this.initialGroups(enc, e)] : e.groups;
      const shown = [...(pre ? [pre] : []), ...e.params.values(), e.post];
      const example = (vals: Map<string, string>): ProofExample => ({
        ...(pre ? { state: enc.read(vals, pre) as Record<string, unknown> } : {}),
        args: Object.fromEntries([...e.params].map(([n, v]) => [n, enc.read(vals, v)])),
        after: enc.read(vals, e.post) as Record<string, unknown>,
      });
      const label = `${this.ca.ir.name}.${this.ag.name}.${x.name}`;
      const out: { source: ProofSource; status: Status; note?: string; example?: ProofExample; script: string }[] = [];
      for (const g of groups) {
        if (only && !only.has(sourceKey(g.source))) continue;
        const query = [e.requires, g.fail];
        const r = await this.check(enc, query, shown, `${label}.${g.source.kind}.${g.source.owner}.${g.source.name}${small ? "" : ".full"}`);
        out.push({ source: g.source, status: r.status, ...(r.note ? { note: r.note } : {}), ...(r.values ? { example: example(r.values) } : {}), script: standaloneScript(enc.z, query) });
      }
      const run = await this.check(enc, [e.requires, ...e.passes], shown, `${label}.succeeds${small ? "" : ".full"}`);
      return { out, run: { status: run.status, ...(run.values ? { example: example(run.values) } : {}) }, lists: enc.usedLists, bound: enc.minSlots };
    } finally {
      this.done(enc);
    }
  }

  async run(results: ProofResult[], runs: ProofRun[]): Promise<void> {
    const ctx = this.ca.ir.name;
    const items: { kind: "factory" | "operation"; x: FactoryIR | OperationIR }[] = [
      ...this.ag.factories.map((x) => ({ kind: "factory" as const, x })),
      ...this.ag.operations.map((x) => ({ kind: "operation" as const, x })),
    ];
    for (const { kind, x } of items) {
      const base = { context: ctx, aggregate: this.ag.name, kind, name: x.name, path: x.path };
      let small;
      try {
        small = await this.obligations(kind, x, true);
      } catch (err) {
        if (!(err instanceof Unsupported)) throw err;
        runs.push({ ...base, canSucceed: undefined, note: `対象外: ${err.message}` });
        continue;
      }
      // Proofs that used lists are redone with the full bound (counterexamples found with few elements are kept).
      let full: Awaited<ReturnType<AggregateVerifier["obligations"]>> | undefined;
      const proven = new Set(small.out.filter((o) => o.status === "unsat").map((o) => sourceKey(o.source)));
      if (small.lists && (proven.size || small.run.status === "unsat")) {
        try {
          full = await this.obligations(kind, x, false, proven);
        } catch (err) {
          if (!(err instanceof Unsupported)) throw err;
        }
      }
      for (const o of small.out) {
        const f = full?.out.find((y) => sameSource(y.source, o.source));
        const id = proofId(ctx, this.ag.name, kind, x.name, o.source, o.script);
        let r: ProofResult;
        const focus = this.focus(x, kind, o.source);
        const ex = (e: ProofExample) => ({ ...e, focus });
        const bound = full?.bound;
        if (o.status === "sat") r = { ...base, id, source: o.source, outcome: "counterexample", ...(small.lists ? { bound: SMALL } : {}), example: ex(o.example!) };
        else if (o.status === "unknown") r = { ...base, id, source: o.source, outcome: "unknown", note: o.note ?? "時間切れ（Z3 が決められなかった）" };
        else if (!small.lists) r = { ...base, id, source: o.source, outcome: "proven" };
        else if (f?.status === "unsat") r = { ...base, id, source: o.source, outcome: "proven", bound: bound! };
        else if (f?.status === "sat") r = { ...base, id, source: o.source, outcome: "counterexample", bound: bound!, example: ex(f.example!) };
        else r = { ...base, id, source: o.source, outcome: "proven", bound: SMALL, note: f?.note ?? `要素 ${SMALL} 個より多いリストは${f ? "時間切れ" : "調べられなかった"}` };
        results.push(r);
        if (r.outcome === "counterexample" && kind === "operation") this.open.push({ result: r, op: x.name, source: o.source });
      }
      runs.push({ ...base, ...this.success(small, full) });
    }
  }

  /** Whether the call can succeed: a witness, a proof that it cannot (with the list bound), or undecided. */
  private success(small: { run: { status: string; example?: ProofExample }; lists: boolean }, full: { run: { status: string; example?: ProofExample }; bound: number } | undefined): Pick<ProofRun, "canSucceed" | "bound" | "witness"> {
    if (small.run.status === "sat") return { canSucceed: true, ...(small.run.example ? { witness: small.run.example } : {}) };
    if (small.run.status === "unknown") return { canSucceed: undefined };
    if (!small.lists) return { canSucceed: false };
    if (!full) return { canSucceed: undefined, bound: SMALL };
    if (full.run.status === "sat") return { canSucceed: true, ...(full.run.example ? { witness: full.run.example } : {}) };
    return full.run.status === "unsat" ? { canSucceed: false, bound: full.bound } : { canSucceed: undefined, bound: SMALL };
  }

  /**
   * Looks for the counterexamples' starting states from the factories: a factory, then up to `depth` operations that
   * succeed, then the operation with the failing check. Found → the counterexample gets the steps (`trace`).
   */
  async traces(depth: number, budgetMs: number): Promise<void> {
    if (!this.open.length || !this.ag.factories.length) return;
    const deadline = Date.now() + budgetMs;
    const over = () => Date.now() > deadline || this.opts.stopped();
    const ops = this.ag.operations;
    const prefixes: string[][] = [[]];
    for (let d = 1; d <= depth; d++) for (const p of prefixes.filter((x) => x.length === d - 1)) for (const o of ops) prefixes.push([...p, o.name]);
    const pending = new Set(this.open);
    for (const f of this.ag.factories) {
      for (const prefix of prefixes) {
        if (!pending.size || over()) return;
        const enc = this.encoder(true);
        try {
          const created = this.encodeFactory(enc, f, `${f.name}:`);
          // The steps before the last one succeed: facts shared by every query on this prefix.
          enc.facts.push(created.requires, ...created.passes);
          let state = created.post;
          prefix.forEach((name, i) => {
            const e = this.encodeOperation(enc, ops.find((o) => o.name === name)!, state, `${i}.${name}:`);
            enc.facts.push(e.requires, ...e.passes);
            state = e.post;
          });
          for (const item of [...pending]) {
            if (over()) return;
            const op = ops.find((o) => o.name === item.op)!;
            const last = this.encodeOperation(enc, op, state, `last.${op.name}:`);
            const g = last.groups.find((x) => sameSource(x.source, item.source));
            if (!g) continue;
            // A search, not a proof: a short limit per query (an undecided prefix is just not a trace).
            const r = await this.check(enc, [last.requires, g.fail], [], undefined, Math.min(1000, this.opts.timeoutMs));
            if (r.status === "sat") {
              item.result.trace = [f.name, ...prefix, item.op];
              pending.delete(item);
            }
          }
        } catch (err) {
          if (!(err instanceof Unsupported)) throw err;
        } finally {
          this.done(enc);
        }
      }
    }
  }
}

const sourceKey = (s: ProofSource) => `${s.kind}\u0000${s.owner}\u0000${s.name}`;
