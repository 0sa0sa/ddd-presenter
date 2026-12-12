/**
 * Completion for the multi-file format (LSP): the keywords of each file kind. The names it offers, hover,
 * go-to-definition and rename read the symbol index (symbols.ts, symbol-service.ts), as for the YAML format.
 */
import type { SourceKind } from "./assemble.ts";

const KEYWORDS: Record<"domain" | "flow", string[]> = {
  domain: ["context", "glossary", "extension", "default", "value", "aggregate", "authorize", "invariant", "else", "on", "construct", "transition", "guard", "factory", "operation", "requires", "new", "change", "emit", "when", "entity", "and", "or", "not", "true", "false", "null"],
  flow: ["context", "flow", "let", "load", "else", "fail", "if", "save", "publish", "after", "commit", "return", "authorize", "query", "from", "where", "search", "on", "trigram", "prefix", "exact", "order", "by", "asc", "desc", "page", "max", "returns", "policy", "run", "and", "or", "not", "true", "false", "null", "clock", "ids", "principal", "event"],
};

export function splitKeywords(kind: SourceKind): string[] {
  return kind === "domain" || kind === "flow" ? KEYWORDS[kind] : [];
}

/** The identifier around `offset` (letters, digits, `_`), with its range. */
export function wordAt(text: string, offset: number): { word: string; from: number; to: number } | undefined {
  let from = offset;
  let to = offset;
  while (from > 0 && /[A-Za-z0-9_]/.test(text[from - 1]!)) from--;
  while (to < text.length && /[A-Za-z0-9_]/.test(text[to]!)) to++;
  if (from === to || /[0-9]/.test(text[from]!)) return undefined;
  return { word: text.slice(from, to), from, to };
}
