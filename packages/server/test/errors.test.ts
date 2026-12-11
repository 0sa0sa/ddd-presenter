import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createApp } from "../src/app.ts";
import { openDatabase } from "../src/db.ts";
import { ERROR_CODES } from "../src/http.ts";

const SAMPLE = readFileSync(join(import.meta.dir, "../../../examples/cleaning-platform/model.ddd.yaml"), "utf8");
const CODES = new Set<string>(ERROR_CODES);

function setup(options: Parameters<typeof createApp>[1] = {}) {
  const app = createApp(openDatabase(":memory:"), { devLogin: true, proofs: { enabled: false }, ...options });
  const send = (method: string, path: string, opts: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
    app.request(path, {
      method,
      headers: { origin: "http://localhost", "content-type": "application/json", ...(opts.cookie ? { cookie: opts.cookie } : {}), ...opts.headers },
      body: opts.body === undefined ? undefined : typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body),
    });
  const login = async (username: string) => {
    const res = await send("POST", "/api/login", { body: { username } });
    const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
    const json = async (method: string, path: string, body?: unknown) => {
      const r = await send(method, path, { cookie, body });
      return { status: r.status, body: (await r.json()) as any };
    };
    const ws = (await json("GET", "/api/me")).body.workspaces[0].id as string;
    const project = (await json("POST", `/api/workspaces/${ws}/projects`, { name: "P" })).body.id as string;
    return { cookie, json, ws, project };
  };
  return { app, send, login };
}

/** Asserts an error response's body is `{ error, code }` with a known code, and returns the code. */
async function codeOf(res: Response): Promise<string> {
  expect(res.status).toBeGreaterThanOrEqual(400);
  const body = (await res.json()) as { error?: unknown; code?: unknown };
  expect(typeof body.error).toBe("string");
  expect(CODES.has(body.code as string)).toBe(true);
  return body.code as string;
}

describe("error bodies carry a stable code", () => {
  test("every route's errors (no session, a stranger, a viewer, an empty body) have a code from the list", async () => {
    const { app } = setup();
    const routes = app.routes.filter((r) => r.path.startsWith("/api/") && ["GET", "POST", "PUT", "PATCH", "DELETE"].includes(r.method));
    expect(routes.length).toBeGreaterThan(40);
    const seen = new Set<string>();
    let errors = 0;
    for (const route of routes) {
      const { send, login } = setup();
      const owner = await login("owner");
      const viewer = await login("viewer");
      await owner.json("POST", `/api/workspaces/${owner.ws}/members`, { username: "viewer", role: "viewer" });
      const path = (ws: string, project: string) =>
        route.path.replace(":projectId", project).replace(":wsId", ws).replace(/:[A-Za-z]+/g, "nope");
      const attempts = [
        send(route.method, path(owner.ws, owner.project), { body: route.method === "GET" || route.method === "DELETE" ? undefined : {} }),
        send(route.method, path("nope", "nope"), { cookie: owner.cookie, body: route.method === "GET" || route.method === "DELETE" ? undefined : {} }),
        send(route.method, path(owner.ws, owner.project), { cookie: viewer.cookie, body: route.method === "GET" || route.method === "DELETE" ? undefined : {} }),
        send(route.method, path(owner.ws, owner.project), { cookie: owner.cookie, body: route.method === "GET" || route.method === "DELETE" ? undefined : {} }),
      ];
      for (const res of await Promise.all(attempts)) {
        if (res.status < 400) continue;
        errors++;
        seen.add(await codeOf(res));
      }
    }
    expect(errors).toBeGreaterThan(100);
    for (const c of ["not_logged_in", "not_found", "forbidden", "invalid_request"]) expect(seen).toContain(c);
  }, 60_000);

  test("each kind of failure has its own code", async () => {
    const { send, login } = setup({ registration: "open" });
    expect((await send("POST", "/api/register", { body: { username: "carol", password: "correct horse" } })).status).toBe(201);
    expect(await codeOf(await send("POST", "/api/login", { body: { username: "carol", password: "wrong password" } }))).toBe("invalid_credentials");
    const s = await login("alice");
    expect(await codeOf(await send("GET", "/api/me"))).toBe("not_logged_in");
    expect(await codeOf(await send("GET", "/api/no-such-route", { cookie: s.cookie }))).toBe("not_found");
    expect(await codeOf(await send("POST", "/api/workspaces", { cookie: s.cookie, body: "not json" }))).toBe("invalid_request");
    expect(await codeOf(await send("POST", "/api/workspaces", { cookie: s.cookie, body: { name: "w" }, headers: { origin: "https://evil.example" } }))).toBe("forbidden");
    expect(await codeOf(await send("GET", "/api/health", { headers: { host: "evil.example" } }))).toBe("forbidden");
    expect(await codeOf(await send("PUT", `/api/projects/${s.project}/model`, { cookie: s.cookie, body: { yaml: "x".repeat(1_100_000), base_version: 1 } }))).toBe("model_too_large");
    expect(await codeOf(await send("PUT", `/api/projects/${s.project}/model`, { cookie: s.cookie, body: { yaml: SAMPLE, base_version: 0 } }))).toBe("conflict");
    expect(await codeOf(await send("POST", `/api/projects/${s.project}/assist/inline`, { cookie: s.cookie, body: { yaml: SAMPLE, offset: 0 } }))).toBe("ai_disabled");
    await s.json("PUT", `/api/projects/${s.project}/model`, { yaml: "schema_version: 1\nproject: x\ncontexts: 5\n", base_version: 1 });
    expect(await codeOf(await send("GET", `/api/projects/${s.project}/preview`, { cookie: s.cookie }))).toBe("invalid_model");
    const tooMany = { version: 1, frames: [], connectors: [], items: Array.from({ length: 3001 }, (_, i) => ({ id: `i${i}`, kind: "event", text: "x", x: 0, y: 0, w: 1, h: 1 })) };
    expect(await codeOf(await send("PUT", `/api/projects/${s.project}/boards/main`, { cookie: s.cookie, body: { base_version: 0, board: tooMany } }))).toBe("board_limit");
  });

  test("every fail() call in the server names a code from the list", () => {
    const dir = join(import.meta.dir, "../src");
    const files = readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith(".ts"));
    let calls = 0;
    for (const f of files) {
      const text = readFileSync(join(dir, String(f)), "utf8");
      for (const m of text.matchAll(/(?<![.\w])fail\((\d{3}), ([^,]*),/g)) {
        calls++;
        expect({ file: String(f), code: m[2] }).toEqual({ file: String(f), code: expect.stringMatching(new RegExp(`^"(${ERROR_CODES.join("|")})"$`)) });
      }
      expect(text.match(/c\.json\(\{\s*error:/g) ?? []).toEqual([]);
    }
    expect(calls).toBeGreaterThan(80);
  });
});
