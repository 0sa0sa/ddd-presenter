/** Generation preview and zip download (review only; nothing is written to customer repositories). */
import { computePlan, generate, type GenerationOutput, renderManifest, unifiedDiff } from "@ddd/generator";
import { strToU8, zipSync } from "fflate";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { modelHash, PRODUCERS } from "../artifacts.ts";
import type { Deps } from "../deps.ts";
import { fail, GENERATION_CACHE, safeFile, type Env } from "../http.ts";

export function generationRoutes(app: Hono<Env>, deps: Deps): void {
  const { db, artifacts, loadProject, latestVersion, versionYaml, validate } = deps;

  /** Generated code per stored version (versions are immutable). null = the version does not generate. */
  const generated = new Map<string, GenerationOutput | null>();
  const generateVersion = (projectId: string, version: number, yaml?: string): GenerationOutput | undefined => {
    const key = `${projectId}:${version}`;
    if (generated.has(key)) {
      const hit = generated.get(key)!;
      generated.delete(key); // most recently used goes last
      generated.set(key, hit);
      return hit ?? undefined;
    }
    let out: GenerationOutput | null = null;
    const text = yaml ?? versionYaml(projectId, version);
    try {
      const r = validate(text);
      if (r.ok && r.analysis) out = generate(r.analysis, text);
    } catch (e) {
      // A stored version that crashes the generator is treated like one with errors; the preview never 500s on it.
      if (e instanceof HTTPException) throw e;
      console.error(`generation failed for ${key}:`, (e as Error).message);
    }
    generated.set(key, out);
    if (generated.size > GENERATION_CACHE) generated.delete(generated.keys().next().value!);
    artifacts.put(projectId, version, "generates", modelHash(text), { ok: !!out, json: null });
    return out ?? undefined;
  };

  const previewFor = (projectId: string, versionParam: string | undefined) => {
    const latest = latestVersion(projectId)!;
    const version = versionParam ? Number(versionParam) : latest.version;
    if (!Number.isInteger(version)) fail(400, "invalid_request", "version must be a version number");
    const yaml = versionYaml(projectId, version);
    const out = generateVersion(projectId, version, yaml);
    if (!out) fail(400, "invalid_model", "The model has errors; fix them before previewing generated code", { diagnostics: validate(yaml).diagnostics });
    return { version, out: out! };
  };

  app.get("/api/projects/:projectId/preview", (c) => {
    const { project } = loadProject(c);
    const { version, out } = previewFor(project.id, c.req.query("version"));
    // Compare with the newest earlier version that generates. Versions known not to (drafts with errors) are skipped
    // in SQL, so a long run of drafts costs nothing once each version's outcome is stored.
    let base: { version: number; out: GenerationOutput } | undefined;
    const earlier = db
      .query(
        `SELECT v.version FROM model_versions v
         WHERE v.project_id = ? AND v.version < ? AND NOT EXISTS (
           SELECT 1 FROM version_artifacts a WHERE a.project_id = v.project_id AND a.version = v.version AND a.kind = 'generates' AND a.producer = ? AND a.ok = 0)
         ORDER BY v.version DESC`,
      )
      .all(project.id, version, PRODUCERS.generates) as { version: number }[];
    for (const e of earlier) {
      const o = generateVersion(project.id, e.version);
      if (o) {
        base = { version: e.version, out: o };
        break;
      }
    }
    const baseFiles = new Map(base?.out.files.map((f) => [f.path, f.content]) ?? []);
    if (base) baseFiles.set(base.out.manifestPath, renderManifest(base.out.manifest));
    const plan = computePlan(out, base?.out.manifest, (p) => baseFiles.get(p));
    return c.json({
      version,
      base_version: base?.version ?? null,
      files: out.files.map((f) => ({ path: f.path, ownership: f.ownership, content: f.content })),
      manifest: out.manifest,
      plan: plan.entries.map((e) => ({
        path: e.path,
        action: e.action,
        ownership: e.ownership,
        reason: e.reason,
        diff: e.action === "update" || e.action === "stale" ? unifiedDiff(e.path, e.before, e.action === "stale" ? undefined : e.after) : undefined,
      })),
      breaking: plan.breaking,
    });
  });

  /** The generated file paths of a version (the architecture view links code to them); no contents, no plan. */
  app.get("/api/projects/:projectId/files", (c) => {
    const { project } = loadProject(c);
    const { version, out } = previewFor(project.id, c.req.query("version"));
    return c.json({ version, paths: out.files.map((f) => f.path) });
  });

  app.get("/api/projects/:projectId/preview.zip", (c) => {
    const { project } = loadProject(c);
    const { version, out } = previewFor(project.id, c.req.query("version"));
    const entries: Record<string, Uint8Array> = {};
    const add = (path: string, content: string) => {
      const name = zipEntryName(path);
      if (name) entries[name] = strToU8(content);
      else console.error(`preview.zip: skipped unsafe path ${JSON.stringify(path).slice(0, 200)}`);
    };
    for (const f of out.files) add(f.path, f.content);
    add(out.manifestPath, renderManifest(out.manifest));
    add("model.ddd.yaml", versionYaml(project.id, version));
    const zip = zipSync(entries, { level: 6, mtime: new Date("2000-01-01T00:00:00Z") });
    return new Response(zip, {
      headers: {
        "content-type": "application/zip",
        "content-disposition": `attachment; filename="${safeFile(project.name)}-v${version}.zip"`,
      },
    });
  });
}

/**
 * A zip entry name that cannot escape the extraction directory: relative, "/"-separated segments of
 * letters, digits, "_", "." and "-" (no empty, ".", ".." or drive-letter segments). undefined = unsafe.
 */
export function zipEntryName(path: string): string | undefined {
  const parts = path.split("/");
  if (path.length > 500 || !parts.every((p) => /^[A-Za-z0-9_.-]+$/.test(p) && p !== "." && p !== "..")) return undefined;
  return parts.join("/");
}
