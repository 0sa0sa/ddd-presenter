import {
  claimType,
  DEFAULT_TENANT_IDS,
  deriveViolations,
  derivedTestName,
  makePrincipal,
  OTHER_TENANT_IDS,
  otherRoles,
  scenarioPrincipal,
  TENANT_FIELD,
  usesPermissions,
  type ResolvedPrincipal,
  type AggregateIR,
  type AggregateScenarioIR,
  type ScenarioThenIR,
  type Type,
  type UseCaseIR,
  type UseCaseScenarioIR,
} from "@ddd/core";

import { depParams, repoAttr, resolveReturn, useCaseDeps } from "./application.ts";
import { securityModule } from "./security.ts";
import { paramTypes, type PyFile } from "./domain.ts";
import { assemble, ModuleImports, type Layout } from "./layout.ts";
import { pyInMemoryReaders } from "./queries.ts";
import { assertEquals, Code, EXIT_PARAMS, Imports, MAX_LINE, pascal, pyString, pyType, pyValue, type ValueContext } from "./support.ts";
import { describeThen, scenarioDoc, useCaseAuthorization } from "../shared.ts";

// ---------------------------------------------------------------------------
// testing.py — in-memory adapters for the generated ports
// ---------------------------------------------------------------------------

export function testingFile(L: Layout): PyFile {
  const mod = L.testing;
  const imp = new ModuleImports(mod);
  imp.from("collections.abc", "Sequence");
  imp.from("datetime", "datetime");
  imp.from("uuid", "UUID");
  imp.from(L.runtime, "DomainEvent");
  const c = new Code();

  const idempotent = L.ca.ir.useCases.some((u) => u.idempotencyKey);
  imp.from("typing", "Any", "Generic", "TypeVar");
  imp.from("types", "TracebackType");
  c.line().line();
  c.line('_K = TypeVar("_K")');
  c.line('_V = TypeVar("_V")');
  c.line().line();
  c.line("class _Staged(Generic[_K, _V]):");
  c.indent(() => {
    c.docstring("Committed entries, and the writes of an open unit of work (applied by commit, dropped when it ends).");
    c.line();
    c.line("def __init__(self) -> None:");
    c.indent(() => {
      c.line("self._committed: dict[_K, _V] = {}");
      c.line("self._pending: dict[_K, _V] = {}");
      c.line("self._staging = False");
    });
    c.line();
    c.line("def _read(self, key: _K) -> _V | None:");
    c.indent(() => c.line("return self._pending.get(key, self._committed.get(key))"));
    c.line();
    c.line("def _write(self, key: _K, value: _V) -> None:");
    c.indent(() => c.line("(self._pending if self._staging else self._committed)[key] = value"));
    c.line();
    c.line("def _begin(self) -> None:");
    c.indent(() => c.line("self._staging = True"));
    c.line();
    c.line("def _commit(self) -> None:");
    c.indent(() => {
      c.line("self._committed.update(self._pending)");
      c.line("self._pending.clear()");
    });
    c.line();
    c.line("def _end(self) -> None:");
    c.indent(() => {
      c.line("self._pending.clear()");
      c.line("self._staging = False");
    });
  });

  for (const ag of L.ca.ir.aggregates) {
    imp.from(L.mod("aggregates"), ag.name);
    const idType = pyType(L.fieldTypes(ag.name).get(ag.identity)!, imp, L.typeModule, { field: false });
    c.line().line();
    if (L.tenantScoped(ag)) {
      tenantRepository(L, c, ag.name, ag.identity, idType, imp);
      continue;
    }
    c.line(`class InMemory${ag.name}Repository(_Staged[${idType}, ${ag.name}]):`);
    c.indent(() => {
      c.docstring(`In-memory ${ag.name}Repository. Writes inside a unit of work apply when it commits.`);
      c.line();
      c.line(`def seed(self, *aggregates: ${ag.name}) -> None:`);
      c.indent(() => {
        c.line("for aggregate in aggregates:");
        c.indent(() => c.line(`self._committed[aggregate.${ag.identity}] = aggregate`));
      });
      c.line();
      c.line(`def get(self, ${ag.identity}: ${idType}) -> ${ag.name} | None:`);
      c.indent(() => c.line(`return self._read(${ag.identity})`));
      c.line();
      c.line(`def save(self, aggregate: ${ag.name}) -> None:`);
      c.indent(() => c.line(`self._write(aggregate.${ag.identity}, aggregate)`));
      c.line();
      c.line(`def all(self) -> list[${ag.name}]:`);
      c.indent(() => c.line("return list(self._committed.values())"));
    });
  }

  if (idempotent) {
    imp.from(L.ports, "RecordedResult");
    c.line().line();
    c.line("class InMemoryIdempotencyStore(_Staged[tuple[str, str], RecordedResult]):");
    c.indent(() => {
      c.docstring("In-memory IdempotencyStore. Records made inside a unit of work apply when it commits, like the repositories.");
      c.line();
      c.line("def get(self, use_case: str, key: str) -> RecordedResult | None:");
      c.indent(() => c.line("return self._read((use_case, key))"));
      c.line();
      c.line("def record(self, use_case: str, key: str, result: RecordedResult) -> None:");
      c.indent(() => c.line("self._write((use_case, key), result)"));
    });
  }

  const members = [
    ...L.ca.ir.aggregates.map((ag) => ({ name: repoAttr(ag.name), type: `InMemory${ag.name}Repository` })),
    ...(idempotent ? [{ name: "idempotency_store", type: "InMemoryIdempotencyStore" }] : []),
  ];
  c.line().line();
  c.line("class FakeUnitOfWork:");
  c.indent(() => {
    c.docstring(
      "UnitOfWork for tests over its own in-memory repositories (seed and inspect them as attributes). It is its own factory (pass it as `unit_of_work=`), so every use case call opens the same one: writes inside `with` apply on commit() and are dropped when the block ends without it.",
    );
    c.line();
    c.line("def __init__(self) -> None:");
    c.indent(() => {
      for (const m of members) {
        const line = `self.${m.name} = ${m.type}()`;
        if (line.length + 8 <= MAX_LINE) c.line(line);
        else {
          c.line(`self.${m.name} = (`);
          c.indent(() => c.line(`${m.type}()`));
          c.line(")");
        }
      }
      c.line("self.committed = False");
      c.line("self.rolled_back = False");
    });
    c.line();
    c.line("def _participants(self) -> list[_Staged[Any, Any]]:");
    c.indent(() => c.line(`return [${members.map((m) => `self.${m.name}`).join(", ")}]`));
    c.line();
    c.line("def __call__(self) -> FakeUnitOfWork:");
    c.indent(() => c.line("return self"));
    c.line();
    c.line("def __enter__(self) -> FakeUnitOfWork:");
    c.indent(() => {
      c.line("for participant in self._participants():");
      c.indent(() => c.line("participant._begin()"));
      c.line("return self");
    });
    c.line();
    c.line("def commit(self) -> None:");
    c.indent(() => {
      c.line("for participant in self._participants():");
      c.indent(() => c.line("participant._commit()"));
      c.line("self.committed = True");
    });
    c.line();
    c.line("def __exit__(");
    c.indent(() => EXIT_PARAMS.forEach((p) => c.line(p)));
    c.line(") -> None:");
    c.indent(() => {
      c.line("for participant in self._participants():");
      c.indent(() => c.line("participant._end()"));
      c.line("if exc is not None:");
      c.indent(() => c.line("self.rolled_back = True"));
    });
  });

  // In-memory readers of the context's queries (none without queries: the file stays as before).
  pyInMemoryReaders(L, c, imp);

  if (L.ca.ir.useCases.some((u) => L.scopeOf(u) === "cross_tenant")) {
    imp.from(L.securityModule, "CrossTenantAccess");
    c.line().line();
    c.line("class RecordingCrossTenantAudit:");
    c.indent(() => {
      c.docstring("CrossTenantAudit that keeps every recorded access (for assertions).");
      c.line();
      c.line("def __init__(self) -> None:");
      c.indent(() => c.line("self.accesses: list[CrossTenantAccess] = []"));
      c.line();
      c.line("def record(self, access: CrossTenantAccess) -> None:");
      c.indent(() => c.line("self.accesses.append(access)"));
    });
  }

  c.line().line();
  c.line("class FixedClock:");
  c.indent(() => {
    c.line("def __init__(self, now: datetime) -> None:");
    c.indent(() => c.line("self._now = now"));
    c.line();
    c.line("def now(self) -> datetime:");
    c.indent(() => c.line("return self._now"));
  });
  c.line().line();
  c.line("class SequentialIds:");
  c.indent(() => {
    c.line("def __init__(self, ids: Sequence[UUID]) -> None:");
    c.indent(() => c.line("self._ids = list(ids)"));
    c.line();
    c.line("def new_id(self) -> UUID:");
    c.indent(() => {
      c.line("if not self._ids:");
      c.indent(() => c.line('raise AssertionError("SequentialIds ran out of ids; add more to given.ids")'));
      c.line("return self._ids.pop(0)");
    });
  });
  c.line().line();
  c.line("class CapturingEventPublisher:");
  c.indent(() => {
    c.line("def __init__(self) -> None:");
    c.indent(() => c.line("self.published: list[DomainEvent] = []"));
    c.line();
    c.line("def publish(self, events: Sequence[DomainEvent]) -> None:");
    c.indent(() => c.line("self.published.extend(events)"));
  });

  const vctx: ValueContext = { imports: imp, typeModule: L.typeModule, fieldTypes: L.ca.fieldTypes };
  c.line().line();
  c.line("class StubExtensions:");
  c.indent(() => {
    c.docstring("Test double for the Extensions protocol; each extension returns a fixed value.");
    const exts = L.ca.ir.extensionPoints;
    if (!exts.length) return;
    c.line();
    const sig = exts.map((x) => {
      const rt = resolveReturn(L, x.returns);
      const ann = pyType(rt, imp, L.typeModule, { field: false });
      return x.testDefault !== undefined ? `${x.name}: ${ann} = ${pyValue(x.testDefault, rt, vctx)}` : `${x.name}: ${ann} | None = None`;
    });
    c.line(`def __init__(self, *, ${sig.join(", ")}) -> None:`);
    c.indent(() => {
      for (const x of exts) c.line(`self._${x.name} = ${x.name}`);
    });
    for (const x of exts) {
      const pt = paramTypes(L, undefined, x.parameters);
      const params = x.parameters.map((p) => `${p.name}: ${pyType(pt.get(p.name)!, imp, L.typeModule, { field: false })}`).join(", ");
      const rt = pyType(resolveReturn(L, x.returns), imp, L.typeModule, { field: false });
      c.line();
      c.line(`def ${x.name}(self${params ? `, ${params}` : ""}) -> ${rt}:`);
      c.indent(() => {
        if (x.testDefault === undefined) {
          c.line(`if self._${x.name} is None:`);
          c.indent(() => c.line(`raise AssertionError(${pyString(`extension ${x.name} is not stubbed in this scenario`)})`));
        }
        c.line(`return self._${x.name}`);
      });
    }
  });
  return { path: L.path(mod), content: assemble(L.model, `In-memory test doubles for the ports of the ${L.ca.ir.name} context.`, imp, c.toString()) };
}

