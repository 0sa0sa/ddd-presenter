/**
 * Ghost stickies on the discovery board and the AI facilitator of an EventStorming workshop (docs/reference/discovery-and-editing.md §3-4,
 * docs/09 §26): the stickies the board's structure predicts, how an LLM's sticky suggestions are placed (one
 * free-spot search for both), and what the facilitator is told about the board (the workshop step, its checks,
 * the board's findings). Nothing here changes the board; people accept the ghosts.
 */
import { commandTextFor, eventTextFor } from "./assist.ts";
import { analyzeBoard, STICKY_KINDS, suggestAggregates, type Board, type BoardItem, type StickyKind } from "./discovery.ts";
import { phaseOf, WORKSHOP_PHASES } from "./workshop.ts";

export interface BoardGhost {
  id: string;
  kind: StickyKind;
  text: string;
  x: number;
  y: number;
  /** Connector to add when the ghost is accepted. */
  connect?: { from: string; to: string };
  reason: string;
  source: "local" | "llm";
}

const MAX_LOCAL_GHOSTS = 12;

/** Predicts the next stickies from the board's structure (EventStorming grammar). Ghosts never overlap. */
export function boardGhosts(board: Board): BoardGhost[] {
  const out: BoardGhost[] = [];
  const taken: (BoardItem | BoardGhost)[] = [...board.items];
  const add = (g: BoardGhost) => {
    out.push(g);
    taken.push(g);
  };
  const byId = new Map(board.items.map((i) => [i.id, i]));
  const hasEvent = new Set<string>(); // stickies with an arrow to an event
  const caused = new Set<string>(); // events with an arrow from a command / policy / external system / aggregate
  for (const k of board.connectors) {
    if (byId.get(k.to)?.kind !== "event") continue;
    hasEvent.add(k.from);
    if (["command", "policy", "external_system", "aggregate"].includes(byId.get(k.from)?.kind ?? "")) caused.add(k.to);
  }
  for (const c of board.items) {
    if (out.length >= MAX_LOCAL_GHOSTS) return out;
    if (c.kind !== "command" || !c.text.trim() || hasEvent.has(c.id)) continue;
    const { w, h } = STICKY_KINDS.event;
    const x = freeSpot(taken, c.x + c.w + GAP, c.y, w, h, 1);
    add({ id: `ghost-evt-${c.id}`, kind: "event", text: eventTextFor(c.text), x, y: c.y, connect: { from: c.id, to: `ghost-evt-${c.id}` }, reason: `「${c.text}」が成功したときに起きる出来事`, source: "local" });
  }
  for (const e of board.items) {
    if (out.length >= MAX_LOCAL_GHOSTS) return out;
    if (e.kind !== "event" || !e.text.trim() || caused.has(e.id)) continue;
    const { w, h } = STICKY_KINDS.command;
    const x = freeSpot(taken, e.x - w - GAP, e.y, w, h, -1);
    add({ id: `ghost-cmd-${e.id}`, kind: "command", text: commandTextFor(e.text), x, y: e.y, connect: { from: `ghost-cmd-${e.id}`, to: e.id }, reason: `「${e.text}」を起こす操作`, source: "local" });
  }
  for (const cand of suggestAggregates(board)) {
    if (out.length >= MAX_LOCAL_GHOSTS) return out;
    if (cand.aggregateItemId || !cand.commandIds.length || !cand.name) continue;
    add({ id: `ghost-agg-${cand.id}`, kind: "aggregate", text: cand.name, x: cand.position.x, y: cand.position.y, reason: `${cand.commandIds.length} 個のコマンドを受け止める集約の案`, source: "local" });
  }
  return out;
}

