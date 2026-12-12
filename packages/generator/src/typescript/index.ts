import { typescriptSettings, architectureMarkdown, deriveArchitecture, generationFeatures, protoFiles, type Analysis, type ModelIR } from "@ddd/core";
import { GENERATOR_NAME, GENERATOR_VERSION, modelHash, sha256, type GeneratedFile, type GenerationOutput, type Manifest } from "../output.ts";
import { apiContexts, apiQueriesFile, clientFile, contextContractFile, contractFile, queriesFile, serverFile } from "./api.ts";
import { apiTestFile } from "./api-tests.ts";
import { extensionSignature, portsFile, useCasesFile } from "./application.ts";
import { assemble, Code, docLines, header, relativeSpecifier, SCAFFOLD_HEADER, TsImports, tsString } from "./code.ts";
import { contextReadme } from "./docs.ts";
import { PRINT_WIDTH } from "./format.ts";
import { aggregatesFile, commandsFile, entitiesFile, enumsFile, errorsFile, eventsFile, rulesFile, valueObjectsFile } from "./domain.ts";
import { TsLayout, TsPaths } from "./layout.ts";
import { ident, prop, toSnake } from "./names.ts";
import { policiesFile, policyTestFile, translatorScaffold } from "./policies.ts";
import ADAPTERS_TS from "./templates/adapters.ts.txt" with { type: "text" };
import API_QUERIES_TS from "./templates/api-queries.ts.txt" with { type: "text" };
import API_REGISTER_TS from "./templates/api-register.ts.txt" with { type: "text" };
import API_AUTHENTICATION_TS from "./templates/api-authentication.ts.txt" with { type: "text" };
import API_RATE_LIMIT_TS from "./templates/api-rate-limit.ts.txt" with { type: "text" };
import API_RUNTIME_TS from "./templates/api-runtime.ts.txt" with { type: "text" };
import API_CONNECT_RUNTIME_TS from "./templates/api-connect-runtime.ts.txt" with { type: "text" };
import { connectFiles, connectTestFile } from "./connect.ts";
import { servicePlan } from "../service-plan.ts";
import { contextQueryPlans, hasQueries } from "../shared.ts";
import PERSISTENCE_TS from "./templates/persistence.ts.txt" with { type: "text" };
import RUNTIME_TS from "./templates/runtime.ts.txt" with { type: "text" };
import { applicationQueriesFile, persistenceTestFile, postgresFile, queryTestFile, rowsFile } from "./queries.ts";
import { contextSqlFile } from "../sql.ts";
import TESTING_TS from "./templates/testing.ts.txt" with { type: "text" };
import { aggregateTestFile, invariantTestFile, testingFile, useCaseTestFile } from "./tests.ts";
import { propertyTestFile } from "./properties.ts";
import { tsType } from "./types.ts";
import { readAccessFile, securityFile } from "./security.ts";
import { rbacTestFile, securityTestFile } from "./security-tests.ts";


/** Versions written into the scaffolded package.json (customer-owned afterwards). */
export const TS_DEPENDENCIES = {
  zod: "^4.1.0",
  "decimal.js": "^10.6.0",
  typescript: "^7.0.2",
  vitest: "^5.0.3",
  "@types/node": "^26.0.0",
  "@types/bun": "^1.2.0",
} as const;

/**
 * Added to the scaffolded package.json when `generation.typescript.api` is set. TanStack Query 5.102 is the first
 * release with every API the generated code uses (`mutationOptions` 5.82, the mutation callbacks' `context.client`
 * 5.89, `queryClient.query` 5.102). The generated code calls no React API (no hooks, no context), but
 * `queryOptions` / `mutationOptions` come from `@tanstack/react-query`, which needs React as a peer.
 */
export const TS_API_DEPENDENCIES = {
  "@tanstack/react-query": "^5.102.0",
  react: "^19.0.0",
  "@types/react": "^19.0.0",
} as const;

/** Added to the scaffolded package.json (devDependencies) when `generation.property_tests` is set. */
export const TS_PROPERTY_DEPENDENCIES = {
  "fast-check": "^4.10.0",
} as const;