// ---------------------------------------------------------------------------
// pytest files
// ---------------------------------------------------------------------------

function eventAsserts(L: Layout, c: Code, events: string, then: ScenarioThenIR, imp: Imports, vctx: ValueContext): void {
  if (!then.emits) return;
  c.line(`assert [type(event).__name__ for event in ${events}] == [${then.emits.map((e) => pyString(e.event)).join(", ")}]`);
  if (then.emits.length) {
    imp.from(L.mod("events"), "parse_event");
    c.line("# The serialized events come back as the same classes (`event_type` tells them apart).");
    c.line(`assert [parse_event(event.model_dump(mode="json")) for event in ${events}] == list(${events})`);
  }
  then.emits.forEach((e, i) => {
    const entries = Object.entries(e.fields);
    if (!entries.length) return;
    const info = L.ca.events.get(e.event)!;
    imp.from(L.mod("events"), e.event);
    c.line(`event_${i} = ${events}[${i}]`);
    c.line(`assert isinstance(event_${i}, ${e.event})`);
    for (const [k, v] of entries) {
      const t = info.fields.find((f) => f.name === k)!.type;
      c.line(assertEquals(`event_${i}.${k}`, pyValue(v, t, vctx)));
    }
  });
}

function recordAsserts(c: Code, target: string, rec: Record<string, unknown>, types: Map<string, Type>, vctx: ValueContext): void {
  for (const [k, v] of Object.entries(rec)) {
    const t = types.get(k)!;
    const expected = pyValue(v, t, vctx);
    c.line(assertEquals(`${target}.${k}`, expected));
  }
}