/** A sticky an LLM suggests, next to an existing sticky (or an earlier suggestion, or on the timeline). */
export interface StickySuggestion {
  /** Short id other suggestions in the same answer may use as `near_item_id` (e.g. "s1"). */
  ref?: string;
  kind: string;
  text: string;
  /** An existing sticky's id, an earlier suggestion's `ref`, or "" to place it at the end of the timeline. */
  near_item_id: string;
  placement: "right" | "left" | "above" | "below";
  connect: "from_near" | "to_near" | "none";
  reason: string;
}

const GAP = 40;
const MAX_TEXT = 200;
const MAX_REASON = 300;
/** Stickies per answer; the prompts ask for at most this many (docs/09 §26). */
export const MAX_SUGGESTIONS = 8;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** One suggestion of an LLM answer, read from untrusted JSON: undefined unless it names a sticky kind and has text. */
function suggestionOf(raw: unknown): (StickySuggestion & { kind: StickyKind }) | undefined {
  if (!isRecord(raw) || typeof raw.kind !== "string" || !Object.hasOwn(STICKY_KINDS, raw.kind) || !str(raw.text).trim()) return undefined;
  const placement = (["right", "left", "above", "below"] as const).find((p) => p === raw.placement) ?? "right";
  const connect = (["from_near", "to_near", "none"] as const).find((c) => c === raw.connect) ?? "none";
  return { ref: str(raw.ref).trim() || undefined, kind: raw.kind as StickyKind, text: str(raw.text), near_item_id: str(raw.near_item_id).trim(), placement, connect, reason: str(raw.reason) };
}

/**
 * Ghost stickies for suggestions: placed beside their anchor (an existing sticky or an earlier suggestion of the
 * same answer), moved sideways when the spot is taken. `suggestions` is the LLM's untrusted JSON: anything that is
 * not a suggestion with a known kind, a known anchor and text is dropped. A ghost anchored on another ghost connects to it by the ghost's id; accepting the first ghost
 * re-points the second (`retargetGhosts`).
 */
export function placeSuggestions(board: Board, suggestions: unknown, idPrefix: string, max = MAX_SUGGESTIONS): BoardGhost[] {
  const out: BoardGhost[] = [];
  const byRef = new Map<string, BoardGhost>();
  const byId = new Map(board.items.map((i) => [i.id, i]));
  const events = board.items.filter((i) => i.kind === "event");
  for (const [n, raw] of (Array.isArray(suggestions) ? suggestions : []).entries()) {
    if (out.length >= max) break;
    const s = suggestionOf(raw);
    if (!s) continue;
    const kind = s.kind;
    const meta = STICKY_KINDS[kind];
    const id = `${idPrefix}-${n}`;
    const nearKey = s.near_item_id;
    const ghostNear = nearKey ? byRef.get(nearKey) : undefined;
    const itemNear = nearKey ? byId.get(nearKey) : undefined;
    let near: { id: string; x: number; y: number; w: number; h: number } | undefined;
    if (itemNear) near = itemNear;
    else if (ghostNear) near = { id: ghostNear.id, x: ghostNear.x, y: ghostNear.y, w: STICKY_KINDS[ghostNear.kind].w, h: STICKY_KINDS[ghostNear.kind].h };
    else if (nearKey) continue;
    const taken: (BoardItem | BoardGhost)[] = [...board.items, ...out];
    let x: number;
    let y: number;
    let dir: 1 | -1 = 1;
    if (near) {
      if (s.placement === "left") {
        x = near.x - meta.w - GAP;
        y = near.y;
        dir = -1;
      } else if (s.placement === "above") {
        x = near.x;
        y = near.y - meta.h - GAP;
      } else if (s.placement === "below") {
        x = near.x;
        y = near.y + near.h + GAP;
      } else {
        x = near.x + near.w + GAP;
        y = near.y;
      }
    } else {
      // The end of the timeline: right of the last event (or of everything), on the events' row.
      const row = [...events, ...out.filter((g) => g.kind === "event")];
      const right = (g: BoardItem | BoardGhost) => g.x + ("w" in g ? g.w : STICKY_KINDS[g.kind].w);
      const last = (row.length ? row : taken).reduce<BoardItem | BoardGhost | undefined>((a, b) => (!a || right(b) > right(a) ? b : a), undefined);
      x = last ? right(last) + GAP : 0;
      y = row.length ? Math.min(...row.map((g) => g.y)) : (last?.y ?? 0);
    }
    // Beside the anchor when that spot is free; otherwise in the rows below it (then above), which keeps a command
    // next to its event when the events stand side by side; only then further along the row.
    const spots = near ? [{ x, y }, ...[0, 1, 2, 3].map((k) => ({ x: near.x, y: near.y + near.h + GAP + k * (meta.h + GAP) })), { x: near.x, y: near.y - meta.h - GAP }] : [{ x, y }];
    const free = spots.find((p) => !collides(taken, p.x, p.y, meta.w, meta.h));
    if (free) ({ x, y } = free);
    else x = freeSpot(taken, x, y, meta.w, meta.h, dir);
    const connect = near && s.connect === "from_near" ? { from: near.id, to: id } : near && s.connect === "to_near" ? { from: id, to: near.id } : undefined;
    const ghost: BoardGhost = { id, kind, text: s.text.trim().slice(0, MAX_TEXT), x, y, ...(connect ? { connect } : {}), reason: s.reason.slice(0, MAX_REASON), source: "llm" };
    out.push(ghost);
    if (s.ref) byRef.set(s.ref, ghost);
  }
  return out;
}

