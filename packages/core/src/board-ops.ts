/**
 * Item-level changes to a discovery board. A client sends what it changed (`diffBoard`) instead of the whole board,
 * and the server applies that on top of the board as it is now (`applyBoardOps`), so two people editing different
 * stickies, or voting on the same one, never collide. Votes and comment authors come from the user who applies
 * the change, never from the client.
 */
import { normalizeBoard, type Board, type BoardComment, type BoardConnector, type BoardFrame, type BoardItem, type BoardLane, type WorkshopState } from "./discovery.ts";
import { DEFAULT_VOTES } from "./workshop.ts";

export type BoardCollection = "items" | "frames" | "connectors" | "lanes";

type Element = BoardItem | BoardFrame | BoardConnector | BoardLane;

export type BoardOp =
  /** Puts an element (or overwrites its fields when it exists: a retried request lands once). Votes and comments are not taken from it. */
  | { kind: "add"; coll: BoardCollection; value: Element }
  /** Sets and removes fields of an element; nothing happens when someone else removed it meanwhile. */
  | { kind: "edit"; coll: BoardCollection; id: string; set: Record<string, unknown>; unset?: string[] }
  /** Removes an element (a sticky takes its arrows, votes and comments with it). */
  | { kind: "remove"; coll: BoardCollection; id: string }
  /** How many of the applying user's votes this sticky has. */
  | { kind: "vote"; id: string; count: number }
  | { kind: "comment"; id: string; comment: { id: string; text: string; at: string } }
  | { kind: "uncomment"; id: string; commentId: string }
  | { kind: "workshop"; workshop: WorkshopState | null };

const COLLECTIONS: BoardCollection[] = ["items", "frames", "connectors", "lanes"];
/** Fields that are not an element's own content: identity, and the per-person parts of a sticky. */
const SHARED = new Set(["id", "votes", "comments"]);

const list = (board: Board, coll: BoardCollection): Element[] => (coll === "lanes" ? (board.lanes ?? []) : board[coll]);
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
const ownFields = (e: Element) => Object.entries(e).filter(([k]) => !SHARED.has(k));
const myVotes = (item: BoardItem | undefined, me: string) => (item?.votes ?? []).filter((v) => v === me).length;
const mine = (board: Board, me: string) => board.items.reduce((n, i) => n + myVotes(i, me), 0);

/** What changed from `base` to `next`, as operations; only `me`'s votes are read. */
export function diffBoard(base: Board, next: Board, me: string): BoardOp[] {
  const ops: BoardOp[] = [];
  for (const coll of COLLECTIONS) {
    const before = new Map(list(base, coll).map((e) => [e.id, e]));
    const after = new Set(list(next, coll).map((e) => e.id));
    for (const e of list(base, coll)) if (!after.has(e.id)) ops.push({ kind: "remove", coll, id: e.id });
    for (const e of list(next, coll)) {
      const old = before.get(e.id);
      if (!old) ops.push({ kind: "add", coll, value: e });
      else {
        const set: Record<string, unknown> = {};
        for (const [k, v] of ownFields(e)) if (!same(v, (old as unknown as Record<string, unknown>)[k])) set[k] = v;
        const unset = ownFields(old)
          .map(([k]) => k)
          .filter((k) => !(k in e) || (e as unknown as Record<string, unknown>)[k] === undefined);
        if (Object.keys(set).length || unset.length) ops.push({ kind: "edit", coll, id: e.id, set, ...(unset.length ? { unset } : {}) });
      }
    }
  }
  const baseItems = new Map(base.items.map((i) => [i.id, i]));
  for (const item of next.items) {
    const old = baseItems.get(item.id);
    if (myVotes(old, me) !== myVotes(item, me)) ops.push({ kind: "vote", id: item.id, count: myVotes(item, me) });
    const had = new Set((old?.comments ?? []).map((c) => c.id));
    const has = new Set((item.comments ?? []).map((c) => c.id));
    for (const c of old?.comments ?? []) if (!has.has(c.id)) ops.push({ kind: "uncomment", id: item.id, commentId: c.id });
    for (const c of item.comments ?? []) if (!had.has(c.id)) ops.push({ kind: "comment", id: item.id, comment: { id: c.id, text: c.text, at: c.at } });
  }
  if (!same(base.workshop, next.workshop)) ops.push({ kind: "workshop", workshop: next.workshop ?? null });
  return ops;
}

/**
 * Applies operations for the user `username` on top of `board`. Refused (with the reason) when the user would change
 * someone else's comment or place more votes than the workshop allows (keeping votes placed before the limit was lowered).
 */