function construct(name: string, rec: Record<string, unknown>, types: Map<string, Type>, vctx: ValueContext, tenant?: string): string {
  const args = [...(tenant ? [`tenant_id=${tenant}`] : []), ...[...types.entries()].filter(([k]) => k in rec).map(([k, t]) => `${k}=${pyValue(rec[k], t, vctx)}`)];
  return `${name}(${args.join(", ")})`;
}

/** The in-memory repository of a tenant-scoped aggregate (the semantics of the PostgreSQL adapter). */
function tenantRepository(L: Layout, c: Code, name: string, identity: string, idType: string, imp: Imports): void {
  imp.from(L.securityModule, "TenantId", "TenantMismatch");
  c.line(`class InMemory${name}Repository(_Staged[tuple[TenantId, ${idType}], ${name}]):`);
  c.indent(() => {
    c.docstring(
      `In-memory ${name}Repository of tenant-scoped aggregates, keyed by (tenant, ${identity}) like the table: \`get\` sees the given tenant's only (another tenant's is None), \`save\` refuses another tenant's aggregate (TenantMismatch). Writes inside a unit of work apply when it commits.`,
    );
    c.line();
    c.line(`def seed(self, *aggregates: ${name}) -> None:`);
    c.indent(() => {
      c.docstring("Stores aggregates (of any tenant: each keeps its own `tenant_id`).");
      c.line("for aggregate in aggregates:");
      c.indent(() => c.line(`self._committed[(aggregate.tenant_id, aggregate.${identity})] = aggregate`));
    });
    c.line();
    c.line(`def get(self, tenant: TenantId, ${identity}: ${idType}) -> ${name} | None:`);
    c.indent(() => c.line(`return self._read((tenant, ${identity}))`));
    c.line();
    c.line(`def save(self, tenant: TenantId, aggregate: ${name}) -> None:`);
    c.indent(() => {
      c.line("if aggregate.tenant_id != tenant:");
      c.indent(() => c.line("raise TenantMismatch"));
      c.line(`self._write((tenant, aggregate.${identity}), aggregate)`);
    });
    c.line();
    c.line(`def all(self) -> list[${name}]:`);
    c.indent(() => {
      c.docstring("Every committed aggregate, of every tenant (in-memory readers filter by tenant).");
      c.line("return list(self._committed.values())");
    });
  });
}

/** The tenant generated tests run in, another one, and a typed literal of a tenant id. */
export function defaultTenantPy(L: Layout): string {
  return DEFAULT_TENANT_IDS[L.model.security!.tenancy!.type];
}
export function otherTenantPy(L: Layout): string {
  return OTHER_TENANT_IDS[L.model.security!.tenancy!.type];
}
export function tenantPy(L: Layout, imp: Imports, tenant: string): string {
  imp.from(L.securityModule, "TenantId");
  if (L.model.security!.tenancy!.type === "UUID") {
    imp.from("uuid", "UUID");
    return `TenantId(UUID(${pyString(tenant)}))`;
  }
  return `TenantId(${pyString(tenant)})`;
}

/** The tenant a use case scenario's data lives in: the target tenant of a cross-tenant use case, else the default. */
function scenarioTenantPy(L: Layout, uc: UseCaseIR, sc: UseCaseScenarioIR): string | undefined {
  if (!L.model.security?.tenancy) return undefined;
  const target = sc.when.input[TENANT_FIELD];
  return uc.authorize?.crossTenant && target !== undefined && target !== null ? String(target) : defaultTenantPy(L);
}

