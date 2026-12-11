import { tenantIdType, type Analysis, type PolicyInfo, type PolicyIR, type Type, type UseCaseIR } from "@ddd/core";
import type { PyFile } from "./domain.ts";
import { assemble, ModuleImports, type Layout } from "./layout.ts";
import { assertEquals, Code, emitExpr, Imports, pascal, pyString, pyValue, toSnake, type ValueContext } from "./support.ts";
import { policyDoc, policyFilePlan, policyTestCase, policyTestDoc, POLICY_SAMPLE_NOW, type PolicyDep, type PolicyPlan } from "../policy-plan.ts";
import { policyArgExpr, type ResolvedPolicy } from "../shared.ts";

/**
 * Policies (event → use case reactions) of one context:
 * - application/policies.py: a handler class per policy, a `subscriptions()` registry for an event bus,
 *   and for anticorruption layers a translator protocol (implemented in the extensions package).
 * - tests/generated/test_<context>_policies.py: each policy maps its event onto the use case input.
 */

export const policyClass = (p: PolicyIR) => `${pascal(p.name)}Policy`;
const runnerClass = (uc: UseCaseIR) => `${pascal(uc.name)}Runner`;
const translatorProtocol = (upstream: string) => `${upstream}Translator`;

/** Python reference to the consumed event class; upstream events are imported as a module alias (no name clashes). */
function eventClass(L: Layout, info: PolicyInfo, imp: Imports): string {
  if (!info.crossContext) {
    imp.from(L.mod("events"), info.event.name);
    return info.event.name;
  }
  const alias = `${toSnake(info.event.context)}_events`;
  const mod = L.eventsOf(info.event.context);
  imp.from(mod.slice(0, mod.lastIndexOf(".")), `events as ${alias}`);
  return `${alias}.${info.event.name}`;
}

/** Constructor keyword and type of a policy handler's dependency. */
function dep(r: PolicyPlan, d: PolicyDep): { name: string; type: string } {
  if (d === "useCase") return { name: "use_case", type: runnerClass(r.useCase) };
  if (d === "translator") return { name: "translator", type: translatorProtocol(r.info.event.context) };
  return d === "clock" ? { name: "clock", type: "Clock" } : { name: "ids", type: "IdGenerator" };
}

/** `Command(a=event.x, b=self._clock.now())` built from the policy's args (inputs without an arg keep their default). */
function commandCall(L: Layout, r: ResolvedPolicy, imp: Imports): string {
  imp.from(L.mod("commands"), r.useCase.command);
  const args = r.useCase.input
    .filter((f) => r.policy.args[f.name] !== undefined)
    .map((f) => `${f.name}=${emitExpr(policyArgExpr(L, r.policy, f.name), L.exprCtx(imp, "self", { ports: { clock: "self._clock", ids: "self._ids", extensions: "self._extensions" } }))}`);
  return `${r.useCase.command}(${args.join(", ")})`;
}

