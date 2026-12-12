/**
 * Language Server for DDD Presenter models: a YAML model (*.ddd.yaml), or a multi-file model (ddd.yaml with
 * .proto / .domain / .flow / .scenarios.yaml sources, docs/reference/dsl.md §12), validated as one project.
 * Same parser, validator and language service as the CLI and the Web editor.
 */
import {
  collectModelSources,
  complete,
  definition,
  definitionAt,
  describeSymbol,
  hover,
  indexModel,
  indexSource,
  isModelSource,
  MANIFEST_FILE,
  prepareRenameAt,
  references,
  renameSymbol,
  sourceKind,
  splitKeywords,
  symbolAt,
  validateModelFiles,
  validateModelText,
  wordAt,
  YAML_FILE,
  type CompletionKind,
  type Diagnostic as ModelDiagnostic,
  type Indexed,
  type ModelSource,
  type SourceRange,
  type SymbolDecl,
  type SymbolKind,
} from "@ddd/core";
import { existsSync, readdirSync, readFileSync, type Dirent } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CompletionItemKind,
  createConnection,
  DiagnosticSeverity,
  InsertTextFormat,
  MarkupKind,
  ProposedFeatures,
  TextDocumentSyncKind,
  TextDocuments,
  type Diagnostic,
  type InitializeResult,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";

const KIND: Record<CompletionKind, CompletionItemKind> = {
  key: CompletionItemKind.Property,
  type: CompletionItemKind.Class,
  error: CompletionItemKind.Class,
  aggregate: CompletionItemKind.Class,
  event: CompletionItemKind.Event,
  field: CompletionItemKind.Field,
  parameter: CompletionItemKind.Variable,
  enumValue: CompletionItemKind.EnumMember,
  function: CompletionItemKind.Function,
  guard: CompletionItemKind.Method,
  variable: CompletionItemKind.Variable,
  port: CompletionItemKind.Module,
  extension: CompletionItemKind.Function,
  operation: CompletionItemKind.Method,
  factory: CompletionItemKind.Constructor,
  keyword: CompletionItemKind.Keyword,
  value: CompletionItemKind.Value,
  context: CompletionItemKind.Module,
  useCase: CompletionItemKind.Function,
};

const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);

connection.onInitialize(
  (): InitializeResult => ({
    capabilities: {
      textDocumentSync: TextDocumentSyncKind.Incremental,
      completionProvider: { triggerCharacters: [".", ":", " ", "[", "{", ",", "-"] },
      hoverProvider: true,
      definitionProvider: true,
      referencesProvider: true,
      renameProvider: { prepareProvider: true },
    },
    serverInfo: { name: "ddd-presenter-lsp", version: "0.1.0" },
  }),
);

function toLsp(d: ModelDiagnostic, text: string): Diagnostic {
  const line = Math.max((d.line ?? 1) - 1, 0);
  const character = Math.max((d.column ?? 1) - 1, 0);
  const lineText = text.split("\n")[line] ?? "";
  return {
    range: { start: { line, character }, end: { line, character: Math.max(lineText.length, character) } },
    severity: d.severity === "error" ? DiagnosticSeverity.Error : d.severity === "warning" ? DiagnosticSeverity.Warning : DiagnosticSeverity.Information,
    code: d.code,
    source: "ddd",
    message: `${d.element ? `${d.element}: ` : ""}${d.message}${d.hint ? `\n${d.hint}` : ""}`,
  };
}

function publish(doc: TextDocument): void {
  const text = doc.getText();
  const result = validateModelText(text);
  void connection.sendDiagnostics({ uri: doc.uri, version: doc.version, diagnostics: result.diagnostics.map((d) => toLsp(d, text)) });
}

// ---------------------------------------------------------------------------
// Multi-file models: every source of the project (the directory holding ddd.yaml) is validated together.
// ---------------------------------------------------------------------------

const pathOf = (uri: string): string | undefined => (uri.startsWith("file:") ? fileURLToPath(uri) : undefined);