export function applyBoardOps(board: Board, ops: readonly BoardOp[], username: string): { board: Board } | { error: string } {
  // normalizeBoard cuts names to 64 characters.
  const me = username.slice(0, 64);
  const colls: Record<BoardCollection, Element[]> = { items: [...board.items], frames: [...board.frames], connectors: [...board.connectors], lanes: [...(board.lanes ?? [])] };
  let workshop = board.workshop;
  const at = (coll: BoardCollection, id: string) => colls[coll].findIndex((e) => e.id === id);
  const updateItem = (id: string, f: (i: BoardItem) => BoardItem) => {
    const k = at("items", id);
    if (k >= 0) colls.items[k] = f(colls.items[k] as BoardItem);
  };
  for (const op of ops) {
    if (op.kind === "add") {
      const k = at(op.coll, op.value.id);
      const { votes: _v, comments: _c, ...own } = op.value as BoardItem;
      if (k < 0) colls[op.coll].push(own as Element);
      else {
        const { votes, comments } = colls[op.coll][k] as BoardItem;
        colls[op.coll][k] = { ...own, ...(votes ? { votes } : {}), ...(comments ? { comments } : {}) } as Element;
      }
    } else if (op.kind === "edit") {
      const k = at(op.coll, op.id);
      if (k < 0) continue;
      const next: Record<string, unknown> = { ...colls[op.coll][k] };
      for (const [f, v] of Object.entries(op.set)) if (!SHARED.has(f)) next[f] = v;
      for (const f of op.unset ?? []) if (!SHARED.has(f)) delete next[f];
      colls[op.coll][k] = next as unknown as Element;
    } else if (op.kind === "remove") {
      colls[op.coll] = colls[op.coll].filter((e) => e.id !== op.id);
    } else if (op.kind === "vote") {
      updateItem(op.id, (i) => {
        // Votes keep their order: new ones go last, taken-back ones are the latest.
        const votes = [...(i.votes ?? [])];
        let have = myVotes(i, me);
        for (; have > op.count; have--) votes.splice(votes.lastIndexOf(me), 1);
        for (; have < Math.min(op.count, 200); have++) votes.push(me);
        const { votes: _, ...rest } = i;
        return votes.length ? { ...rest, votes } : rest;
      });
    } else if (op.kind === "comment") {
      const k = at("items", op.id);
      const item = colls.items[k] as BoardItem | undefined;
      if (!item) continue;
      const prior = item.comments?.find((c) => c.id === op.comment.id);
      if (prior && prior.author !== me) return { error: `Only ${prior.author} can change their comment` };
      const comment: BoardComment = { id: op.comment.id, author: me, text: op.comment.text, at: op.comment.at };
      colls.items[k] = { ...item, comments: prior ? item.comments!.map((c) => (c.id === comment.id ? comment : c)) : [...(item.comments ?? []), comment] };
    } else if (op.kind === "uncomment") {
      const k = at("items", op.id);
      const item = colls.items[k] as BoardItem | undefined;
      const prior = item?.comments?.find((c) => c.id === op.commentId);
      if (!item || !prior) continue;
      if (prior.author !== me) return { error: `Only ${prior.author} can remove their comment` };
      const comments = item.comments!.filter((c) => c.id !== op.commentId);
      const { comments: _, ...rest } = item;
      colls.items[k] = comments.length ? { ...rest, comments } : rest;
    } else workshop = op.workshop ?? undefined;
  }
  const next = normalizeBoard({ version: 1, ...colls, ...(workshop ? { workshop } : {}) });
  if (!next) return { error: "board is invalid" };
  // The stricter of the old and the new limit: raising it and voting past the old one take two saves.
  const allowed = Math.min(board.workshop?.votesPerPerson ?? DEFAULT_VOTES, next.workshop?.votesPerPerson ?? DEFAULT_VOTES);
  if (mine(next, me) > Math.max(allowed, mine(board, me))) return { error: `Each person may place up to ${allowed} votes` };
  return { board: next };
}

/** Reads operations from untrusted JSON; undefined when any of them is malformed. Values are cleaned when the board is normalized. */
export function parseBoardOps(raw: unknown): BoardOp[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const isColl = (c: unknown): c is BoardCollection => COLLECTIONS.includes(c as BoardCollection);
  const isStr = (s: unknown): s is string => typeof s === "string";
  const isObj = (o: unknown): o is Record<string, unknown> => typeof o === "object" && o !== null && !Array.isArray(o);
  const ops: BoardOp[] = [];
  for (const o of raw) {
    if (!isObj(o)) return undefined;
    if (o.kind === "add" && isColl(o.coll) && isObj(o.value) && isStr(o.value.id)) ops.push({ kind: "add", coll: o.coll, value: o.value as unknown as Element });
    else if (o.kind === "edit" && isColl(o.coll) && isStr(o.id) && isObj(o.set) && (o.unset === undefined || (Array.isArray(o.unset) && o.unset.every(isStr))))
      ops.push({ kind: "edit", coll: o.coll, id: o.id, set: o.set, ...(o.unset ? { unset: o.unset as string[] } : {}) });
    else if (o.kind === "remove" && isColl(o.coll) && isStr(o.id)) ops.push({ kind: "remove", coll: o.coll, id: o.id });
    else if (o.kind === "vote" && isStr(o.id) && Number.isInteger(o.count) && (o.count as number) >= 0) ops.push({ kind: "vote", id: o.id, count: o.count as number });
    else if (o.kind === "comment" && isStr(o.id) && isObj(o.comment) && isStr(o.comment.id) && isStr(o.comment.text) && isStr(o.comment.at))
      ops.push({ kind: "comment", id: o.id, comment: { id: o.comment.id, text: o.comment.text, at: o.comment.at } });
    else if (o.kind === "uncomment" && isStr(o.id) && isStr(o.commentId)) ops.push({ kind: "uncomment", id: o.id, commentId: o.commentId });
    else if (o.kind === "workshop" && (o.workshop === null || isObj(o.workshop))) ops.push({ kind: "workshop", workshop: o.workshop as WorkshopState | null });
    else return undefined;
  }
  return ops;
}