export function policiesFile(L: Layout): PyFile | undefined {
  const plan = policyFilePlan(L);
  if (!plan) return undefined;
  const all = plan.policies;
  const mod = L.policies;
  const imp = new ModuleImports(mod);
  imp.from(L.runtime, "DomainEvent", "EventHandler");
  const c = new Code();

  imp.from("typing", "Protocol");
  for (const { useCase: uc, tenant } of plan.runners) {
    imp.from(L.mod("commands"), uc.command);
    c.line().line();
    c.line(`class ${runnerClass(uc)}(Protocol):`);
    if (tenant) {
      imp.from(L.securityModule, "TenantContext");
      c.indent(() => {
        c.docstring(`What a policy needs from use case \`${uc.name}\` (${pascal(uc.name)}UseCase satisfies it): it runs in the tenant it is given.`);
        c.line();
        c.line(`def execute(self, command: ${uc.command}, context: TenantContext) -> object: ...`);
      });
      continue;
    }
    c.indent(() => {
      c.docstring(`What a policy needs from use case \`${uc.name}\` (${pascal(uc.name)}UseCase satisfies it).`);
      c.line();
      c.line(`def execute(self, command: ${uc.command}) -> object: ...`);
    });
  }

  // Anticorruption layers: one translator protocol per upstream context.
  for (const { context: up, policies: acl } of plan.upstreams) {
    c.line().line();
    c.line(`class ${translatorProtocol(up)}(Protocol):`);
    c.indent(() => {
      c.docstring(
        `Anticorruption layer from ${up} (upstream) into ${L.ca.ir.name}.\n\nReceives the upstream event and the command built from the model's args, and returns the command to run.\nImplement it in the extensions package (extensions/${L.ctxModule}/translators.py); the generator never overwrites it.`,
      );
      for (const r of acl) {
        c.line();
        c.line(`def ${r.policy.name}(self, event: ${eventClass(L, r.info, imp)}, command: ${r.useCase.command}) -> ${r.useCase.command}: ...`);
      }
    });
    c.line().line();
    c.line(`class PassThrough${translatorProtocol(up)}:`);
    c.indent(() => {
      c.docstring(`${translatorProtocol(up)} that keeps the command built from the model (used by the generated tests).`);
      for (const r of acl) {
        c.line();
        c.line(`def ${r.policy.name}(self, event: ${eventClass(L, r.info, imp)}, command: ${r.useCase.command}) -> ${r.useCase.command}:`);
        c.indent(() => c.line("return command"));
      }
    });
  }

  for (const r of all) {
    const p = r.policy;
    const ev = eventClass(L, r.info, imp);
    const params = r.deps.map((d) => dep(r, d));
    for (const d of params) if (d.type === "Clock" || d.type === "IdGenerator") imp.from(L.ports, d.type);
    c.line().line();
    c.line(`class ${policyClass(p)}:`);
    c.indent(() => {
      c.docstring(policyDoc(r, r.acl ? `${translatorProtocol(r.info.event.context)}.${p.name}` : undefined));
      c.line();
      imp.from("typing", "ClassVar");
      c.line(`event_type: ClassVar[type[${ev}]] = ${ev}`);
      c.line();
      c.line(`def __init__(self, *${params.map((d) => `, ${d.name}: ${d.type}`).join("")}) -> None:`);
      c.indent(() => {
        for (const d of params) c.line(`self._${d.name} = ${d.name}`);
      });
      c.line();
      c.line(`def handle(self, event: ${ev}) -> None:`);
      c.indent(() => {
        c.docstring(`Runs ${r.useCase.name} for one ${r.info.event.name}.`);
        c.line(`command = ${commandCall(L, r, imp)}`);
        if (r.acl) c.line(`command = self._translator.${p.name}(event, command)`);
        if (r.tenant) {
          imp.from(L.securityModule, "TenantContext");
          c.line("# The reaction runs in the tenant of the event (never another one, never without one).");
          c.line("self._use_case.execute(command, TenantContext(tenant_id=event.tenant_id))");
        } else c.line("self._use_case.execute(command)");
      });
      c.line();
      c.line("def __call__(self, event: DomainEvent) -> None:");
      c.indent(() => {
        c.docstring("Event bus entry point (EventHandler).");
        c.line(`if not isinstance(event, ${ev}):`);
        c.indent(() => c.line(`raise TypeError(f"{type(self).__name__} handles ${r.info.event.name}, not {type(event).__name__}")`));
        c.line("self.handle(event)");
      });
    });
  }

  c.line().line();
  c.line(`def subscriptions(*${all.map((r) => `, ${r.policy.name}: ${policyClass(r.policy)}`).join("")}) -> dict[type[DomainEvent], tuple[EventHandler, ...]]:`);
  c.indent(() => {
    c.docstring(
      `Event type → policies of ${L.ca.ir.name}. Register them with your event bus, or call\n_runtime.dispatch(subscriptions(...), events) for in-process delivery.`,
    );
    const byEvent = new Map<string, string[]>();
    for (const r of all) {
      const ev = eventClass(L, r.info, imp);
      byEvent.set(ev, [...(byEvent.get(ev) ?? []), r.policy.name]);
    }
    c.line("return {");
    c.indent(() => {
      for (const [ev, names] of byEvent) c.line(`${ev}: (${names.join(", ")}${names.length === 1 ? "," : ""}),`);
    });
    c.line("}");
  });
  return { path: L.path(mod), content: assemble(L.model, `Policies (reactions to domain events) of the ${L.ca.ir.name} context.`, imp, c.toString()) };
}

