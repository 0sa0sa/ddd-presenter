import type { Analysis, PolicyInfo, PolicyIR, Type, UseCaseIR } from "@ddd/core";

import { assemble, Code, SCAFFOLD_HEADER, TsImports, tsString } from "./code.ts";
import { entry, eventType, file, type TsFile } from "./domain.ts";
import { emitExpr, type ExprContext } from "./expr.ts";
import { TsLayout } from "./layout.ts";
import { camel, pascal, prop, toSnake } from "./names.ts";
import { testFile } from "./tests.ts";
import { comparesByIdentity } from "./values.ts";
import { policyDoc, policyFilePlan, policyTestCase, policyTestDoc, POLICY_SAMPLE_NOW, type PolicyDep, type PolicyPlan } from "../policy-plan.ts";
import { policyArgExpr, type ResolvedPolicy } from "../shared.ts";

/**
 * Policies (event → use case reactions) of one context:
 * - application/policies.ts: a handler class per policy, a `subscriptions()` registry for an event bus,
 *   and for anticorruption layers a translator interface (implemented in the extensions directory).
 * - tests/generated/<context>-policies.test.ts: each policy maps its event onto the use case input.
 */

export const policyClass = (p: PolicyIR) => `${pascal(p.name)}Policy`;
const runnerInterface = (uc: UseCaseIR) => `${pascal(uc.name)}Runner`;
const translatorInterface = (upstream: string) => `${upstream}Translator`;

/** TypeScript reference to the consumed event; upstream events come through a namespace import (no name clashes). */
function eventRef(L: TsLayout, info: PolicyInfo, imp: TsImports): string {
  if (!info.crossContext) {
    imp.value(L.mod("events"), info.event.name);
    return info.event.name;
  }
  const alias = `${camel(toSnake(info.event.context))}Events`;
  imp.namespace(L.eventsOf(info.event.context), alias);
  return `${alias}.${info.event.name}`;
}

/** Constructor property and type of a policy handler's dependency. */
function dep(r: PolicyPlan, d: PolicyDep): { name: string; type: string } {
  if (d === "useCase") return { name: "useCase", type: runnerInterface(r.useCase) };
  if (d === "translator") return { name: "translator", type: translatorInterface(r.info.event.context) };
  return d === "clock" ? { name: "clock", type: "Clock" } : { name: "ids", type: "IdGenerator" };
}

function exprCtx(L: TsLayout, imp: TsImports, ports: { clock: string; ids: string }): ExprContext {
  return { L, imports: imp, self: "this", fixedLocals: new Set(["event"]), ports: { ...ports, extensions: "this.#extensions" } };
}

/** `Command.create({ a: event.x, b: this.#clock.now() })` from the policy's args (other inputs keep their default). */
function commandCall(L: TsLayout, r: ResolvedPolicy, imp: TsImports): string {
  imp.value(L.mod("commands"), r.useCase.command);
  const ctx = exprCtx(L, imp, { clock: "this.#clock", ids: "this.#ids" });
  const args = r.useCase.input.filter((f) => r.policy.args[f.name] !== undefined).map((f) => entry(prop(f.name), emitExpr(policyArgExpr(L, r.policy, f.name), ctx)));
  return `${r.useCase.command}.create(${args.length ? `{ ${args.join(", ")} }` : "{}"})`;
}

