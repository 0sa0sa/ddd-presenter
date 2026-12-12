/** The database, the options and the helpers every route module shares; built once per app. */
import { type Board, normalizeBoard } from "@ddd/board";
import { validateModelText, type ValidateResult } from "@ddd/core";
import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import { type ModelAssistant, PROVIDER_LABEL, type ProviderId } from "./ai.ts";
import type { AppOptions } from "./app.ts";
import { modelHash, versionArtifacts } from "./artifacts.ts";
import { newId, now, type Role, ROLE_RANK } from "./db.ts";
import { fail, MAX_BOARD_CONNECTORS, MAX_BOARD_FRAMES, MAX_BOARD_ITEMS, MAX_MODEL_BYTES, type Env } from "./http.ts";
import { TokenBucket } from "./security.ts";

export type Deps = ReturnType<typeof createDeps>;

export function createDeps(db: Database, options: AppOptions) {
  const assistants: Partial<Record<ProviderId, ModelAssistant>> = options.assistants ?? {};
  const providerIds = Object.keys(assistants) as ProviderId[];
  const providers = providerIds.map((id) => ({ id, label: PROVIDER_LABEL[id], model: assistants[id]!.model }));
  /** The provider a workspace uses: its choice if the server still offers it, else the first one. */
  const providerOf = (choice: string | null): ProviderId | undefined => (choice && choice in assistants ? (choice as ProviderId) : providerIds[0]);

  const audit = (workspaceId: string, actor: string | null, action: string, target: string, detail: Record<string, unknown> = {}) => {
    db.query("INSERT INTO audit_log (workspace_id, actor_id, action, target, detail, at) VALUES (?, ?, ?, ?, ?, ?)").run(
      workspaceId,
      actor,
      action,
      target,
      JSON.stringify(detail),
      now(),
    );
  };

  /** Membership check. Non-members get 404 so other tenants' ids cannot be probed. */
  const roleIn = (workspaceId: string, userId: string): Role => {
    const row = db.query("SELECT role FROM memberships WHERE workspace_id = ? AND user_id = ?").get(workspaceId, userId) as { role: Role } | null;
    if (!row) fail(404, "not_found", "Not found");
    return row!.role;
  };

  const requireRole = (have: Role, need: Role) => {
    if (ROLE_RANK[have] < ROLE_RANK[need]) fail(403, "forbidden", `This action requires the ${need} role`);
  };

  type ProjectRow = { id: string; workspace_id: string; name: string; description: string; created_at: string };
  const loadProject = (c: Context<Env>, need: Role = "viewer") => {
    const row = db.query("SELECT * FROM projects WHERE id = ?").get(c.req.param("projectId")!) as ProjectRow | null;
    if (!row) fail(404, "not_found", "Not found");
    const role = roleIn(row!.workspace_id, c.get("user").id);
    requireRole(role, need);
    return { project: row!, role };
  };

  const latestVersion = (projectId: string) =>
    db.query("SELECT version, yaml, message, author_id, created_at FROM model_versions WHERE project_id = ? ORDER BY version DESC LIMIT 1").get(projectId) as {
      version: number;
      yaml: string;
      message: string;
      author_id: string | null;
      created_at: string;
    } | null;

  const versionYaml = (projectId: string, version: number) => {
    const row = db.query("SELECT yaml FROM model_versions WHERE project_id = ? AND version = ?").get(projectId, version) as { yaml: string } | null;
    if (!row) fail(404, "not_found", `Version ${version} not found`);
    return row!.yaml;
  };

  const artifacts = versionArtifacts(db);

  /** `valid`: the version passed validation, so it may generate (confirmed the first time it is generated). */
  const insertVersion = (projectId: string, version: number, yaml: string, message: string, authorId: string, valid: boolean) => {
    db.query("INSERT INTO model_versions (project_id, version, yaml, message, author_id, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(projectId, version, yaml, message, authorId, now());
    if (!valid) artifacts.put(projectId, version, "generates", modelHash(yaml), { ok: false, json: null });
  };

  /** Validation that never throws: a crash in the validator becomes an error diagnostic. */
  const validate = (yaml: string): ValidateResult => {
    try {
      return validateModelText(yaml);
    } catch (e) {
      console.error("validation crashed:", (e as Error).message);
      return { ok: false, diagnostics: [{ severity: "error", code: "invalid-model", message: "The model could not be validated (it may be too large or too deeply nested)", path: [] }] };
    }
  };

  const checkModelSize = (yaml: string) => {
    if (new TextEncoder().encode(yaml).length > MAX_MODEL_BYTES) fail(413, "model_too_large", "The model is larger than 1 MB; split it into several bounded contexts or projects");
  };

  /**
   * A model text that may become a stored version: within the size limit, and one the validator can handle. Models with
   * ordinary errors are accepted (drafts) with their diagnostics; one that crashes the validator would break the preview.
   */
  const acceptModel = (yaml: string): ValidateResult => {
    checkModelSize(yaml);
    const v = validate(yaml);
    if (v.diagnostics.some((d) => d.code === "invalid-model")) fail(400, "invalid_model", "The model could not be validated; it was not saved", { diagnostics: v.diagnostics });
    return v;
  };

  const createWorkspace = (name: string, ownerId: string) => {
    const id = newId();
    db.transaction(() => {
      db.query("INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, ?)").run(id, name, now());
      db.query("INSERT INTO memberships (workspace_id, user_id, role) VALUES (?, ?, 'owner')").run(id, ownerId);
      audit(id, ownerId, "workspace.create", id, { name });
    })();
    return id;
  };

  /** A request relayed by a reverse proxy is not "local", even when the server listens on loopback. */
  const viaProxy = (c: Context<Env>) => ["x-forwarded-for", "x-forwarded-host", "x-real-ip", "forwarded"].some((h) => c.req.header(h) !== undefined);

  // -- who may spend the server's AI (API key / CLI subscription) ------------------
  // AI is active in a workspace only while it was turned on by someone the operator allows (or the workspace is
  // listed). Membership alone never grants it: owners can add anyone as a member without their consent.
  const aiGateConfigured = options.aiAdmins !== undefined || options.aiWorkspaces !== undefined;
  const firstUserId = () => (db.query("SELECT id FROM users ORDER BY created_at, rowid LIMIT 1").get() as { id: string } | null)?.id;
  /** `local` = the request did not come through a reverse proxy (the loopback default applies only then). */
  const isAiAdmin = (userId: string | null | undefined, local = true): boolean => {
    if (!userId) return false;
    if (options.aiAdmins) {
      const row = db.query("SELECT username FROM users WHERE id = ?").get(userId) as { username: string } | null;
      return !!row && options.aiAdmins.includes(row.username);
    }
    return !aiGateConfigured && !!options.loopback && local && firstUserId() === userId;
  };
  const aiWorkspaceListed = (wsId: string) => options.aiWorkspaces === "*" || (Array.isArray(options.aiWorkspaces) && options.aiWorkspaces.includes(wsId));
  const mayEnableAi = (wsId: string, userId: string, c: Context<Env>) => aiWorkspaceListed(wsId) || isAiAdmin(userId, !viaProxy(c));
  const aiBucket = new TokenBucket(options.aiRate?.perMinute ?? 30, options.aiRate?.burst ?? 10);
  /** One AI call for the signed-in user; 429 when their budget is spent. */
  const spendAi = (c: Context<Env>) => {
    const r = aiBucket.take(c.get("user").id);
    if (!r.ok) {
      c.header("retry-after", String(r.retryAfter));
      fail(429, "rate_limited", "Too many AI requests; wait a moment and try again", { retry_after: r.retryAfter });
    }
  };

  /** The workspace's assistant when AI is on and still allowed (turned on by a current AI admin, or the workspace is listed). */
  const aiFor = (workspaceId: string): ModelAssistant | undefined => {
    const row = db.query("SELECT ai_enabled, ai_provider, ai_enabled_by FROM workspaces WHERE id = ?").get(workspaceId) as { ai_enabled: number; ai_provider: string | null; ai_enabled_by: string | null } | null;
    if (!row?.ai_enabled || !(aiWorkspaceListed(workspaceId) || isAiAdmin(row.ai_enabled_by))) return undefined;
    const provider = providerOf(row.ai_provider);
    return provider ? assistants[provider] : undefined;
  };

  /** Normalized board within the limits shared by saving and the board assistant. */
  function checkedBoard(raw: unknown): Board {
    const board = normalizeBoard(raw);
    if (!board) return fail(400, "invalid_request", "board is invalid");
    if (board.items.length > MAX_BOARD_ITEMS) fail(413, "board_limit", `A board can hold up to ${MAX_BOARD_ITEMS} stickies`);
    if (board.frames.length > MAX_BOARD_FRAMES) fail(413, "board_limit", `A board can hold up to ${MAX_BOARD_FRAMES} frames`);
    if (board.connectors.length > MAX_BOARD_CONNECTORS) fail(413, "board_limit", `A board can hold up to ${MAX_BOARD_CONNECTORS} arrows`);
    return board;
  }

  return {
    db,
    options,
    assistants,
    providerIds,
    providers,
    providerOf,
    audit,
    roleIn,
    requireRole,
    loadProject,
    latestVersion,
    versionYaml,
    artifacts,
    insertVersion,
    validate,
    checkModelSize,
    acceptModel,
    createWorkspace,
    viaProxy,
    isAiAdmin,
    aiWorkspaceListed,
    mayEnableAi,
    aiBucket,
    spendAi,
    aiFor,
    checkedBoard,
  };
}
