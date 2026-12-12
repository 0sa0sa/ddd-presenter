import type { Analysis } from "@ddd/core";
import { contextReadme as readme } from "../docs.ts";
import type { PyFile } from "./domain.ts";
import type { Layout } from "./layout.ts";
import { policyClass } from "../policy-plan.ts";

export function contextReadme(L: Layout, analysis: Analysis): PyFile {
  const content = readme(L, analysis, {
    test: (name) => name,
    factory: (_aggregate, factory) => factory,
    operation: (name) => name,
    policyClass,
    policiesFile: "application/policies.py",
  });
  return { path: `${L.model.generation.srcDir}/${L.base.replace(/\./g, "/")}/README.md`, content };
}