/** Added to the scaffolded package.json when the HTTP API authenticates bearer JWTs (`security.authentication`). */
export const TS_SECURITY_DEPENDENCIES = {
  jose: "^6.1.0",
} as const;

/**
 * Keeps the `//#if <flag>` … `//#else` … `//#endif` sections of a template that apply (marker lines are dropped), so
 * one template serves models with and without the flag. Every flag a template names must be in `flags`, and the
 * markers must nest: a typo would otherwise silently drop a section.
 */
export function templateSections(source: string, flags: Record<string, boolean>): string {
  const out: string[] = [];
  const stack: boolean[] = [];
  for (const [i, line] of source.split("\n").entries()) {
    const m = /^\s*\/\/#(if|else|endif)\b\s*(\w*)/.exec(line);
    if (!m) {
      if (stack.every(Boolean)) out.push(line);
      continue;
    }
    if (m[1] === "if") {
      if (!(m[2]! in flags)) throw new Error(`template line ${i + 1}: unknown flag "${m[2]}"`);
      stack.push(flags[m[2]!]!);
    } else if (!stack.length) throw new Error(`template line ${i + 1}: //#${m[1]} without //#if`);
    else if (m[1] === "else") stack.push(!stack.pop());
    else stack.pop();
  }
  if (stack.length) throw new Error("template: //#if without //#endif");
  return out.join("\n");
}

