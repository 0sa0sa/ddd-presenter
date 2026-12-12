import type { Analysis, ProofReport } from "@ddd/core";
import type { Database } from "bun:sqlite";
import { Hono } from "hono";
import type { ModelAssistant, ProviderId } from "./ai.ts";
import { now } from "./db.ts";
import { createDeps } from "./deps.ts";
import type { Env } from "./http.ts";
import { assistRoutes } from "./routes/assist.ts";
import { authRoutes } from "./routes/auth.ts";
import { boardsRoutes } from "./routes/boards.ts";
import { generationRoutes } from "./routes/generation.ts";
import { hardeningRoutes } from "./routes/hardening.ts";
import { layoutsRoutes } from "./routes/layouts.ts";
import { projectsRoutes } from "./routes/projects.ts";
import { proofsRoutes } from "./routes/proofs.ts";
import { reviewRoutes } from "./routes/review.ts";
import { workspacesRoutes } from "./routes/workspaces.ts";

export { zipEntryName } from "./routes/generation.ts";

export interface AppOptions {
  /** Set the Secure flag on cookies (production over HTTPS). */
  secureCookies?: boolean;
  /** Assistants the workspace owner can choose from (Claude API, local Claude Code / Codex CLIs). */
  assistants?: Partial<Record<ProviderId, ModelAssistant>>;
  /**
   * Username-only sign-in for local development. `true` = always on, `false` (default) = off,
   * `"auto"` = on while the server is bound to loopback, no proxy header is trusted and no account has a password yet.
   */
  devLogin?: boolean | "auto";
  /** The server listens on a loopback address only (affects the `"auto"` dev login and the default AI admin). */
  loopback?: boolean;
  /** Trust this request header (set by an authenticating reverse proxy, e.g. X-Forwarded-User) as the user name. */
  trustedUserHeader?: string;
  /** Self-service registration with a password (default "open"). */
  registration?: "open" | "closed";
  /** The server is reached only through a reverse proxy that appends the client to X-Forwarded-For (throttles key by it). */
  trustProxy?: boolean;
  /** Sign-in and registration attempts per client address (default 30 per minute, bursts of 30). */
  authRate?: { perMinute: number; burst: number };
  /** Host names accepted besides localhost / 127.0.0.1 / [::1]; "*" accepts any host (no DNS-rebinding protection). */
  allowedHosts?: string[] | "*";
  /** Usernames allowed to turn AI on. Default: the first user when `loopback`, nobody otherwise. */
  aiAdmins?: string[];
  /** Workspace ids whose owners may turn AI on regardless of `aiAdmins`; "*" = every workspace. */
  aiWorkspaces?: string[] | "*";
  /** Per-user rate limit for AI calls (default 30 per minute, bursts of 10). */
  aiRate?: { perMinute: number; burst: number };
  /** Z3 proofs of stored versions (docs/09 §29). */
  proofs?: {
    /** false = the proofs endpoint answers "off" (DDD_PROOFS=off). */
    enabled?: boolean;
    /** How long a request waits for a running proof before answering "running" (default 8 s). */
    waitMs?: number;
    /** Time one proof may take before it is answered "timeout" (default 60 s). */
    budgetMs?: number;
    /** Proofs that may wait while one runs (default 4); more are answered 429 "busy". */
    queue?: number;
    /** The verifier (tests inject one); it is asked to stop at the budget. */
    verify?: (analysis: Analysis, limits: { deadlineMs: number; signal: AbortSignal }) => Promise<ProofReport>;
  };
}

/** Deletes expired sessions; returns how many were removed. main.ts runs it periodically, login runs it too. */
export function purgeExpiredSessions(db: Database): number {
  return db.query("DELETE FROM sessions WHERE expires_at <= ?").run(now()).changes;
}

export function createApp(db: Database, options: AppOptions = {}) {
  const app = new Hono<Env>();
  const deps = createDeps(db, options);
  // Order matters: hardening first, then the public auth routes and the session middleware, then the rest.
  hardeningRoutes(app, deps);
  authRoutes(app, deps);
  workspacesRoutes(app, deps);
  projectsRoutes(app, deps);
  generationRoutes(app, deps);
  layoutsRoutes(app, deps);
  reviewRoutes(app, deps);
  proofsRoutes(app, deps);
  assistRoutes(app, deps);
  boardsRoutes(app, deps);
  return app;
}