/** `X(tenant_id=…, …)` for a tenant-scoped aggregate (in `tenant`, the default test tenant unless given). */
export function constructAggregate(L: Layout, name: string, rec: Record<string, unknown>, vctx: ValueContext, imp: Imports, tenant?: string): string {
  const ag = L.aggregate(name);
  const t = ag && L.tenantScoped(ag) ? tenantPy(L, imp, tenant ?? defaultTenantPy(L)) : undefined;
  return construct(name, rec, L.fieldTypes(name), vctx, t);
}

/** The command of a scenario: a cross-tenant use case's command also names its target tenant. */
function commandPy(L: Layout, uc: UseCaseIR, input: Record<string, unknown>, vctx: ValueContext, imp: Imports): string {
  const target = input[TENANT_FIELD];
  const tenant = uc.authorize?.crossTenant && L.model.security?.tenancy && target !== undefined && target !== null ? tenantPy(L, imp, String(target)) : undefined;
  return construct(uc.command, input, L.fieldTypes(uc.command), vctx, tenant);
}

export function aggregateTestFile(L: Layout, ag: AggregateIR): PyFile | undefined {
  if (!ag.scenarios.length) return undefined;
  const imp = new Imports();
  imp.from("__future__", "annotations");
  imp.from(L.mod("aggregates"), ag.name);
  const vctx: ValueContext = { imports: imp, typeModule: L.typeModule, fieldTypes: L.ca.fieldTypes };
  const c = new Code();
  const types = L.fieldTypes(ag.name);
  for (const sc of ag.scenarios) aggregateScenario(L, c, ag, sc, types, imp, vctx);
  return {
    path: L.testPath(ag.name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase()),
    content: assemble(L.model, `Scenarios of aggregate ${ag.name} (${L.ca.ir.name}).`, imp, c.toString(), { exports: false }),
  };
}

function importError(L: Layout, imp: Imports, name: string): void {
  if (name === "ConstraintViolation" || name === "AggregateNotFound") imp.from(L.runtime, name);
  else if (name === "NotAuthorized" || name === "Unauthenticated") imp.from(securityModule(L.model), name);
  else imp.from(L.mod("errors"), name);
}

function aggregateScenario(L: Layout, c: Code, ag: AggregateIR, sc: AggregateScenarioIR, types: Map<string, Type>, imp: Imports, vctx: ValueContext): void {
  const w = sc.when;
  const then = sc.then;
  const whenText =
    w.kind === "construct" ? `construct ${ag.name}` : w.kind === "operation" ? `${ag.name}.${w.operation}(...)` : `${ag.name}.${w.factory}(...)`;
  c.line().line();
  c.line(`def test_${sc.name}() -> None:`);
  c.indent(() => {
    c.docstring(scenarioDoc(sc, [...(sc.given ? ["Given: an existing aggregate"] : []), `When: ${whenText}`, `Then: ${describeThen(then).join("; ")}`]));
    if (sc.given) c.line(`aggregate = ${constructAggregate(L, ag.name, sc.given.aggregate, vctx, imp)}`);
    let call: string;
    if (w.kind === "construct") call = constructAggregate(L, ag.name, w.fields, vctx, imp);
    else {
      const member = w.kind === "operation" ? ag.operations.find((o) => o.name === w.operation)! : ag.factories.find((f) => f.name === w.factory)!;
      const pt = paramTypes(L, ag, member.parameters);
      // A factory of a tenant-scoped aggregate takes the tenant it creates the aggregate in.
      const tenantArg = w.kind === "factory" && L.tenantScoped(ag) ? [`tenant_id=${tenantPy(L, imp, defaultTenantPy(L))}`] : [];
      const args = [...tenantArg, ...member.parameters.filter((p) => p.name in w.args).map((p) => `${p.name}=${pyValue(w.args[p.name], pt.get(p.name)!, vctx)}`)];
      call = w.kind === "operation" ? `aggregate.${w.operation}(${args.join(", ")})` : `${ag.name}.${w.factory}(${args.join(", ")})`;
    }
    if (then.raises) {
      imp.import("pytest");
      importError(L, imp, then.raises);
      c.line(`with pytest.raises(${then.raises}):`);
      c.indent(() => c.line(call));
      return;
    }
    if (w.kind === "construct") {
      c.line(`result = ${call}`);
      if (then.state && !Array.isArray(then.state)) recordAsserts(c, "result", then.state, types, vctx);
      return;
    }
    c.line(`transition = ${call}`);
    if (then.state && !Array.isArray(then.state)) recordAsserts(c, "transition.aggregate", then.state, types, vctx);
    eventAsserts(L, c, "transition.events", then, imp, vctx);
  });
}

/**
 * One test per invariant for which a violating object could be derived from the scenarios' values (see
 * core/rulecheck.ts). Each test asserts the error class and that exactly this rule raised it (`details["rule"]`),
 * so a rule that is silently not enforced, or enforced under another name, fails here.
 */