/** The multi-file project a document belongs to: the nearest directory above it with ddd.yaml. */
function projectRoot(uri: string): string | undefined {
  const path = pathOf(uri);
  if (!path || !sourceKind(path)) return undefined;
  let dir = dirname(path);
  for (let i = 0; i < 32; i++) {
    if (existsSync(join(dir, MANIFEST_FILE))) return dir;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return undefined;
}

interface Project {
  /** Relative path → text (open documents win over the disk). */
  files: Record<string, string>;
  /** The declarations completion offers, from the symbol index (hover, definition and rename read it too). */
  symbols: Completable[];
  published: Set<string>;
}

/** A declaration, with the file it is written in and what hovering it shows. */
interface Completable {
  decl: SymbolDecl;
  file?: string;
  documentation?: string;
}
const projects = new Map<string, Project>();

const disk = {
  list(dir: string) {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return undefined;
    }
    return entries.filter((e) => e.isDirectory() || e.isFile()).map((e) => ({ name: e.name, directory: e.isDirectory() }));
  },
  read(path: string) {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  },
};

/** The project's sources: the disk, with the open documents of this project over it. */
function readSources(root: string): Record<string, string> {
  const { files } = collectModelSources(root, disk);
  for (const doc of documents.all()) {
    const p = pathOf(doc.uri);
    if (!p || projectRoot(doc.uri) !== root) continue;
    const rel = relative(root, p).split(sep).join("/");
    if (isModelSource(rel, doc.getText())) files[rel] = doc.getText();
    else delete files[rel];
  }
  return files;
}

/**
 * The declarations to offer. The parser keeps what it read around a syntax error; a declaration it lost (the one
 * being typed) keeps its previous entry, so completion, hover and definition still know its name.
 */
function currentSymbols(result: ReturnType<typeof validateModelFiles>, prev: Completable[]): Completable[] {
  if (!result.model || !result.parsed.data) return prev;
  const broken = new Set(result.diagnostics.filter((d) => d.code === "syntax" || d.code === "yaml-syntax").map((d) => d.file));
  const ix = { model: result.model, analysis: result.analysis };
  const fresh = [...indexModel(result.model, result.parsed.data).decls.values()].map((decl) => ({
    decl,
    file: result.parsed.locate(decl.path)?.file,
    documentation: describeSymbol(ix, decl),
  }));
  if (!broken.size) return fresh;
  const known = new Set(fresh.map((s) => s.decl.id));
  return [...fresh, ...prev.filter((s) => broken.has(s.file) && !known.has(s.decl.id))];
}

function publishProject(root: string): void {
  const files = readSources(root);
  const result = validateModelFiles(files);
  const prev = projects.get(root);
  const symbols = currentSymbols(result, prev?.symbols ?? []);
  const byFile = new Map<string, ModelDiagnostic[]>();
  for (const d of result.diagnostics) {
    const f = d.file ?? MANIFEST_FILE;
    byFile.set(f, [...(byFile.get(f) ?? []), d]);
  }
  const published = new Set<string>();
  for (const rel of new Set([...Object.keys(files), ...byFile.keys()])) {
    const uri = pathToFileURL(join(root, rel)).toString();
    published.add(uri);
    const text = files[rel] ?? "";
    void connection.sendDiagnostics({ uri, diagnostics: (byFile.get(rel) ?? []).map((d) => toLsp(d, text)) });
  }
  for (const uri of prev?.published ?? []) if (!published.has(uri)) void connection.sendDiagnostics({ uri, diagnostics: [] });
  projects.set(root, { files, symbols, published });
}

/** A YAML model document (the multi-file sources are handled per project). */
const isYamlModel = (doc: TextDocument) => doc.languageId === "ddd-yaml" || /\.ddd\.ya?ml$/.test(doc.uri);

function schedule(doc: TextDocument, delay: number): void {
  const root = projectRoot(doc.uri);
  if (!root && !isYamlModel(doc)) return; // e.g. a .proto outside any multi-file model
  const key = root ?? doc.uri;
  clearTimeout(timers.get(key));
  timers.set(
    key,
    setTimeout(() => (root ? publishProject(root) : publish(doc)), delay),
  );
}