/** Customer-owned implementation of the anticorruption layers, created once. */
export function translatorScaffolds(L: Layout): PyFile | undefined {
  const upstreams = policyFilePlan(L)?.upstreams ?? [];
  if (!upstreams.length) return undefined;
  const imp = new ModuleImports("__scaffold__");
  const c = new Code();
  for (const { context: up, policies: acl } of upstreams) {
    imp.from(L.policies, translatorProtocol(up));
    c.line().line();
    c.line(`class From${up}:`);
    c.indent(() => {
      c.docstring(
        `Anticorruption layer: translates what ${up} publishes into the language of ${L.ca.ir.name}.\n\nThis file was created once by DDD Presenter and belongs to you; it is never overwritten.`,
      );
      for (const r of acl) {
        imp.from(L.mod("commands"), r.useCase.command);
        c.line();
        c.line(`def ${r.policy.name}(self, event: ${eventClass(L, r.info, imp)}, command: ${r.useCase.command}) -> ${r.useCase.command}:`);
        c.indent(() => {
          c.docstring(`${r.policy.description ?? r.policy.name}\n\n\`command\` is built from the model's args; adjust or replace it here.`);
          c.line("return command");
        });
      }
    });
  }
  c.line().line();
  c.line("# Static check that the classes satisfy the generated protocols (verified by mypy).");
  for (const { context: up } of upstreams) c.line(`_conforms_${toSnake(up)}: ${translatorProtocol(up)} = From${up}()`);
  const content = assemble(L.model, undefined, imp, c.toString(), { exports: false }).replace(
    /^# Generated by[^\n]*\n# Regenerate[^\n]*\n\n/,
    "# Created by DDD Presenter as a starting point. This file is yours to edit.\n\n",
  );
  return { path: `${L.model.generation.srcDir}/${L.pkg}/extensions/${L.ctxModule}/translators.py`, content };
}

// ---------------------------------------------------------------------------
// Generated tests
// ---------------------------------------------------------------------------

/**
 * Python literal for a sample value. Value objects are built with `model_construct` so the samples never trip
 * their constraints: the test is about the mapping, not about the upstream's rules.
 */
function samplePy(v: unknown, t: Type, vctx: ValueContext, typeModule: (kind: "vo" | "entity" | "enum", name: string) => string): string {
  if (t.k === "optional") return v === null || v === undefined ? "None" : samplePy(v, t.inner, vctx, typeModule);
  if (t.k === "list") {
    const items = (v as unknown[]).map((x) => samplePy(x, t.item, vctx, typeModule));
    return items.length === 1 ? `(${items[0]},)` : `(${items.join(", ")})`;
  }
  if (t.k === "vo" || t.k === "entity") {
    vctx.imports.from(typeModule(t.k, t.name), t.name);
    const fields = vctx.fieldTypes.get(t.name) ?? new Map<string, Type>();
    const rec = v as Record<string, unknown>;
    return `${t.name}.model_construct(${[...fields.entries()].filter(([k]) => k in rec).map(([k, ft]) => `${k}=${samplePy(rec[k], ft, vctx, typeModule)}`).join(", ")})`;
  }
  if (t.k === "enum") {
    vctx.imports.from(typeModule("enum", t.name), t.name);
    return `${t.name}.${String(v).toUpperCase()}`;
  }
  return pyValue(v, t, vctx);
}

