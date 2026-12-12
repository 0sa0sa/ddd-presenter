/** Error handling, security headers, the Host allowlist and CSRF checks (docs/09 §11). */
import type { Context, Hono } from "hono";
import { getCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import type { Deps } from "../deps.ts";
import { errorBody, fail, SESSION_COOKIE, type Env } from "../http.ts";
import { hostnameOf, LOOPBACK_HOSTNAMES, withSecurityHeaders } from "../security.ts";

export function hardeningRoutes(app: Hono<Env>, deps: Deps): void {
  const { options } = deps;

  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    console.error(err);
    return c.json(errorBody("internal", "Internal server error"), 500);
  });
  app.notFound((c) => c.json(errorBody("not_found", "Not found"), 404));

  // Security headers on every response (API, static files, errors).
  app.use("*", async (c, next) => {
    await next();
    c.res = withSecurityHeaders(c.res);
  });

  // DNS rebinding: a page on evil.example whose name resolves to 127.0.0.1 sends `Host: evil.example`.
  // Only the names this server is meant to be reached by are answered.
  const allowedHosts = options.allowedHosts === "*" ? undefined : new Set<string>([...LOOPBACK_HOSTNAMES, ...(options.allowedHosts ?? []).map((h) => hostnameOf(h))]);
  const requestHost = (c: Context<Env>) => c.req.header("host") ?? new URL(c.req.url).host;
  app.use("*", async (c, next) => {
    if (allowedHosts && !allowedHosts.has(hostnameOf(requestHost(c)))) {
      return c.json(errorBody("forbidden", "This host name is not allowed; add it to DDD_ALLOWED_HOSTS"), 421);
    }
    await next();
  });

  // Mutating requests must come from our own origin (CSRF defense in addition to SameSite cookies),
  // carry JSON (HTML forms cannot send application/json), and name their origin when they carry credentials.
  const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
  app.use("/api/*", async (c, next) => {
    if (!SAFE_METHODS.has(c.req.method)) {
      const origin = c.req.header("origin");
      if (origin !== undefined) {
        let originHost: string | undefined;
        try {
          originHost = new URL(origin).host.toLowerCase(); // "null" (sandboxed frames, file://) does not parse
        } catch {
          originHost = undefined;
        }
        if (!originHost || originHost !== requestHost(c).toLowerCase()) fail(403, "forbidden", "Cross-origin request rejected");
      } else if (getCookie(c, SESSION_COOKIE) || (options.trustedUserHeader && c.req.header(options.trustedUserHeader) !== undefined)) {
        // Browsers always send Origin on these requests; credentials without it are not from our pages.
        fail(403, "forbidden", "Origin header required");
      }
      const type = c.req.header("content-type");
      const length = c.req.header("content-length");
      const hasBody = c.req.raw.body !== null && length !== "0";
      if (type ? !/^application\/json\s*(;|$)/i.test(type) : hasBody) fail(415, "invalid_request", "Content-Type must be application/json");
    }
    await next();
  });
}