const timers = new Map<string, ReturnType<typeof setTimeout>>();
documents.onDidChangeContent((e) => schedule(e.document, 150));
documents.onDidOpen((e) => schedule(e.document, 0));
documents.onDidClose((e) => {
  const root = projectRoot(e.document.uri);
  if (root) schedule(e.document, 0); // the file on disk now counts
  else void connection.sendDiagnostics({ uri: e.document.uri, diagnostics: [] });
});

const SYMBOL_KIND: Record<SymbolKind, CompletionItemKind> = {
  context: CompletionItemKind.Module,
  error: CompletionItemKind.Class,
  enum: CompletionItemKind.Enum,
  enumValue: CompletionItemKind.EnumMember,
  valueObject: CompletionItemKind.Struct,
  aggregate: CompletionItemKind.Class,
  entity: CompletionItemKind.Class,
  field: CompletionItemKind.Field,
  guard: CompletionItemKind.Method,
  factory: CompletionItemKind.Constructor,
  operation: CompletionItemKind.Method,
  event: CompletionItemKind.Event,
  extension: CompletionItemKind.Function,
  useCase: CompletionItemKind.Function,
  command: CompletionItemKind.Struct,
  query: CompletionItemKind.Function,
  policy: CompletionItemKind.Function,
};

function splitDoc(uri: string): { root: string; project?: Project; kind: ReturnType<typeof sourceKind> } | undefined {
  const root = projectRoot(uri);
  if (!root) return undefined;
  return { root, project: projects.get(root), kind: sourceKind(pathOf(uri)!) };
}

connection.onCompletion((params) => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return [];
  const split = splitDoc(doc.uri);
  if (split) {
    const text = doc.getText();
    const offset = doc.offsetAt(params.position);
    const w = wordAt(text, offset) ?? { word: "", from: offset, to: offset };
    const range = { start: doc.positionAt(w.from), end: doc.positionAt(w.to) };
    const seen = new Set<string>();
    const items = [
      ...splitKeywords(split.kind!).map((k) => ({ label: k, kind: CompletionItemKind.Keyword, sortText: `2${k}` })),
      ...(split.project?.symbols ?? []).flatMap(({ decl, documentation }) => {
        const id = `${decl.kind}:${decl.name}`;
        if (seen.has(id)) return [];
        seen.add(id);
        const detail = `${decl.kind} ${decl.owner ? `${decl.owner}.` : ""}${decl.name}`;
        return [{ label: decl.name, kind: SYMBOL_KIND[decl.kind], detail, ...(documentation ? { documentation: { kind: MarkupKind.Markdown, value: documentation } } : {}), sortText: `1${decl.name}` }];
      }),
    ];
    return { isIncomplete: false, items: items.map((i) => ({ ...i, textEdit: { range, newText: i.label }, filterText: i.label })) };
  }
  if (!isYamlModel(doc)) return [];
  const offset = doc.offsetAt(params.position);
  const r = complete(doc.getText(), offset);
  const range = { start: doc.positionAt(r.from), end: doc.positionAt(r.to) };
  return {
    isIncomplete: false,
    items: r.items.map((i, index) => ({
      label: i.label,
      kind: KIND[i.kind],
      detail: i.detail,
      documentation: i.documentation ? { kind: MarkupKind.Markdown, value: i.documentation } : undefined,
      textEdit: { range, newText: i.insertText ?? i.label },
      insertTextFormat: InsertTextFormat.PlainText,
      sortText: `${String(i.sortRank ?? 5).padStart(2, "0")}${String(index).padStart(4, "0")}`,
      filterText: i.label,
    })),
  };
});

/**
 * The model a document belongs to, for the symbol service: its multi-file project, or the YAML model itself. `file`
 * is the document's name in `src`; `uriOf` turns a file of the model back into a URI.
 */
