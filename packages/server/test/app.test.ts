import { beforeEach, describe, expect, test } from "bun:test";
import { validateModelText, type ProofReport } from "@ddd/core";
import { unzipSync, strFromU8 } from "fflate";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createApp } from "../src/app.ts";
import { openDatabase } from "../src/db.ts";

const SAMPLE = readFileSync(join(import.meta.dir, "../../../examples/cleaning-platform/model.ddd.yaml"), "utf8");

let app: ReturnType<typeof createApp>;
let db: ReturnType<typeof openDatabase>;

beforeEach(() => {
  db = openDatabase(":memory:");
  app = createApp(db, { devLogin: true });
});

type Session = { cookie: string; call: (method: string, path: string, body?: unknown) => Promise<Response>; json: <T = any>(method: string, path: string, body?: unknown) => Promise<{ status: number; body: T }> };

async function login(username: string): Promise<Session> {
  const res = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username }) });
  expect(res.status).toBe(200);
  const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  const call = async (method: string, path: string, body?: unknown) =>
    app.request(path, { method, headers: { cookie, origin: "http://localhost", ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return {
    cookie,
    call,
    json: async (method, path, body) => {
      const r = await call(method, path, body);
      return { status: r.status, body: (await r.json()) as any };
    },
  };
}

async function workspaceOf(s: Session): Promise<string> {
  return (await s.json("GET", "/api/me")).body.workspaces[0].id;
}

async function newProject(s: Session, ws?: string): Promise<string> {
  const r = await s.json("POST", `/api/workspaces/${ws ?? (await workspaceOf(s))}/projects`, { name: "Cleaning" });
  expect(r.status).toBe(201);
  return r.body.id;
}

describe("auth", () => {
  test("API requires a session", async () => {
    expect((await app.request("/api/me")).status).toBe(401);
  });

  test("first login creates the user and a personal workspace", async () => {
    const s = await login("alice");
    const me = await s.json("GET", "/api/me");
    expect(me.body.user.username).toBe("alice");
    expect(me.body.workspaces).toHaveLength(1);
    expect(me.body.workspaces[0].role).toBe("owner");
  });

  test("logout invalidates the session", async () => {
    const s = await login("alice");
    await s.call("POST", "/api/logout");
    expect((await s.call("GET", "/api/me")).status).toBe(401);
  });

  test("cross-origin mutations are rejected", async () => {
    const s = await login("alice");
    const res = await app.request("/api/workspaces", {
      method: "POST",
      headers: { cookie: s.cookie, origin: "https://evil.example", "content-type": "application/json" },
      body: JSON.stringify({ name: "x" }),
    });
    expect(res.status).toBe(403);
  });
});

describe("tenant isolation (NFR-SEC-01)", () => {
  test("another tenant's workspace, projects and model are indistinguishable from missing", async () => {
    const alice = await login("alice");
    const bob = await login("bob");
    const ws = await workspaceOf(alice);
    const project = await newProject(alice);
    const paths = [
      ["GET", `/api/workspaces/${ws}`],
      ["GET", `/api/workspaces/${ws}/projects`],
      ["GET", `/api/workspaces/${ws}/members`],
      ["POST", `/api/workspaces/${ws}/projects`],
      ["GET", `/api/projects/${project}`],
      ["GET", `/api/projects/${project}/model`],
      ["PUT", `/api/projects/${project}/model`],
      ["GET", `/api/projects/${project}/versions`],
      ["GET", `/api/projects/${project}/preview`],
      ["GET", `/api/projects/${project}/export`],
      ["GET", `/api/projects/${project}/architecture-layout`],
      ["DELETE", `/api/projects/${project}`],
    ] as const;
    for (const [method, path] of paths) {
      const r = await bob.call(method, path, method === "GET" || method === "DELETE" ? undefined : { name: "x", yaml: "x", base_version: 1 });
      expect({ method, path, status: r.status }).toEqual({ method, path, status: 404 });
    }
    const missing = await bob.call("GET", `/api/projects/${crypto.randomUUID()}`);
    expect(missing.status).toBe(404);
  });
});

describe("roles", () => {
  async function team() {
    const owner = await login("owner");
    const editor = await login("editor");
    const viewer = await login("viewer");
    const ws = await workspaceOf(owner);
    expect((await owner.json("POST", `/api/workspaces/${ws}/members`, { username: "editor", role: "editor" })).status).toBe(201);
    expect((await owner.json("POST", `/api/workspaces/${ws}/members`, { username: "viewer", role: "viewer" })).status).toBe(201);
    const project = await newProject(owner, ws);
    return { owner, editor, viewer, ws, project };
  }

  test("viewer can read but not write", async () => {
    const { viewer, project } = await team();
    expect((await viewer.call("GET", `/api/projects/${project}/model`)).status).toBe(200);
    expect((await viewer.call("PUT", `/api/projects/${project}/model`, { yaml: "x", base_version: 1 })).status).toBe(403);
    expect((await viewer.call("PUT", `/api/projects/${project}/architecture-layout`, { level: "domain", base_version: 0, positions: {} })).status).toBe(403);
  });

  test("editor can edit models but not delete projects or manage members", async () => {
    const { editor, project, ws } = await team();
    expect((await editor.json("PUT", `/api/projects/${project}/model`, { yaml: SAMPLE + "\n", base_version: 1 })).status).toBe(200);
    expect((await editor.call("DELETE", `/api/projects/${project}`)).status).toBe(403);
    expect((await editor.call("POST", `/api/workspaces/${ws}/members`, { username: "viewer", role: "owner" })).status).toBe(403);
    expect((await editor.call("GET", `/api/workspaces/${ws}/audit`)).status).toBe(403);
  });

  test("the last owner cannot be demoted or removed", async () => {
    const { owner, ws } = await team();
    const me = (await owner.json("GET", "/api/me")).body.user.id;
    expect((await owner.call("PATCH", `/api/workspaces/${ws}/members/${me}`, { role: "viewer" })).status).toBe(409);
    expect((await owner.call("DELETE", `/api/workspaces/${ws}/members/${me}`)).status).toBe(409);
  });

  test("member changes, deletion and export are audited", async () => {
    const { owner, ws, project, viewer } = await team();
    const viewerId = (await viewer.json("GET", "/api/me")).body.user.id;
    await owner.call("PATCH", `/api/workspaces/${ws}/members/${viewerId}`, { role: "editor" });
    await owner.call("GET", `/api/projects/${project}/export`);
    await owner.call("DELETE", `/api/projects/${project}`);
    const log = (await owner.json("GET", `/api/workspaces/${ws}/audit`)).body.entries.map((e: any) => `${e.action}:${e.target}`);
    expect(log).toEqual([
      "project.delete:Cleaning",
      "project.export:Cleaning",
      "member.role:viewer",
      "project.create:Cleaning",
      "member.add:viewer",
      "member.add:editor",
      "workspace.create:" + ws,
    ]);
  });
});

describe("models", () => {
  test("new projects start from the sample model (FR-001)", async () => {
    const s = await login("alice");
    const project = await newProject(s);
    const m = await s.json("GET", `/api/projects/${project}/model`);
    expect(m.body.version).toBe(1);
    expect(m.body.yaml).toBe(SAMPLE);
  });

  test("stale base_version is rejected with 409 and nothing is overwritten", async () => {
    const s = await login("alice");
    const project = await newProject(s);
    const first = await s.json("PUT", `/api/projects/${project}/model`, { yaml: SAMPLE.replace("清掃", "Cleaning"), base_version: 1 });
    expect(first.body.version).toBe(2);
    const conflict = await s.json("PUT", `/api/projects/${project}/model`, { yaml: "schema_version: 1\n", base_version: 1 });
    expect(conflict.status).toBe(409);
    expect(conflict.body.current_version).toBe(2);
    expect((await s.json("GET", `/api/projects/${project}/model`)).body.yaml).toBe(SAMPLE.replace("清掃", "Cleaning"));
  });

  test("invalid drafts can be saved and return diagnostics", async () => {
    const s = await login("alice");
    const project = await newProject(s);
    const r = await s.json("PUT", `/api/projects/${project}/model`, { yaml: SAMPLE.replace("type: InvitationStatus", "type: Nope"), base_version: 1 });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(false);
    expect(r.body.diagnostics[0].code).toBe("unknown-type");
  });

  test("history and diff between versions", async () => {
    const s = await login("alice");
    const project = await newProject(s);
    await s.json("PUT", `/api/projects/${project}/model`, { yaml: SAMPLE.replace("project: cleaning-platform", "project: cleaning"), base_version: 1, message: "rename" });
    const versions = (await s.json("GET", `/api/projects/${project}/versions`)).body.versions;
    expect(versions.map((v: any) => [v.version, v.message, v.author])).toEqual([
      [2, "rename", "alice"],
      [1, "Created", "alice"],
    ]);
    const diff = (await s.json("GET", `/api/projects/${project}/diff?from=1&to=2`)).body.diff;
    expect(diff).toContain("-project: cleaning-platform\n+project: cleaning");
  });

  test("import and export round-trip (FR-033)", async () => {
    const s = await login("alice");
    const ws = await workspaceOf(s);
    const imported = await s.json("POST", `/api/workspaces/${ws}/projects`, { name: "Imported", yaml: SAMPLE });
    const res = await s.call("GET", `/api/projects/${imported.body.id}/export`);
    expect(res.headers.get("content-disposition")).toContain("Imported.ddd.yaml");
    expect(await res.text()).toBe(SAMPLE);
  });

  test("oversized models are refused", async () => {
    const s = await login("alice");
    const project = await newProject(s);
    const r = await s.call("PUT", `/api/projects/${project}/model`, { yaml: "x".repeat(1_100_000), base_version: 1 });
    expect(r.status).toBe(413);
  });
});

describe("validation parity (FR-030 / FR-034)", () => {
  test("POST /api/validate returns exactly what the CLI's core returns", async () => {
    expect((await app.request("/api/validate", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(401);
    const s = await login("alice");
    for (const text of [SAMPLE, SAMPLE.replace("error: InvalidInvitationWindow", "error: Nope"), "schema_version: 1\ncontexts: ["]) {
      const res = await s.call("POST", "/api/validate", { yaml: text });
      const body = (await res.json()) as any;
      const local = validateModelText(text);
      expect(body.ok).toBe(local.ok);
      expect(body.diagnostics).toEqual(JSON.parse(JSON.stringify(local.diagnostics)));
    }
  });
});

describe("generation preview", () => {
  test("lists files and a plan relative to the previous version", async () => {
    const s = await login("alice");
    const project = await newProject(s);
    const first = await s.json("GET", `/api/projects/${project}/preview`);
    expect(first.body.base_version).toBeNull();
    expect(first.body.files.length).toBeGreaterThan(20);
    expect(first.body.plan.every((e: any) => e.action === "create")).toBe(true);

    // Drop the revoke_invitation use case only (it is followed by the context's queries, then Staffing).
    const start = SAMPLE.indexOf("      - name: revoke_invitation");
    const end = Math.min(...["\n      - name: inspect_invitation", "\n    # 読み取り", "\n    queries:", "\n  - name: Staffing"].map((m) => SAMPLE.indexOf(m, start)).filter((i) => i > start));
    const changed = SAMPLE.slice(0, start) + SAMPLE.slice(end + 1);
    await s.json("PUT", `/api/projects/${project}/model`, { yaml: changed, base_version: 1 });
    const second = await s.json("GET", `/api/projects/${project}/preview`);
    expect(second.body.base_version).toBe(1);
    const byAction = (a: string) => second.body.plan.filter((e: any) => e.action === a).map((e: any) => e.path);
    expect(byAction("stale")).toEqual(["tests/generated/test_cleaning_staff_revoke_invitation.py"]);
    expect(byAction("update")).toContain("src/cleaning_platform/generated/cleaning_staff/application/use_cases.py");
    expect(second.body.breaking.map((b: any) => b.symbol)).toContain("RevokeInvitationUseCase");
  });

  test("the generated file paths of a version, without their contents", async () => {
    const s = await login("alice");
    const bob = await login("bob");
    const project = await newProject(s);
    const preview = await s.json("GET", `/api/projects/${project}/preview`);
    const files = await s.json("GET", `/api/projects/${project}/files?version=1`);
    expect(files).toEqual({ status: 200, body: { version: 1, paths: preview.body.files.map((f: { path: string }) => f.path) } });
    expect((await s.json("GET", `/api/projects/${project}/files`)).body.version).toBe(1);
    expect((await s.json("GET", `/api/projects/${project}/files?version=7`)).body.code).toBe("not_found");
    expect((await bob.call("GET", `/api/projects/${project}/files`)).status).toBe(404);
    await s.json("PUT", `/api/projects/${project}/model`, { yaml: SAMPLE.replace("type: InvitationStatus", "type: Nope"), base_version: 1 });
    expect((await s.json("GET", `/api/projects/${project}/files?version=2`)).body.code).toBe("invalid_model");
  });

  test("preview of an invalid model returns diagnostics", async () => {
    const s = await login("alice");
    const project = await newProject(s);
    await s.json("PUT", `/api/projects/${project}/model`, { yaml: SAMPLE.replace("type: InvitationStatus", "type: Nope"), base_version: 1 });
    const r = await s.json("GET", `/api/projects/${project}/preview`);
    expect(r.status).toBe(400);
    expect(r.body.diagnostics.length).toBeGreaterThan(0);
  });

  test("many broken drafts before a valid version do not slow every preview down", async () => {
    const s = await login("alice");
    const project = await newProject(s);
    let version = 1;
    for (let i = 0; i < 150; i++) version = (await s.json("PUT", `/api/projects/${project}/model`, { yaml: `${SAMPLE}\nbroken_${i}: [\n`, base_version: version })).body.version;
    version = (await s.json("PUT", `/api/projects/${project}/model`, { yaml: `${SAMPLE}\n# ok\n`, base_version: version })).body.version;
    await s.json("GET", `/api/projects/${project}/preview`);
    const t = performance.now();
    const again = await s.json("GET", `/api/projects/${project}/preview`);
    expect(performance.now() - t).toBeLessThan(150);
    expect(again.body).toMatchObject({ version, base_version: 1 });
  });

  test("whether a version generates is stored with it: after a restart the preview still skips broken drafts", async () => {
    const s = await login("alice");
    const project = await newProject(s);
    const broken = SAMPLE.replace("type: InvitationStatus", "type: Nope");
    await s.json("PUT", `/api/projects/${project}/model`, { yaml: broken, base_version: 1 });
    await s.json("PUT", `/api/projects/${project}/model`, { yaml: `${SAMPLE}\n# ok\n`, base_version: 2 });
    expect((await s.json("GET", `/api/projects/${project}/preview`)).body).toMatchObject({ version: 3, base_version: 1 });
    app = createApp(db, { devLogin: true });
    expect((await s.json("GET", `/api/projects/${project}/preview?version=2`)).status).toBe(400);
    expect(db.query("SELECT version, ok FROM version_artifacts WHERE project_id = ? AND kind = 'generates' ORDER BY version").all(project)).toEqual([
      { version: 1, ok: 1 },
      { version: 2, ok: 0 },
      { version: 3, ok: 1 },
    ]);
    expect((await s.json("GET", `/api/projects/${project}/preview`)).body).toMatchObject({ version: 3, base_version: 1 });
  });

  test("zip download contains the model, generated files and manifest", async () => {
    const s = await login("alice");
    const project = await newProject(s);
    const res = await s.call("GET", `/api/projects/${project}/preview.zip`);
    expect(res.headers.get("content-type")).toBe("application/zip");
    const files = unzipSync(new Uint8Array(await res.arrayBuffer()));
    expect(strFromU8(files["model.ddd.yaml"]!)).toBe(SAMPLE);
    expect(Object.keys(files)).toContain("src/cleaning_platform/generated/model_manifest.json");
  });
});

describe("layout", () => {
  test("positions of the domain diagram are its own level of the architecture layout, apart from the model and sanitized", async () => {
    const s = await login("alice");
    const project = await newProject(s);
    const url = `/api/projects/${project}/architecture-layout`;
    const saved = await s.json("PUT", url, { level: "domain", base_version: 0, positions: { "CleaningStaff/CleaningStaffInvitation": { x: 10.4, y: 20 }, bad: { x: "no" } } });
    expect(saved.body).toEqual({ version: 1, positions: { "CleaningStaff/CleaningStaffInvitation": { x: 10, y: 20 } } });
    expect((await s.json("GET", url)).body.levels).toEqual({ domain: { version: 1, positions: { "CleaningStaff/CleaningStaffInvitation": { x: 10, y: 20 } } } });
    expect((await s.json("GET", `/api/projects/${project}/model`)).body.version).toBe(1);
  });

  test("the old domain-diagram endpoint is gone", async () => {
    const s = await login("alice");
    const project = await newProject(s);
    expect((await s.call("GET", `/api/projects/${project}/layout`)).status).toBe(404);
    expect((await s.call("PUT", `/api/projects/${project}/layout`, { positions: {} })).status).toBe(404);
  });
});

describe("architecture layout", () => {
  const url = (p: string) => `/api/projects/${p}/architecture-layout`;

  test("positions per level with optimistic concurrency, sanitized, apart from the model", async () => {
    const s = await login("alice");
    const project = await newProject(s);
    expect((await s.json("GET", url(project))).body).toEqual({ levels: {} });
    const first = await s.json("PUT", url(project), { level: "containers", base_version: 0, positions: { "ctr:http-api": { x: 10.6, y: -20 }, bad: { x: "no" }, worse: null } });
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ version: 1, positions: { "ctr:http-api": { x: 11, y: -20 } } });
    // Another level has its own version: no conflict with the containers level.
    expect((await s.json("PUT", url(project), { level: "context:CleaningStaff", base_version: 0, positions: { "cmp:CleaningStaff/agg:X": { x: 1, y: 2 } } })).body.version).toBe(1);
    // A stale base version is a conflict that returns the current positions.
    const stale = await s.json("PUT", url(project), { level: "containers", base_version: 0, positions: {} });
    expect(stale.status).toBe(409);
    expect(stale.body.current_version).toBe(1);
    expect(stale.body.positions).toEqual({ "ctr:http-api": { x: 11, y: -20 } });
    // Saving the same positions again keeps the version.
    expect((await s.json("PUT", url(project), { level: "containers", base_version: 1, positions: { "ctr:http-api": { x: 11, y: -20 } } })).body.version).toBe(1);
    expect((await s.json("PUT", url(project), { level: "containers", base_version: 1, positions: { "ctr:http-api": { x: 50, y: 60 } } })).body.version).toBe(2);
    const all = await s.json("GET", url(project));
    expect(all.body.levels).toEqual({
      containers: { version: 2, positions: { "ctr:http-api": { x: 50, y: 60 } } },
      "context:CleaningStaff": { version: 1, positions: { "cmp:CleaningStaff/agg:X": { x: 1, y: 2 } } },
    });
    expect((await s.json("GET", `/api/projects/${project}/model`)).body.version).toBe(1);
  });

  test("bad levels and missing fields are rejected; size limits", async () => {
    const s = await login("alice");
    const project = await newProject(s);
    for (const level of ["", "Context:X", "context:", "context:1x", "context:a-b", "context:" + "a".repeat(101), 5, "../system"]) {
      expect((await s.call("PUT", url(project), { level, base_version: 0, positions: {} })).status).toBe(400);
    }
    expect((await s.call("PUT", url(project), { level: "system", positions: {} })).status).toBe(400);
    expect((await s.call("PUT", url(project), { level: "system", base_version: 0 })).status).toBe(400);
    expect((await s.call("PUT", url(project), { level: "system", base_version: 0, positions: [] })).status).toBe(400);
    const many = Object.fromEntries(Array.from({ length: 5001 }, (_, i) => [`e${i}`, { x: i, y: i }]));
    expect((await s.call("PUT", url(project), { level: "system", base_version: 0, positions: many })).status).toBe(413);
    const huge = { level: "system", base_version: 0, positions: { a: { x: 1, y: 1, pad: "x".repeat(1_100_000) } } };
    expect((await s.call("PUT", url(project), huge)).status).toBe(413);
  });

  test("another tenant gets 404, a viewer reads but cannot write (403)", async () => {
    const owner = await login("owner");
    const viewer = await login("viewer");
    const bob = await login("bob");
    const ws = await workspaceOf(owner);
    expect((await owner.json("POST", `/api/workspaces/${ws}/members`, { username: "viewer", role: "viewer" })).status).toBe(201);
    const project = await newProject(owner, ws);
    await owner.json("PUT", url(project), { level: "system", base_version: 0, positions: { "ctx:A": { x: 1, y: 1 } } });
    expect((await viewer.json("GET", url(project))).body.levels.system.version).toBe(1);
    expect((await viewer.call("PUT", url(project), { level: "system", base_version: 1, positions: {} })).status).toBe(403);
    expect((await bob.call("GET", url(project))).status).toBe(404);
    expect((await bob.call("PUT", url(project), { level: "system", base_version: 1, positions: {} })).status).toBe(404);
    expect((await app.request(url(project))).status).toBe(401);
  });
});

describe("review answers", () => {
  const url = (p: string) => `/api/projects/${p}/review`;
  const id = "tenancy:read-other:CleaningStaff.CleaningStaffInvitation";

  test("an answer with a note and who gave it; changing and clearing it", async () => {
    const s = await login("alice");
    const project = await newProject(s);
    expect((await s.json("GET", url(project))).body).toEqual({ answers: {} });
    const put = await s.json("PUT", url(project), { question_id: id, answer: "no", note: "他社の招待は見せない", text: "ある組織のユーザーは…" });
    expect(put.status).toBe(200);
    expect(put.body.by).toBe("alice");
    let all = (await s.json("GET", url(project))).body.answers;
    expect(all[id]).toMatchObject({ answer: "no", note: "他社の招待は見せない", text: "ある組織のユーザーは…", by: "alice" });
    await s.json("PUT", url(project), { question_id: id, answer: "yes" });
    all = (await s.json("GET", url(project))).body.answers;
    expect(all[id]).toMatchObject({ answer: "yes", note: "" });
    // A note alone is kept (a question to come back to); nothing at all removes the row.
    await s.json("PUT", url(project), { question_id: id, answer: null, note: "営業に確認する" });
    expect((await s.json("GET", url(project))).body.answers[id]).toMatchObject({ answer: null, note: "営業に確認する" });
    await s.json("PUT", url(project), { question_id: id, answer: null, note: "  " });
    expect((await s.json("GET", url(project))).body.answers).toEqual({});
    // The model is untouched.
    expect((await s.json("GET", `/api/projects/${project}/model`)).body.version).toBe(1);
  });

  test("bad input is rejected; long notes are cut", async () => {
    const s = await login("alice");
    const project = await newProject(s);
    for (const question_id of ["", "nocolon", "Tenancy:x", "a:" + "x".repeat(301), "a:with space", 5, undefined]) {
      expect((await s.call("PUT", url(project), { question_id, answer: "yes" })).status).toBe(400);
    }
    for (const answer of ["maybe", "はい", true, 1, undefined]) expect((await s.call("PUT", url(project), { question_id: id, answer })).status).toBe(400);
    expect((await s.call("PUT", url(project), { question_id: id, answer: "yes", note: 5 })).status).toBe(400);
    expect((await s.call("PUT", url(project), { question_id: id, answer: "yes", text: {} })).status).toBe(400);
    await s.json("PUT", url(project), { question_id: id, answer: "yes", note: "x".repeat(5000) });
    expect((await s.json("GET", url(project))).body.answers[id].note).toHaveLength(2000);
  });

  test("another tenant gets 404, a viewer reads but cannot answer (403), answers go with the project", async () => {
    const owner = await login("owner");
    const viewer = await login("viewer");
    const bob = await login("bob");
    const ws = await workspaceOf(owner);
    expect((await owner.json("POST", `/api/workspaces/${ws}/members`, { username: "viewer", role: "viewer" })).status).toBe(201);
    const project = await newProject(owner, ws);
    await owner.json("PUT", url(project), { question_id: id, answer: "no" });
    expect((await viewer.json("GET", url(project))).body.answers[id].answer).toBe("no");
    expect((await viewer.call("PUT", url(project), { question_id: id, answer: "yes" })).status).toBe(403);
    expect((await bob.call("GET", url(project))).status).toBe(404);
    expect((await bob.call("PUT", url(project), { question_id: id, answer: "yes" })).status).toBe(404);
    expect((await app.request(url(project))).status).toBe(401);
    expect((await owner.call("DELETE", `/api/projects/${project}`)).status).toBeLessThan(300);
    expect(db.query("SELECT COUNT(*) AS n FROM review_answers").get()).toEqual({ n: 0 });
  });
});

describe("proofs", () => {
  test("the stored version is verified with Z3 (once per version); a viewer may read; another tenant gets 404", async () => {
    const owner = await login("owner");
    const bob = await login("bob");
    const project = await newProject(owner);
    const r = await owner.json("GET", `/api/projects/${project}/proofs`);
    expect(r.status).toBe(200);
    expect(r.body.version).toBe(1);
    expect(r.body.report.results.length).toBeGreaterThan(0);
    expect(r.body.report.assumptions.length).toBeGreaterThan(0);
    // Same version: the same report (cached), ids usable as review question ids.
    const again = await owner.json("GET", `/api/projects/${project}/proofs?version=1`);
    expect(again.body.report.elapsedMs).toBe(r.body.report.elapsedMs);
    for (const x of r.body.report.results as { id: string }[]) expect(/^[a-z]+:[\x21-\x7e]{1,300}$/.test(x.id)).toBe(true);
    expect((await owner.call("GET", `/api/projects/${project}/proofs?version=0`)).status).toBe(400);
    expect((await owner.call("GET", `/api/projects/${project}/proofs?version=9`)).status).toBe(404);
    expect((await bob.call("GET", `/api/projects/${project}/proofs`)).status).toBe(404);
  }, 60_000);

  test("a proof still running is answered 202 \"running\"; asking again returns the report", async () => {
    app = createApp(db, { devLogin: true, proofs: { waitMs: 0 } });
    const s = await login("alice");
    const project = await newProject(s);
    const first = await s.json("GET", `/api/projects/${project}/proofs`);
    expect(first).toEqual({ status: 202, body: { version: 1, report: null, reason: "running" } });
    let r = first;
    for (let i = 0; i < 100 && r.status === 202; i++) {
      await Bun.sleep(100);
      r = await s.json("GET", `/api/projects/${project}/proofs`);
    }
    expect(r.status).toBe(200);
    expect(r.body.report.results.length).toBeGreaterThan(0);
  }, 60_000);

  const report = { results: [], runs: [], assumptions: [], solver: "fake", elapsedMs: 1 } as unknown as ProofReport;
  /** A verifier that answers when the test says so. */
  function controlled() {
    const calls: { resolve: (r: ProofReport) => void; reject: (e: Error) => void }[] = [];
    const verify = () => new Promise<ProofReport>((resolve, reject) => calls.push({ resolve, reject }));
    return { calls, verify };
  }

  test("a failed proof is not kept: asking again runs it again", async () => {
    const v = controlled();
    app = createApp(db, { devLogin: true, proofs: { verify: v.verify, waitMs: 1000 } });
    const s = await login("alice");
    const project = await newProject(s);
    const first = s.json("GET", `/api/projects/${project}/proofs`);
    while (!v.calls.length) await Bun.sleep(1);
    v.calls[0]!.reject(new Error("wasm trap"));
    expect((await first).body).toEqual({ version: 1, report: null, reason: "failed" });
    const second = s.json("GET", `/api/projects/${project}/proofs`);
    while (v.calls.length < 2) await Bun.sleep(1);
    v.calls[1]!.resolve(report);
    expect((await second).body.report).toEqual(report);
  });

  test("a proof over the time budget answers \"timeout\" without starting a second job; its late report is kept", async () => {
    const v = controlled();
    app = createApp(db, { devLogin: true, proofs: { verify: v.verify, waitMs: 1000, budgetMs: 20 } });
    const s = await login("alice");
    const project = await newProject(s);
    expect((await s.json("GET", `/api/projects/${project}/proofs`)).body).toEqual({ version: 1, report: null, reason: "timeout" });
    expect((await s.json("GET", `/api/projects/${project}/proofs`)).body.reason).toBe("timeout");
    expect(v.calls).toHaveLength(1);
    v.calls[0]!.resolve(report);
    await Bun.sleep(5);
    expect((await s.json("GET", `/api/projects/${project}/proofs`)).body.report).toEqual(report);
    expect(v.calls).toHaveLength(1);
  });

  test("one proof per project at a time, and a bounded queue across projects", async () => {
    const v = controlled();
    app = createApp(db, { devLogin: true, proofs: { verify: v.verify, waitMs: 0, queue: 0 } });
    const s = await login("alice");
    const project = await newProject(s);
    const other = await newProject(s);
    await s.json("PUT", `/api/projects/${project}/model`, { yaml: `${SAMPLE}\n# v2\n`, base_version: 1 });
    await s.json("PUT", `/api/projects/${other}/model`, { yaml: `${SAMPLE}\n# other\n`, base_version: 1 });
    expect((await s.json("GET", `/api/projects/${project}/proofs?version=1`)).status).toBe(202);
    const busy = await s.json("GET", `/api/projects/${project}/proofs?version=2`);
    expect(busy).toMatchObject({ status: 429, body: { version: 2, report: null, reason: "busy", code: "busy" } });
    expect((await s.json("GET", `/api/projects/${other}/proofs?version=2`)).body.reason).toBe("busy");
    while (!v.calls.length) await Bun.sleep(1);
    v.calls[0]!.resolve(report);
    await Bun.sleep(5);
    expect((await s.json("GET", `/api/projects/${project}/proofs?version=2`)).status).toBe(202);
    expect(v.calls).toHaveLength(2);
  });

  test("a report cut short is shown but not kept: asking again proves the version again", async () => {
    const v = controlled();
    const limits: { deadlineMs: number; aborted: boolean }[] = [];
    app = createApp(db, {
      devLogin: true,
      proofs: {
        verify: (_analysis, l) => {
          limits.push({ deadlineMs: l.deadlineMs, aborted: l.signal.aborted });
          return v.verify();
        },
        waitMs: 1000,
        budgetMs: 5000,
      },
    });
    const s = await login("alice");
    const project = await newProject(s);
    const partial = { ...report, partial: true } as ProofReport;
    const first = s.json("GET", `/api/projects/${project}/proofs`);
    while (!v.calls.length) await Bun.sleep(1);
    v.calls[0]!.resolve(partial);
    expect((await first).body).toEqual({ version: 1, report: partial });
    expect(limits).toEqual([{ deadlineMs: 5000, aborted: false }]);
    const second = s.json("GET", `/api/projects/${project}/proofs`);
    while (v.calls.length < 2) await Bun.sleep(1);
    v.calls[1]!.resolve(report);
    expect((await second).body.report).toEqual(report);
  });

  test("a report belongs to the model text: the same text in another project or version is not proved again", async () => {
    const v = controlled();
    app = createApp(db, { devLogin: true, proofs: { verify: v.verify, waitMs: 1000 } });
    const s = await login("alice");
    const project = await newProject(s);
    const first = s.json("GET", `/api/projects/${project}/proofs`);
    while (!v.calls.length) await Bun.sleep(1);
    v.calls[0]!.resolve(report);
    await first;
    const other = await newProject(s);
    expect((await s.json("GET", `/api/projects/${other}/proofs`)).body).toEqual({ version: 1, report });
    await s.json("PUT", `/api/projects/${project}/model`, { yaml: `${SAMPLE}\n# only a comment\n`, base_version: 1 });
    await s.json("PUT", `/api/projects/${project}/model`, { yaml: SAMPLE, base_version: 2 });
    expect((await s.json("GET", `/api/projects/${project}/proofs?version=3`)).body).toEqual({ version: 3, report });
    expect(v.calls).toHaveLength(1);
  });

  test("a stored report outlives the server: after a restart the same text, in any version, is not proved again", async () => {
    const v = controlled();
    app = createApp(db, { devLogin: true, proofs: { verify: v.verify, waitMs: 1000 } });
    const s = await login("alice");
    const project = await newProject(s);
    const first = s.json("GET", `/api/projects/${project}/proofs`);
    while (!v.calls.length) await Bun.sleep(1);
    v.calls[0]!.resolve(report);
    await first;
    await s.json("PUT", `/api/projects/${project}/model`, { yaml: `${SAMPLE}\n# only a comment\n`, base_version: 1 });
    await s.json("PUT", `/api/projects/${project}/model`, { yaml: SAMPLE, base_version: 2 });
    const restarted = controlled();
    app = createApp(db, { devLogin: true, proofs: { verify: restarted.verify, waitMs: 0 } });
    expect((await s.json("GET", `/api/projects/${project}/proofs?version=1`)).body).toEqual({ version: 1, report });
    expect((await s.json("GET", `/api/projects/${project}/proofs?version=3`)).body).toEqual({ version: 3, report });
    expect((await s.json("GET", `/api/projects/${project}/proofs?version=2`)).status).toBe(202);
    expect(restarted.calls).toHaveLength(1);
  });

  test("a report made by another verifier version is not used", async () => {
    const v = controlled();
    app = createApp(db, { devLogin: true, proofs: { verify: v.verify, waitMs: 1000 } });
    const s = await login("alice");
    const project = await newProject(s);
    const first = s.json("GET", `/api/projects/${project}/proofs`);
    while (!v.calls.length) await Bun.sleep(1);
    v.calls[0]!.resolve(report);
    await first;
    db.query("UPDATE version_artifacts SET producer = '@ddd/verify 0.0.0' WHERE kind = 'proof'").run();
    const second = s.json("GET", `/api/projects/${project}/proofs`);
    while (v.calls.length < 2) await Bun.sleep(1);
    v.calls[1]!.resolve(report);
    expect((await second).body).toEqual({ version: 1, report });
  });

  test("an invalid model gets no report", async () => {
    const s = await login("alice");
    const project = await newProject(s);
    await s.json("PUT", `/api/projects/${project}/model`, { yaml: "schema_version: 1\nproject: x\ncontexts: 5\n", base_version: 1 });
    const r = await s.json("GET", `/api/projects/${project}/proofs`);
    expect(r.body).toEqual({ version: 2, report: null, reason: "invalid" });
  });
});

describe("health", () => {
  test("is public and identifies the service", async () => {
    const res = await app.request("/api/health");
    expect(await res.json()).toEqual({ service: "ddd-presenter", ok: true });
  });
});

describe("discovery board", () => {
  const board = (text: string) => ({ version: 1, frames: [], connectors: [], items: [{ id: "e1", kind: "event", text, x: 10, y: 20, w: 160, h: 100 }] });

  test("a project can hold several boards; the main one always exists and cannot be deleted", async () => {
    const s = await login("multi");
    const project = await newProject(s);
    expect((await s.json("GET", `/api/projects/${project}/boards`)).body.boards).toEqual([expect.objectContaining({ id: "main", name: "メイン", stickies: 0 })]);
    await s.json("PUT", `/api/projects/${project}/boards/main`, { base_version: 0, board: board("招待が送られた") });
    const created = await s.json("POST", `/api/projects/${project}/boards`, { name: "支払いワークショップ" });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    expect((await s.json("GET", `/api/projects/${project}/boards/${id}`)).body).toMatchObject({ id, name: "支払いワークショップ", version: 0, board: { items: [] } });
    const saved = await s.json("PUT", `/api/projects/${project}/boards/${id}`, { base_version: 0, board: board("支払われた") });
    expect(saved.body.version).toBe(1);
    expect((await s.json("GET", `/api/projects/${project}/boards/main`)).body.board.items[0].text).toBe("招待が送られた"); // boards are independent
    expect((await s.json("PATCH", `/api/projects/${project}/boards/${id}`, { name: "支払い" })).body.name).toBe("支払い");
    const list = (await s.json("GET", `/api/projects/${project}/boards`)).body.boards;
    expect(list.map((b: any) => [b.id, b.name, b.stickies])).toEqual([["main", "メイン", 1], [id, "支払い", 1]]);
    expect((await s.json("DELETE", `/api/projects/${project}/boards/main`)).status).toBe(400);
    expect((await s.json("DELETE", `/api/projects/${project}/boards/${id}`)).status).toBe(200);
    expect((await s.json("GET", `/api/projects/${project}/boards/${id}`)).status).toBe(404);
    expect((await s.json("PUT", `/api/projects/${project}/boards/nope`, { base_version: 0, board: board("x") })).status).toBe(404);
    const stranger = await login("stranger2");
    expect((await stranger.json("GET", `/api/projects/${project}/boards`)).status).toBe(404);
  });

  test("starts empty, saves with optimistic concurrency and normalizes input", async () => {
    const s = await login("alice");
    const project = await newProject(s);
    const first = await s.json("GET", `/api/projects/${project}/boards/main`);
    expect(first.body).toMatchObject({ version: 0, board: { items: [], frames: [], connectors: [] } });
    const saved = await s.json("PUT", `/api/projects/${project}/boards/main`, { base_version: 0, board: { ...board("招待が送られた"), junk: 1, items: [...board("招待が送られた").items, { id: "x", kind: "bogus" }] } });
    expect(saved.body.version).toBe(1);
    expect(saved.body.board.items).toHaveLength(1);
    const conflict = await s.json("PUT", `/api/projects/${project}/boards/main`, { base_version: 0, board: board("上書き") });
    expect(conflict.status).toBe(409);
    expect(conflict.body.current_version).toBe(1);
    expect(conflict.body.board.items[0].text).toBe("招待が送られた");
    const again = await s.json("GET", `/api/projects/${project}/boards/main`);
    expect(again.body.updated_by).toBe("alice");
    // Saving the board never touches the model.
    expect((await s.json("GET", `/api/projects/${project}/model`)).body.version).toBe(1);
  });

  test("viewers can read but not write; other tenants get 404", async () => {
    const owner = await login("owner");
    const viewer = await login("viewer");
    const stranger = await login("stranger");
    const ws = await workspaceOf(owner);
    await owner.json("POST", `/api/workspaces/${ws}/members`, { username: "viewer", role: "viewer" });
    const project = await newProject(owner, ws);
    expect((await viewer.call("GET", `/api/projects/${project}/boards/main`)).status).toBe(200);
    expect((await viewer.call("PUT", `/api/projects/${project}/boards/main`, { base_version: 0, board: board("x") })).status).toBe(403);
    expect((await stranger.call("GET", `/api/projects/${project}/boards/main`)).status).toBe(404);
    expect((await stranger.call("PUT", `/api/projects/${project}/boards/main`, { base_version: 0, board: board("x") })).status).toBe(404);
  });

  test("votes and comments belong to whoever is signed in", async () => {
    const alice = await login("alice");
    const bob = await login("bob");
    const project = await newProject(alice);
    await alice.json("POST", `/api/workspaces/${await workspaceOf(alice)}/members`, { username: "bob", role: "editor" });
    const sticky = (extra: Record<string, unknown>) => ({ version: 1, frames: [], connectors: [], items: [{ id: "e1", kind: "event", text: "招待が送られた", x: 0, y: 0, w: 160, h: 100, ...extra }] });
    const put = async (s: Session, b: unknown) => {
      const current = (await s.json("GET", `/api/projects/${project}/boards/main`)).body.version;
      return s.json("PUT", `/api/projects/${project}/boards/main`, { base_version: current, board: b });
    };
    const comment = { id: "c1", author: "bob", text: "本当？", at: "2026-01-01T00:00:00Z" };
    const saved = await put(alice, sticky({ votes: ["alice"], comments: [comment] }));
    expect(saved.status).toBe(200);
    expect(saved.body.board.items[0].comments[0].author).toBe("alice");
    expect((await put(alice, sticky({ votes: ["alice", "bob"], comments: saved.body.board.items[0].comments }))).status).toBe(403);
    expect((await put(alice, sticky({ votes: ["alice", "alice", "alice", "alice"], comments: saved.body.board.items[0].comments }))).status).toBe(403);
    const withBob = await put(bob, sticky({ votes: ["alice", "bob"], comments: [...saved.body.board.items[0].comments, { id: "c2", author: "bob", text: "はい", at: "2026-01-02T00:00:00Z" }] }));
    expect(withBob.status).toBe(200);
    const bobs = withBob.body.board.items[0].comments;
    expect((await put(alice, sticky({ votes: ["alice"], comments: bobs }))).status).toBe(403);
    expect((await put(alice, sticky({ votes: ["alice", "bob"], comments: [bobs[0], { ...bobs[1], text: "いいえ" }] }))).status).toBe(403);
    expect((await put(alice, sticky({ votes: ["alice", "bob"], comments: [bobs[0]] }))).status).toBe(403);
    expect((await put(alice, sticky({ votes: ["bob"], comments: bobs }))).status).toBe(200);
    expect((await put(alice, { version: 1, frames: [], connectors: [], items: [] })).status).toBe(200);
  });

  test("raising the votes per person and voting past the old limit take two saves", async () => {
    const alice = await login("alice");
    const project = await newProject(alice);
    const put = async (b: unknown) => {
      const current = (await alice.json("GET", `/api/projects/${project}/boards/main`)).body.version;
      return alice.json("PUT", `/api/projects/${project}/boards/main`, { base_version: current, board: b });
    };
    const withVotes = (n: number, votesPerPerson?: number) => ({
      version: 1,
      frames: [],
      connectors: [],
      items: [{ id: "e1", kind: "event", text: "招待が送られた", x: 0, y: 0, w: 160, h: 100, votes: Array(n).fill("alice") }],
      ...(votesPerPerson ? { workshop: { phase: "chaotic", votesPerPerson } } : {}),
    });
    expect((await put(withVotes(3))).status).toBe(200);
    expect((await put(withVotes(20, 20))).status).toBe(403);
    expect((await put(withVotes(3, 20))).status).toBe(200);
    expect((await put(withVotes(20, 20))).status).toBe(200);
    expect((await put(withVotes(20, 2))).status).toBe(200);
    expect((await put(withVotes(21, 20))).status).toBe(403);
  });

  test("rejects invalid and oversized boards", async () => {
    const s = await login("alice");
    const project = await newProject(s);
    expect((await s.call("PUT", `/api/projects/${project}/boards/main`, { base_version: 0, board: "nope" })).status).toBe(400);
    expect((await s.call("PUT", `/api/projects/${project}/boards/main`, { base_version: 0, board: board("x".repeat(2_100_000)) })).status).toBe(413);
  });
});