/** Deterministic TypeScript (Zod v4) generation. The analysis must come from a model without errors. */
export function generateTypeScript(analysis: Analysis, modelText: string): GenerationOutput {
  if (analysis.diagnostics.some((d) => d.severity === "error")) {
    throw new Error("Cannot generate code from a model with errors; run validation first");
  }
  const model = analysis.model;
  const P = new TsPaths(model);
  const files: GeneratedFile[] = [];
  const gen = (path: string, content: string) => files.push({ path, content, ownership: "generated" });
  const scaffold = (path: string, content: string) => {
    if (!files.some((f) => f.path === path)) files.push({ path, content, ownership: "scaffold" });
  };
  const template = (doc: string, source: string) => `${header(model)}\n\n${docLines(doc, "").join("\n")}\n\n${source.trimEnd()}\n`;

  gen(P.file(P.runtime), template("Base classes, value schemas and helpers shared by the generated domain code (zod + decimal.js only).", RUNTIME_TS));
  // Architecture (C4-style levels as Mermaid) of what this run generates (docs/product/05-generation-and-architecture.md §10).
  gen(`${P.generated}/ARCHITECTURE.md`, architectureMarkdown(deriveArchitecture(model, analysis, { target: "typescript" })));
  gen(P.file(P.adapters), template("Reference adapters for the clock and id ports (usable in every context).", ADAPTERS_TS));
  const tenancy = { tenancy: !!model.security?.tenancy, platform: !!model.security?.platformRoles.length };
  gen(P.file(P.testing), template("In-memory test doubles and assertion helpers shared by every context.", templateSections(TESTING_TS, tenancy)));

  const contexts = [...analysis.contexts.values()];
  gen(P.file(`${P.generated}/index`), rootIndex(model, P, contexts.map((c) => c.ir.name)));
  if (model.security) {
    const f = securityFile(model, P);
    gen(f.path, f.content);
  }
  scaffold(P.file(`${P.root}/index`), `${SCAFFOLD_HEADER}\n\n${docLines(`${model.project}${model.description ? ` — ${model.description.trim()}` : ""}`, "").join("\n")}\n\nexport * from "./generated/index.js";\n`);

  const layouts: TsLayout[] = [];
  for (const ca of contexts) {
    const L = new TsLayout(model, ca);
    layouts.push(L);
    const policies = policiesFile(L);
    const readAccess = readAccessFile(L);
    if (readAccess) gen(readAccess.path, readAccess.content);
    for (const f of [
      errorsFile(L),
      enumsFile(L),
      valueObjectsFile(L),
      entitiesFile(L),
      eventsFile(L),
      aggregatesFile(L),
      commandsFile(L),
      rulesFile(L),
      portsFile(L),
      useCasesFile(L),
      testingFile(L),
      contextReadme(L, analysis),
      contextIndex(L, !!policies, !!readAccess),
    ]) {
      gen(f.path, f.content);
    }
    for (const ag of ca.ir.aggregates) {
      const t = aggregateTestFile(L, ag);
      if (t) gen(t.path, t.content);
    }
    for (const uc of ca.ir.useCases) {
      const t = useCaseTestFile(L, uc);
      if (t) gen(t.path, t.content);
    }
    const invariants = invariantTestFile(L);
    if (invariants) gen(invariants.path, invariants.content);
    const properties = propertyTestFile(L);
    if (properties) gen(properties.path, properties.content);
    if (policies) gen(policies.path, policies.content);
    const policyTests = policyTestFile(L, analysis);
    if (policyTests) gen(policyTests.path, policyTests.content);
    const translators = translatorScaffold(L);
    if (translators) scaffold(translators.path, translators.content);
    if (ca.ir.extensionPoints.length) {
      const ext = extensionsScaffold(L);
      scaffold(ext.path, ext.content);
    }
    // Read side and PostgreSQL persistence: only for contexts that declare queries (docs/09 §19).
    if (hasQueries(L)) {
      for (const f of [applicationQueriesFile(L), rowsFile(L), postgresFile(L), persistenceTestFile(L), ...contextQueryPlans(L).map((p) => queryTestFile(L, p))]) gen(f.path, f.content);
      const sql = contextSqlFile(model, ca);
      if (sql) gen(sql.path, sql.content);
    }
  }
  const rbac = rbacTestFile(layouts);
  if (rbac) gen(rbac.path, rbac.content);
  if (layouts.some(hasQueries)) {
    gen(P.file(P.persistenceRuntime), template("Read side and PostgreSQL runtime: SQL client port, cursor codec (HMAC-SHA256), keyset paging, pg_trgm similarity, optimistic locking (no model-specific code).", templateSections(PERSISTENCE_TS, { security: !!model.security, tenancy: !!model.security?.tenancy, rls: !!model.security?.tenancy?.rls })));
  }
  const { httpApi: api, jwt } = generationFeatures(model, "typescript");
  if (api) {
    // Not re-exported from generated/index.ts or a context's index.ts: a backend importing the domain never loads
    // TanStack Query. Shared modules live in generated/api/, each context's contract and queries in generated/<context>/api/.
    const secured = !!model.security;
    const queries = layouts.some(hasQueries);
    // With queries, query-runtime.ts reuses the client's `send` (exported only then).
    const runtime = templateSections(API_RUNTIME_TS, { security: secured, tenancy: !!model.security?.tenancy, queries });
    gen(
      P.file(P.apiModule("runtime")),
      template(
        `Model-independent part of the HTTP API: endpoint types, the Web-standard handler, the fetch transport and the error mapping${secured ? ", authentication and rate limiting hooks, typed client errors and the retry policy" : ""} (zod only).`,
        runtime,
      ),
    );
    if (secured) {
      gen(P.file(P.apiModule("rate-limit")), template("Rate limiting of the HTTP API: a token bucket per endpoint and caller, a pluggable store, the IETF RateLimit header fields (no dependencies).", templateSections(API_RATE_LIMIT_TS, { tenancy: !!model.security?.tenancy })));
    }
    if (jwt) {
      gen(P.file(P.apiModule("authentication")), template("Bearer JWT authentication of the HTTP API (RFC 6750, RFC 7519, RFC 8725) with jose.", API_AUTHENTICATION_TS));
    }
    if (queries) {
      gen(P.file(P.apiModule("query-runtime")), template("Queries over HTTP (model-independent): `GET path?…` endpoints, the server route reading the query string, the client caller.", templateSections(API_QUERIES_TS, { security: secured })));
    }
    gen(P.file(P.apiModule("register")), template("Registers the client's error type as TanStack Query's default error (module augmentation).", API_REGISTER_TS));
    const served = apiContexts(layouts);
    for (const f of [contractFile(P, served, api), serverFile(P, served), clientFile(P, served), apiQueriesFile(P, served)]) gen(f.path, f.content);
    for (const L of served) {
      for (const f of [contextContractFile(L, api), queriesFile(L)]) gen(f.path, f.content);
      const t = apiTestFile(L);
      if (t) gen(t.path, t.content);
    }
    const securityTests = securityTestFile(served);
    if (securityTests) gen(securityTests.path, securityTests.content);
    if (api.connect) {
      // The Connect protocol over the HTTP API, and the protobuf contract it serves (docs/09 §25).
      gen(P.file(P.apiModule("connect-runtime")), template("The Connect protocol (unary; JSON and binary codecs) over the HTTP API: protobuf JSON and wire format ↔ the API's JSON, the server handler, the client's fetch, Connect errors (no dependencies).", API_CONNECT_RUNTIME_TS));
      const services = servicePlan(analysis);
      for (const cf of connectFiles(P, served, api, services)) gen(cf.path, cf.content);
      const ct = connectTestFile(served, api, services);
      if (ct) gen(ct.path, ct.content);
      const head = header(model);
      for (const [path, content] of Object.entries(protoFiles(model, analysis))) {
        gen(`${P.generated}/proto/${path}`, `${path.endsWith(".yaml") ? head.replace(/^\/\//gm, "#") : head}\n\n${content}`);
      }
    }
  }
  scaffold("package.json", packageJson(model));
  scaffold("tsconfig.json", tsconfigJson(model));
  // The generated code is Prettier-clean at this width (Prettier's default is 80).
  scaffold(".prettierrc.json", `${JSON.stringify({ printWidth: PRINT_WIDTH }, null, 2)}\n`);

  files.sort((a, b) => a.path.localeCompare(b.path));
  const manifestPath = `${P.generated}/model_manifest.json`;
  const manifest: Manifest = {
    generator: GENERATOR_NAME,
    generator_version: GENERATOR_VERSION,
    schema_version: model.schemaVersion,
    project: model.project,
    model_sha256: modelHash(modelText),
    files: files.filter((f) => f.ownership === "generated").map((f) => ({ path: f.path, sha256: sha256(f.content) })),
    scaffold: files.filter((f) => f.ownership === "scaffold").map((f) => f.path),
  };
  return { files, manifest, manifestPath, testsDir: model.generation.testsDir };
}

