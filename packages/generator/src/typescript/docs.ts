import type { Analysis } from "@ddd/core";
import { contextReadme as readme } from "../docs.ts";
import type { TsFile } from "./domain.ts";
import type { TsLayout } from "./layout.ts";
import { prop } from "./names.ts";
import { policyClass } from "../policy-plan.ts";

export function contextReadme(L: TsLayout, analysis: Analysis): TsFile {
  const content = readme(L, analysis, {
    // Generated TypeScript tests are titled with the scenario name (the Python test name without "test_").
    test: (name) => name.replace(/^test_/, ""),
    factory: (aggregate, factory) => `${aggregate}.${prop(factory)}`,
    operation: prop,
    policyClass,
    policiesFile: "application/policies.ts",
  });
  return { path: `${L.base}/README.md`, content };
}