export function policyTestFile(L: Layout, analysis: Analysis): PyFile | undefined {
  const plan = policyFilePlan(L);
  if (!plan) return undefined;
  const all = plan.policies;
  const imp = new Imports();
  imp.from("__future__", "annotations");
  const c = new Code();

  // Recording doubles: one per use case, satisfying the generated runner protocol.
  for (const { useCase: uc, tenant } of plan.runners) {
    imp.from(L.mod("commands"), uc.command);
    c.line().line();
    c.line(`class Recording${pascal(uc.name)}:`);
    if (tenant) {
      imp.from(L.securityModule, "TenantContext");
      c.indent(() => {
        c.docstring(`Stands in for use case ${uc.name} and records the commands it receives and the tenants it runs in.`);
        c.line();
        c.line("def __init__(self) -> None:");
        c.indent(() => {
          c.line(`self.commands: list[${uc.command}] = []`);
          c.line("self.contexts: list[TenantContext] = []");
        });
        c.line();
        c.line(`def execute(self, command: ${uc.command}, context: TenantContext) -> None:`);
        c.indent(() => {
          c.line("self.commands.append(command)");
          c.line("self.contexts.append(context)");
        });
      });
      continue;
    }
    c.indent(() => {
      c.docstring(`Stands in for use case ${uc.name} and records the commands it receives.`);
      c.line();
      c.line("def __init__(self) -> None:");
      c.indent(() => c.line(`self.commands: list[${uc.command}] = []`));
      c.line();
      c.line(`def execute(self, command: ${uc.command}) -> None:`);
      c.indent(() => c.line("self.commands.append(command)"));
    });
  }

  /** Lines that build the policy (with its test doubles) under `var`, and the sample event under `event_var`. */
  const arrange = (r: PolicyPlan, suffix: string): { lines: string[]; event: string; asserts: string[] } => {
    const t = policyTestCase(L, analysis, all, r);
    const lines: string[] = [];
    const upModule = L.eventsOf(r.info.event.context).replace(/\.events$/, "");
    const typeModule = (kind: "vo" | "entity" | "enum", name: string) =>
      r.info.crossContext ? `${upModule}.${kind === "vo" ? "value_objects" : kind === "enum" ? "enums" : "entities"}` : L.typeModule(kind, name);
    const vctx: ValueContext = { imports: imp, typeModule: L.typeModule, fieldTypes: t.upstream.fieldTypes };
    const literal = (v: unknown, type: Type) => samplePy(v, type, { ...vctx }, typeModule);
    const ev = eventClass(L, r.info, imp);
    lines.push(`use_case${suffix} = Recording${pascal(r.useCase.name)}()`);
    const kw = [`use_case=use_case${suffix}`];
    if (r.info.usesClock) {
      imp.from(L.testing, "FixedClock");
      imp.from("datetime", "datetime");
      lines.push(`clock${suffix} = FixedClock(datetime.fromisoformat(${pyString(POLICY_SAMPLE_NOW)}))`);
      kw.push(`clock=clock${suffix}`);
    }
    if (r.info.usesIds) {
      imp.from(L.testing, "SequentialIds");
      imp.from("uuid", "UUID");
      lines.push(`ids${suffix} = SequentialIds([${t.ids.map((id) => `UUID(${pyString(id)})`).join(", ")}])`);
      kw.push(`ids=ids${suffix}`);
    }
    if (r.acl) {
      imp.from(L.policies, `PassThrough${translatorProtocol(r.info.event.context)}`);
      kw.push(`translator=PassThrough${translatorProtocol(r.info.event.context)}()`);
    }
    imp.from(L.policies, policyClass(r.policy));
    lines.push(`policy${suffix} = ${policyClass(r.policy)}(${kw.join(", ")})`);
    const payload = t.event.fields.map((f) => `${f.name}=${literal(t.sample[f.name], f.type)}`);
    if (t.tenantId !== undefined) {
      imp.from(L.securityModule, "TenantId");
      const uuid = tenantIdType(L.model.security!) === "UUID";
      if (uuid) imp.from("uuid", "UUID");
      payload.unshift(`tenant_id=TenantId(${uuid ? `UUID(${pyString(t.tenantId)})` : pyString(t.tenantId)})`);
    }
    lines.push(`event${suffix} = ${ev}(${payload.join(", ")})`);
    const asserts = t.expected.map(({ input, value: x }) => {
      const expected =
        x.kind === "sample"
          ? literal(x.value, x.type)
          : x.kind === "id"
            ? `UUID(${pyString(x.id)})`
            : emitExpr(x.expr, L.exprCtx(imp, "self", { ports: { clock: `clock${suffix}`, ids: `ids${suffix}`, extensions: "extensions" } }));
      return assertEquals(`command${suffix}.${input}`, expected);
    });
    return { lines, event: `event${suffix}`, asserts };
  };

  for (const r of all) {
    const p = r.policy;
    c.line().line();
    c.line(`def test_${p.name}() -> None:`);
    c.indent(() => {
      c.docstring(policyTestDoc(r));
      const a = arrange(r, "");
      c.lines_(a.lines);
      c.line(`policy.handle(${a.event})`);
      c.line("assert len(use_case.commands) == 1");
      if (r.tenant) {
        c.line("# The use case runs in the tenant of the event.");
        c.line(`assert [context.tenant_id for context in use_case.contexts] == [${a.event}.tenant_id]`);
      }

      if (a.asserts.length) c.line("command = use_case.commands[0]");
      c.lines_(a.asserts);
    });
  }

  c.line().line();
  c.line(`def test_${L.ctxModule}_subscriptions_route_each_event_to_its_policies() -> None:`);
  c.indent(() => {
    c.docstring("Dispatching the events through subscriptions() reaches every policy exactly once.");
    imp.from(L.runtime, "dispatch");
    imp.from(L.policies, "subscriptions");
    const events: string[] = [];
    all.forEach((r, i) => {
      const a = arrange(r, `_${i}`);
      c.lines_(a.lines);
      events.push(a.event);
    });
    c.line(`registry = subscriptions(${all.map((r, i) => `${r.policy.name}=policy_${i}`).join(", ")})`);
    // Each distinct event instance once; a policy sharing an event type also sees the other samples of that type.
    c.line(`dispatch(registry, [${events.join(", ")}])`);
    all.forEach((r, i) => {
      const { sameType } = policyTestCase(L, analysis, all, r);
      c.line(`assert len(use_case_${i}.commands) == ${sameType}${sameType > 1 ? `  # every ${r.info.event.name} sample reaches this policy` : ""}`);
    });
  });
  return {
    path: L.testPath("policies"),
    content: assemble(L.model, `Policies of the ${L.ca.ir.name} context: each reaction maps its event onto the use case input.`, imp, c.toString(), { exports: false }),
  };
}