function rootIndex(model: ModelIR, P: TsPaths, contexts: string[]): string {
  const self = `${P.generated}/index`;
  const lines = [`export * from "${relativeSpecifier(self, P.runtime)}";`];
  if (model.security) lines.push(`export * from "${relativeSpecifier(self, P.security)}";`);
  for (const ctx of [...contexts].sort()) lines.push(`export * as ${ident(toSnake(ctx))} from "${relativeSpecifier(self, `${P.contextBase(ctx)}/index`)}";`);
  return `${header(model)}\n\n${docLines(`Code generated from model "${model.project}": the runtime, plus one namespace per bounded context.`, "").join("\n")}\n\n${lines.join("\n")}\n`;
}

function contextIndex(L: TsLayout, policies: boolean, readAccess = false): { path: string; content: string } {
  const mods = [
    L.mod("errors"),
    L.mod("enums"),
    L.mod("value-objects"),
    L.mod("entities"),
    L.mod("aggregates"),
    L.mod("events"),
    L.mod("commands"),
    L.mod("rules"),
    L.ports,
    L.useCases,
    ...(policies ? [L.policies] : []),
    ...(readAccess ? [L.readAccess] : []),
    ...(hasQueries(L) ? [L.queries] : []),
  ];
  const body = mods.map((m) => `export * from "${relativeSpecifier(L.index, m)}";`).join("\n");
  const doc = `Bounded context ${L.ca.ir.name}.${L.ca.ir.description ? ` ${L.ca.ir.description.trim()}` : ""}\n\nTest doubles are in testing.ts (not exported here).`;
  return { path: L.file(L.index), content: `${header(L.model)}\n\n${docLines(doc, "").join("\n")}\n\n${body}\n` };
}

