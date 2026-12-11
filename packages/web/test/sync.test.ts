import { describe, expect, test } from "bun:test";
import { applyBoardOps, toggleVote, type Board, type BoardItem } from "@ddd/board";
import { ApiError } from "../src/api.ts";
import { setCurrentUser } from "../src/lib/currentUser.ts";
import { ProjectSession, projectSession, type Api } from "../src/lib/projectSession.ts";
import type { Timers } from "../src/lib/sync.ts";

class MemoryStorage {
  map = new Map<string, string>();
  getItem(k: string) {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.map.set(k, v);
  }
  removeItem(k: string) {
    this.map.delete(k);
  }
}

/** Timers that only move when the test says so. */
class Clock implements Timers {
  now = 0;
  private q: { at: number; fn: () => void; id: number }[] = [];
  private next = 1;
  set(fn: () => void, ms: number) {
    const id = this.next++;
    this.q.push({ at: this.now + ms, fn, id });
    return id;
  }
  clear(h: unknown) {
    this.q = this.q.filter((t) => t.id !== h);
  }
  get pending() {
    return this.q.length;
  }
  async advance(ms: number) {
    const end = this.now + ms;
    await settle();
    for (;;) {
      this.q.sort((a, b) => a.at - b.at);
      const t = this.q[0];
      if (!t || t.at > end) break;
      this.q.shift();
      this.now = t.at;
      t.fn();
      await settle();
    }
    this.now = end;
  }
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

const sticky = (id: string, text: string, x = 0): BoardItem => ({ id, kind: "event", text, x, y: 0, w: 160, h: 100 });
const board = (...items: BoardItem[]): Board => ({ version: 1, items, frames: [], connectors: [] });
const texts = (b: Board | undefined) => (b?.items ?? []).map((i) => i.text).sort();

interface Stored<T> {
  version: number;
  value: T;
}

/** An in-memory server with the API's concurrency rules (409 for the model, item-level operations for boards); responses can be held to simulate a slow network. */
function fakeServer(init: { model?: string; board?: Board } = {}) {
  const model: Stored<string> = { version: 1, value: init.model ?? "a" };
  const boards = new Map<string, Stored<Board>>([["main", { version: 1, value: init.board ?? board() }]]);
  const log: string[] = [];
  let concurrent = 0;
  let maxConcurrent = 0;
  let gate: Promise<void> | undefined;
  let failWith: ApiError | undefined;
  const wait = async () => {
    concurrent++;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    try {
      if (gate) await gate;
      if (failWith) throw failWith;
    } finally {
      concurrent--;
    }
  };
  const apiAs = (user: string): Api => ({
    model: async () => {
      log.push("GET model");
      return { version: model.version, yaml: model.value, role: "editor" };
    },
    saveModel: async (_id, yaml, base) => {
      log.push(`PUT model base=${base}`);
      // The server decides on arrival; the answer may come back later.
      const conflict = base !== model.version ? { current_version: model.version, yaml: model.value } : undefined;
      if (!conflict) Object.assign(model, { version: model.version + 1, value: yaml });
      const v = model.version;
      await wait();
      if (conflict) throw new ApiError(409, "The model was changed by someone else", conflict);
      return { version: v, ok: true, diagnostics: [] };
    },
    board: async (_id, boardId = "main") => {
      log.push(`GET board ${boardId}`);
      const b = boards.get(boardId)!;
      await wait();
      return { id: boardId, name: boardId, version: b.version, board: b.value, updated_at: null, updated_by: "bob", role: "editor", user };
    },
    boardOps: async (_id, ops, boardId = "main") => {
      log.push(`POST board ${boardId} by ${user}`);
      const b = boards.get(boardId)!;
      const r = applyBoardOps(b.value, ops, user);
      if ("board" in r) Object.assign(b, { version: b.version + 1, value: r.board });
      const answer = { version: b.version, board: b.value };
      await wait();
      if ("error" in r) throw new ApiError(403, r.error, { error: r.error, code: "forbidden" });
      return answer;
    },
    boards: async () => ({ boards: [...boards.keys()].map((id) => ({ id, name: id, version: 1, stickies: 0, updated_at: null, updated_by: null })) }),
    architectureLayout: async () => ({ levels: {} }),
    saveArchitectureLayout: async (_id, _level, positions, base) => ({ version: base + 1, positions }),
  });
  return {
    api: apiAs("alice"),
    apiAs,
    log,
    model,
    boards,
    get maxConcurrent() {
      return maxConcurrent;
    },
    /** Someone else saves. */
    otherSavesBoard(value: Board, id = "main") {
      const b = boards.get(id)!;
      Object.assign(b, { version: b.version + 1, value });
    },
    otherSavesModel(value: string) {
      Object.assign(model, { version: model.version + 1, value });
    },
    hold() {
      let release!: () => void;
      gate = new Promise((r) => (release = r));
      return () => {
        gate = undefined;
        release();
      };
    },
    fail(e: ApiError | undefined) {
      failWith = e;
    },
    puts: () => log.filter((l) => l.startsWith("PUT") || l.startsWith("POST")),
  };
}

async function openBoard(init: Board) {
  const server = fakeServer({ board: init });
  const clock = new Clock();
  const session = new ProjectSession("p", { user: "user-id-1", api: server.api, timers: clock, storage: new MemoryStorage() });
  const store = session.board("main");
  const leave = store.subscribe(() => undefined);
  await clock.advance(0);
  return { server, clock, session, store, leave };
}

describe("board sync", () => {
  test("an edit is saved once after the pause, and the board is then clean", async () => {
    const { server, clock, store } = await openBoard(board(sticky("a", "A")));
    store.edit((b) => ({ ...b, items: [...b.items, sticky("b", "B")] }));
    expect(store.get().dirty).toBe(true);
    await clock.advance(800);
    expect(server.puts()).toEqual(["POST board main by alice"]);
    expect(texts(server.boards.get("main")!.value)).toEqual(["A", "B"]);
    expect(store.get().dirty).toBe(false);
  });

  test("leaving the board right after an edit, when someone else saved meanwhile, sends the edit once on top of theirs", async () => {
    const { server, clock, store, leave } = await openBoard(board(sticky("a", "A")));
    store.edit((b) => ({ ...b, items: [...b.items, sticky("mine", "Mine")] }));
    server.otherSavesBoard(board(sticky("a", "A"), sticky("theirs", "Theirs")));
    leave();
    await clock.advance(60_000);
    expect(server.puts()).toEqual(["POST board main by alice"]);
    expect(texts(server.boards.get("main")!.value)).toEqual(["A", "Mine", "Theirs"]);
    expect(clock.pending).toBe(0);
  });

  test("a poll answer that arrives after the user edited does not replace the edit", async () => {
    const { server, clock, store } = await openBoard(board(sticky("a", "A")));
    server.otherSavesBoard(board(sticky("a", "A"), sticky("theirs", "Theirs")));
    const release = server.hold();
    await clock.advance(4000); // the poll's GET is now out
    store.edit((b) => ({ ...b, items: [...b.items, sticky("mine", "Mine")] }));
    release();
    await clock.advance(0);
    expect(texts(store.get().local)).toEqual(["A", "Mine"]);
    await clock.advance(800);
    expect(texts(server.boards.get("main")!.value)).toEqual(["A", "Mine", "Theirs"]);
    expect(texts(store.get().local)).toEqual(["A", "Mine", "Theirs"]);
  });

  test("a poll with nothing unsaved shows other people's changes and says who made them", async () => {
    const { server, clock, store } = await openBoard(board(sticky("a", "A")));
    server.otherSavesBoard(board(sticky("a", "A"), sticky("theirs", "Theirs")));
    await clock.advance(4000);
    expect(texts(store.get().local)).toEqual(["A", "Theirs"]);
    expect(store.get().remote.by).toBe("bob");
  });

  test("a held board (a sticky being typed) is not replaced by polling", async () => {
    const { server, clock, store } = await openBoard(board(sticky("a", "A")));
    store.hold(true);
    server.otherSavesBoard(board(sticky("a", "A"), sticky("theirs", "Theirs")));
    await clock.advance(8000);
    expect(texts(store.get().local)).toEqual(["A"]);
    store.hold(false);
    await clock.advance(4000);
    expect(texts(store.get().local)).toEqual(["A", "Theirs"]);
  });

  test("on a slow network, saves never overlap and the last edit is saved", async () => {
    const { server, clock, store } = await openBoard(board());
    const release = server.hold();
    store.edit((b) => ({ ...b, items: [sticky("1", "one")] }));
    await clock.advance(800); // first PUT is out and does not answer
    store.edit((b) => ({ ...b, items: [...b.items, sticky("2", "two")] }));
    await clock.advance(5000);
    expect(server.puts()).toEqual(["POST board main by alice"]);
    release();
    await clock.advance(5000);
    expect(server.maxConcurrent).toBe(1);
    expect(server.puts()).toEqual(["POST board main by alice", "POST board main by alice"]);
    expect(texts(server.boards.get("main")!.value)).toEqual(["one", "two"]);
  });

  test("an expired session stops saving: no retries, the error is shown, and the edit is kept", async () => {
    const { server, clock, store } = await openBoard(board());
    server.fail(new ApiError(401, "Not logged in", { error: "Not logged in" }));
    store.edit((b) => ({ ...b, items: [sticky("1", "one")] }));
    await clock.advance(120_000);
    expect(server.puts().length).toBe(1);
    expect(store.get().error).toMatchObject({ status: 401, retrying: false });
    expect(texts(store.get().local)).toEqual(["one"]);
  });

  test("after signing in again, opening the board saves the edit that was stopped", async () => {
    const { server, clock, store, leave } = await openBoard(board());
    server.fail(new ApiError(401, "Not logged in", { error: "Not logged in" }));
    store.edit((b) => ({ ...b, items: [sticky("1", "one")] }));
    await clock.advance(800);
    leave();
    server.fail(undefined);
    store.subscribe(() => undefined);
    await clock.advance(0);
    expect(texts(server.boards.get("main")!.value)).toEqual(["one"]);
    expect(store.get().dirty).toBe(false);
  });

  for (const status of [403, 413, 400]) {
    test(`a ${status} answer is not retried`, async () => {
      const { server, clock, store } = await openBoard(board());
      server.fail(new ApiError(status, "no", { error: "no" }));
      store.edit((b) => ({ ...b, items: [sticky("1", "one")] }));
      await clock.advance(120_000);
      expect(server.puts().length).toBe(1);
      expect(store.get().error?.retrying).toBe(false);
    });
  }

  test("a save refused for good (removing someone else's comment, 403) is dropped by reloading the server's board", async () => {
    const { server, clock, store } = await openBoard(board({ ...sticky("a", "A"), comments: [{ id: "c1", author: "bob", text: "!", at: "t" }] }));
    store.edit((b) => ({ ...b, items: [sticky("a", "A")] }));
    await clock.advance(800);
    expect(store.get().error).toMatchObject({ status: 403, retrying: false, message: "bob さんのコメントは本人しか消せません。ボードを読み込み直してください" });
    server.otherSavesBoard(board(sticky("a", "A"), sticky("b", "B")));
    await store.reload();
    expect(store.get().error).toBeUndefined();
    expect(store.get().dirty).toBe(false);
    expect(texts(store.get().local)).toEqual(["A", "B"]);
  });

  test("the board the server stored (comments signed with the session user) becomes the shown board", async () => {
    const { server, clock, store } = await openBoard(board(sticky("a", "A")));
    store.edit((b) => ({ ...b, items: [{ ...b.items[0]!, comments: [{ id: "c1", author: "", text: "hi", at: "" }] }] }));
    await clock.advance(800);
    expect(store.get().local?.items[0]?.comments?.[0]?.author).toBe("alice");
    expect(store.get().dirty).toBe(false);
    await clock.advance(10_000);
    expect(server.puts().length).toBe(1);
  });

  test("offline: retried with growing delays, then stops; a later edit tries again", async () => {
    const { server, clock, store } = await openBoard(board());
    server.fail(new ApiError(0, "offline", {}));
    store.edit((b) => ({ ...b, items: [sticky("1", "one")] }));
    await clock.advance(800);
    expect(store.get().error?.retrying).toBe(true);
    await clock.advance(2_000);
    expect(server.puts().length).toBe(2);
    await clock.advance(600_000);
    const attempts = server.puts().length;
    expect(attempts).toBeLessThan(10);
    expect(store.get().error?.retrying).toBe(false);
    server.fail(undefined);
    store.edit((b) => ({ ...b, items: [...b.items, sticky("2", "two")] }));
    await clock.advance(800);
    expect(texts(server.boards.get("main")!.value)).toEqual(["one", "two"]);
  });

  test("someone moving a sticky while we rename it keeps both changes, with nothing to resolve", async () => {
    const { server, clock, store } = await openBoard(board(sticky("a", "A")));
    store.edit((b) => ({ ...b, items: [sticky("a", "ours")] }));
    server.otherSavesBoard(board(sticky("a", "A", 300)));
    await clock.advance(800);
    expect(server.boards.get("main")!.value.items).toEqual([sticky("a", "ours", 300)]);
    expect(store.get()).toMatchObject({ dirty: false, local: { items: [sticky("a", "ours", 300)] } });
  });

  test("edits made while a save is out are kept on top of the board the save returns, without undoing other people's stickies", async () => {
    const { server, clock, store } = await openBoard(board(sticky("a", "A")));
    const release = server.hold();
    server.otherSavesBoard(board(sticky("a", "A"), sticky("theirs", "Theirs")));
    store.edit((b) => ({ ...b, items: [...b.items, sticky("1", "one")] }));
    await clock.advance(800); // the save is out
    store.edit((b) => ({ ...b, items: [...b.items, sticky("2", "two")] }));
    release();
    await clock.advance(0);
    expect(texts(store.get().local)).toEqual(["A", "Theirs", "one", "two"]);
    await clock.advance(800);
    expect(texts(server.boards.get("main")!.value)).toEqual(["A", "Theirs", "one", "two"]);
    expect(store.get().dirty).toBe(false);
  });

  test("two people voting on the same sticky at once both keep their vote", async () => {
    const server = fakeServer({ board: board(sticky("a", "A")) });
    const clock = new Clock();
    const open = async (user: string) => {
      const s = new ProjectSession("p", { user: `id-of-${user}`, api: server.apiAs(user), timers: clock, storage: new MemoryStorage() }).board("main");
      s.subscribe(() => undefined);
      return s;
    };
    const [alice, bob] = [await open("alice"), await open("bob")];
    await clock.advance(0);
    alice.edit((b) => toggleVote(b, "a", "alice"));
    bob.edit((b) => toggleVote(b, "a", "bob"));
    await clock.advance(800);
    expect(server.boards.get("main")!.value.items[0]!.votes).toEqual(["alice", "bob"]);
    for (const s of [alice, bob]) expect([s.get().dirty, s.get().error, s.get().conflict]).toEqual([false, undefined, undefined]);
    await clock.advance(4000);
    expect(alice.get().local?.items[0]?.votes).toEqual(["alice", "bob"]);
  });

  test("polling stops when nobody looks at the board", async () => {
    const { server, clock, leave } = await openBoard(board());
    leave();
    const before = server.log.length;
    await clock.advance(60_000);
    expect(server.log.length).toBe(before);
    expect(clock.pending).toBe(0);
  });
});

describe("model sync", () => {
  async function openModel(yaml = "a") {
    const server = fakeServer({ model: yaml });
    const clock = new Clock();
    const session = new ProjectSession("p", { user: "alice", api: server.api, timers: clock, storage: new MemoryStorage() });
    const store = session.model;
    store.subscribe(() => undefined);
    await clock.advance(0);
    return { server, clock, store };
  }

  test("pressing save twice quickly sends one request and reports no conflict", async () => {
    const { server, store } = await openModel();
    store.edit("b");
    const release = server.hold();
    const first = store.save();
    const second = store.save();
    release();
    expect(await first).toMatchObject({ saved: true, version: 2 });
    await second;
    expect(server.puts()).toEqual(["PUT model base=1"]);
    expect(store.get().conflict).toBeUndefined();
    expect(store.get()).toMatchObject({ dirty: false, base: { version: 2, value: "b" } });
  });

  test("a 409 whose content equals ours (our own earlier save) counts as saved", async () => {
    const { server, store } = await openModel();
    server.otherSavesModel("b");
    store.edit("b");
    expect(await store.save()).toMatchObject({ saved: true, version: 2 });
    expect(store.get().conflict).toBeUndefined();
    expect(store.get().dirty).toBe(false);
  });

  test("someone else's different save raises a conflict; saving again does nothing until the user chooses", async () => {
    const { server, store } = await openModel();
    server.otherSavesModel("theirs");
    store.edit("mine");
    await store.save();
    expect(store.get().conflict).toEqual({ version: 2, value: "theirs" });
    await store.save();
    expect(server.puts().length).toBe(1);
    await store.keepMine("keep");
    expect(server.model).toMatchObject({ version: 3, value: "mine" });
    expect(store.get().dirty).toBe(false);
  });

  test("taking theirs drops our edit", async () => {
    const { server, store } = await openModel();
    server.otherSavesModel("theirs");
    store.edit("mine");
    await store.save();
    store.takeTheirs();
    expect(store.get()).toMatchObject({ dirty: false, local: "theirs", base: { version: 2 } });
  });

  test("a restored draft keeps the server's version as the shown version, and saving it asks about the newer version", async () => {
    const { server, store } = await openModel();
    server.otherSavesModel("v2");
    await store.refresh();
    expect(store.get().base?.version).toBe(2);
    store.restore("draft on v1", 1);
    expect(store.get()).toMatchObject({ dirty: true, base: { version: 2, value: "v2" } });
    await store.save();
    expect(server.puts()).toEqual(["PUT model base=1"]);
    expect(store.get().conflict).toEqual({ version: 2, value: "v2" });
  });

  test("a failed manual save is not retried by itself", async () => {
    const { server, clock, store } = await openModel();
    server.fail(new ApiError(0, "offline", {}));
    store.edit("b");
    await store.save();
    await clock.advance(120_000);
    expect(server.puts().length).toBe(1);
    expect(store.get().error?.retrying).toBe(false);
  });
});

describe("renames on boards", () => {
  test("stickies naming a renamed type follow it on every board, through the board's own store", async () => {
    const server = fakeServer({ board: board({ ...sticky("a", "Order placed"), kind: "aggregate", codeName: "Order" }) });
    const clock = new Clock();
    const session = new ProjectSession("p", { user: "alice", api: server.api, timers: clock, storage: new MemoryStorage() });
    const view = session.board("main");
    view.subscribe(() => undefined);
    await clock.advance(0);
    expect(await session.renameOnBoards([{ from: "Order", to: "Purchase" }])).toBe(1);
    await clock.advance(0);
    expect(server.boards.get("main")!.value.items[0]?.codeName).toBe("Purchase");
    expect(view.get().local?.items[0]?.codeName).toBe("Purchase");
  });
});

describe("model drafts", () => {
  async function visit(storage: MemoryStorage, yaml = "saved", id = "p") {
    const server = fakeServer({ model: yaml });
    const clock = new Clock();
    const session = new ProjectSession(id, { user: "alice", api: server.api, timers: clock, storage });
    session.model.subscribe(() => undefined);
    await clock.advance(0);
    return { server, clock, session };
  }
  const draftOf = (storage: MemoryStorage, id = "p") => {
    const raw = storage.getItem(`ddd.draft.alice.${id}`);
    return raw ? (JSON.parse(raw) as { yaml: string; baseVersion: number }) : undefined;
  };

  test("typing is kept in the browser after a short pause and forgotten once saved", async () => {
    const storage = new MemoryStorage();
    const { clock, session } = await visit(storage);
    session.model.edit("typed");
    await clock.advance(400);
    expect(draftOf(storage)).toMatchObject({ yaml: "typed", baseVersion: 1 });
    await session.model.save();
    expect(draftOf(storage)).toBeUndefined();
  });

  test("a draft from an earlier visit is offered, and stays stored while the user has not decided", async () => {
    const storage = new MemoryStorage();
    storage.setItem("ddd.draft.alice.p", JSON.stringify({ yaml: "left over", baseVersion: 1, savedAt: "" }));
    const { clock, session } = await visit(storage);
    expect(session.draftOffer?.yaml).toBe("left over");
    await clock.advance(10_000);
    expect(draftOf(storage)?.yaml).toBe("left over");
  });

  test("edits made while the restore notice is open are drafted", async () => {
    const storage = new MemoryStorage();
    storage.setItem("ddd.draft.alice.p", JSON.stringify({ yaml: "left over", baseVersion: 1, savedAt: "" }));
    const { clock, session } = await visit(storage);
    session.model.edit("new typing");
    await clock.advance(400);
    expect(draftOf(storage)?.yaml).toBe("new typing");
  });

  test("a restored draft is saved against the version it was based on", async () => {
    const storage = new MemoryStorage();
    storage.setItem("ddd.draft.alice.p", JSON.stringify({ yaml: "left over", baseVersion: 1, savedAt: "" }));
    const { server, session } = await visit(storage);
    server.otherSavesModel("v2");
    await session.model.refresh();
    session.resolveDraftOffer(true);
    expect(session.model.get().local).toBe("left over");
    expect(session.model.get().base?.version).toBe(2);
    await session.model.save();
    expect(session.model.get().conflict?.value).toBe("v2");
  });

  test("one project's edits never land in another project's draft", async () => {
    const storage = new MemoryStorage();
    const a = await visit(storage, "A", "a");
    await visit(storage, "B", "b");
    a.session.model.edit("A edited");
    await a.clock.advance(400);
    expect(draftOf(storage, "a")?.yaml).toBe("A edited");
    expect(draftOf(storage, "b")).toBeUndefined();
  });
});

describe("another user signs in on the same page", () => {
  test("the first user's unsaved edits are never saved as the second, and come back to the first as a draft", async () => {
    const server = fakeServer({ model: "saved", board: board(sticky("a", "A")) });
    const clock = new Clock();
    const storage = new MemoryStorage();
    const options = { api: server.api, timers: clock, storage };
    try {
      setCurrentUser("alice");
      const alice = projectSession("p", options);
      const leaveModel = alice.model.subscribe(() => undefined);
      const leaveBoard = alice.board("main").subscribe(() => undefined);
      await clock.advance(0);
      // The server fails while alice's session expires, so her board save is waiting for a retry (the fake stores the failed attempt).
      server.fail(new ApiError(500, "boom", { error: "boom" }));
      alice.model.edit("alice's model");
      alice.board("main").edit((b) => ({ ...b, items: [...b.items, sticky("x", "Alice's sticky")] }));
      await clock.advance(800);
      expect(alice.board("main").get().error?.retrying).toBe(true);
      leaveModel();
      leaveBoard();
      server.fail(undefined);
      const putsBefore = server.puts().length;

      setCurrentUser("bob");
      const bob = projectSession("p", options);
      expect(bob).not.toBe(alice);
      bob.model.subscribe(() => undefined);
      bob.board("main").subscribe(() => undefined);
      await clock.advance(120_000);
      await alice.board("main").retry();
      await alice.model.save();
      expect(server.puts().length).toBe(putsBefore);
      expect(server.model.value).toBe("saved");
      expect(bob.model.get().local).toBe("saved");
      expect(bob.draftOffer).toBeUndefined();
      expect(storage.getItem("ddd.draft.bob.p")).toBeNull();

      setCurrentUser("alice");
      const back = projectSession("p", options);
      back.model.subscribe(() => undefined);
      await clock.advance(0);
      expect(back.draftOffer?.yaml).toBe("alice's model");
    } finally {
      setCurrentUser(undefined);
    }
  });

  test("the same user signing in again keeps the session", () => {
    const options = { api: fakeServer().api, timers: new Clock(), storage: new MemoryStorage() };
    try {
      setCurrentUser("alice");
      const before = projectSession("p", options);
      setCurrentUser("alice");
      expect(projectSession("p", options)).toBe(before);
    } finally {
      setCurrentUser(undefined);
    }
  });
});

describe("domain diagram layout", () => {
  test("is the architecture layout's domain level: loaded from it, saved to it, and on a 409 nodes placed by someone else are kept", async () => {
    const server = fakeServer();
    const stored = { version: 2, positions: { "Ordering/Order": { x: 1, y: 1 } } as Record<string, { x: number; y: number }> };
    const saves: string[] = [];
    server.api.architectureLayout = async () => ({ levels: { domain: stored, system: { version: 1, positions: { other: { x: 9, y: 9 } } } } });
    server.api.saveArchitectureLayout = async (_id, level, positions, base) => {
      saves.push(`${level} base=${base}`);
      if (base !== stored.version) throw new ApiError(409, "The layout was changed by someone else", { current_version: stored.version, positions: stored.positions });
      Object.assign(stored, { version: stored.version + 1, positions });
      return { version: stored.version, positions };
    };
    const clock = new Clock();
    const session = new ProjectSession("p", { user: "alice", api: server.api, timers: clock, storage: new MemoryStorage() });
    const domain = session.archLayout("domain");
    domain.subscribe(() => undefined);
    await clock.advance(0);
    expect(domain.get().local).toEqual({ "Ordering/Order": { x: 1, y: 1 } });
    Object.assign(stored, { version: 3, positions: { ...stored.positions, "Ordering/Line": { x: 7, y: 7 } } });
    domain.edit((p) => ({ ...p, "Ordering/Order": { x: 100, y: 50 } }));
    await clock.advance(400);
    await clock.advance(0);
    expect(saves).toEqual(["domain base=2", "domain base=3"]);
    expect(stored.positions).toEqual({ "Ordering/Order": { x: 100, y: 50 }, "Ordering/Line": { x: 7, y: 7 } });
    expect(domain.get()).toMatchObject({ dirty: false, base: { version: 4 } });
  });
});
