/** Workspaces, their AI settings, members and audit log. */
import type { Hono } from "hono";
import type { Role } from "../db.ts";
import type { Deps } from "../deps.ts";
import { body, fail, str, type Env, type User } from "../http.ts";

export function workspacesRoutes(app: Hono<Env>, deps: Deps): void {
  const { db, assistants, providerIds, providers, providerOf, audit, roleIn, requireRole, createWorkspace, mayEnableAi, aiFor } = deps;

  app.post("/api/workspaces", async (c) => {
    const { name } = await body<{ name?: string }>(c);
    const id = createWorkspace(str(name, "name", 80), c.get("user").id);
    return c.json({ id }, 201);
  });

  app.get("/api/workspaces/:wsId", (c) => {
    const wsId = c.req.param("wsId");
    const role = roleIn(wsId, c.get("user").id);
    const { ai_provider, ai_enabled_by, ...ws } = db.query("SELECT id, name, created_at, ai_enabled, ai_provider, ai_enabled_by FROM workspaces WHERE id = ?").get(wsId) as {
      ai_enabled: number;
      ai_provider: string | null;
      ai_enabled_by: string | null;
    } & Record<string, unknown>;
    const provider = providerOf(ai_provider);
    return c.json({
      workspace: { ...ws, ai_enabled: !!ws.ai_enabled, ai_provider: provider ?? null },
      role,
      ai_available: providerIds.length > 0,
      ai_model: provider ? assistants[provider]!.model : null,
      ai_providers: providers,
      ai_can_enable: providerIds.length > 0 && mayEnableAi(wsId, c.get("user").id, c),
      ai_active: !!aiFor(wsId),
    });
  });

  app.patch("/api/workspaces/:wsId/settings", async (c) => {
    const wsId = c.req.param("wsId");
    const actor = c.get("user");
    requireRole(roleIn(wsId, actor.id), "owner");
    const { ai_enabled, ai_provider } = await body<{ ai_enabled?: boolean; ai_provider?: string }>(c);
    if (ai_enabled === undefined && ai_provider === undefined) fail(400, "invalid_request", "ai_enabled or ai_provider is required");
    if (ai_enabled !== undefined && typeof ai_enabled !== "boolean") fail(400, "invalid_request", "ai_enabled must be true or false");
    if (ai_provider !== undefined && !(ai_provider in assistants)) fail(400, "invalid_request", `ai_provider must be one of: ${providerIds.join(", ") || "(none configured)"}`);
    if (ai_enabled === true && !mayEnableAi(wsId, actor.id, c)) fail(403, "forbidden", "Only users the server operator allows (DDD_AI_ADMINS) can turn AI on");
    const current = db.query("SELECT ai_enabled, ai_provider FROM workspaces WHERE id = ?").get(wsId) as { ai_enabled: number; ai_provider: string | null };
    // The operator's consent covers the provider it was given for: moving the spending elsewhere needs the same right.
    const switches = ai_provider !== undefined && ai_provider !== providerOf(current.ai_provider);
    if (switches && (ai_enabled ?? !!current.ai_enabled) && !mayEnableAi(wsId, actor.id, c)) fail(403, "forbidden", "Only users the server operator allows (DDD_AI_ADMINS) can change the AI provider while AI is on");
    if (ai_provider !== undefined) {
      db.query("UPDATE workspaces SET ai_provider = ? WHERE id = ?").run(ai_provider, wsId);
      audit(wsId, actor.id, "ai.provider", wsId, { provider: ai_provider });
    }
    if (ai_enabled !== undefined) {
      db.query("UPDATE workspaces SET ai_enabled = ?, ai_enabled_by = ? WHERE id = ?").run(ai_enabled ? 1 : 0, ai_enabled ? actor.id : null, wsId);
      audit(wsId, actor.id, ai_enabled ? "ai.enable" : "ai.disable", wsId);
    }
    const row = db.query("SELECT ai_enabled, ai_provider FROM workspaces WHERE id = ?").get(wsId) as { ai_enabled: number; ai_provider: string | null };
    const provider = providerOf(row.ai_provider);
    return c.json({ ok: true, ai_enabled: !!row.ai_enabled, ai_provider: provider ?? null, ai_model: provider ? assistants[provider]!.model : null });
  });

  app.get("/api/workspaces/:wsId/members", (c) => {
    const wsId = c.req.param("wsId");
    roleIn(wsId, c.get("user").id);
    const members = db
      .query("SELECT u.id, u.username, m.role FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? ORDER BY u.username")
      .all(wsId);
    return c.json({ members });
  });

  const parseRole = (r: unknown): Role => {
    if (r !== "owner" && r !== "editor" && r !== "viewer") fail(400, "invalid_request", "role must be owner, editor or viewer");
    return r as Role;
  };

  const ownerCount = (wsId: string) => (db.query("SELECT COUNT(*) AS n FROM memberships WHERE workspace_id = ? AND role = 'owner'").get(wsId) as { n: number }).n;

  app.post("/api/workspaces/:wsId/members", async (c) => {
    const wsId = c.req.param("wsId");
    const actor = c.get("user");
    requireRole(roleIn(wsId, actor.id), "owner");
    const { username, role } = await body<{ username?: string; role?: string }>(c);
    const r = parseRole(role);
    const user = db.query("SELECT id, username FROM users WHERE username = ?").get(str(username, "username", 100)) as User | null;
    if (!user) fail(404, "not_found", "No such user; they must log in once first");
    const exists = db.query("SELECT 1 FROM memberships WHERE workspace_id = ? AND user_id = ?").get(wsId, user!.id);
    if (exists) fail(409, "conflict", `${user!.username} is already a member`);
    db.query("INSERT INTO memberships (workspace_id, user_id, role) VALUES (?, ?, ?)").run(wsId, user!.id, r);
    audit(wsId, actor.id, "member.add", user!.username, { role: r });
    return c.json({ ok: true }, 201);
  });

  app.patch("/api/workspaces/:wsId/members/:userId", async (c) => {
    const wsId = c.req.param("wsId");
    const actor = c.get("user");
    requireRole(roleIn(wsId, actor.id), "owner");
    const { role } = await body<{ role?: string }>(c);
    const r = parseRole(role);
    const target = db
      .query("SELECT u.username, m.role FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? AND m.user_id = ?")
      .get(wsId, c.req.param("userId")) as { username: string; role: Role } | null;
    if (!target) fail(404, "not_found", "Not a member");
    if (target!.role === "owner" && r !== "owner" && ownerCount(wsId) === 1) fail(409, "conflict", "A workspace needs at least one owner");
    db.query("UPDATE memberships SET role = ? WHERE workspace_id = ? AND user_id = ?").run(r, wsId, c.req.param("userId"));
    audit(wsId, actor.id, "member.role", target!.username, { from: target!.role, to: r });
    return c.json({ ok: true });
  });

  app.delete("/api/workspaces/:wsId/members/:userId", (c) => {
    const wsId = c.req.param("wsId");
    const actor = c.get("user");
    requireRole(roleIn(wsId, actor.id), "owner");
    const target = db
      .query("SELECT u.username, m.role FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? AND m.user_id = ?")
      .get(wsId, c.req.param("userId")) as { username: string; role: Role } | null;
    if (!target) fail(404, "not_found", "Not a member");
    if (target!.role === "owner" && ownerCount(wsId) === 1) fail(409, "conflict", "A workspace needs at least one owner");
    db.query("DELETE FROM memberships WHERE workspace_id = ? AND user_id = ?").run(wsId, c.req.param("userId"));
    audit(wsId, actor.id, "member.remove", target!.username, { role: target!.role });
    return c.json({ ok: true });
  });

  app.get("/api/workspaces/:wsId/audit", (c) => {
    const wsId = c.req.param("wsId");
    requireRole(roleIn(wsId, c.get("user").id), "owner");
    const entries = db
      .query(
        "SELECT a.id, a.action, a.target, a.detail, a.at, u.username AS actor FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id WHERE a.workspace_id = ? ORDER BY a.id DESC LIMIT 200",
      )
      .all(wsId) as { detail: string }[];
    return c.json({ entries: entries.map((e) => ({ ...e, detail: JSON.parse(e.detail) })) });
  });
}