export function policiesFile(L: TsLayout): TsFile | undefined {
  const plan = policyFilePlan(L);
  if (!plan) return undefined;
  const all = plan.policies;
  const mod = L.policies;
  const imp = new TsImports(mod);
  imp.type(L.runtime, "EventHandler", "Subscriptions");
  const c = new Code();

  for (const { useCase: uc, tenant } of plan.runners) {
    imp.type(L.mod("commands"), uc.command);
    c.line();
    if (tenant) {
      imp.type(L.security, "TenantContext");
      c.doc(`What a policy needs from use case \`${uc.name}\` (${pascal(uc.name)}UseCase satisfies it): it runs in the tenant it is given.`);
      c.block(`export interface ${runnerInterface(uc)}`, () => c.line(`execute(command: ${uc.command}, context: TenantContext): Promise<unknown>;`));
      continue;
    }
    c.doc(`What a policy needs from use case \`${uc.name}\` (${pascal(uc.name)}UseCase satisfies it).`);
    c.block(`export interface ${runnerInterface(uc)}`, () => c.line(`execute(command: ${uc.command}): Promise<unknown>;`));
  }

  // Anticorruption layers: one translator interface per upstream context.
  for (const { context: up, policies: acl } of plan.upstreams) {
    imp.type(L.runtime, "Awaitable");
    c.line();
    c.doc(
      `Anticorruption layer from ${up} (upstream) into ${L.ca.ir.name}.\n\nReceives the upstream event and the command built from the model's args, and returns the command to run. Implement it in the extensions directory (extensions/${L.ctxDir}/translators.ts); the generator never overwrites it.`,
    );
    c.block(`export interface ${translatorInterface(up)}`, () => {
      for (const r of acl) {
        c.line(`${prop(r.policy.name)}(event: ${eventRef(L, r.info, imp)}, command: ${r.useCase.command}): Awaitable<${r.useCase.command}>;`);
      }
    });
    c.line();
    c.doc(`${translatorInterface(up)} that keeps the command built from the model (used by the generated tests).`);
    c.block(`export class PassThrough${translatorInterface(up)} implements ${translatorInterface(up)}`, () => {
      acl.forEach((r, i) => {
        if (i) c.line();
        c.block(`${prop(r.policy.name)}(_event: ${eventRef(L, r.info, imp)}, command: ${r.useCase.command}): ${r.useCase.command}`, () => c.line("return command;"));
      });
    });
  }

  for (const r of all) {
    const p = r.policy;
    const ev = eventRef(L, r.info, imp);
    const params = r.deps.map((d) => dep(r, d));
    for (const d of params) if (d.type === "Clock" || d.type === "IdGenerator") imp.type(L.runtime, d.type);
    c.line();
    c.doc(policyDoc(r, r.acl ? `${translatorInterface(r.info.event.context)}.${prop(p.name)}` : undefined));
    c.block(`export class ${policyClass(p)}`, () => {
      c.line(`static readonly eventType = ${ev}.type;`);
      for (const d of params) c.line(`readonly #${d.name}: ${d.type};`);
      c.line();
      c.block(`constructor(deps: { ${params.map((d) => `readonly ${d.name}: ${d.type}`).join("; ")} })`, () => {
        for (const d of params) c.line(`this.#${d.name} = deps.${d.name};`);
      });
      c.line();
      c.doc(`Runs ${r.useCase.name} for one ${r.info.event.name}.`);
      const call = commandCall(L, r, imp);
      // `_event`: the command takes nothing from the event (TypeScript's convention for an unused parameter).
      const eventParam = r.acl || r.tenant || /\bevent\b/.test(call) ? "event" : "_event";
      c.block(`async handle(${eventParam}: ${ev}): Promise<void>`, () => {
        if (r.acl) {
          c.line(`const command = await this.#translator.${prop(p.name)}(event, ${call});`);
        } else {
          c.line(`const command = ${call};`);
        }
        if (r.tenant) {
          c.comment("The reaction runs in the tenant of the event (never another one, never without one).");
          c.line("await this.#useCase.execute(command, { tenantId: event.tenantId });");
        } else {
          c.line("await this.#useCase.execute(command);");
        }
      });
      c.line();
      c.doc("Event bus entry point (EventHandler).");
      c.block("readonly onEvent: EventHandler = async (event) =>", () => {
        c.line(`if (!${ev}.is(event)) throw new TypeError(${tsString(`${policyClass(p)} handles ${eventType(r.info.event.context, r.info.event.name)}, not `)} + event.type);`);
        c.line("await this.handle(event);");
      }, ";");
    });
  }

  c.line();
  c.doc(`Event type → policies of ${L.ca.ir.name}. Register them with your event bus, or call\n\`dispatch(subscriptions({...}), events)\` (runtime.ts) for in-process delivery.`);
  c.block(`export function subscriptions(policies: { ${all.map((r) => `readonly ${prop(r.policy.name)}: ${policyClass(r.policy)}`).join("; ")} }): Subscriptions`, () => {
    const byEvent = new Map<string, string[]>();
    for (const r of all) {
      const ev = eventRef(L, r.info, imp);
      byEvent.set(ev, [...(byEvent.get(ev) ?? []), prop(r.policy.name)]);
    }
    c.line("return new Map<string, ReadonlyArray<EventHandler>>([");
    c.indent(() => {
      for (const [ev, names] of byEvent) c.line(`[${ev}.type, [${names.map((n) => `policies.${n}.onEvent`).join(", ")}]],`);
    });
    c.line("]);");
  });
  return file(L, mod, `Policies (reactions to domain events) of the ${L.ca.ir.name} context.`, imp, c.toString());
}