function modelOf(doc: TextDocument): { src: ModelSource; file: string; uriOf: (file: string) => string; textOf: (file: string) => string } | undefined {
  const root = projectRoot(doc.uri);
  if (root) {
    const files = readSources(root);
    return { src: { format: "split", files }, file: relative(root, pathOf(doc.uri)!).split(sep).join("/"), uriOf: (f) => pathToFileURL(join(root, f)).toString(), textOf: (f) => files[f] ?? "" };
  }
  if (!isYamlModel(doc)) return undefined;
  const text = doc.getText();
  return { src: { format: "yaml", text }, file: YAML_FILE, uriOf: () => doc.uri, textOf: () => text };
}

/** The last index, reused while the sources stay the same (hover and definition ask often). */
let lastIndex: { key: string; ix: Indexed } | undefined;
function indexOf(src: ModelSource): Indexed {
  const key = JSON.stringify(src);
  if (lastIndex?.key !== key) lastIndex = { key, ix: indexSource(src) };
  return lastIndex.ix;
}

const rangeIn = (text: string, r: { from: number; to: number }) => {
  const d = TextDocument.create("", "", 0, text);
  return { start: d.positionAt(r.from), end: d.positionAt(r.to) };
};
const locationOf = (m: NonNullable<ReturnType<typeof modelOf>>, r: SourceRange) => ({ uri: m.uriOf(r.file), range: rangeIn(m.textOf(r.file), r) });

connection.onHover((params) => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return null;
  const m = modelOf(doc);
  if (!m) return null;
  const offset = doc.offsetAt(params.position);
  if (m.src.format === "yaml") {
    // The YAML hover also explains keys, parameters and variables, which are not declarations.
    const h = hover(doc.getText(), offset);
    return h ? { contents: { kind: MarkupKind.Markdown, value: h.markdown }, range: { start: doc.positionAt(h.from), end: doc.positionAt(h.to) } } : null;
  }
  const ix = indexOf(m.src);
  const at = symbolAt(ix, m.file, offset);
  const value = at && describeSymbol(ix, at.decl);
  return at && value ? { contents: { kind: MarkupKind.Markdown, value }, range: { start: doc.positionAt(at.range.from), end: doc.positionAt(at.range.to) } } : null;
});

connection.onDefinition((params) => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return null;
  const m = modelOf(doc);
  if (!m) return null;
  const offset = doc.offsetAt(params.position);
  const d = definitionAt(indexOf(m.src), m.file, offset);
  if (d) return locationOf(m, d);
  if (m.src.format !== "yaml") return null;
  const y = definition(doc.getText(), offset);
  return y ? { uri: doc.uri, range: { start: doc.positionAt(y.from), end: doc.positionAt(y.to) } } : null;
});

connection.onReferences((params) => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return null;
  const m = modelOf(doc);
  if (!m) return null;
  const ix = indexOf(m.src);
  const at = symbolAt(ix, m.file, doc.offsetAt(params.position));
  if (!at) return [];
  return references(ix, at.decl.id)
    .filter((r) => params.context.includeDeclaration || !r.decl)
    .map((r) => locationOf(m, r));
});

connection.onPrepareRename((params) => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return null;
  const m = modelOf(doc);
  if (!m) return null;
  const r = prepareRenameAt(indexSource(m.src), m.file, doc.offsetAt(params.position));
  if (!r.ok) throw new Error(r.error);
  return { range: { start: doc.positionAt(r.range.from), end: doc.positionAt(r.range.to) }, placeholder: r.name };
});

connection.onRenameRequest((params) => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return null;
  const m = modelOf(doc);
  if (!m) return null;
  // Every file of the model that names the symbol is edited, open or not.
  const ix = indexSource(m.src);
  const prep = prepareRenameAt(ix, m.file, doc.offsetAt(params.position));
  if (!prep.ok) throw new Error(prep.error);
  const r = renameSymbol(m.src, prep.id, params.newName, ix);
  if (!r.ok) throw new Error(r.error);
  const changes: Record<string, { range: ReturnType<typeof rangeIn>; newText: string }[]> = {};
  for (const e of r.edits) (changes[m.uriOf(e.file)] ??= []).push({ range: rangeIn(m.textOf(e.file), e), newText: e.text });
  return { changes };
});

documents.listen(connection);
connection.listen();
