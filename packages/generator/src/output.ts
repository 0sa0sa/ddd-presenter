import { createHash } from "node:crypto";
import pkg from "../package.json" with { type: "json" };

export const GENERATOR_NAME = "ddd-presenter";
/** The version of @ddd/generator: `ddd.lock` pins it. Bump it whenever the generated output changes (test/output-stamp.test.ts). */
export const GENERATOR_VERSION: string = pkg.version;

/**
 * - generated: owned by the generator; rewritten on every run, hand edits are detected.
 * - scaffold: written once if missing, then owned by the customer; never overwritten.
 */
export type Ownership = "generated" | "scaffold";

export interface GeneratedFile {
  path: string;
  content: string;
  ownership: Ownership;
}

export interface Manifest {
  generator: string;
  generator_version: string;
  schema_version: number;
  project: string;
  model_sha256: string;
  files: { path: string; sha256: string }[];
  scaffold: string[];
  /** Generated files the model no longer produces, kept on disk until pruned. */
  stale?: { path: string; sha256: string }[];
}

export interface GenerationOutput {
  files: GeneratedFile[];
  manifest: Manifest;
  manifestPath: string;
  /** Tests directory of the model (`generation.tests_dir`); generated tests live under `<testsDir>/generated/`. */
  testsDir: string;
}

/**
 * The project name for a one-line header comment of any target: a JSON string, so a newline (or a quote) in the
 * model cannot end the comment. JSON leaves U+2028 / U+2029 raw, and they end a JavaScript comment.
 */
export function quotedProject(project: string): string {
  return JSON.stringify(project).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029").replace(/-->/g, "--\\u003e");
}

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Normalizes line endings so the model hash does not depend on the checkout platform. */
export function modelHash(modelText: string): string {
  return sha256(modelText.replace(/\r\n/g, "\n"));
}