/** Customer-owned implementation of the anticorruption layers, created once. */
export function translatorScaffold(L: TsLayout): TsFile | undefined {
  const upstreams = policyFilePlan(L)?.upstreams ?? [];
  if (!upstreams.length) return undefined;
  const module = L.extensions(L.ca.ir.name, "translators");
  const imp = new TsImports(module);
  const c = new Code();
  for (const { context: up, policies: acl } of upstreams) {
    imp.type(L.policies, translatorInterface(up));
    c.line();
    c.doc(
      `Anticorruption layer: translates what ${up} publishes into the language of ${L.ca.ir.name}.\n\nThis file was created once by DDD Presenter and belongs to you; it is never overwritten.`,
    );
    c.block(`export class From${up} implements ${translatorInterface(up)}`, () => {
      acl.forEach((r, i) => {
        imp.type(L.mod("commands"), r.useCase.command);
        if (i) c.line();
        c.doc(`${r.policy.description ?? r.policy.name}\n\n\`command\` is built from the model's args; adjust or replace it here.`);
        c.block(`${prop(r.policy.name)}(_event: ${eventRef(L, r.info, imp)}, command: ${r.useCase.command}): ${r.useCase.command}`, () => c.line("return command;"));
      });
    });
  }
  return { path: L.file(module), content: assemble(SCAFFOLD_HEADER, undefined, imp, c.toString()) };
}

// ---------------------------------------------------------------------------
// Generated tests
// ---------------------------------------------------------------------------

/**
 * A typed literal for a sample value. Value objects are written as plain object literals (not through their schema)
 * so the samples never trip their constraints: the test is about the mapping, not about the upstream's rules.
 */
function sampleLiteral(v: unknown, t: Type, U: TsLayout, imp: TsImports): string {
  if (t.k === "optional") return v === null || v === undefined ? "null" : sampleLiteral(v, t.inner, U, imp);
  switch (t.k) {
    case "primitive":
      switch (t.name) {
        case "String":
          return tsString(String(v));
        case "Integer":
          return String(v);
        case "Boolean":
          return v ? "true" : "false";
        case "Decimal":
          imp.value(U.runtime, "Decimal");
          return `new Decimal(${tsString(String(v))})`;
        case "UUID":
          imp.value(U.runtime, "uuid");
          return `uuid(${tsString(String(v))})`;
        case "DateTime":
          imp.value(U.runtime, "instant");
          return `instant(${tsString(String(v))})`;
        case "Date":
          imp.value(U.runtime, "localDate");
          return `localDate(${tsString(String(v))})`;
      }
      break;
    case "ref":
      imp.value(U.runtime, "id");
      return `id(${tsString(t.target)}, ${tsString(String(v))})`;
    case "enum":
      imp.value(U.typeModule("enum"), t.name);
      return `${t.name}.${String(v)}`;
    case "list":
      return `[${(v as unknown[]).map((x) => sampleLiteral(x, t.item, U, imp)).join(", ")}]`;
    case "vo":
    case "entity": {
      const rec = v as Record<string, unknown>;
      const fields = [...U.fieldTypes(t.name).entries()].filter(([k]) => k in rec);
      return `{ ${fields.map(([k, ft]) => `${prop(k)}: ${sampleLiteral(rec[k], ft, U, imp)}`).join(", ")} }`;
    }
  }
  throw new Error(`Cannot render a sample of type ${JSON.stringify(t)}`);
}

