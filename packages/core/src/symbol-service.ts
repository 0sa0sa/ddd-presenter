/**
 * Definition, references and rename over the symbol index, the same functions for a YAML model and a multi-file
 * model. A rename rewrites the ranges that name the symbol, so a name another context (or another aggregate)
 * declares too is left alone. It is refused when the model would have errors it did not have (CORE-9).
 */
import { isAlias, isNode, parseDocument } from "yaml";
import type { Diagnostic, Path } from "./diagnostics.ts";
import type { ModelIR } from "./ir.ts";
import { pascal, PASCAL, SNAKE, toSnake } from "./names.ts";
import { validateModelFiles } from "./split/assemble.ts";
import { splitRanges, yamlSiteRange, type DerivedSpelling, type PlacedRange, type SourceRange, type SourceRef } from "./split/spans.ts";
import { indexModel, symbolId, type SymbolDecl, type SymbolId, type SymbolIndex, type SymbolKind } from "./symbols.ts";
import { addedErrors, validateModelText, type Analysis } from "./validate.ts";

/** A model as its sources: one YAML text, or the files of a multi-file model (relative path → text). */
export type ModelSource = { format: "yaml"; text: string } | { format: "split"; files: Record<string, string> };

/** The file name of a YAML model's ranges. */
export const YAML_FILE = "";

export type { SourceRange };

export interface TextEdit extends SourceRange {
  text: string;
}

/** The parsed, checked and indexed model, and the source range of every name of a symbol. */
export interface Indexed {
  files: Record<string, string>;
  model?: ModelIR;
  analysis?: Analysis;
  diagnostics: Diagnostic[];
  index?: SymbolIndex;
  refs: SourceRef[];
  /** Names that could mean more than one symbol. */
  ambiguous: (SourceRange & { candidates: SymbolId[] })[];
  /** Sites with no source range: renaming their symbol could miss a reference, so it is refused. */
  unplaced: { id: SymbolId; path: Path }[];
  derived: DerivedSpelling[];
}

const filesOf = (src: ModelSource) => (src.format === "yaml" ? { [YAML_FILE]: src.text } : src.files);

export function indexSource(src: ModelSource): Indexed {
  const files = filesOf(src);
  const base = { files, refs: [] as SourceRef[], ambiguous: [], unplaced: [], derived: [] };
  if (src.format === "yaml") {
    const v = validateModelText(src.text);
    if (!v.model) return { ...base, diagnostics: v.diagnostics };
    const doc = parseDocument(src.text);
    if (doc.errors.length) return { ...base, model: v.model, diagnostics: v.diagnostics };
    const index = indexModel(v.model, doc.toJS({ maxAliasCount: 50 }));
    const node = (path: Path, key?: true): [number, number] | undefined => {
      if (key) {
        const r = (doc.getIn(path.slice(0, -1), true) as { items?: { key: unknown }[] } | undefined)?.items?.find((p) => isNode(p.key) && (p.key as { value?: unknown }).value === path[path.length - 1])?.key;
        return isNode(r) && r.range ? [r.range[0], r.range[1]] : undefined;
      }
      const n = path.length ? doc.getIn(path, true) : doc.contents;
      return isNode(n) && n.range ? [n.range[0], n.range[1]] : undefined;
    };
    return place({ ...base, model: v.model, analysis: v.analysis, diagnostics: v.diagnostics, index }, (site) => {
      const r = node(site.path, site.key);
      // Data reached through an alias (`aggregates: *invitations`) is renamed where its anchor is.
      if (!r) return site.path.some((_, i) => isAlias(doc.getIn(site.path.slice(0, i + 1), true))) ? "skip" : undefined;
      const s = yamlSiteRange(src.text, r[0], r[1], site, index.decls.get(site.id)!.name);
      if (s === "alias") return "skip";
      const old = index.decls.get(site.id)!.name;
      // `{ name: id, value: ident }` renamed back to `id` is written `id` again.
      const entry = site.collapses && s ? node(site.path.slice(0, -1)) : undefined;
      if (s && entry && src.text[entry[0]] === "{" && src.text[entry[1] - 1] === "}" && src.text.slice(s[0], s[1]) === old) {
        const head = src.text.slice(entry[0], s[0]);
        const tail = src.text.slice(s[1], entry[1]);
        return { file: YAML_FILE, from: entry[0], to: entry[1], spell: (n: string) => (n === site.collapses ? n : head + n + tail) };
      }
      return s && { file: YAML_FILE, from: s[0], to: s[1], ...(site.copies ? { spell: (n: string) => `{ name: ${old}, value: ${n} }` } : {}) };
    });
  }
  const v = validateModelFiles(src.files);
  if (!v.model || !v.parsed.data) return { ...base, model: v.model, diagnostics: v.diagnostics };
  const index = indexModel(v.model, v.parsed.data);
  const split = splitRanges(src.files, v.parsed, index, v.model);
  const out = place({ ...base, model: v.model, analysis: v.analysis, diagnostics: v.diagnostics, index }, split.range);
  out.refs.push(...split.extras);
  out.derived.push(...split.derived);
  return out;
}

