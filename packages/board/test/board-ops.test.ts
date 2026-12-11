import { describe, expect, test } from "bun:test";
import { applyBoardOps, diffBoard, parseBoardOps } from "../src/board-ops.ts";
import { normalizeBoard, sampleBoard, type Board, type BoardItem } from "../src/discovery.ts";
import { toggleVote } from "../src/workshop.ts";

const ev = (id: string, text: string, x = 0): BoardItem => ({ id, kind: "event", text, x, y: 0, w: 160, h: 100 });
const board = (items: BoardItem[], more: Partial<Board> = {}): Board => ({ version: 1, items, frames: [], connectors: [], ...more });

/** One person's edit of `base`, sent as operations and applied to `onto` (the board as the server has it now). */
const send = (base: Board, edited: Board, onto: Board, user: string) => {
  const r = applyBoardOps(onto, diffBoard(base, edited, user), user);
  if ("error" in r) throw new Error(r.error);
  return r.board;
};

describe("board operations", () => {
  test("two people voting on the same sticky at once both keep their vote", () => {
    const base = board([ev("a", "招待が送られた")]);
    const alice = toggleVote(base, "a", "alice");
    const bob = toggleVote(base, "a", "bob");
    const afterAlice = send(base, alice, base, "alice");
    const afterBoth = send(base, bob, afterAlice, "bob");
    expect(afterBoth.items[0]!.votes!.sort()).toEqual(["alice", "bob"]);
  });

  test("one person moving a sticky and another renaming it keeps both changes", () => {
    const base = board([ev("a", "招待が送られた")]);
    const moved = send(base, board([{ ...base.items[0]!, x: 300 }]), base, "alice");
    const both = send(base, board([{ ...base.items[0]!, text: "招待が承諾された" }]), moved, "bob");
    expect(both.items[0]).toMatchObject({ x: 300, text: "招待が承諾された" });
  });

  test("applying the diff reproduces the edited board, and sending it twice changes nothing more", () => {
    const base = sampleBoard();
    const [first, second, ...rest] = base.items;
    const edited: Board = {
      ...base,
      items: [{ ...first!, text: "変えた", codeName: undefined }, ...rest, ev("new", "新しい付箋", 900)],
      frames: base.frames.slice(1),
      connectors: [...base.connectors.filter((c) => c.from !== second!.id && c.to !== second!.id), { id: "k-new", from: "new", to: first!.id }],
      lanes: [{ id: "l1", title: "レーン", y: 0, h: 200 }],
      workshop: { phase: "design", votesPerPerson: 5 },
    };
    const once = send(base, edited, base, "alice");
    const byId = (b: Board) => ({ ...b, items: [...b.items].sort((x, y) => x.id.localeCompare(y.id)) });
    expect(byId(once)).toEqual(byId(normalizeBoard(edited)!));
    expect(send(base, edited, once, "alice")).toEqual(once);
  });

  test("votes and comments are the applying user's, whatever the client claims", () => {
    const base = board([ev("a", "x")]);
    const r = applyBoardOps(base, [{ kind: "vote", id: "a", count: 1 }, { kind: "comment", id: "a", comment: { id: "c1", text: "いいね", at: "2026-01-01T00:00:00Z" } }], "alice");
    expect("board" in r && r.board.items[0]).toMatchObject({ votes: ["alice"], comments: [{ author: "alice", text: "いいね" }] });
    // An item sent with someone else's votes and comments does not bring them along.
    const forged = applyBoardOps(base, [{ kind: "add", coll: "items", value: { ...ev("b", "y"), votes: ["bob", "bob"], comments: [{ id: "c", author: "bob", text: "!", at: "" }] } }], "alice");
    expect("board" in forged && forged.board.items[1]).toEqual(ev("b", "y"));
  });

  test("nobody changes or removes someone else's comment, or places more votes than allowed", () => {
    const base = board([{ ...ev("a", "x"), votes: ["bob"], comments: [{ id: "c1", author: "bob", text: "反対", at: "t" }] }]);
    expect(applyBoardOps(base, [{ kind: "uncomment", id: "a", commentId: "c1" }], "alice")).toEqual({ error: "Only bob can remove their comment" });
    expect(applyBoardOps(base, [{ kind: "comment", id: "a", comment: { id: "c1", text: "賛成", at: "t" } }], "alice")).toEqual({ error: "Only bob can change their comment" });
    expect(applyBoardOps(base, [{ kind: "vote", id: "a", count: 4 }], "alice")).toEqual({ error: "Each person may place up to 3 votes" });
    // Raising the limit and voting past the old one in the same change is refused.
    expect(applyBoardOps(base, [{ kind: "workshop", workshop: { phase: "design", votesPerPerson: 5 } }, { kind: "vote", id: "a", count: 4 }], "alice")).toEqual({ error: "Each person may place up to 3 votes" });
    // Only alice's own votes move; bob keeps his.
    const r = applyBoardOps(base, [{ kind: "vote", id: "a", count: 2 }], "alice");
    expect("board" in r && r.board.items[0]!.votes).toEqual(["bob", "alice", "alice"]);
  });

  test("removing a sticky takes its arrows, votes and comments; an edit of a sticky someone removed is dropped", () => {
    const base = board([{ ...ev("a", "x"), votes: ["bob"], comments: [{ id: "c1", author: "bob", text: "!", at: "t" }] }, ev("b", "y")], { connectors: [{ id: "k", from: "a", to: "b" }] });
    const removed = applyBoardOps(base, [{ kind: "remove", coll: "items", id: "a" }], "alice");
    expect("board" in removed && removed.board).toEqual(board([ev("b", "y")]));
    const late = send(base, { ...base, items: [{ ...base.items[0]!, text: "遅い変更" }, base.items[1]!] }, board([ev("b", "y")]), "carol");
    expect(late).toEqual(board([ev("b", "y")]));
  });

  test("malformed operations are refused as a whole", () => {
    expect(parseBoardOps([{ kind: "vote", id: "a", count: 1 }])).toEqual([{ kind: "vote", id: "a", count: 1 }]);
    expect(parseBoardOps({ kind: "vote" })).toBeUndefined();
    expect(parseBoardOps([{ kind: "vote", id: "a", count: -1 }])).toBeUndefined();
    expect(parseBoardOps([{ kind: "add", coll: "users", value: { id: "a" } }])).toBeUndefined();
    expect(parseBoardOps([{ kind: "edit", coll: "items", id: "a", set: {}, unset: [1] }])).toBeUndefined();
  });
});