export function invariantTestFile(L: Layout): PyFile | undefined {
  const derived = deriveViolations(L.ca);
  if (!derived.length) return undefined;
  const imp = new Imports();
  imp.from("__future__", "annotations");
  imp.import("pytest");
  const vctx: ValueContext = { imports: imp, typeModule: L.typeModule, fieldTypes: L.ca.fieldTypes };
  const c = new Code();
  for (const d of derived) {
    const inv = [...L.ca.ir.valueObjects, ...L.ca.ir.aggregates.flatMap((a) => [a, ...a.entities])].find((o) => o.name === d.owner)!.invariants.find((i) => i.name === d.rule)!;
    imp.from(L.typeModule(d.ownerKind, d.owner), d.owner);
    importError(L, imp, d.error);
    c.line().line();
    c.line(`def ${derivedTestName(d.owner, d.rule)}() -> None:`);
    c.indent(() => {
      c.docstring(
        [
          `Invariant \`${d.rule}\` of ${d.owner}: ${inv.expression}`,
          "",
          `Derived from the values of scenario \`${d.from}\` with ${d.changed.join(" and ")} changed so that this rule is the first construct-time invariant that fails.`,
        ].join("\n"),
      );
      c.line(`with pytest.raises(${d.error}) as raised:`);
      c.indent(() => c.line(d.ownerKind === "aggregate" ? constructAggregate(L, d.owner, d.record, vctx, imp) : construct(d.owner, d.record, L.fieldTypes(d.owner), vctx)));
      c.line(`assert raised.value.details["rule"] == ${pyString(d.rule)}`);
    });
  }
  return {
    path: L.testPath("invariants"),
    content: assemble(L.model, `Invariants of the ${L.ca.ir.name} context, each violated on purpose (values derived from the scenarios).`, imp, c.toString(), { exports: false }),
  };
}

export function useCaseTestFile(L: Layout, uc: UseCaseIR): PyFile | undefined {
  if (!uc.scenarios.length) return undefined;
  const imp = new Imports();
  imp.from("__future__", "annotations");
  const vctx: ValueContext = { imports: imp, typeModule: L.typeModule, fieldTypes: L.ca.fieldTypes };
  const c = new Code();
  for (const sc of uc.scenarios) useCaseScenario(L, c, uc, sc, imp, vctx);
  authorizationTests(L, c, uc, imp, vctx);
  return { path: L.testPath(uc.name), content: assemble(L.model, `Scenarios of use case ${uc.name} (${L.ca.ir.name}).`, imp, c.toString(), { exports: false }) };
}