function place(ix: Indexed, range: (site: SymbolIndex["sites"][number]) => PlacedRange | "skip" | undefined): Indexed {
  const index = ix.index!;
  for (const site of index.sites) {
    const r = range(site);
    if (r === "skip") continue;
    if (!r) ix.unplaced.push({ id: site.id, path: site.path });
    else ix.refs.push({ id: site.id, ...r, ...(site.decl ? { decl: true as const } : {}) });
  }
  for (const a of index.ambiguous) {
    const r = range({ id: a.candidates[0]!, path: a.path, text: a.text, nth: a.nth });
    if (r && r !== "skip") ix.ambiguous.push({ ...r, candidates: a.candidates });
    else if (!r) for (const id of a.candidates) ix.unplaced.push({ id, path: a.path });
  }
  return ix;
}

const within = (r: SourceRange, file: string, offset: number) => r.file === file && r.from <= offset && offset <= r.to;

/** The symbol named at `offset` of `file`, and the range of that name. */
export function symbolAt(ix: Indexed, file: string, offset: number): { decl: SymbolDecl; range: SourceRange } | undefined {
  const ref = ix.refs.find((r) => within(r, file, offset));
  const decl = ref && ix.index?.decls.get(ref.id);
  return decl && { decl, range: { file: ref.file, from: ref.from, to: ref.to } };
}

/** Every range that names the symbol (its declarations first). */
export function references(ix: Indexed, id: SymbolId): SourceRef[] {
  const seen = new Set<string>();
  return ix.refs
    .filter((r) => r.id === id)
    .sort((a, b) => Number(!!b.decl) - Number(!!a.decl))
    .filter((r) => {
      const k = `${r.file}\u0000${r.from}\u0000${r.to}`;
      return !seen.has(k) && !!seen.add(k);
    });
}

/** Where the symbol at `offset` is declared. */
export function definitionAt(ix: Indexed, file: string, offset: number): SourceRef | undefined {
  const at = symbolAt(ix, file, offset);
  return at && references(ix, at.decl.id).find((r) => r.decl);
}

/** Kinds a rename rewrites, with the spelling their names take. */
const RENAMABLE: Partial<Record<SymbolKind, "pascal" | "snake">> = {
  error: "pascal",
  enum: "pascal",
  valueObject: "pascal",
  aggregate: "pascal",
  entity: "pascal",
  event: "pascal",
  command: "pascal",
  guard: "snake",
  factory: "snake",
  operation: "snake",
  extension: "snake",
  field: "snake",
  enumValue: "snake",
  useCase: "snake",
};

/** Kinds that share a context's namespace of type names (a use case's command is generated as a class too). */
const TYPE_KINDS = new Set<SymbolKind>(["error", "enum", "valueObject", "aggregate", "entity", "event", "command"]);
const MEMBER_KINDS = new Set<SymbolKind>(["guard", "factory", "operation"]);

export const RENAME_SCOPE =
  "名前の一括変更に対応しているのは型（Aggregate / Entity / Value object / Enum / Error / Event）、フィールド、Enum の値、State guard・Factory・Operation・Extension、Use case とその Command です";

export type PrepareRename = { ok: true; id: SymbolId; name: string; range: SourceRange } | { ok: false; error: string };

export function prepareRenameAt(ix: Indexed, file: string, offset: number): PrepareRename {
  const at = symbolAt(ix, file, offset);
  if (!at) {
    const amb = ix.ambiguous.find((r) => within(r, file, offset));
    if (amb) return { ok: false, error: `この名前がどの宣言を指すか決められません（${amb.candidates.map((c) => ix.index!.decls.get(c)!.owner).join("・")} のどれか）` };
    if (!ix.index) return { ok: false, error: "モデルを読めないため、名前を変更できません。構文エラーを先に直してください" };
    return { ok: false, error: "名前を変更できる要素がありません" };
  }
  if (!RENAMABLE[at.decl.kind]) return { ok: false, error: RENAME_SCOPE };
  return { ok: true, id: at.decl.id, name: at.decl.name, range: at.range };
}

export type RenameResult = { ok: true; files: Record<string, string>; edits: TextEdit[]; changed: string[] } | { ok: false; error: string };

/** One symbol renamed by a rename: the one asked for, and the command or use case named after it. */
interface Renaming {
  decl: SymbolDecl;
  to: string;
}

/**
 * A use case and its command are one name in two spellings when the command is the use case's name in PascalCase
 * (`place_order` / `PlaceOrder`, the multi-file form's default: the rpc names the flow): renaming one renames both.
 */