export function policyTestFile(L: TsLayout, analysis: Analysis): TsFile | undefined {
  const plan = policyFilePlan(L);
  if (!plan) return undefined;
  const all = plan.policies;
  const module = L.testModule("policies");
  const imp = new TsImports(module);
  const c = new Code();

  // Recording doubles: one per use case, satisfying the generated runner interface.
  for (const { useCase: uc, tenant } of plan.runners) {
    imp.type(L.mod("commands"), uc.command);
    imp.type(L.policies, runnerInterface(uc));
    c.line();
    if (tenant) {
      imp.type(L.security, "TenantContext");
      c.doc(`Stands in for use case ${uc.name} and records the commands it receives and the tenants it runs in.`);
      c.block(`class Recording${pascal(uc.name)} implements ${runnerInterface(uc)}`, () => {
        c.line(`readonly commands: ${uc.command}[] = [];`);
        c.line("readonly contexts: TenantContext[] = [];");
        c.line();
        c.block(`execute(command: ${uc.command}, context: TenantContext): Promise<void>`, () => {
          c.line("this.commands.push(command);");
          c.line("this.contexts.push(context);");
          c.line("return Promise.resolve();");
        });
      });
      continue;
    }
    c.doc(`Stands in for use case ${uc.name} and records the commands it receives.`);
    c.block(`class Recording${pascal(uc.name)} implements ${runnerInterface(uc)}`, () => {
      c.line(`readonly commands: ${uc.command}[] = [];`);
      c.line();
      c.block(`execute(command: ${uc.command}): Promise<void>`, () => {
        c.line("this.commands.push(command);");
        c.line("return Promise.resolve();");
      });
    });
  }

  /** Lines that build the policy (with its test doubles) and the sample event, plus the expected command fields. */
  const arrange = (r: PolicyPlan, suffix: string): { lines: string[]; event: string; asserts: string[] } => {
    const t = policyTestCase(L, analysis, all, r);
    const lines: string[] = [];
    // The upstream layout names the modules of the event's types; imports stay relative to this test file.
    const U = r.info.crossContext ? new TsLayout(L.model, t.upstream) : L;
    const ev = eventRef(L, r.info, imp);
    lines.push(`const useCase${suffix} = new Recording${pascal(r.useCase.name)}();`);
    const kw = [`useCase: useCase${suffix}`];
    if (r.info.usesClock) {
      imp.value(L.contextTesting, "FixedClock");
      lines.push(`const clock${suffix} = new FixedClock(${tsString(POLICY_SAMPLE_NOW)});`);
      kw.push(`clock: clock${suffix}`);
    }
    if (r.info.usesIds) {
      imp.value(L.contextTesting, "SequentialIds");
      lines.push(`const ids${suffix} = new SequentialIds([${t.ids.map(tsString).join(", ")}]);`);
      kw.push(`ids: ids${suffix}`);
    }
    if (r.acl) {
      imp.value(L.policies, `PassThrough${translatorInterface(r.info.event.context)}`);
      kw.push(`translator: new PassThrough${translatorInterface(r.info.event.context)}()`);
    }
    imp.value(L.policies, policyClass(r.policy));
    lines.push(`const policy${suffix} = new ${policyClass(r.policy)}({ ${kw.join(", ")} });`);
    const payload = t.event.fields.map((f) => `${prop(f.name)}: ${sampleLiteral(t.sample[f.name], f.type, U, imp)}`);
    if (t.tenantId !== undefined) {
      imp.value(L.security, "tenantId");
      payload.unshift(`tenantId: tenantId(${tsString(t.tenantId)})`);
    }
    lines.push(`const event${suffix}: ${ev} = { type: ${ev}.type${payload.length ? `, ${payload.join(", ")}` : ""} };`);

    const commandTypes = L.fieldTypes(r.useCase.command);
    const asserts = t.expected.map(({ input, value: x }) => {
      let expected: string;
      if (x.kind === "sample") expected = sampleLiteral(x.value, x.type, U, imp);
      else if (x.kind === "id") {
        imp.value(L.runtime, "uuid");
        expected = `uuid(${tsString(x.id)})`;
      } else expected = emitExpr(x.expr, exprCtx(L, imp, { clock: `clock${suffix}`, ids: `ids${suffix}` }));
      const target = `command${suffix}.${prop(input)}`;
      if (expected === "null") return `expect(${target}).toBeNull();`;
      if (comparesByIdentity(commandTypes.get(input) ?? policyArgExpr(L, r.policy, input).type)) return `expect(${target}).toBe(${expected});`;
      imp.value(L.contextTesting, "plain");
      return `expect(plain(${target})).toEqual(plain(${expected}));`;
    });
    return { lines, event: `event${suffix}`, asserts };
  };

  c.line();
  c.block(`describe(${tsString(`${L.ca.ir.name} policies`)}, () =>`, () => {
    for (const r of all) {
      const p = r.policy;
      c.doc(policyTestDoc(r));
      c.block(`test(${tsString(p.name)}, async () =>`, () => {
        const a = arrange(r, "");
        c.lines_(a.lines);
        c.line(`await policy.handle(${a.event});`);
        c.line("expect(useCase.commands).toHaveLength(1);");
        if (r.tenant) {
          c.comment("The use case runs in the tenant of the event.");
          c.line(`expect(useCase.contexts).toEqual([{ tenantId: ${a.event}.tenantId }]);`);
        }
        imp.value(L.contextTesting, "expectPresent");
        if (a.asserts.length) {
          c.line("const command = expectPresent(useCase.commands[0]);");
          c.lines_(a.asserts);
        } else {
          c.line("expectPresent(useCase.commands[0]);");
        }
      }, ");");
      c.line();
    }
    c.doc("Dispatching the events through subscriptions() reaches every policy exactly once.");
    c.block(`test("subscriptions route each event to its policies", async () =>`, () => {
      imp.value(L.runtime, "dispatch");
      imp.value(L.policies, "subscriptions");
      const events: string[] = [];
      all.forEach((r, i) => {
        const a = arrange(r, `${i}`);
        c.lines_(a.lines);
        events.push(a.event);
      });
      c.line(`const registry = subscriptions({ ${all.map((r, i) => `${prop(r.policy.name)}: policy${i}`).join(", ")} });`);
      // Each distinct event instance once; a policy sharing an event type also sees the other samples of that type.
      c.line(`await dispatch(registry, [${events.join(", ")}]);`);
      all.forEach((r, i) => {
        const { sameType } = policyTestCase(L, analysis, all, r);
        if (sameType > 1) c.comment(`every ${r.info.event.name} sample reaches this policy`);
        c.line(`expect(useCase${i}.commands).toHaveLength(${sameType});`);
      });
    }, ");");
  }, ");");
  return testFile(L, module, `Policies of the ${L.ca.ir.name} context: each reaction maps its event onto the use case input.`, imp, c.toString());
}