function extensionsScaffold(L: TsLayout): { path: string; content: string } {
  const module = L.extensions(L.ca.ir.name, "extensions");
  const imp = new TsImports(module);
  imp.type(L.ports, "Extensions");
  const c = new Code();
  const cls = `${L.ca.ir.name}Extensions`;
  c.line();
  c.doc(`Implementation of the ${L.ca.ir.name} extension points.\n\nThis file was created once by DDD Presenter and belongs to you; it is never overwritten.`);
  c.block(`export class ${cls} implements Extensions`, () => {
    L.ca.ir.extensionPoints.forEach((x, i) => {
      if (i) c.line();
      // The stub takes no parameters (still assignable to the interface); add the ones you use.
      const signature = extensionSignature(L, x, new TsImports(module));
      c.doc(`${x.description ?? x.name}\n\nInterface: \`${signature}\``);
      c.block(`${prop(x.name)}(): ${tsType(L.resolve(x.returns), imp, L)}`, () => {
        c.line(`throw new Error(${tsString(`${x.name} is not implemented yet`)});`);
      });
    });
  });
  return { path: L.file(module), content: assemble(SCAFFOLD_HEADER, undefined, imp, c.toString()) };
}

function packageJson(model: ModelIR): string {
  const bun = typescriptSettings(model.generation).testRunner === "bun";
  const { httpApi, jwt } = generationFeatures(model, "typescript");
  const api = !!httpApi;
  const name = model.project.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[-._]+|[-._]+$/g, "") || "domain";
  const pkg = {
    name,
    version: "0.1.0",
    private: true,
    type: "module",
    ...(model.description ? { description: model.description.trim() } : {}),
    scripts: { test: bun ? "bun test" : "vitest run", typecheck: "tsc --noEmit" },
    dependencies: {
      ...(api ? { "@tanstack/react-query": TS_API_DEPENDENCIES["@tanstack/react-query"] } : {}),
      "decimal.js": TS_DEPENDENCIES["decimal.js"],
      ...(jwt ? { jose: TS_SECURITY_DEPENDENCIES.jose } : {}),
      ...(api ? { react: TS_API_DEPENDENCIES.react } : {}),
      zod: TS_DEPENDENCIES.zod,
    },
    devDependencies: {
      ...(bun ? { "@types/bun": TS_DEPENDENCIES["@types/bun"] } : { "@types/node": TS_DEPENDENCIES["@types/node"] }),
      ...(api ? { "@types/react": TS_API_DEPENDENCIES["@types/react"] } : {}),
      ...(model.generation.propertyTests ? { "fast-check": TS_PROPERTY_DEPENDENCIES["fast-check"] } : {}),
      typescript: TS_DEPENDENCIES.typescript,
      ...(bun ? {} : { vitest: TS_DEPENDENCIES.vitest }),
    },
  };
  return JSON.stringify(pkg, null, 2) + "\n";
}

function tsconfigJson(model: ModelIR): string {
  const dirs = [model.generation.srcDir, model.generation.testsDir].map((d) => (d === "." ? "." : d.replace(/\/+$/, "")));
  const config = {
    compilerOptions: {
      target: "ES2022",
      lib: ["ES2022"],
      module: "NodeNext",
      moduleResolution: "NodeNext",
      strict: true,
      noUncheckedIndexedAccess: true,
      exactOptionalPropertyTypes: true,
      noImplicitOverride: true,
      noUnusedLocals: true,
      noUnusedParameters: true,
      noImplicitReturns: true,
      noFallthroughCasesInSwitch: true,
      verbatimModuleSyntax: true,
      isolatedModules: true,
      erasableSyntaxOnly: true,
      skipLibCheck: true,
      noEmit: true,
      types: [typescriptSettings(model.generation).testRunner === "bun" ? "bun" : "node"],
    },
    include: [...new Set(dirs)],
  };
  return JSON.stringify(config, null, 2) + "\n";
}