function companion(ix: Indexed, decl: SymbolDecl, to: string): Renaming | undefined {
  if (decl.kind !== "useCase" && decl.kind !== "command") return undefined;
  const ctx = ix.model?.contexts.find((c) => c.name === decl.context);
  const u = ctx?.useCases.find((x) => (decl.kind === "useCase" ? x.name : x.command) === decl.name);
  if (!u || toSnake(u.command) !== u.name) return undefined;
  const other = ix.index!.decls.get(symbolId(decl.context, decl.kind === "useCase" ? "command" : "useCase", decl.kind === "useCase" ? u.command : u.name));
  return other && { decl: other, to: decl.kind === "useCase" ? pascal(to) : toSnake(to) };
}

function refused(ix: Indexed, { decl, to }: Renaming): string | undefined {
  const style = RENAMABLE[decl.kind];
  if (!style) return RENAME_SCOPE;
  if (to === decl.name) return "名前が変わっていません";
  if (!(style === "pascal" ? PASCAL : SNAKE).test(to)) return `${to} は ${style === "pascal" ? "PascalCase" : "snake_case"} で書いてください`;
  const taken = [...ix.index!.decls.values()].find(
    (d) =>
      d.context === decl.context &&
      d.name === to &&
      (TYPE_KINDS.has(decl.kind) ? TYPE_KINDS.has(d.kind) : MEMBER_KINDS.has(decl.kind) ? MEMBER_KINDS.has(d.kind) && d.owner === decl.owner : d.kind === decl.kind && d.owner === decl.owner),
  );
  if (taken) return `${to} はコンテキスト ${decl.context} ですでに使われています`;
  const unplaced = ix.unplaced.find((u) => u.id === decl.id);
  if (unplaced) return `${decl.name} の参照の位置がわからないため、名前を変更できません（${unplaced.path.join(".")}）`;
  const amb = ix.ambiguous.find((a) => a.candidates.includes(decl.id));
  if (amb) return `${decl.name} を指すか決められない参照があります（${amb.file || "model"} の ${amb.from} 文字目）。手で書き換えてください`;
  return undefined;
}

/** Renames a symbol and every reference to it. */
export function renameSymbol(src: ModelSource, id: SymbolId, newName: string, ix: Indexed = indexSource(src)): RenameResult {
  const decl = ix.index?.decls.get(id);
  if (!decl) return { ok: false, error: ix.index ? `${id} は宣言されていません` : "モデルを読めないため、名前を変更できません。構文エラーを先に直してください" };
  const renamings = [{ decl, to: newName }];
  const pair = companion(ix, decl, newName);
  if (pair) renamings.push(pair);
  for (const r of renamings) {
    const error = refused(ix, r);
    if (error) return { ok: false, error };
  }

  const edits: TextEdit[] = renamings.flatMap(({ decl: d, to }) => [
    ...references(ix, d.id).map((r) => ({ file: r.file, from: r.from, to: r.to, text: r.spell ? r.spell(to) : to })),
    ...ix.derived.filter((x) => x.id === d.id).map((x) => ({ file: x.file, from: x.from, to: x.to, text: x.spell(to) })),
  ]);
  const files = applyTextEdits(ix.files, edits);
  if (!files) return { ok: false, error: "書き換える範囲が重なっています" };
  const next: ModelSource = src.format === "yaml" ? { format: "yaml", text: files[YAML_FILE]! } : { format: "split", files };
  const after = indexSource(next);
  const added = addedErrors(ix.diagnostics, after.diagnostics, renamings.map((r) => ({ from: r.decl.name, to: r.to })));
  if (added.length) return { ok: false, error: `名前を変えるとエラーになります: ${added[0]!.message}` };
  // Every name of the symbol was rewritten: the renamed symbol has as many references as the old one had.
  for (const { decl: d, to } of renamings) {
    const renamed = after.index?.decls.get(symbolId(d.context, d.kind, to, d.owner));
    if (!renamed || references(after, renamed.id).length !== references(ix, d.id).length) return { ok: false, error: `${d.name} の参照をすべては書き換えられませんでした` };
  }
  const changed = Object.keys(files).filter((f) => files[f] !== ix.files[f]);
  return { ok: true, files, edits, changed };
}

/** Renames the symbol named at `offset` of `file`. */
export function renameAt(src: ModelSource, file: string, offset: number, newName: string): RenameResult {
  const ix = indexSource(src);
  const prep = prepareRenameAt(ix, file, offset);
  return prep.ok ? renameSymbol(src, prep.id, newName, ix) : prep;
}

function applyTextEdits(files: Record<string, string>, edits: TextEdit[]): Record<string, string> | undefined {
  const out = { ...files };
  const byFile = new Map<string, TextEdit[]>();
  for (const e of edits) byFile.set(e.file, [...(byFile.get(e.file) ?? []), e]);
  for (const [file, list] of byFile) {
    const sorted = [...new Map(list.map((e) => [`${e.from}:${e.to}`, e])).values()].sort((a, b) => b.from - a.from);
    let text = out[file]!;
    let limit = Infinity;
    for (const e of sorted) {
      if (e.to > limit) return undefined;
      text = text.slice(0, e.from) + e.text + text.slice(e.to);
      limit = e.from;
    }
    out[file] = text;
  }
  return out;
}