const sizeOf = (g: BoardItem | BoardGhost) => ("w" in g ? { w: g.w, h: g.h } : STICKY_KINDS[g.kind]);

const MARGIN = 16;

function collides(taken: readonly (BoardItem | BoardGhost)[], x: number, y: number, w: number, h: number): boolean {
  return taken.some((t) => t.x < x + w + MARGIN && t.x + sizeOf(t).w + MARGIN > x && t.y < y + h + MARGIN && t.y + sizeOf(t).h + MARGIN > y);
}

/**
 * The nearest x from `x` (moving in `dir`) where a w × h sticky at y keeps MARGIN from every sticky in `taken`.
 * One sweep over the row sorted in the search direction: a sticky passed once can never block again.
 */
function freeSpot(taken: readonly (BoardItem | BoardGhost)[], x: number, y: number, w: number, h: number, dir: 1 | -1): number {
  const row = taken
    .filter((t) => t.y < y + h + MARGIN && t.y + sizeOf(t).h + MARGIN > y)
    .map((t) => ({ left: t.x, right: t.x + sizeOf(t).w }))
    .sort((a, b) => (dir === 1 ? a.left - b.left : b.right - a.right));
  for (const t of row) {
    if (dir === 1) {
      if (t.left >= x + w + MARGIN) break;
      if (t.right + MARGIN > x) x = t.right + MARGIN;
    } else {
      if (t.right + MARGIN <= x) break;
      if (t.left < x + w + MARGIN) x = t.left - w - MARGIN;
    }
  }
  return x;
}

/** After a ghost became the sticky `itemId`, ghosts connected to the ghost connect to the sticky instead. */
export function retargetGhosts(ghosts: readonly BoardGhost[], ghostId: string, itemId: string): BoardGhost[] {
  return ghosts.map((g) =>
    g.connect && (g.connect.from === ghostId || g.connect.to === ghostId)
      ? { ...g, connect: { from: g.connect.from === ghostId ? itemId : g.connect.from, to: g.connect.to === ghostId ? itemId : g.connect.to } }
      : g,
  );
}

/** What the facilitator is told about the board: the workshop step, its checks and the board's findings. */
export interface FacilitatorBrief {
  phase: { id: string; index: number; title: string; goal: string; prompts: string[]; kinds: string[]; minutes: number; timerEndsAt?: string };
  phases: { id: string; title: string }[];
  checks: { label: string; done: boolean; stickies: string[] }[];
  findings: { severity: string; message: string; hint?: string; stickies: string[] }[];
  counts: Record<string, number>;
}

