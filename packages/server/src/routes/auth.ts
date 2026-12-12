/** Sign-in, registration, sessions and the account (docs/09 §11). Registers the session middleware: routes added after it need a signed-in user. */
import { ruleUsage } from "@ddd/core";
import type { Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { sessionKey, USERNAME, USERNAME_RULE } from "../accounts.ts";
import { purgeExpiredSessions } from "../app.ts";
import { newId, now } from "../db.ts";
import type { Deps } from "../deps.ts";
import { body, BODY_MODEL, fail, PASSWORD_MAX, PASSWORD_MIN, SESSION_COOKIE, SESSION_DAYS, str, type Env, type User } from "../http.ts";
import { FailureThrottle, TokenBucket } from "../security.ts";

export function authRoutes(app: Hono<Env>, deps: Deps): void {
  const { db, options, validate, checkModelSize, createWorkspace, viaProxy } = deps;

  /** Failed passwords per account and client: someone else's guesses never lock the owner out. */
  const throttle = new FailureThrottle();
  /** A ceiling per account across all clients, for guesses spread over many addresses. */
  const accountCeiling = new FailureThrottle(100);
  const authBucket = new TokenBucket(options.authRate?.perMinute ?? 30, options.authRate?.burst ?? 30);
  /** The client's address: the hop our proxy appended when it is trusted, else the socket's peer. */
  const clientAddress = (c: Context<Env>): string => {
    if (options.trustProxy) {
      const hops = (c.req.header("x-forwarded-for") ?? "").split(",").map((h) => h.trim()).filter(Boolean);
      if (hops.length) return hops[hops.length - 1]!;
    }
    const server = c.env as { requestIP?: (r: Request) => { address: string } | null } | undefined;
    return server?.requestIP?.(c.req.raw)?.address ?? "unknown";
  };
  const throttleKey = (c: Context<Env>, name: string) => `${name}\n${clientAddress(c)}`;
  const failedPassword = (c: Context<Env>, name: string) => {
    throttle.fail(throttleKey(c, name));
    accountCeiling.fail(name);
  };
  const passwordBlocked = (c: Context<Env>, name: string) => throttle.blocked(throttleKey(c, name)) || accountCeiling.blocked(name);
  const spendAuth = (c: Context<Env>) => {
    const r = authBucket.take(clientAddress(c));
    if (!r.ok) {
      c.header("retry-after", String(r.retryAfter));
      fail(429, "rate_limited", "Too many sign-in attempts from this address; wait a moment and try again", { retry_after: r.retryAfter });
    }
  };
  const passwordAccounts = () => (db.query("SELECT COUNT(*) AS n FROM users WHERE password_hash IS NOT NULL").get() as { n: number }).n;
  const devLoginActive = (c: Context<Env>) => options.devLogin === true || (options.devLogin === "auto" && !!options.loopback && !viaProxy(c) && !options.trustedUserHeader && passwordAccounts() === 0);
  let dummyHash: Promise<string> | undefined;
  /** Verifying against a fixed hash when there is no account keeps the response time the same. */
  const verifyPassword = async (password: string, hash: string | null | undefined) => {
    dummyHash ??= Bun.password.hash("not-a-password-of-anyone");
    const ok = await Bun.password.verify(password, hash ?? (await dummyHash));
    return ok && !!hash;
  };

  const usernameOf = (v: unknown): string => {
    const name = str(v, "username", 100);
    if (!USERNAME.test(name)) fail(400, "invalid_request", USERNAME_RULE);
    return name;
  };
  const newPassword = (v: unknown, name: string): string => {
    if (typeof v !== "string" || v.length < PASSWORD_MIN) fail(400, "invalid_request", `${name} must be at least ${PASSWORD_MIN} characters`);
    if ((v as string).length > PASSWORD_MAX) fail(400, "invalid_request", `${name} is too long`);
    return v as string;
  };

  const createUser = (name: string, passwordHash: string | null): User => {
    const user = { id: newId(), username: name };
    db.transaction(() => {
      db.query("INSERT INTO users (id, username, created_at, password_hash) VALUES (?, ?, ?, ?)").run(user.id, name, now(), passwordHash);
      createWorkspace(`${name}'s workspace`, user.id);
    })();
    return user;
  };

  const startSession = (c: Context<Env>, user: User) => {
    purgeExpiredSessions(db);
    const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    const expires = new Date(Date.now() + SESSION_DAYS * 86400_000);
    db.query("INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)").run(sessionKey(token), user.id, now(), expires.toISOString());
    setCookie(c, SESSION_COOKIE, token, { httpOnly: true, sameSite: "Lax", path: "/", secure: !!options.secureCookies, expires });
    return token;
  };

  // Lets the Web client verify it is talking to a DDD Presenter server (not another app on the same port).
  app.get("/api/health", (c) => c.json({ service: "ddd-presenter", ok: true }));

  /** What the sign-in page offers. The user list exists only in dev-login mode (it is what that mode signs in with). */
  app.get("/api/auth/config", (c) => {
    const dev = devLoginActive(c);
    const users = dev ? (db.query("SELECT username FROM users WHERE password_hash IS NULL ORDER BY username LIMIT 100").all() as { username: string }[]).map((u) => u.username) : undefined;
    return c.json({ dev_login: dev, registration: options.registration !== "closed", proxy_auth: !!options.trustedUserHeader, users });
  });

  app.post("/api/login", async (c) => {
    const b = await body<{ username?: unknown; password?: unknown }>(c);
    const name = usernameOf(b.username);
    spendAuth(c);
    const row = db.query("SELECT id, username, password_hash FROM users WHERE username = ?").get(name) as (User & { password_hash: string | null }) | null;
    if (typeof b.password === "string" && b.password !== "") {
      if (passwordBlocked(c, name)) fail(429, "locked_out", "Too many failed sign-ins; try again in 15 minutes");
      const ok = b.password.length <= PASSWORD_MAX && (await verifyPassword(b.password, row?.password_hash));
      if (!ok || !row) {
        failedPassword(c, name);
        fail(401, "invalid_credentials", "Invalid username or password");
      }
      throttle.reset(throttleKey(c, name));
      const user = { id: row!.id, username: row!.username };
      startSession(c, user);
      return c.json({ user });
    }
    if (!devLoginActive(c)) fail(400, "invalid_request", "password is required");
    if (row?.password_hash) fail(401, "invalid_credentials", "This account has a password; sign in with it");
    const user = row ? { id: row.id, username: row.username } : createUser(name, null);
    startSession(c, user);
    return c.json({ user });
  });

  app.post("/api/register", async (c) => {
    if (options.registration === "closed") fail(403, "forbidden", "Registration is closed; ask the administrator for an account");
    const b = await body<{ username?: unknown; password?: unknown }>(c);
    const name = usernameOf(b.username);
    const password = newPassword(b.password, "password");
    spendAuth(c);
    if (db.query("SELECT 1 FROM users WHERE username = ?").get(name)) fail(409, "conflict", "That username is taken");
    const hash = await Bun.password.hash(password);
    let user: User;
    try {
      user = createUser(name, hash);
    } catch {
      return fail(409, "conflict", "That username is taken"); // registered by someone else while hashing
    }
    startSession(c, user);
    return c.json({ user }, 201);
  });

  app.post("/api/logout", (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    if (token) db.query("DELETE FROM sessions WHERE token = ?").run(sessionKey(token));
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.json({ ok: true });
  });

  const userByName = (name: string) => db.query("SELECT id, username FROM users WHERE username = ?").get(name) as User | null;

  app.use("/api/*", async (c, next) => {
    let user: User | null = null;
    const proxyUser = options.trustedUserHeader ? c.req.header(options.trustedUserHeader) : undefined;
    if (proxyUser !== undefined) {
      // Only reachable when the operator configured DDD_TRUSTED_USER_HEADER; the proxy must strip it from clients.
      const name = proxyUser.trim();
      if (!USERNAME.test(name)) fail(401, "not_logged_in", "The authenticating proxy sent an invalid user name");
      try {
        user = userByName(name) ?? createUser(name, null);
      } catch {
        user = userByName(name); // created by a concurrent request
      }
    } else {
      const token = getCookie(c, SESSION_COOKIE);
      user = token ? (db.query("SELECT u.id, u.username FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ? AND s.expires_at > ?").get(sessionKey(token), now()) as User | null) : null;
    }
    if (!user) fail(401, "not_logged_in", "Not logged in");
    c.set("user", user!);
    await next();
  });

  /** Ends every session of the signed-in user (all browsers and devices). */
  app.post("/api/logout-all", (c) => {
    const n = db.query("DELETE FROM sessions WHERE user_id = ?").run(c.get("user").id).changes;
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.json({ ok: true, sessions: n });
  });

  /** Sets or changes the password. Accounts without one (dev login / proxy users) set it without the current one. */
  app.post("/api/account/password", async (c) => {
    const user = c.get("user");
    const b = await body<{ current_password?: unknown; new_password?: unknown }>(c);
    const password = newPassword(b.new_password, "new_password");
    const row = db.query("SELECT password_hash FROM users WHERE id = ?").get(user.id) as { password_hash: string | null };
    if (row.password_hash) {
      if (passwordBlocked(c, user.username)) fail(429, "locked_out", "Too many failed attempts; try again in 15 minutes");
      const current = b.current_password;
      if (typeof current !== "string" || current.length > PASSWORD_MAX || !(await verifyPassword(current, row.password_hash))) {
        failedPassword(c, user.username);
        fail(403, "invalid_credentials", "The current password is incorrect");
      }
    }
    db.query("UPDATE users SET password_hash = ? WHERE id = ?").run(await Bun.password.hash(password), user.id);
    // Other sessions (possibly opened with the old password) end; this one stays.
    const token = getCookie(c, SESSION_COOKIE);
    db.query("DELETE FROM sessions WHERE user_id = ? AND token != ?").run(user.id, token ? sessionKey(token) : "");
    return c.json({ ok: true });
  });

  /** Usernames for adding members: everyone in dev-login mode, otherwise people who share a workspace with you. */
  app.get("/api/users", (c) => {
    const users = devLoginActive(c)
      ? db.query("SELECT username FROM users ORDER BY username LIMIT 500").all()
      : db
          .query("SELECT DISTINCT u.username FROM users u JOIN memberships m ON m.user_id = u.id WHERE m.workspace_id IN (SELECT workspace_id FROM memberships WHERE user_id = ?) ORDER BY u.username LIMIT 500")
          .all(c.get("user").id);
    return c.json({ users });
  });

  // Stateless validation: same core function as the CLI (FR-030 / FR-034 parity).
  app.post("/api/validate", async (c) => {
    const { yaml } = await body<{ yaml?: string }>(c, BODY_MODEL);
    if (typeof yaml !== "string") fail(400, "invalid_request", "yaml is required");
    checkModelSize(yaml!);
    const r = validate(yaml!);
    return c.json({ ok: r.ok, diagnostics: r.diagnostics, rules: r.analysis ? ruleUsage(r.analysis) : [] });
  });

  app.get("/api/me", (c) => {
    const user = c.get("user");
    const workspaces = db
      .query("SELECT w.id, w.name, m.role FROM workspaces w JOIN memberships m ON m.workspace_id = w.id WHERE m.user_id = ? ORDER BY w.created_at")
      .all(user.id);
    const { password_hash } = db.query("SELECT password_hash FROM users WHERE id = ?").get(user.id) as { password_hash: string | null };
    return c.json({ user: { ...user, has_password: !!password_hash }, workspaces, proxy_auth: !!options.trustedUserHeader });
  });
}
