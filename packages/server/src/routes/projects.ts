/** Projects, their model versions, diff and export. */
import { unifiedDiff } from "@ddd/generator";
import type { Hono } from "hono";
import { newId, now } from "../db.ts";
import type { Deps } from "../deps.ts";
import { body, BODY_MODEL, fail, safeFile, str, type Env } from "../http.ts";
import { emptyModel, sampleModel } from "../templates.ts";

export function projectsRoutes(app: Hono<Env>, deps: Deps): void {
  const { db, audit, roleIn, requireRole, loadProject, latestVersion, versionYaml, insertVersion, acceptModel } = deps;

  app.get("/api/workspaces/:wsId/projects", (c) => {
    const wsId = c.req.param("wsId");
    roleIn(wsId, c.get("user").id);
    const projects = db
      .query(
        `SELECT p.id, p.name, p.description, p.created_at,
                (SELECT MAX(version) FROM model_versions v WHERE v.project_id = p.id) AS version,
                (SELECT MAX(created_at) FROM model_versions v WHERE v.project_id = p.id) AS updated_at
         FROM projects p WHERE p.workspace_id = ? ORDER BY p.created_at`,
      )
      .all(wsId);
    return c.json({ projects });
  });

  app.post("/api/workspaces/:wsId/projects", async (c) => {
    const wsId = c.req.param("wsId");
    const actor = c.get("user");
    requireRole(roleIn(wsId, actor.id), "editor");
    const b = await body<{ name?: string; description?: string; template?: string; yaml?: string }>(c, BODY_MODEL);
    const name = str(b.name, "name", 80);
    const yaml = typeof b.yaml === "string" ? b.yaml : b.template === "empty" ? emptyModel(name) : sampleModel();
    const valid = acceptModel(yaml).ok;
    const id = newId();
    db.transaction(() => {
      db.query("INSERT INTO projects (id, workspace_id, name, description, created_at) VALUES (?, ?, ?, ?, ?)").run(
        id,
        wsId,
        name,
        typeof b.description === "string" ? b.description.slice(0, 500) : "",
        now(),
      );
      insertVersion(id, 1, yaml, typeof b.yaml === "string" ? "Imported" : "Created", actor.id, valid);
      audit(wsId, actor.id, typeof b.yaml === "string" ? "project.import" : "project.create", name, { project: id });
    })();
    return c.json({ id }, 201);
  });

  app.get("/api/projects/:projectId", (c) => {
    const { project, role } = loadProject(c);
    const latest = latestVersion(project.id);
    return c.json({ project, role, version: latest?.version ?? 0 });
  });

  app.patch("/api/projects/:projectId", async (c) => {
    const { project } = loadProject(c, "editor");
    const b = await body<{ name?: string; description?: string }>(c);
    const name = b.name === undefined ? project.name : str(b.name, "name", 80);
    const description = typeof b.description === "string" ? b.description.slice(0, 500) : project.description;
    db.query("UPDATE projects SET name = ?, description = ? WHERE id = ?").run(name, description, project.id);
    return c.json({ ok: true });
  });

  app.delete("/api/projects/:projectId", (c) => {
    const { project } = loadProject(c, "owner");
    db.query("DELETE FROM projects WHERE id = ?").run(project.id);
    audit(project.workspace_id, c.get("user").id, "project.delete", project.name, { project: project.id });
    return c.json({ ok: true });
  });

  // -- model ------------------------------------------------------------------

  app.get("/api/projects/:projectId/model", (c) => {
    const { project, role } = loadProject(c);
    const latest = latestVersion(project.id)!;
    return c.json({ version: latest.version, yaml: latest.yaml, role });
  });

  /** Optimistic concurrency: the client sends the version it edited; a newer stored version wins and is returned. */
  app.put("/api/projects/:projectId/model", async (c) => {
    const { project } = loadProject(c, "editor");
    const b = await body<{ yaml?: string; base_version?: number; message?: string }>(c, BODY_MODEL);
    if (typeof b.yaml !== "string") fail(400, "invalid_request", "yaml is required");
    if (typeof b.base_version !== "number") fail(400, "invalid_request", "base_version is required");
    const v = acceptModel(b.yaml!);
    const actor = c.get("user");
    let result: { version: number } | undefined;
    db.transaction(() => {
      const latest = latestVersion(project.id)!;
      if (latest.version !== b.base_version) {
        fail(409, "conflict", "The model was changed by someone else", { current_version: latest.version, yaml: latest.yaml });
      }
      if (latest.yaml === b.yaml) {
        result = { version: latest.version };
        return;
      }
      insertVersion(project.id, latest.version + 1, b.yaml!, (b.message ?? "").slice(0, 200), actor.id, v.ok);
      result = { version: latest.version + 1 };
    })();
    return c.json({ ...result!, ok: v.ok, diagnostics: v.diagnostics });
  });

  app.get("/api/projects/:projectId/versions", (c) => {
    const { project } = loadProject(c);
    const versions = db
      .query(
        "SELECT v.version, v.message, v.created_at, u.username AS author FROM model_versions v LEFT JOIN users u ON u.id = v.author_id WHERE v.project_id = ? ORDER BY v.version DESC",
      )
      .all(project.id);
    return c.json({ versions });
  });

  app.get("/api/projects/:projectId/versions/:version", (c) => {
    const { project } = loadProject(c);
    return c.json({ version: Number(c.req.param("version")), yaml: versionYaml(project.id, Number(c.req.param("version"))) });
  });

  app.get("/api/projects/:projectId/diff", (c) => {
    const { project } = loadProject(c);
    const from = Number(c.req.query("from"));
    const to = Number(c.req.query("to"));
    if (!Number.isInteger(from) || !Number.isInteger(to)) fail(400, "invalid_request", "from and to must be version numbers");
    return c.json({ diff: unifiedDiff("model.ddd.yaml", versionYaml(project.id, from), versionYaml(project.id, to)) });
  });

  app.get("/api/projects/:projectId/export", (c) => {
    const { project } = loadProject(c);
    const latest = latestVersion(project.id)!;
    audit(project.workspace_id, c.get("user").id, "project.export", project.name, { version: latest.version });
    return new Response(latest.yaml, {
      headers: {
        "content-type": "application/yaml; charset=utf-8",
        "content-disposition": `attachment; filename="${safeFile(project.name)}.ddd.yaml"`,
      },
    });
  });
}