const named = (board: Board, ids: string[]) =>
  ids
    .slice(0, 8)
    .map((id) => {
      const i = board.items.find((x) => x.id === id);
      return i ? `${id}「${i.text.trim() || "無題"}」` : (board.frames.find((f) => f.id === id)?.title ?? id);
    });

export function facilitatorBrief(board: Board): FacilitatorBrief {
  const phase = phaseOf(board);
  const counts: Record<string, number> = {};
  for (const i of board.items) if (i.text.trim()) counts[i.kind] = (counts[i.kind] ?? 0) + 1;
  counts.frame = board.frames.length;
  counts.arrow = board.connectors.length;
  return {
    phase: {
      id: phase.id,
      index: WORKSHOP_PHASES.indexOf(phase) + 1,
      title: phase.title,
      goal: phase.goal,
      prompts: phase.prompts,
      kinds: phase.kinds.map((k) => STICKY_KINDS[k].label),
      minutes: phase.minutes,
      ...(board.workshop?.timerEndsAt ? { timerEndsAt: board.workshop.timerEndsAt } : {}),
    },
    phases: WORKSHOP_PHASES.map((p) => ({ id: p.id, title: p.title })),
    checks: phase.checks(board).map((c) => ({ label: c.label, done: c.done, stickies: named(board, c.itemIds) })),
    findings: analyzeBoard(board)
      .slice(0, 12)
      .map((f) => ({ severity: f.severity, message: f.message, ...(f.hint ? { hint: f.hint } : {}), stickies: named(board, f.itemIds) })),
    counts,
  };
}

/** One message of a facilitation chat (kept in the browser per board). */
export interface FacilitatorMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  /** Who wrote a user message. */
  author?: string;
  at: string;
  /** Assistant: suggested stickies (ghosts placed against the board as it was then). */
  ghosts?: BoardGhost[];
  /** Assistant: the workshop step it proposes to move to. */
  nextPhase?: string;
  /** Assistant: stickies it talks about. */
  focus?: string[];
  /** Assistant: short answers to click. */
  options?: string[];
}

/** The facilitator's answer after the server checked it against the board. */
export interface FacilitatorTurn {
  reply: string;
  ghosts: BoardGhost[];
  nextPhase?: string;
  focus: string[];
  options: string[];
}

/** Raw structured answer of the model (FACILITATOR_SCHEMA). */
export interface FacilitatorAnswer {
  reply: string;
  suggestions: StickySuggestion[];
  next_phase: string;
  focus_item_ids: string[];
  options: string[];
}

/**
 * Checks a model answer (untrusted JSON, FacilitatorAnswer when well formed) against the board: known phases and
 * stickies only, ghosts placed, lengths capped.
 */
export function facilitatorTurn(board: Board, raw: unknown, idPrefix: string): FacilitatorTurn | undefined {
  if (!isRecord(raw)) return undefined;
  const answer = raw as Partial<Record<keyof FacilitatorAnswer, unknown>>;
  const reply = str(answer.reply).trim().slice(0, 4000);
  if (!reply) return undefined;
  const ids = new Set([...board.items.map((i) => i.id), ...board.frames.map((f) => f.id)]);
  const next = WORKSHOP_PHASES.find((p) => p.id === answer.next_phase);
  return {
    reply,
    ghosts: placeSuggestions(board, answer.suggestions, idPrefix),
    ...(next && next.id !== phaseOf(board).id ? { nextPhase: next.id } : {}),
    focus: (Array.isArray(answer.focus_item_ids) ? answer.focus_item_ids : []).filter((id): id is string => typeof id === "string" && ids.has(id)).slice(0, 20),
    options: (Array.isArray(answer.options) ? answer.options : []).filter((o): o is string => typeof o === "string" && !!o.trim()).map((o) => o.trim().slice(0, 120)).slice(0, 4),
  };
}
