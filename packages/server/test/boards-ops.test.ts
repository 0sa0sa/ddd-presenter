import { beforeEach, describe, expect, test } from "bun:test";
import { createApp } from "../src/app.ts";
import { openDatabase } from "../src/db.ts";

let app: ReturnType<typeof createApp>;

beforeEach(() => {
  app = createApp(openDatabase(":memory:"), { devLogin: true });
});

async function login(username: string) {
  const res = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username }) });
  expect(res.status).toBe(200);
  const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  return async (method: string, path: string, body?: unknown) => {
    const r = await app.request(path, { method, headers: { cookie, origin: "http://localhost", ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: (await r.json()) as any };
  };
}
type Call = Awaited<ReturnType<typeof login>>;

/** alice's project with one sticky on the main board; bob is an editor of it. */
async function setup() {
  const alice = await login("alice");
  const bob = await login("bob");
  const ws = (await alice("GET", "/api/me")).body.workspaces[0].id;
  await alice("POST", `/api/workspaces/${ws}/members`, { username: "bob", role: "editor" });
  const project = (await alice("POST", `/api/workspaces/${ws}/projects`, { name: "Cleaning" })).body.id as string;
  const url = `/api/projects/${project}/boards/main`;
  const ops = (who: Call, list: unknown) => who("POST", `${url}/ops`, { ops: list });
  expect((await ops(alice, [{ kind: "add", coll: "items", value: { id: "e1", kind: "event", text: "招待が送られた", x: 0, y: 0, w: 160, h: 100 } }])).status).toBe(200);
  return { alice, bob, ws, url, ops };
}

describe("board operations over HTTP", () => {
  test("two people voting at the same moment both succeed and both votes are kept", async () => {
    const { alice, bob, url, ops } = await setup();
    const [a, b] = await Promise.all([ops(alice, [{ kind: "vote", id: "e1", count: 1 }]), ops(bob, [{ kind: "vote", id: "e1", count: 1 }])]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const now = (await alice("GET", url)).body;
    expect(now.board.items[0].votes.sort()).toEqual(["alice", "bob"]);
    expect(now.version).toBe(3);
  });

  test("votes and comments are stamped with the signed-in user; other people's comments cannot be removed", async () => {
    const { alice, bob, ops } = await setup();
    const r = await ops(alice, [{ kind: "comment", id: "e1", comment: { id: "c1", text: "本当？", at: "2026-01-01T00:00:00Z", author: "bob" } }]);
    expect(r.body.board.items[0].comments[0].author).toBe("alice");
    expect((await ops(bob, [{ kind: "uncomment", id: "e1", commentId: "c1" }])).status).toBe(403);
    expect((await ops(bob, [{ kind: "vote", id: "e1", count: 4 }])).status).toBe(403);
    expect((await ops(alice, [{ kind: "uncomment", id: "e1", commentId: "c1" }])).body.board.items[0].comments).toBeUndefined();
  });

  test("sending nothing new keeps the version; malformed ops, viewers and strangers are refused", async () => {
    const { alice, ws, url, ops } = await setup();
    expect((await ops(alice, [])).body.version).toBe(1);
    expect((await ops(alice, [{ kind: "vote", id: "e1" }])).status).toBe(400);
    const viewer = await login("viewer");
    await alice("POST", `/api/workspaces/${ws}/members`, { username: "viewer", role: "viewer" });
    expect((await ops(viewer, [])).status).toBe(403);
    expect((await ops(await login("stranger"), [])).status).toBe(404);
    expect((await alice("POST", url.replace("/main", "/nope") + "/ops", { ops: [] })).status).toBe(404);
  });

  test("the board's size limits hold", async () => {
    const { alice, ops } = await setup();
    const many = Array.from({ length: 3001 }, (_, i) => ({ kind: "add", coll: "items", value: { id: `s${i}`, kind: "note", text: "", x: 0, y: 0, w: 160, h: 100 } }));
    const r = await ops(alice, many);
    expect([r.status, r.body.code]).toEqual([413, "board_limit"]);
  });
});
