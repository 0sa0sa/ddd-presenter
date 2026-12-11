/**
 * Multi-file sources written back into an existing YAML model (the Web editor's import / apply). Only what the
 * files changed is edited in the YAML text, so its comments, flow style, anchors and key order stay as written; a
 * one-word change in a .flow file is a one-line change in the YAML.
 */
import { parse as parseYaml } from "yaml";
import type { Diagnostic, Path } from "../diagnostics.ts";
import { applyEdits, type EditOp } from "../edit.ts";
import { parseModel } from "../parse.ts";
import { splitToYaml } from "./assemble.ts";

export interface SplitWriteBack {
  /** The YAML model; undefined when the files cannot be read (see `diagnostics`). */
  yaml?: string;
  diagnostics: Diagnostic[];
  /**
   * `edited`: the original YAML with only the changes applied. `rewritten`: the whole model written anew (comments
   * lost), because there was no readable original or the edits could not reproduce the files' model.
   */
  mode?: "edited" | "rewritten";
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/** Every scalar as a string, keys sorted: `true` and "true" read the same in the model. */
function loose(v: unknown): string {
  const norm = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(norm);
    if (isObj(x)) return Object.fromEntries(Object.keys(x).sort().map((k) => [k, norm(x[k])]));
    return x === null || x === undefined ? x : String(x);
  };
  return JSON.stringify(norm(v)) ?? "undefined";
}

/** Edits that turn `prev` into `next` at `path`: per key and per item where the shapes line up, whole values elsewhere. */
function diff(prev: unknown, next: unknown, path: Path, ops: EditOp[]): void {
  if (loose(prev) === loose(next)) return;
  if (isObj(prev) && isObj(next)) {
    for (const k of Object.keys(next)) diff(prev[k], next[k], [...path, k], ops);
    for (const k of Object.keys(prev)) if (!(k in next)) ops.push({ op: "remove", path: [...path, k] });
    return;
  }
  if (Array.isArray(prev) && Array.isArray(next) && prev.length === next.length) {
    next.forEach((x, i) => diff(prev[i], x, [...path, i], ops));
    return;
  }
  if (next === undefined) ops.push({ op: "remove", path });
  else ops.push({ op: "set", path, value: next });
}

/** The IR without source paths: what the model means. */
function meaning(text: string): string | undefined {
  const model = parseModel(text).model;
  return model ? JSON.stringify(model, (k, v: unknown) => (k === "path" ? undefined : v)) : undefined;
}

/** Writes the multi-file sources into `yaml` (the model they were split from, possibly edited since). */
export function applySplitToYaml(yaml: string, files: Record<string, string>): SplitWriteBack {
  const whole = splitToYaml(files);
  if (whole.yaml === undefined) return { diagnostics: whole.diagnostics };
  const rewritten: SplitWriteBack = { yaml: whole.yaml, diagnostics: whole.diagnostics, mode: "rewritten" };
  let original: unknown;
  try {
    original = parseYaml(yaml);
  } catch {
    return rewritten;
  }
  const before = meaning(yaml);
  const target = meaning(whole.yaml);
  if (!isObj(original) || before === undefined || target === undefined) return rewritten;
  if (before === target) return { yaml, diagnostics: whole.diagnostics, mode: "edited" };

  const ops: EditOp[] = [];
  diff(original, parseYaml(whole.yaml), [], ops);
  // The files spell defaults out or leave them out differently from the YAML; an edit that means nothing is dropped.
  const meaningful = ops.filter((op) => {
    const r = applyEdits(yaml, [op]);
    return !r.ok || meaning(r.text) !== before;
  });
  const r = applyEdits(yaml, meaningful);
  if (!r.ok || meaning(r.text) !== target) return rewritten;
  return { yaml: r.text, diagnostics: whole.diagnostics, mode: "edited" };
}