function useCaseScenario(L: Layout, c: Code, uc: UseCaseIR, sc: UseCaseScenarioIR, imp: Imports, vctx: ValueContext): void {
  const deps = useCaseDeps(L, uc);
  const info = L.ca.useCases.get(uc.name)!;
  const then = sc.then;
  const cls = `${pascal(uc.name)}UseCase`;
  imp.from(L.useCases, cls);
  imp.from(L.mod("commands"), uc.command);
  const g = sc.given;
  const givenText = [
    ...(g.clock ? [`now is ${g.clock}`] : []),
    ...g.aggregates.map((a) => `a stored ${a.type}`),
    ...Object.entries(g.extensions).map(([k, v]) => `${k} returns ${JSON.stringify(v)}`),
  ];
  c.line().line();
  c.line(`def test_${sc.name}() -> None:`);
  c.indent(() => {
    c.docstring(scenarioDoc(sc, [`Given: ${givenText.join("; ") || "nothing"}`, `When: ${uc.name}`, `Then: ${describeThen(then).join("; ")}`]));
    const repos = new Set([...g.aggregates.map((a) => a.type), ...(Array.isArray(then.state) ? then.state.map((s) => s.aggregate) : [])]);
    inMemoryParticipants(L, c, imp, [...repos].sort(), deps.idempotency, deps.unitOfWork);
    const tenant = scenarioTenantPy(L, uc, sc);
    for (const a of g.aggregates) {
      imp.from(L.mod("aggregates"), a.type);
      c.line(`${repoAttr(a.type)}.seed(${constructAggregate(L, a.type, a.fields, vctx, imp, tenant)})`);
    }
    if (deps.clock) {
      imp.from(L.testing, "FixedClock");
      c.line(`clock = FixedClock(${pyValue(g.clock ?? "1970-01-01T00:00:00+00:00", { k: "primitive", name: "DateTime" }, vctx)})`);
    }
    if (deps.ids) {
      imp.from(L.testing, "SequentialIds");
      c.line(`ids = SequentialIds([${g.ids.map((id) => pyValue(id, { k: "primitive", name: "UUID" }, vctx)).join(", ")}])`);
    }
    if (deps.extensions) {
      imp.from(L.testing, "StubExtensions");
      const args = Object.entries(g.extensions).map(([k, v]) => {
        const x = L.ca.ir.extensionPoints.find((e) => e.name === k)!;
        return `${k}=${pyValue(v, resolveReturn(L, x.returns), vctx)}`;
      });
      c.line(`extensions = StubExtensions(${args.join(", ")})`);
    }
    if (deps.publisher) {
      imp.from(L.testing, "CapturingEventPublisher");
      c.line("event_publisher = CapturingEventPublisher()");
    }
    if (deps.audit) {
      imp.from(L.testing, "RecordingCrossTenantAudit");
      c.line("audit = RecordingCrossTenantAudit()");
    }
    const params = depParams(deps);
    c.line(`use_case = ${cls}(${params.map((p) => `${p.name}=${p.name}`).join(", ")})`);
    const cmd = commandPy(L, uc, sc.when.input, vctx, imp);
    c.line(`command = ${cmd}`);
    const caller = principalArg(L, c, uc, sc, imp);
    const call = `use_case.execute(command${caller})`;
    if (then.raises) {
      imp.import("pytest");
      importError(L, imp, then.raises);
      c.line(`with pytest.raises(${then.raises}):`);
      c.indent(() => c.line(call));
      if (deps.transactional) {
        c.line("assert not unit_of_work.committed");
        // Authorization may refuse before the unit of work opens (nothing to roll back).
        if (then.raises !== "NotAuthorized" && then.raises !== "Unauthenticated") c.line("assert unit_of_work.rolled_back");
      }
    } else if (info.returnType) {
      c.line(`result = ${call}`);
      if (then.hasReturns) c.line(assertEquals("result", pyValue(then.returns, info.returnType, vctx)));
      if (deps.transactional) c.line("assert unit_of_work.committed");
    } else {
      c.line(call);
      if (deps.transactional) c.line("assert unit_of_work.committed");
    }
    if (deps.audit) {
      // Cross-tenant: the access was recorded (before anything was loaded), unless authorization refused it.
      if (then.raises === "NotAuthorized" || then.raises === "Unauthenticated") c.line("assert audit.accesses == []");
      else c.line(`assert [(access.action, access.tenant_id) for access in audit.accesses] == [(${pyString(uc.name)}, command.tenant_id)]`);
    }
    if (Array.isArray(then.state)) {
      then.state.forEach((s, i) => {
        const ag = L.ca.ir.aggregates.find((a) => a.name === s.aggregate)!;
        const types = L.fieldTypes(ag.name);
        const bound = tenant !== undefined && L.tenantScoped(ag) ? `${tenantPy(L, imp, tenant)}, ` : "";
        c.line(`stored_${i} = ${repoAttr(ag.name)}.get(${bound}${pyValue(s.id, types.get(ag.identity)!, vctx)})`);
        c.line(`assert stored_${i} is not None`);
        recordAsserts(c, `stored_${i}`, s.fields, types, vctx);
      });
    }
    if (then.emits) {
      if (deps.publisher) eventAsserts(L, c, "event_publisher.published", then, imp, vctx);
      else c.line(`# ${uc.name} publishes no events`);
    }
    if (uc.idempotencyKey && caller !== ", None") {
      // Keys of a use case that needs a principal are kept per principal (and per tenant with tenancy).
      const scope = L.scopeOf(uc);
      imp.from(L.runtime, "idempotency_key");
      const parts =
        scope === "tenant" && caller === ", principal"
          ? ["principal.tenant_id", "principal.id"]
          : scope === "cross_tenant"
            ? ["command.tenant_id", "principal.id"]
            : scope === "tenant"
              ? ["context.tenant_id"]
              : caller
                ? ["principal.id"]
                : [];
      const key = `idempotency_key(${[...parts, `command.${uc.idempotencyKey}`].join(", ")})`;
      const recorded = `${deps.unitOfWork ? "unit_of_work." : ""}idempotency_store.get(${pyString(uc.name)}, key)`;
      c.line(`key = ${key}`);
      if (then.raises) {
        c.line("# A failed run is not recorded, so a retry with the same key runs again.");
        c.line(`assert ${recorded} is None`);
      } else {
        c.line("# Idempotency: the same command again returns the recorded result and runs no step.");
        c.line(`assert ${recorded} is not None`);
        if (deps.publisher) c.line("published = len(event_publisher.published)");
        c.line(info.returnType ? `assert ${call} == result` : call);
        if (deps.publisher) c.line("assert len(event_publisher.published) == published");
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Authorization (docs/09 §20)
// ---------------------------------------------------------------------------

/** `Principal(id=..., roles=(...), claim=...)` of a resolved principal (claims that are None are left out). */
export function principalPy(L: Layout, p: ResolvedPrincipal, imp: Imports): string {
  const sec = L.model.security!;
  imp.from(securityModule(L.model), "Principal");
  const value = (v: unknown, type: string): string => {
    const t = claimType(type);
    if (Array.isArray(v)) return `(${v.map((x) => pyString(String(x))).join(", ")}${v.length === 1 ? "," : ""})`;
    if (t?.k === "primitive" && t.name === "UUID") {
      imp.from("uuid", "UUID");
      return `UUID(${pyString(String(v))})`;
    }
    if (typeof v === "boolean") return v ? "True" : "False";
    return typeof v === "string" ? pyString(v) : String(v);
  };
  const parts = [`id=${value(p.id, sec.principal.idType)}`];
  if (p.tenant !== undefined && p.tenant !== null) parts.push(`tenant_id=${tenantPy(L, imp, p.tenant)}`);
  parts.push(`roles=(${p.roles.map(pyString).join(", ")}${p.roles.length === 1 ? "," : ""})`);
  if (p.platformRoles?.length) parts.push(`platform_roles=(${p.platformRoles.map(pyString).join(", ")}${p.platformRoles.length === 1 ? "," : ""})`);
  for (const c of sec.principal.claims) {
    const v = p.claims[c.name];
    if (v !== null && v !== undefined) parts.push(`${c.name}=${value(v, c.type)}`);
  }
  return `Principal(${parts.join(", ")})`;
}

/** Declares `principal` for a scenario of a use case that needs one; returns the extra execute argument. */
function principalArg(L: Layout, c: Code, uc: UseCaseIR, sc: UseCaseScenarioIR, imp: Imports): string {
  const sec = L.model.security;
  if (sec?.tenancy && !useCaseAuthorization(L, uc) && L.scopeOf(uc) === "tenant") {
    // An internal use case on tenant data runs in the tenant it is given (as a policy would pass it).
    imp.from(L.securityModule, "TenantContext");
    c.line(`context = TenantContext(tenant_id=${tenantPy(L, imp, defaultTenantPy(L))})`);
    return ", context";
  }
  if (!sec || !useCaseAuthorization(L, uc)) return "";
  const p = scenarioPrincipal(sec, uc, sc);
  if (p.anonymous) return ", None";
  c.line(`principal = ${principalPy(L, p, imp)}`);
  return ", principal";
}

/** A repository class per aggregate that fails the test when the use case touches it before authorization. */
/** A unit of work factory that fails the test when it is called: authorization comes first. */
function unopenedUnitOfWork(c: Code, imp: Imports, done: Set<string>): string {
  const name = "_unopened_unit_of_work";
  if (done.has(name)) return name;
  done.add(name);
  imp.from("typing", "NoReturn");
  c.line().line();
  c.line(`def ${name}() -> NoReturn:`);
  c.indent(() => c.line('raise AssertionError("unit of work opened before authorization")'));
  return name;
}

/**
 * The test's in-memory repositories (and idempotency store): with a unit of work, `unit_of_work = FakeUnitOfWork()` and
 * its own participants under their usual names, so the test seeds and inspects what the use case sees.
 */
function inMemoryParticipants(L: Layout, c: Code, imp: Imports, repos: string[], idempotency: boolean, unitOfWork: boolean): void {
  const own = new Set(L.ca.ir.aggregates.map((a) => a.name));
  if (unitOfWork) {
    imp.from(L.testing, "FakeUnitOfWork");
    c.line("unit_of_work = FakeUnitOfWork()");
  }
  for (const r of repos) {
    if (unitOfWork && own.has(r)) c.line(`${repoAttr(r)} = unit_of_work.${repoAttr(r)}`);
    else {
      imp.from(L.testing, `InMemory${r}Repository`);
      c.line(`${repoAttr(r)} = InMemory${r}Repository()`);
    }
  }
  if (!idempotency) return;
  if (!unitOfWork) {
    imp.from(L.testing, "InMemoryIdempotencyStore");
    c.line("idempotency_store = InMemoryIdempotencyStore()");
  }
}

/**
 * Derived authorization tests: an anonymous caller raises Unauthenticated, and (with required roles) a principal holding
 * none of them raises NotAuthorized naming the roles, both before any repository is touched.
 */
function authorizationTests(L: Layout, c: Code, uc: UseCaseIR, imp: Imports, vctx: ValueContext): void {
  const sec = L.model.security;
  const auth = useCaseAuthorization(L, uc);
  const sc = uc.scenarios[0];
  if (!sec || !auth || !sc) return;
  const deps = useCaseDeps(L, uc);
  const cases: { name: string; doc: string; principal: string; error: string; details: string }[] = [];
  if (!uc.scenarios.some((s) => s.given.principal?.anonymous)) {
    cases.push({ name: "authorization_anonymous_is_unauthenticated", doc: `Without a principal ${uc.name} raises Unauthenticated before it touches a repository.`, principal: "None", error: "Unauthenticated", details: `{"action": ${pyString(uc.name)}}` });
  }
  const scope = L.scopeOf(uc);
  const required = `${auth.roles.length ? `, "required_roles": [${auth.roles.map(pyString).join(", ")}]` : ""}${auth.permissions.length ? `, "required_permissions": [${auth.permissions.map(pyString).join(", ")}]` : ""}`;
  if (sec.tenancy && scope === "tenant") {
    const base = scenarioPrincipal(sec, uc, { given: {} });
    cases.push({
      name: "authorization_without_tenant_is_unauthenticated",
      doc: `A principal whose token names no tenant (and so holds no tenant role) cannot act on tenant data: ${uc.name} raises Unauthenticated (missing_tenant) before it touches a repository.`,
      principal: principalPy(L, { ...base, tenant: null }, imp),
      error: "Unauthenticated",
      details: `{"action": ${pyString(uc.name)}, "error": "missing_tenant"}`,
    });
  }
  if (sec.tenancy && scope === "cross_tenant") {
    cases.push({
      name: "authorization_tenant_roles_do_not_act_across_tenants",
      doc: `A principal holding every tenant role (${sec.roles.join(", ")}) but no platform role cannot run cross-tenant ${uc.name}: NotAuthorized before the access is recorded or anything is loaded.`,
      principal: principalPy(L, makePrincipal(sec, { roles: [...sec.roles], claims: {} }), imp),
      error: "NotAuthorized",
      details: `{"action": ${pyString(uc.name)}${required}}`,
    });
  } else if (usesPermissions(sec) && (auth.roles.length || auth.permissions.length)) {
    const roles = otherRoles(sec, uc.authorize!);
    cases.push({
      name: "authorization_missing_role_or_permission_is_refused",
      doc: `A principal with ${roles.length ? `only the other roles (${roles.join(", ")})` : "no role"} lacks ${[...auth.roles, ...auth.permissions].join(" / ")}: ${uc.name} raises NotAuthorized naming the requirement, before it touches a repository.`,
      principal: principalPy(L, makePrincipal(sec, { roles, claims: {} }), imp),
      error: "NotAuthorized",
      details: `{"action": ${pyString(uc.name)}${required}}`,
    });
  } else if (auth.roles.length) {
    const roles = otherRoles(sec, uc.authorize!);
    cases.push({
      name: "authorization_missing_role_is_refused",
      doc: `A principal with ${roles.length ? `only the other roles (${roles.join(", ")})` : "no role"} lacks ${auth.roles.join(" / ")}: ${uc.name} raises NotAuthorized naming the required roles, before it touches a repository.`,
      principal: principalPy(L, makePrincipal(sec, { roles, claims: {} }), imp),
      error: "NotAuthorized",
      details: `{"action": ${pyString(uc.name)}, "required_roles": [${auth.roles.map(pyString).join(", ")}]}`,
    });
  }
  const done = new Set<string>();
  for (const k of cases) {
    importError(L, imp, k.error);
    imp.import("pytest");
    const unopened = deps.unitOfWork ? unopenedUnitOfWork(c, imp, done) : undefined;
    c.line().line();
    c.line(`def test_${k.name}() -> None:`);
    c.indent(() => {
      c.docstring(k.doc);
      if (deps.publisher) {
        imp.from(L.testing, "CapturingEventPublisher");
        c.line("event_publisher = CapturingEventPublisher()");
      }
      const args = depParams(deps).map((p) => {
        switch (p.name) {
          case "unit_of_work":
            return `unit_of_work=${unopened}`;
          case "clock":
            imp.from(L.testing, "FixedClock");
            return `clock=FixedClock(${pyValue("1970-01-01T00:00:00+00:00", { k: "primitive", name: "DateTime" }, vctx)})`;
          case "ids":
            imp.from(L.testing, "SequentialIds");
            return "ids=SequentialIds([])";
          case "extensions":
            imp.from(L.testing, "StubExtensions");
            return "extensions=StubExtensions()";
          case "audit":
            imp.from(L.testing, "RecordingCrossTenantAudit");
            return "audit=audit";
          default:
            return `${p.name}=${p.name}`;
        }
      });
      if (deps.audit) {
        imp.from(L.testing, "RecordingCrossTenantAudit");
        c.line("audit = RecordingCrossTenantAudit()");
      }
      c.line(`use_case = ${pascal(uc.name)}UseCase(${args.join(", ")})`);
      c.line(`command = ${commandPy(L, uc, sc.when.input, vctx, imp)}`);
      if (k.principal !== "None") c.line(`principal = ${k.principal}`);
      c.line(`with pytest.raises(${k.error}) as raised:`);
      c.indent(() => c.line(`use_case.execute(command, ${k.principal === "None" ? "None" : "principal"})`));
      c.line(`assert raised.value.details == ${k.details}`);
      if (deps.publisher) c.line("assert event_publisher.published == []");
      if (deps.audit) c.line("assert audit.accesses == []");
    });
  }
  otherTenantTest(L, c, uc, imp, vctx);
}

/**
 * Tenant isolation of a use case (docs/09 §22): the first successful scenario that loads stored data, run by the same
 * principal in another tenant, finds nothing (not found, no existence leak), and nothing is committed.
 */
function otherTenantTest(L: Layout, c: Code, uc: UseCaseIR, imp: Imports, vctx: ValueContext): void {
  const sec = L.model.security;
  if (!sec?.tenancy || L.scopeOf(uc) !== "tenant" || !useCaseAuthorization(L, uc)) return;
  const first = uc.steps[0];
  if (first?.kind !== "load" || !L.tenantScoped(L.aggregate(first.aggregate)!)) return;
  const sc = uc.scenarios.find((s) => !s.then.raises && s.given.aggregates.some((a) => a.type === first.aggregate) && !s.given.principal?.anonymous && s.given.principal?.tenant === undefined);
  if (!sc) return;
  const deps = useCaseDeps(L, uc);
  const error = first.notFound ?? "AggregateNotFound";
  importError(L, imp, error);
  imp.import("pytest");
  imp.from(L.useCases, `${pascal(uc.name)}UseCase`);
  imp.from(L.mod("commands"), uc.command);
  c.line().line();
  c.line(`def test_tenancy_another_tenants_${toSnakeName(first.aggregate)}_is_not_found() -> None:`);
  c.indent(() => {
    c.docstring(`Scenario \`${sc.name}\` run by the same principal in another tenant: the ${first.aggregate} of tenant ${defaultTenantPy(L)} does not exist there (${error}), and nothing is committed.`);
    const repos = new Set([...sc.given.aggregates.map((a) => a.type)]);
    inMemoryParticipants(L, c, imp, [...repos].sort(), deps.idempotency, deps.unitOfWork);
    for (const a of sc.given.aggregates) {
      imp.from(L.mod("aggregates"), a.type);
      c.line(`${repoAttr(a.type)}.seed(${constructAggregate(L, a.type, a.fields, vctx, imp)})`);
    }
    const args = depParams(deps).map((p) => {
      switch (p.name) {
        case "clock":
          imp.from(L.testing, "FixedClock");
          return `clock=FixedClock(${pyValue(sc.given.clock ?? "1970-01-01T00:00:00+00:00", { k: "primitive", name: "DateTime" }, vctx)})`;
        case "ids":
          imp.from(L.testing, "SequentialIds");
          return `ids=SequentialIds([${sc.given.ids.map((id) => pyValue(id, { k: "primitive", name: "UUID" }, vctx)).join(", ")}])`;
        case "extensions":
          imp.from(L.testing, "StubExtensions");
          return "extensions=StubExtensions()";
        case "event_publisher":
          imp.from(L.testing, "CapturingEventPublisher");
          return "event_publisher=CapturingEventPublisher()";
        default:
          return `${p.name}=${p.name}`;
      }
    });
    c.line(`use_case = ${pascal(uc.name)}UseCase(${args.join(", ")})`);
    c.line(`command = ${commandPy(L, uc, sc.when.input, vctx, imp)}`);
    c.line(`principal = ${principalPy(L, { ...scenarioPrincipal(sec, uc, sc), tenant: otherTenantPy(L) }, imp)}`);
    c.line(`with pytest.raises(${error}):`);
    c.indent(() => c.line("use_case.execute(command, principal)"));
    if (deps.transactional) c.line("assert not unit_of_work.committed");
  });
}

function toSnakeName(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}
