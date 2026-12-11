/**
 * The sources of a multi-file model on disk (or any tree): one walker for the CLI, the language server and the
 * Web import, so they agree on which files are the model's (docs/reference/dsl.md §12).
 */
import { isModelSource, MANIFEST_FILE, sourceKind } from "./assemble.ts";

/** Read access to a directory tree; paths are joined with "/". */
export interface SourceTree {
  /** The entries of a directory, or undefined when it cannot be read. */
  list(dir: string): { name: string; directory: boolean }[] | undefined;
  /** A file's text, or undefined when it cannot be read. */
  read(path: string): string | undefined;
}

/** Directories never searched for model sources (dependencies, virtual environments, caches, build output). */
const SKIP_DIRS = new Set(["node_modules", "__pycache__", "dist", "build", "venv", "generated"]);
export const MAX_SOURCES = 2000;
const MAX_DEPTH = 8;

/**
 * The model sources under a multi-file model's root (ddd.yaml, .domain, .flow, .scenarios.yaml, and the .proto
 * files that declare a context), keyed by relative path in path order. A directory with its own ddd.yaml is
 * another project and is not entered.
 */
export function collectModelSources(root: string, tree: SourceTree): { files: Record<string, string>; error?: string } {
  const files: Record<string, string> = {};
  let count = 0;
  let error: string | undefined;
  const walk = (dir: string, rel: string, entries: { name: string; directory: boolean }[], depth: number) => {
    for (const e of [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (error) return;
      if (e.name.startsWith(".") || SKIP_DIRS.has(e.name)) continue;
      const abs = `${dir}/${e.name}`;
      const path = rel ? `${rel}/${e.name}` : e.name;
      if (e.directory) {
        const inner = depth < MAX_DEPTH ? tree.list(abs) : undefined;
        if (inner && !inner.some((x) => !x.directory && x.name === MANIFEST_FILE)) walk(abs, path, inner, depth + 1);
        continue;
      }
      if (!sourceKind(e.name) || (sourceKind(e.name) === "manifest" && rel)) continue;
      const text = tree.read(abs);
      // Other .proto files (vendored, other services, buf dependencies) are not the model's.
      if (text === undefined || !isModelSource(path, text)) continue;
      if (++count > MAX_SOURCES) {
        error = `More than ${MAX_SOURCES} model sources under ${root}; is the model root (the directory with ${MANIFEST_FILE}) the right one?`;
        return;
      }
      files[path] = text;
    }
  };
  walk(root.replace(/[\\/]+$/, ""), "", tree.list(root) ?? [], 0);
  return { files, ...(error ? { error } : {}) };
}
