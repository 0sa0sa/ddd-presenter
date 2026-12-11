/**
 * Discovery board (EventStorming) — pure logic shared by the server and the Web canvas:
 * geometry, heuristic assistance, aggregate / context suggestions and model skeleton generation.
 * Suggestions are proposals only; nothing is decided automatically.
 */
import { parseDocument } from "yaml";
import { applyEdits, type EditOp } from "./edit.ts";
import { parseModel } from "./parse.ts";
import { PASCAL, pascal, SNAKE, toSnake } from "./names.ts";
import { analyzeModel, parseEventRef, validateModelText } from "./validate.ts";
import type { Diagnostic } from "./diagnostics.ts";
import type { ContextIR, ModelIR, StepIR, UseCaseIR } from "./ir.ts";

// Item-level board changes live in their own module; exported from here so `@ddd/core` carries them.
export * from "./board-ops.ts";

// ---------------------------------------------------------------------------
// Board document
// ---------------------------------------------------------------------------

export type StickyKind = "event" | "command" | "actor" | "policy" | "aggregate" | "read_model" | "external_system" | "hotspot" | "rule" | "note";

export interface BoardItem {
  id: string;
  kind: StickyKind;
  text: string;
  /** Identifier used when the item becomes a model element (ASCII). */
  codeName?: string;
  /** Commands only: this command creates the aggregate (becomes a factory). */
  creates?: boolean;
  /** Events only: a pivotal event that marks a turning point (and often a context boundary). */
  pivotal?: boolean;
  /** Hotspots only: the team reached a conclusion (kept on the board as a record). */
  resolved?: boolean;
  resolution?: string;
  /** Usernames that dot-voted for this sticky (one entry per vote). */
  votes?: string[];
  comments?: BoardComment[];
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface BoardComment {
  id: string;
  author: string;
  text: string;
  at: string;
}

export type Subdomain = "core" | "supporting" | "generic";

export const SUBDOMAIN_LABEL: Record<Subdomain, { label: string; help: string }> = {
  core: { label: "コア", help: "競争力の源。いちばん力を入れて作り込む" },
  supporting: { label: "支援", help: "業務に必要だが差別化にはならない。シンプルに作る" },
  generic: { label: "汎用", help: "どこでも同じ。既製品や外部サービスを使う" },
};

/** A horizontal band (e.g. one actor's or one process's lane) spanning the board. */
export interface BoardLane {
  id: string;
  title: string;
  y: number;
  h: number;
}

export interface BoardFrame {
  id: string;
  title: string;
  codeName?: string;
  subdomain?: Subdomain;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface BoardConnector {
  id: string;
  from: string;
  to: string;
  label?: string;
}

export interface Board {
  version: 1;
  items: BoardItem[];
  frames: BoardFrame[];
  connectors: BoardConnector[];
  lanes?: BoardLane[];
  /** Shared workshop state (everyone on the board sees the same step and timer). */
  workshop?: WorkshopState;
}

export interface WorkshopState {
  phase: string;
  /** ISO time the current timebox ends. */
  timerEndsAt?: string;
  /** Dot votes each person may place (default 3). */
  votesPerPerson?: number;
}

export interface StickyMeta {
  label: string;
  help: string;
  /** How the code name is written when the item becomes a model element; null = not converted. */
  code: "pascal" | "snake" | null;
  /** Default size. */
  w: number;
  h: number;
  /** Sticky colour in exports (SVG, draw.io); the web canvas uses the same colours (styles.css). */
  fill: string;
}

export const STICKY_KINDS: Record<StickyKind, StickyMeta> = {
  event: { label: "ドメインイベント", help: "業務で起きた事実。過去形で書く（例: 招待が受諾された）", code: "pascal", w: 160, h: 100, fill: "#f7a24f" },
  command: { label: "コマンド", help: "誰かの意図・操作（例: 招待を受諾する）", code: "snake", w: 160, h: 100, fill: "#7cc0f2" },
  actor: { label: "アクター", help: "コマンドを実行する人・役割", code: null, w: 120, h: 60, fill: "#ffe27a" },
  policy: { label: "ポリシー", help: "「〜が起きたら〜する」という自動の反応。イベント → ポリシー → コマンドとつなぐ", code: "snake", w: 160, h: 100, fill: "#cfb0ec" },
  aggregate: { label: "集約", help: "コマンドを受けて整合性を守り、イベントを出すまとまり", code: "pascal", w: 200, h: 120, fill: "#fff1a8" },
  read_model: { label: "リードモデル", help: "判断に必要な情報・画面", code: null, w: 160, h: 100, fill: "#a5dca6" },
  external_system: { label: "外部システム", help: "自分たちの外にあるシステム", code: null, w: 160, h: 100, fill: "#f5b1cd" },
  hotspot: { label: "ホットスポット", help: "疑問・対立・未確定の論点", code: null, w: 160, h: 100, fill: "#ff7a7a" },
  rule: { label: "ルール", help: "守るべき条件（不変条件・状態ガードの候補）", code: null, w: 160, h: 90, fill: "#d7e1ea" },
  note: { label: "メモ", help: "自由なメモ", code: null, w: 160, h: 100, fill: "#f6f6f2" },
};

export function emptyBoard(): Board {
  return { version: 1, items: [], frames: [], connectors: [] };
}

/** Validates and normalizes untrusted board JSON (from storage or the network). */
export function normalizeBoard(raw: unknown): Board | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v) : d);
  const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");
  const kinds = Object.keys(STICKY_KINDS);
  // Ids are cut to 64 characters everywhere (arrow ends too), and the first element with an id wins.
  const id = (v: unknown) => str(v, 64);
  const firstById = <T extends { id: string }>(list: T[]): T[] => {
    const seen = new Set<string>();
    return list.filter((x) => !seen.has(x.id) && !!seen.add(x.id));
  };
  const items: BoardItem[] = Array.isArray(r.items)
    ? firstById(r.items.flatMap((x: any) => {
        if (!x || typeof x.id !== "string" || !kinds.includes(x.kind)) return [];
        const meta = STICKY_KINDS[x.kind as StickyKind];
        const item: BoardItem = { id: id(x.id), kind: x.kind, text: str(x.text, 500), x: num(x.x, 0), y: num(x.y, 0), w: Math.max(40, num(x.w, meta.w)), h: Math.max(30, num(x.h, meta.h)) };
        if (typeof x.codeName === "string" && x.codeName) item.codeName = str(x.codeName, 80);
        if (x.creates === true) item.creates = true;
        if (x.pivotal === true && x.kind === "event") item.pivotal = true;
        if (x.resolved === true && x.kind === "hotspot") item.resolved = true;
        if (typeof x.resolution === "string" && x.resolution && x.kind === "hotspot") item.resolution = str(x.resolution, 1000);
        if (Array.isArray(x.votes)) {
          const votes = x.votes.filter((v: unknown) => typeof v === "string" && v).slice(0, 200).map((v: string) => v.slice(0, 64));
          if (votes.length) item.votes = votes;
        }
        if (Array.isArray(x.comments)) {
          const comments = x.comments
            .filter((c: any) => c && typeof c.id === "string" && typeof c.text === "string" && c.text.trim())
            .slice(0, 200)
            .map((c: any) => ({ id: str(c.id, 64), author: str(c.author, 64), text: str(c.text, 2000), at: str(c.at, 40) }));
          if (comments.length) item.comments = comments;
        }
        return [item];
      }))
    : [];
  const frames: BoardFrame[] = Array.isArray(r.frames)
    ? firstById(r.frames.flatMap((f: any) => {
        if (!f || typeof f.id !== "string") return [];
        const frame: BoardFrame = { id: id(f.id), title: str(f.title, 120), x: num(f.x, 0), y: num(f.y, 0), w: Math.max(120, num(f.w, 600)), h: Math.max(80, num(f.h, 400)) };
        if (typeof f.codeName === "string" && f.codeName) frame.codeName = str(f.codeName, 80);
        if (f.subdomain === "core" || f.subdomain === "supporting" || f.subdomain === "generic") frame.subdomain = f.subdomain;
        return [frame];
      }))
    : [];
  const ids = new Set(items.map((i) => i.id));
  const connectors: BoardConnector[] = Array.isArray(r.connectors)
    ? firstById(r.connectors.flatMap((c: any) => {
        if (!c || typeof c.id !== "string" || typeof c.from !== "string" || typeof c.to !== "string") return [];
        const from = id(c.from);
        const to = id(c.to);
        if (!ids.has(from) || !ids.has(to) || from === to) return [];
        const conn: BoardConnector = { id: id(c.id), from, to };
        if (typeof c.label === "string" && c.label) conn.label = str(c.label, 120);
        return [conn];
      }))
    : [];
  const lanes: BoardLane[] = Array.isArray(r.lanes)
    ? firstById(r.lanes.flatMap((l: any) => (l && typeof l.id === "string" ? [{ id: id(l.id), title: str(l.title, 120), y: num(l.y, 0), h: Math.max(60, num(l.h, 220)) }] : []))).slice(0, 50)
    : [];
  const board: Board = { version: 1, items, frames, connectors };
  if (lanes.length) board.lanes = lanes;
  const w = r.workshop as Record<string, unknown> | undefined;
  if (w && typeof w === "object" && typeof w.phase === "string") {
    const workshop: WorkshopState = { phase: str(w.phase, 40) };
    if (typeof w.timerEndsAt === "string" && !Number.isNaN(Date.parse(w.timerEndsAt))) workshop.timerEndsAt = w.timerEndsAt;
    if (typeof w.votesPerPerson === "number" && w.votesPerPerson >= 1 && w.votesPerPerson <= 20) workshop.votesPerPerson = Math.round(w.votesPerPerson);
    board.workshop = workshop;
  }
  return board;
}

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

const center = (i: { x: number; y: number; w: number; h: number }) => ({ x: i.x + i.w / 2, y: i.y + i.h / 2 });

/** The (smallest) frame containing the item's center. Membership is purely geometric, as on a whiteboard. */
export function frameOf(board: Board, item: BoardItem): BoardFrame | undefined {
  const c = center(item);
  return board.frames
    .filter((f) => c.x >= f.x && c.x <= f.x + f.w && c.y >= f.y && c.y <= f.y + f.h)
    .sort((a, b) => a.w * a.h - b.w * b.h)[0];
}

/** Items whose center lies inside the frame (used to move them together with the frame). */
export function itemsInFrame(board: Board, frame: BoardFrame): BoardItem[] {
  // The cheap containment test first: only items inside this frame can have it as their smallest frame.
  return board.items.filter((i) => {
    const c = center(i);
    return c.x >= frame.x && c.x <= frame.x + frame.w && c.y >= frame.y && c.y <= frame.y + frame.h && frameOf(board, i)?.id === frame.id;
  });
}

type FrameLookup = (item: BoardItem) => BoardFrame | undefined;

/** `frameOf` computed at most once per item, for functions that ask about many items (O(items × frames) in total). */
function frameLookup(board: Board): FrameLookup {
  const seen = new Map<BoardItem, BoardFrame | undefined>();
  return (item) => {
    if (!seen.has(item)) seen.set(item, frameOf(board, item));
    return seen.get(item);
  };
}

const dist = (a: BoardItem, b: BoardItem) => Math.hypot(center(a).x - center(b).x, center(a).y - center(b).y);

// ---------------------------------------------------------------------------
// Assistance
// ---------------------------------------------------------------------------

export interface Finding {
  severity: "warning" | "info";
  code: string;
  message: string;
  hint?: string;
  itemIds: string[];
}

const PAST_TENSE = /(た|だ|済み|済|完了|終了|失敗|ed|en|done|failed|sent|made|paid)$/i;

/** Whether a sticky text reads as something that happened (the one rule every board check uses). */
export function isPastTense(text: string): boolean {
  return PAST_TENSE.test(text.trim());
}

function label(i: BoardItem): string {
  return i.text.trim() || `（${STICKY_KINDS[i.kind].label}・無題）`;
}

export function analyzeBoard(board: Board): Finding[] {
  const out: Finding[] = [];
  const byId = new Map(board.items.map((i) => [i.id, i]));
  const outs = new Map<string, BoardItem[]>();
  const ins = new Map<string, BoardItem[]>();
  for (const c of board.connectors) {
    const from = byId.get(c.from);
    const to = byId.get(c.to);
    if (!from || !to) continue;
    (outs.get(c.from) ?? outs.set(c.from, []).get(c.from)!).push(to);
    (ins.get(c.to) ?? ins.set(c.to, []).get(c.to)!).push(from);
  }
  const outgoing = (id: string) => outs.get(id) ?? [];
  const incoming = (id: string) => ins.get(id) ?? [];
  const of = (k: StickyKind) => board.items.filter((i) => i.kind === k);
  const frameOfItem = frameLookup(board);

  if (board.items.length === 0) {
    out.push({
      severity: "info",
      code: "empty-board",
      message: "まず、業務で起きる出来事（ドメインイベント）を時系列で左から右へ並べてみましょう",
      hint: "例:「招待が送られた」「招待が受諾された」。細かさより数を優先し、あとで整理します",
      itemIds: [],
    });
    return out;
  }

  for (const e of of("event")) {
    const t = e.text.trim();
    if (t && !isPastTense(t)) {
      out.push({ severity: "info", code: "event-not-past", message: `「${t}」は過去形になっていません`, hint: "イベントは起きた事実として書きます（〜した／〜された）", itemIds: [e.id] });
    }
    const sources = incoming(e.id).filter((x) => ["command", "policy", "external_system", "aggregate"].includes(x.kind));
    if (sources.length === 0) {
      out.push({ severity: "info", code: "event-without-cause", message: `「${label(e)}」を引き起こすものがありません`, hint: "コマンド・ポリシー・外部システムからイベントへ矢印を引くと、誰が何をしたかが分かります", itemIds: [e.id] });
    }
  }
  for (const c of of("command")) {
    if (!outgoing(c.id).some((x) => x.kind === "event")) {
      out.push({ severity: "warning", code: "command-without-event", message: `コマンド「${label(c)}」の結果のイベントがありません`, hint: "成功したら何が起きるか（イベント）を書き、コマンドから矢印を引きます", itemIds: [c.id] });
    }
    if (!incoming(c.id).some((x) => x.kind === "actor" || x.kind === "policy")) {
      out.push({ severity: "info", code: "command-without-trigger", message: `コマンド「${label(c)}」を誰が実行するかが分かりません`, hint: "アクターかポリシーからコマンドへ矢印を引きます", itemIds: [c.id] });
    }
  }
  for (const p of of("policy")) {
    if (!incoming(p.id).some((x) => x.kind === "event")) {
      out.push({ severity: "warning", code: "policy-without-trigger", message: `ポリシー「${label(p)}」のきっかけになるイベントがありません`, itemIds: [p.id] });
    }
    if (!outgoing(p.id).some((x) => x.kind === "command")) {
      out.push({
        severity: "warning",
        code: "policy-without-command",
        message: `ポリシー「${label(p)}」が実行するコマンドがありません`,
        hint: "ポリシーからコマンドへ矢印を引きます。モデルに反映すると、イベントを受けてそのコマンドの Use case を実行するポリシーになります",
        itemIds: [p.id],
      });
    }
  }

  const candidates = suggestAggregates(board, frameOfItem);
  for (const a of of("aggregate")) {
    const anchored = candidates.some((c) => c.aggregateItemId === a.id && c.commandIds.length);
    if (!anchored) {
      out.push({ severity: "warning", code: "aggregate-without-commands", message: `集約「${label(a)}」が受け取るコマンドがありません`, hint: "コマンドから集約へ矢印を引くか、集約の近くに置きます", itemIds: [a.id] });
    }
    const rules = rulesOf(board, a, frameOfItem);
    if (rules.length === 0) {
      out.push({
        severity: "info",
        code: "aggregate-without-rules",
        message: `集約「${label(a)}」が守るルールが書かれていません`,
        hint: "この集約が一度の変更で必ず守るべき条件（不変条件）をルール付箋で書きます。守るルールがなければ、集約にする必要がないかもしれません",
        itemIds: [a.id],
      });
    }
  }
  // Only groups with commands need an aggregate; a lone event may be a fact from outside.
  const floating = candidates.filter((c) => !c.aggregateItemId && c.commandIds.length > 0);
  for (const c of floating) {
    const existing = c.name ? of("aggregate").find((a) => a.text.trim() === c.name) : undefined;
    out.push({
      severity: "warning",
      code: "commands-without-aggregate",
      message: `${c.commandIds.length} 個のコマンドと ${c.eventIds.length} 個のイベントに、担当する集約がありません`,
      hint: existing
        ? `既存の集約「${existing.text.trim()}」が担当するなら、コマンドからその集約へ矢印を引きます`
        : c.name
          ? `「${c.name}」を集約にする案があります（補助パネルの候補から置けます）`
          : "どの集約がこのコマンドを受けて整合性を守るかを話し合います",
      itemIds: [...c.commandIds, ...c.eventIds],
    });
  }

  const hotspots = of("hotspot").filter((h) => !h.resolved);
  if (hotspots.length) {
    out.push({ severity: "warning", code: "open-hotspots", message: `未解決の論点が ${hotspots.length} 件あります`, hint: "モデルに反映する前に、ドメインエキスパートと結論を出します", itemIds: hotspots.map((h) => h.id) });
  }

  if (board.frames.length === 0 && board.items.length >= 12) {
    out.push({ severity: "info", code: "no-contexts", message: "コンテキストの境界（フレーム）がまだありません", hint: "言葉の意味が変わる所・担当チームが変わる所・ポリシーでつながる所が境界の候補です", itemIds: [] });
  }
  const outside = board.items.filter((i) => board.frames.length > 0 && ["event", "command", "aggregate", "policy"].includes(i.kind) && !frameOfItem(i));
  if (outside.length) {
    out.push({ severity: "info", code: "outside-contexts", message: `${outside.length} 枚の付箋がどのコンテキストにも入っていません`, itemIds: outside.map((i) => i.id) });
  }
  const insideOf = new Map<BoardFrame, BoardItem[]>();
  for (const i of board.items) {
    const f = frameOfItem(i);
    if (f) (insideOf.get(f) ?? insideOf.set(f, []).get(f)!).push(i);
  }
  for (const f of board.frames) {
    const inside = insideOf.get(f) ?? [];
    const aggs = inside.filter((i) => i.kind === "aggregate").length;
    const events = inside.filter((i) => i.kind === "event").length;
    if (aggs > 4 || events > 25) {
      out.push({
        severity: "info",
        code: "large-context",
        message: `コンテキスト「${f.title || "無題"}」が大きくなっています（集約 ${aggs}・イベント ${events}）`,
        hint: "同じ言葉が別の意味で使われていないか、別のチームが担当する部分がないかを確認します。分割するかどうかは皆さんが決めます",
        itemIds: inside.map((i) => i.id),
      });
    }
  }
  for (const c of candidates) {
    if (c.extraAggregateIds.length) {
      out.push({
        severity: "info",
        code: "aggregates-linked",
        message: `複数の集約が同じコマンド・イベントの流れでつながっています`,
        hint: "1つのコマンドで複数の集約を同時に変えていないか確認します。集約をまたぐ変更はイベントで伝えるのが基本です",
        itemIds: [c.aggregateItemId!, ...c.extraAggregateIds],
      });
    }
  }
  return out;
}

/** Rule stickies connected to, or sitting close to, an aggregate. */
export function rulesOf(board: Board, aggregate: BoardItem, frameOfItem: FrameLookup = (i) => frameOf(board, i)): BoardItem[] {
  const connected = new Set(board.connectors.flatMap((c) => (c.from === aggregate.id ? [c.to] : c.to === aggregate.id ? [c.from] : [])));
  return board.items.filter((i) => i.kind === "rule" && (connected.has(i.id) || (dist(i, aggregate) < 260 && frameOfItem(i)?.id === frameOfItem(aggregate)?.id)));
}

// ---------------------------------------------------------------------------
// Aggregate candidates and context map
// ---------------------------------------------------------------------------

export interface AggregateCandidate {
  id: string;
  /** Existing aggregate sticky this group belongs to, if any. */
  aggregateItemId?: string;
  /** Other aggregate stickies in the same flow (a smell). */
  extraAggregateIds: string[];
  /** Suggested name for a new aggregate (derived from the sticky texts). */
  name?: string;
  frameId?: string;
  commandIds: string[];
  eventIds: string[];
  reason: string;
  /** Where to place a new aggregate sticky for this group. */
  position: { x: number; y: number };
}

/** Groups commands and events that change the same thing. Proposals only. */
export function suggestAggregates(board: Board, frameOfItem: FrameLookup = frameLookup(board)): AggregateCandidate[] {
  const relevant = board.items.filter((i) => i.kind === "command" || i.kind === "event" || i.kind === "aggregate");
  const ids = new Set(relevant.map((i) => i.id));
  const itemById = new Map(relevant.map((i) => [i.id, i]));
  const adj = new Map<string, Set<string>>(relevant.map((i) => [i.id, new Set<string>()]));
  for (const c of board.connectors) {
    if (!ids.has(c.from) || !ids.has(c.to)) continue;
    const a = itemById.get(c.from)!;
    const b = itemById.get(c.to)!;
    // Event → command links are cross-aggregate reactions (via policies), not the same aggregate.
    if (a.kind === "event" && b.kind === "command") continue;
    adj.get(c.from)!.add(c.to);
    adj.get(c.to)!.add(c.from);
  }
  const seen = new Set<string>();
  const groups: BoardItem[][] = [];
  for (const item of relevant) {
    if (seen.has(item.id)) continue;
    const group: BoardItem[] = [];
    const stack = [item.id];
    while (stack.length) {
      const id = stack.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      group.push(itemById.get(id)!);
      for (const n of adj.get(id) ?? []) stack.push(n);
    }
    groups.push(group);
  }

  const aggregates = board.items.filter((i) => i.kind === "aggregate").map((a) => ({ a, frameId: frameOfItem(a)?.id }));
  const out: AggregateCandidate[] = [];
  for (const g of groups) {
    const commands = g.filter((i) => i.kind === "command");
    const events = g.filter((i) => i.kind === "event");
    const aggs = g.filter((i) => i.kind === "aggregate");
    if (!commands.length && !events.length && aggs.length) {
      // An aggregate with nothing connected: still report it (no commands).
      out.push({ id: `cand-${aggs[0]!.id}`, aggregateItemId: aggs[0]!.id, extraAggregateIds: aggs.slice(1).map((a) => a.id), commandIds: [], eventIds: [], reason: "つながっているコマンドがありません", frameId: frameOfItem(aggs[0]!)?.id, position: { x: aggs[0]!.x, y: aggs[0]!.y } });
      continue;
    }
    if (!commands.length && !events.length) continue;
    const members = [...commands, ...events];
    const cx = members.reduce((n, i) => n + center(i).x, 0) / members.length;
    const cy = members.reduce((n, i) => n + center(i).y, 0) / members.length;
    const frame = frameOfItem(members[0]!);
    let anchor = aggs[0];
    let reason = anchor ? `矢印で「${label(anchor)}」とつながっています` : "";
    if (!anchor) {
      const near = aggregates
        .filter((x) => x.frameId === frame?.id)
        .map(({ a }) => ({ a, d: Math.hypot(center(a).x - cx, center(a).y - cy) }))
        .filter((x) => x.d < 450)
        .sort((x, y) => x.d - y.d)[0];
      if (near) {
        anchor = near.a;
        reason = `「${label(near.a)}」の近くにあります`;
      }
    }
    const name = anchor ? undefined : guessNoun(members.map((m) => m.text));
    out.push({
      id: `cand-${members[0]!.id}`,
      aggregateItemId: anchor?.id,
      extraAggregateIds: aggs.filter((a) => a.id !== anchor?.id).map((a) => a.id),
      name,
      frameId: frame?.id,
      commandIds: commands.map((c) => c.id),
      eventIds: events.map((e) => e.id),
      reason: anchor ? reason : name ? `コマンドとイベントの文に「${name}」が共通して出てきます` : "担当する集約がまだありません",
      position: { x: Math.round(cx - 100), y: Math.round(Math.max(...members.map((m) => m.y + m.h)) + 40) },
    });
  }
  return out;
}

/** Most common leading noun in the texts: 「招待を送る」「招待が受諾された」→「招待」, "Accept invitation" → "Invitation". */
export function guessNoun(texts: string[]): string | undefined {
  const counts = new Map<string, number>();
  for (const t of texts) {
    const text = t.trim();
    if (!text) continue;
    const ja = /^(.+?)(を|が|は|の|に)/.exec(text);
    let noun: string | undefined;
    if (ja && /[぀-ヿ一-鿿]/.test(ja[1]!)) noun = ja[1];
    else if (/^[A-Za-z]/.test(text)) {
      const words = text.split(/\s+/).filter((w) => /^[A-Za-z]+$/.test(w));
      const stop = new Set(["a", "an", "the", "to", "of", "for", "was", "is", "be", "been"]);
      const content = words.filter((w) => !stop.has(w.toLowerCase()));
      // "Invitation accepted" → first word; "Accept invitation" → last word.
      noun = content.length > 1 && /(ed|en)$/i.test(content[content.length - 1]!) ? content[0] : content[content.length - 1];
      if (noun) noun = noun[0]!.toUpperCase() + noun.slice(1).toLowerCase();
    }
    if (noun) counts.set(noun, (counts.get(noun) ?? 0) + 1);
  }
  const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  return best?.[0];
}

export interface ContextLink {
  fromFrameId: string;
  toFrameId: string;
  /** Texts of the event → (policy →) command chain. */
  via: string[];
}

/** Relations between contexts: an event in one frame triggers (via a policy) a command in another. */
export function contextMap(board: Board): ContextLink[] {
  const byId = new Map(board.items.map((i) => [i.id, i]));
  const links: ContextLink[] = [];
  const frameOfItem = frameLookup(board);
  const add = (from: BoardItem, to: BoardItem, via: string[]) => {
    const a = frameOfItem(from);
    const b = frameOfItem(to);
    if (a && b && a.id !== b.id) links.push({ fromFrameId: a.id, toFrameId: b.id, via });
  };
  for (const c of board.connectors) {
    const from = byId.get(c.from);
    const to = byId.get(c.to);
    if (!from || !to) continue;
    if (from.kind === "event" && to.kind === "command") add(from, to, [label(from), label(to)]);
    if (from.kind === "event" && to.kind === "policy") {
      for (const c2 of board.connectors.filter((x) => x.from === to.id)) {
        const cmd = byId.get(c2.to);
        if (cmd?.kind === "command") add(from, cmd, [label(from), label(to), label(cmd)]);
      }
    }
  }
  return links;
}

// ---------------------------------------------------------------------------
// Board → model
// ---------------------------------------------------------------------------

export interface NameRequest {
  /** Item or frame id; "__default_context" when no frames exist. */
  id: string;
  kind: StickyKind | "context";
  text: string;
  /** Suggested code name (from ASCII text) or "" when the label is not ASCII. */
  suggested: string;
  style: "pascal" | "snake";
}

export interface ReflectResult {
  ok: boolean;
  /** Elements that need a valid code name before reflecting. */
  names: NameRequest[];
  missing: NameRequest[];
  yaml?: string;
  /** Items that are intentionally not converted (with the reason). */
  skipped: { id: string; text: string; reason: string }[];
  diagnostics: Diagnostic[];
  error?: string;
  summary: string[];
}


function asciiWords(text: string): string[] | undefined {
  if (!/^[\x20-\x7e]+$/.test(text.trim())) return undefined;
  const words = text.trim().split(/[^A-Za-z0-9]+/).filter(Boolean);
  return words.length ? words : undefined;
}

export function suggestCodeName(text: string, style: "pascal" | "snake"): string {
  const words = asciiWords(text);
  if (!words) return "";
  if (style === "pascal") {
    const s = words.map((w) => w[0]!.toUpperCase() + w.slice(1)).join("");
    return /^[A-Z]/.test(s) ? s : "";
  }
  const s = words
    .map((w) => w.replace(/([a-z0-9])([A-Z])/g, "$1_$2"))
    .join("_")
    .toLowerCase();
  return /^[a-z]/.test(s) ? s : "";
}

export type Skipped = ReflectResult["skipped"][number];

export interface PlannedCommand {
  item: BoardItem;
  name: string;
  /** Events the command sticky points at. */
  events: { item: BoardItem; name: string }[];
  /** The actor sticky pointing at the command. */
  actor?: string;
}

export interface PlannedAggregate {
  item: BoardItem;
  name: string;
  rules: BoardItem[];
  commands: PlannedCommand[];
}

export interface PlannedContext {
  /** Frame id, or "__default_context" when the aggregate sits in no frame. */
  frameId: string;
  frame?: BoardFrame;
  name: string;
  title: string;
  aggregates: PlannedAggregate[];
}

/** An event → policy → command chain (one per pair when a policy has several). */
export interface PlannedPolicy {
  item: BoardItem;
  name: string;
  event: BoardItem;
  eventName: string;
  /** The context of the frame the event sticky sits in (used when no reflected aggregate emits the event). */
  eventFrameContext: string;
  command: BoardItem;
}

/** What the board says, read from geometry and arrows only: no model is consulted. */
export interface BoardPlan {
  contexts: PlannedContext[];
  policies: PlannedPolicy[];
  /** Every code name the reflection needs, and the ones that are not valid yet. */
  names: NameRequest[];
  missing: NameRequest[];
  /** Stickies the board alone already rules out, with the reason. */
  skipped: Skipped[];
}

/** Reads contexts, aggregates, commands, events and policies off the board, with their code names. */
export function planFromBoard(board: Board, names: Record<string, string> = {}): BoardPlan {
  const skipped: Skipped[] = [];
  const requests: NameRequest[] = [];
  /** One rule for every element: explicit name > code name on the board > default > derived from ASCII text. */
  const resolve = (id: string, text: string, style: "pascal" | "snake"): string =>
    names[id] || boardCodeName(board, id) || (id === "__default_context" ? "Core" : "") || suggestCodeName(text, style);
  const nameOf = (id: string, kind: NameRequest["kind"], text: string, style: "pascal" | "snake"): string => {
    requests.push({ id, kind, text, suggested: suggestCodeName(text, style) || (id === "__default_context" ? "Core" : ""), style });
    return resolve(id, text, style);
  };

  const frameOfItem = frameLookup(board);
  const candidates = suggestAggregates(board, frameOfItem);
  const byId = new Map(board.items.map((i) => [i.id, i]));
  const contextKey = (i: BoardItem) => frameOfItem(i)?.id ?? "__default_context";
  const contexts: PlannedContext[] = [];
  const contextFor = (key: string) => {
    let c = contexts.find((x) => x.frameId === key);
    if (!c) {
      const frame = board.frames.find((f) => f.id === key);
      const title = frame?.title ?? "Core";
      c = { frameId: key, ...(frame ? { frame } : {}), title, name: nameOf(key, "context", title, "pascal"), aggregates: [] };
      contexts.push(c);
    }
    return c;
  };

  for (const a of board.items.filter((i) => i.kind === "aggregate")) {
    const ctx = contextFor(contextKey(a));
    const cand = candidates.find((c) => c.aggregateItemId === a.id);
    const commands = (cand?.commandIds ?? []).map((id) => byId.get(id)!).filter(Boolean);
    const agg: PlannedAggregate = { item: a, name: nameOf(a.id, "aggregate", a.text, "pascal"), rules: rulesOf(board, a, frameOfItem), commands: [] };
    for (const cmd of commands) {
      const events = board.connectors
        .filter((c) => c.from === cmd.id)
        .map((c) => byId.get(c.to)!)
        .filter((i) => i?.kind === "event")
        .map((e) => ({ item: e, name: nameOf(e.id, "event", e.text, "pascal") }));
      const actor = board.connectors
        .filter((c) => c.to === cmd.id)
        .map((c) => byId.get(c.from))
        .find((i) => i?.kind === "actor")?.text;
      agg.commands.push({ item: cmd, name: nameOf(cmd.id, "command", cmd.text, "snake"), events, actor });
    }
    ctx.aggregates.push(agg);
  }
  for (const c of candidates.filter((x) => !x.aggregateItemId)) {
    for (const id of [...c.commandIds, ...c.eventIds]) skipped.push({ id, text: byId.get(id)?.text ?? "", reason: "担当する集約が決まっていません（補助パネルの候補から集約を置くと反映できます）" });
  }
  // Event → policy → command chains become policies of the command's context (names are requested like the rest).
  const policies: PlannedPolicy[] = [];
  for (const p of board.items.filter((i) => i.kind === "policy")) {
    const events = board.connectors.filter((c) => c.to === p.id).map((c) => byId.get(c.from)).filter((i): i is BoardItem => i?.kind === "event");
    const commands = board.connectors.filter((c) => c.from === p.id).map((c) => byId.get(c.to)).filter((i): i is BoardItem => i?.kind === "command");
    if (!events.length || !commands.length) {
      skipped.push({ id: p.id, text: p.text, reason: events.length ? "実行するコマンドがありません（ポリシーからコマンドへ矢印を引くと反映できます）" : "きっかけのイベントがありません（イベントからポリシーへ矢印を引くと反映できます）" });
      continue;
    }
    const pairs = events.flatMap((e) => commands.map((c) => ({ e, c })));
    pairs.forEach(({ e, c }, i) => {
      const eventName = nameOf(e.id, "event", e.text, "pascal");
      const commandName = resolve(c.id, c.text, "snake");
      // Default: <command>_on_<event>, e.g. send_welcome_mail_on_invitation_accepted.
      const fallback = SNAKE.test(commandName) && PASCAL.test(eventName) ? `${commandName}_on_${toSnake(eventName)}` : "";
      const base = names[p.id] || boardCodeName(board, p.id) || suggestCodeName(p.text, "snake") || fallback;
      if (i === 0) requests.push({ id: p.id, kind: "policy", text: p.text, suggested: suggestCodeName(p.text, "snake") || fallback, style: "snake" });
      const key = contextKey(e);
      const eventFrameContext = contexts.find((x) => x.frameId === key)?.name ?? resolve(key, board.frames.find((f) => f.id === key)?.title ?? "Core", "pascal");
      policies.push({ item: p, name: i === 0 ? base : base && `${base}_${i + 1}`, event: e, eventName, eventFrameContext, command: c });
    });
  }
  for (const i of board.items) {
    if (i.kind === "hotspot") skipped.push({ id: i.id, text: i.text, reason: "未解決の論点です" });
    if (i.kind === "read_model" || i.kind === "external_system") skipped.push({ id: i.id, text: i.text, reason: `${STICKY_KINDS[i.kind].label}はモデルの対象外です` });
  }

  const unique = new Map<string, NameRequest>();
  for (const r of requests) unique.set(r.id, r);
  const allNames = [...unique.values()];
  const finalName = (r: NameRequest) => (r.kind === "policy" ? policies.find((x) => x.item.id === r.id)?.name ?? "" : resolve(r.id, r.text, r.style));
  const missing = allNames.filter((r) => {
    const n = finalName(r);
    return !(r.style === "pascal" ? PASCAL.test(n) : SNAKE.test(n));
  });
  return { contexts, policies, names: allNames, missing, skipped };
}

/** The use case a new command gets: load (or create), invoke, save, publish. */
export function useCaseSkeleton(aggregate: string, operation: string, options: { creates?: boolean; emits?: readonly string[] } = {}): { input: { name: string; type: string }[]; steps: Record<string, unknown>[]; notFound?: string } {
  const variable = toSnake(aggregate);
  const idField = `${variable}_id`;
  const publish = (options.emits ?? []).map((e) => ({ publish_after_commit: e }));
  if (options.creates) {
    return { input: [], steps: [{ create: { aggregate, factory: operation, as: variable, args: { id: "ids.new" } } }, { save: variable }, ...publish, { return: `${variable}.id` }] };
  }
  const notFound = `${aggregate}NotFound`;
  return {
    input: [{ name: idField, type: "UUID" }],
    steps: [{ load: { aggregate, by: idField, as: variable, not_found: notFound } }, { invoke: { target: variable, operation } }, { save: variable }, ...publish],
    notFound,
  };
}

/** The use case that runs `aggregate.operation`: one named like the operation, else one whose steps run it. */
export function invokerOf(context: ContextIR, aggregate: string, operation: string): UseCaseIR | undefined {
  return context.useCases.find((u) => u.name === operation) ?? context.useCases.find((u) => operationsRunBy(u.steps).some((r) => r.aggregate === aggregate && r.operation === operation));
}

/**
 * The structural edits that add what the plan has and the model lacks. Existing elements are never modified, and
 * every planned element that cannot be written lands in `skipped` with the reason.
 */
export function planToEdits(plan: BoardPlan, current: ModelIR): { ops: EditOp[]; skipped: Skipped[]; summary: string[] } {
  const skipped: Skipped[] = [];
  const summary: string[] = [];
  const ops: EditOp[] = [];
  const currentEvents = analyzeModel(current).contexts;
  /** What the reflection produces, for wiring policies afterwards. */
  const produced = {
    contextIndex: new Map<string, number>(),
    /** context → event name → payload field names and emitting aggregate */
    events: new Map<string, Map<string, { fields: string[]; aggregate: string }>>(),
    /** command sticky id → the use case that will run it */
    useCases: new Map<string, { context: string; name: string; input: { name: string; required: boolean }[] }>(),
    /** event sticky id → context of the aggregate that emits it (where the sticky sits does not matter) */
    eventContexts: new Map<string, string>(),
  };
  let newContexts = 0;

  for (const c of plan.contexts) {
    const ctxName = c.name;
    const existingCtx = current.contexts.find((x) => x.name === ctxName);
    const ctxIndex = existingCtx ? current.contexts.indexOf(existingCtx) : undefined;
    produced.contextIndex.set(ctxName, ctxIndex ?? current.contexts.length + newContexts++);
    const errors: Record<string, unknown>[] = [];
    const aggregatesOut: Record<string, unknown>[] = [];
    const useCasesOut: Record<string, unknown>[] = [];
    const glossary: Record<string, unknown>[] = [];
    const needNotFound = new Set<string>();

    for (const a of c.aggregates) {
      const aggName = a.name;
      const existingAgg = existingCtx?.aggregates.find((x) => x.name === aggName);
      const operations: Record<string, unknown>[] = [];
      const factories: Record<string, unknown>[] = [];
      if (a.item.text.trim() && !/^[\x20-\x7e]+$/.test(a.item.text)) glossary.push({ term: a.item.text.trim(), definition: `集約 ${aggName}` });
      const ctxEvents = existingCtx ? currentEvents.get(existingCtx.name)?.events : undefined;
      const aggFieldNames = new Set(existingAgg?.fields.map((f) => f.name) ?? ["id"]);
      for (const cmd of a.commands) {
        const opName = cmd.name;
        // An event that already exists keeps its contract; reuse it only if its payload can be filled from the aggregate.
        const emits = cmd.events.flatMap((e) => {
          const known = ctxEvents?.get(e.name);
          if (!known) return [{ name: e.name, fields: ["id"] }];
          if (known.fields.every((f) => aggFieldNames.has(f.name))) return [{ name: e.name, fields: known.fields.map((f) => f.name) }];
          skipped.push({ id: e.item.id, text: e.item.text, reason: `既存のイベント ${e.name} は操作の引数を含むため、発生させる操作は手で書きます` });
          return [];
        });
        for (const e of cmd.events) {
          if (e.item.text.trim() && !/^[\x20-\x7e]+$/.test(e.item.text)) glossary.push({ term: e.item.text.trim(), definition: `イベント ${e.name}` });
        }
        for (const e of cmd.events) produced.eventContexts.set(e.item.id, ctxName);
        const existingOp = existingAgg && [...existingAgg.operations, ...existingAgg.factories].find((o) => o.name === opName);
        const requiredFields = existingAgg?.fields.filter((f) => f.required && f.name !== existingAgg.identity) ?? [];
        if (!existingOp && cmd.item.creates && requiredFields.length) {
          skipped.push({ id: cmd.item.id, text: cmd.item.text, reason: `既存の集約 ${aggName} には必須フィールド（${requiredFields.map((f) => f.name).join(", ")}）があるため、ファクトリは手で書きます` });
          continue;
        }
        // An existing operation is never changed, so it emits only what it already emits.
        const emitted = existingOp ? emits.filter((em) => existingOp.emits.some((x) => x.name === em.name)) : emits;
        for (const e of cmd.events) {
          if (existingOp && !emitted.some((em) => em.name === e.name) && emits.some((em) => em.name === e.name)) {
            skipped.push({ id: e.item.id, text: e.item.text, reason: `既存の操作 ${opName} はイベント ${e.name} を発生させません。発生させるなら手で書きます` });
          }
        }
        const ctxProduced = produced.events.get(ctxName) ?? new Map<string, { fields: string[]; aggregate: string }>();
        for (const em of emitted) ctxProduced.set(em.name, { fields: em.fields, aggregate: aggName });
        produced.events.set(ctxName, ctxProduced);
        if (existingOp) {
          const invoker = invokerOf(existingCtx!, aggName, opName);
          const needsArgs = existingOp.parameters.some((p) => p.required);
          if (invoker) produced.useCases.set(cmd.item.id, { context: ctxName, name: invoker.name, input: invoker.input.map((f) => ({ name: f.name, required: f.required })) });
          if (invoker || needsArgs) {
            if (needsArgs && !invoker) skipped.push({ id: cmd.item.id, text: cmd.item.text, reason: `既存の操作 ${opName} は引数が必要なため、Use case は手で書きます` });
            continue;
          }
        }
        if (!existingOp) {
          if (cmd.item.creates) {
            factories.push({ name: opName, description: cmd.item.text.trim() || undefined, parameters: [{ name: "id", type: "UUID" }], fields: { id: "id" }, ...(emits.length ? { emits } : {}) });
          } else {
            operations.push({ name: opName, description: cmd.item.text.trim() || undefined, ...(emits.length ? { emits } : {}) });
          }
        }
        const existingUseCase = existingCtx?.useCases.find((u) => u.name === opName);
        if (existingUseCase) {
          produced.useCases.set(cmd.item.id, { context: ctxName, name: opName, input: existingUseCase.input.map((f) => ({ name: f.name, required: f.required })) });
          continue;
        }
        const command = pascal(opName);
        const skeleton = useCaseSkeleton(aggName, opName, { creates: cmd.item.creates, emits: emitted.map((e) => e.name) });
        if (skeleton.notFound) needNotFound.add(aggName);
        produced.useCases.set(cmd.item.id, { context: ctxName, name: opName, input: skeleton.input.map((f) => ({ name: f.name, required: true })) });
        useCasesOut.push({
          name: opName,
          ...(cmd.actor ? { actor: cmd.actor } : {}),
          description: cmd.item.text.trim() || undefined,
          command: `${command}${current.contexts.some((x) => x.useCases.some((u) => u.command === command)) ? "Command" : ""}`,
          transaction: "required",
          // With security declared, a new use case is not served over HTTP until the team decides who may run it.
          ...(current.security ? { authorize: "internal" } : {}),
          input: skeleton.input,
          steps: skeleton.steps,
        });
      }
      const ruleNotes = a.rules.map((r) => `TODO ルール: ${r.text.trim()}`).filter((x) => x.length > 11);
      if (existingAgg) {
        for (const r of a.rules) {
          if (r.text.trim()) skipped.push({ id: r.id, text: r.text, reason: `既存の集約 ${aggName} のルールです。モデルで Invariant か State guard として手で書きます` });
        }
        const base = ["contexts", ctxIndex!, "aggregates", existingCtx!.aggregates.indexOf(existingAgg)];
        for (const o of operations) ops.push({ op: "add", path: [...base, "operations"], value: clean(o) });
        for (const f of factories) ops.push({ op: "add", path: [...base, "factories"], value: clean(f) });
      } else {
        aggregatesOut.push(
          clean({
            name: aggName,
            description: [a.item.text.trim(), ...ruleNotes].filter(Boolean).join("\n") || undefined,
            identity: "id",
            // With security declared, reading a new aggregate is limited to the first declared role until reviewed.
            ...(current.security?.roles[0] ? { authorize: { roles: [current.security.roles[0]] } } : {}),
            fields: [{ name: "id", type: "UUID" }],
            ...(factories.length ? { factories } : {}),
            ...(operations.length ? { operations } : {}),
          }),
        );
      }
    }
    for (const agg of needNotFound) {
      const errName = `${agg}NotFound`;
      if (!existingCtx?.errors.some((e) => e.name === errName)) {
        errors.push({ name: errName, code: `${toSnake(agg)}_not_found`, message: `${agg} が見つかりません` });
      }
    }
    if (existingCtx) {
      const base = ["contexts", ctxIndex!];
      // The board's classification fills a gap; it never overrides what the model already says.
      if (c.frame?.subdomain && !existingCtx.subdomain) ops.push({ op: "set", path: [...base, "subdomain"], value: c.frame.subdomain });
      const knownTerms = new Set(existingCtx.glossary.map((g) => g.term));
      for (const g of dedupe(glossary)) if (!knownTerms.has(String(g.term))) ops.push({ op: "add", path: [...base, "glossary"], value: g });
      for (const e of errors) ops.push({ op: "add", path: [...base, "errors"], value: e });
      for (const a of aggregatesOut) ops.push({ op: "add", path: [...base, "aggregates"], value: a });
      for (const u of useCasesOut) ops.push({ op: "add", path: [...base, "use_cases"], value: clean(u) });
    } else {
      ops.push({
        op: "add",
        path: ["contexts"],
        value: clean({
          name: ctxName,
          description: c.frame?.title && !/^[\x20-\x7e]+$/.test(c.frame.title) ? c.frame.title : undefined,
          subdomain: c.frame?.subdomain,
          ...(dedupe(glossary).length ? { glossary: dedupe(glossary) } : {}),
          ...(errors.length ? { errors } : {}),
          aggregates: aggregatesOut,
          ...(useCasesOut.length ? { use_cases: useCasesOut.map(clean) } : {}),
        }),
      });
    }
  }

  // Policies and the context map: added after every context exists (indexes of new contexts are known now).
  const newRelationships: { upstream: string; downstream: string; pattern: string; events: string[] }[] = [];
  const policyCount = new Map<string, number>();
  const addedEvents = new Map<object, string[]>();
  for (const chain of plan.policies) {
    const uc = produced.useCases.get(chain.command.id);
    const skip = (reason: string) => skipped.push({ id: chain.item.id, text: chain.item.text, reason });
    if (!uc) {
      skip(`コマンド「${label(chain.command)}」の Use case が反映されないため、ポリシーは手で書きます`);
      continue;
    }
    const eventCtx = produced.eventContexts.get(chain.event.id) ?? chain.eventFrameContext;
    const known = currentEvents.get(eventCtx)?.events.get(chain.eventName);
    const event = produced.events.get(eventCtx)?.get(chain.eventName) ?? (known ? { fields: known.fields.map((f) => f.name), aggregate: known.sources[0]!.aggregate } : undefined);
    if (!event) {
      skip(`イベント ${chain.eventName} を発生させる操作が反映されないため、ポリシーは手で書きます`);
      continue;
    }
    // Map each required input from the event: same field name, or <aggregate>_id ← id.
    const args: Record<string, string> = {};
    const unmapped = uc.input.filter((f) => {
      if (event.fields.includes(f.name)) args[f.name] = `event.${f.name}`;
      else if (f.name === `${toSnake(event.aggregate)}_id` && event.fields.includes("id")) args[f.name] = "event.id";
      return f.required && !(f.name in args);
    });
    if (unmapped.length) {
      skip(`Use case ${uc.name} の入力（${unmapped.map((f) => f.name).join(", ")}）をイベント ${chain.eventName} から決められないため、ポリシーは手で書きます`);
      continue;
    }
    const cross = eventCtx !== uc.context;
    const when = cross ? `${eventCtx}.${chain.eventName}` : chain.eventName;
    const existingCtx = current.contexts.find((c) => c.name === uc.context);
    const duplicate = existingCtx?.policies.find((x) => {
      const ref = parseEventRef(x.when);
      return x.name === chain.name || (x.run === uc.name && ref?.name === chain.eventName && (ref.context ?? uc.context) === eventCtx);
    });
    if (duplicate) continue;
    if (cross) {
      const existingRel = current.relationships.find((r) => r.upstream === eventCtx && r.downstream === uc.context);
      if (existingRel?.pattern === "separate_ways") {
        skip(`${eventCtx} と ${uc.context} は separate_ways（連携しない）の関係なので、ポリシーは反映しません`);
        continue;
      }
      if (existingRel) {
        const added = addedEvents.get(existingRel) ?? [];
        if (!existingRel.events.includes(chain.eventName) && !added.includes(chain.eventName)) {
          ops.push({ op: "add", path: ["relationships", current.relationships.indexOf(existingRel), "events"], value: chain.eventName });
          addedEvents.set(existingRel, [...added, chain.eventName]);
        }
      } else {
        const rel = newRelationships.find((r) => r.upstream === eventCtx && r.downstream === uc.context);
        if (!rel) newRelationships.push({ upstream: eventCtx, downstream: uc.context, pattern: "customer_supplier", events: [chain.eventName] });
        else if (!rel.events.includes(chain.eventName)) rel.events.push(chain.eventName);
      }
    }
    ops.push({
      op: "add",
      path: ["contexts", produced.contextIndex.get(uc.context)!, "policies"],
      // args is always written (block style, and the place to add inputs later is visible).
      value: clean({ name: chain.name, description: chain.item.text.trim() || undefined, when, run: uc.name, args }),
    });
    policyCount.set(uc.context, (policyCount.get(uc.context) ?? 0) + 1);
  }
  for (const rel of newRelationships) ops.push({ op: "add", path: ["relationships"], value: rel });
  if (current.security && ops.some((o) => o.op === "add" && (o.path.at(-1) === "use_cases" || o.path.at(-1) === "aggregates" || o.path.at(-1) === "contexts"))) {
    summary.push(`security: 新しい Use case は authorize: internal（HTTP に出さない）、新しい集約は authorize: { roles: [${current.security.roles[0] ?? ""}] } で反映しました。誰に許すかを見直してください`);
  }
  for (const [ctx, n] of policyCount) summary.push(`${ctx}: ポリシー ${n}`);
  if (newRelationships.length) summary.push(`コンテキストマップ: ${newRelationships.map((r) => `${r.upstream} → ${r.downstream}`).join(", ")}`);
  return { ops, skipped, summary };
}

/**
 * Converts the board into model elements: `planFromBoard`, then `planToEdits` against the current model, applied
 * and validated. Existing elements are never modified. The untouched template (contexts with nothing but a name)
 * is replaced.
 */
export function boardToModel(board: Board, currentYaml: string, names: Record<string, string> = {}): ReflectResult {
  const plan = planFromBoard(board, names);
  const { names: allNames, missing } = plan;
  let skipped = plan.skipped;
  const summary = plan.contexts.map((c) => `${c.name || c.title}: 集約 ${c.aggregates.length}・操作 ${c.aggregates.reduce((n, a) => n + a.commands.length, 0)}`);
  if (!plan.contexts.length) {
    return { ok: false, names: allNames, missing, skipped, diagnostics: [], error: "集約の付箋がありません。集約を置いてから反映します", summary };
  }
  if (missing.length) return { ok: false, names: allNames, missing, skipped, diagnostics: [], summary };

  const parsed = parseModel(currentYaml);
  if (!parsed.model) return { ok: false, names: allNames, missing: [], skipped, diagnostics: parsed.diagnostics, error: "現在のモデルを読み込めません（YAMLの構文エラーを直してから反映します）", summary };
  const doc = parseDocument(currentYaml);
  // Only the untouched template may be replaced: contexts that have nothing but a name, and no relationships.
  // Anything the team already wrote (a description, a subdomain, a relationship, any element) is kept.
  const blank = (v: unknown) => v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);
  const raw = doc.toJS() as { contexts?: unknown; relationships?: unknown };
  const isEmpty =
    Array.isArray(raw.contexts) &&
    raw.contexts.every((c) => typeof c === "object" && c !== null && Object.entries(c).every(([k, v]) => k === "name" || blank(v))) &&
    blank(raw.relationships);
  // Replacing the template contexts keeps schema_version / project / generation and the comments above them.
  if (isEmpty) doc.setIn(["contexts"], doc.createNode([]));
  const working = isEmpty ? doc.toString({ lineWidth: 0 }) : currentYaml;
  const edits = planToEdits(plan, parseModel(working).model!);
  skipped = [...skipped, ...edits.skipped];
  summary.push(...edits.summary);

  const r = applyEdits(working, edits.ops);
  if (!r.ok) return { ok: false, names: allNames, missing: [], skipped, diagnostics: [], error: r.error, summary };
  const v = validateModelText(r.text);
  return {
    ok: v.ok,
    names: allNames,
    missing: [],
    yaml: r.text,
    skipped: dedupeSkipped(skipped),
    diagnostics: v.diagnostics,
    error: v.ok ? undefined : "生成したモデルに検証エラーがあります（コード名の重複などを確認してください）",
    summary,
  };
}

/** The aggregate operations and factories a use case's steps run (inside `if` branches too). */
export function operationsRunBy(steps: readonly StepIR[]): { aggregate: string; operation: string }[] {
  const out: { aggregate: string; operation: string }[] = [];
  const aggregateOf = new Map<string, string>();
  const visit = (list: readonly StepIR[]) => {
    for (const s of list) {
      if (s.kind === "load") aggregateOf.set(s.as, s.aggregate);
      else if (s.kind === "create") {
        aggregateOf.set(s.as, s.aggregate);
        out.push({ aggregate: s.aggregate, operation: s.factory });
      } else if (s.kind === "invoke") {
        const aggregate = aggregateOf.get(s.target);
        if (aggregate) out.push({ aggregate, operation: s.operation });
      } else if (s.kind === "if") {
        visit(s.then);
        visit(s.else);
      }
    }
  };
  visit(steps);
  return out;
}

function boardCodeName(board: Board, id: string): string | undefined {
  return board.items.find((i) => i.id === id)?.codeName ?? board.frames.find((f) => f.id === id)?.codeName;
}

/** Drops undefined values so the YAML stays clean. */
function clean<T extends Record<string, unknown>>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

function dedupe(glossary: Record<string, unknown>[]): Record<string, unknown>[] {
  const seen = new Set<string>();
  return glossary.filter((g) => (seen.has(String(g.term)) ? false : (seen.add(String(g.term)), true)));
}

function dedupeSkipped(s: ReflectResult["skipped"]): ReflectResult["skipped"] {
  const seen = new Set<string>();
  return s.filter((x) => (seen.has(x.id) ? false : (seen.add(x.id), true)));
}


// ---------------------------------------------------------------------------
// Sample board (cleaning staff invitations), so an empty board has a worked example
// ---------------------------------------------------------------------------

export function sampleBoard(): Board {
  const s = (id: string, kind: StickyKind, text: string, x: number, y: number, extra: Partial<BoardItem> = {}): BoardItem => ({
    id,
    kind,
    text,
    x,
    y,
    w: STICKY_KINDS[kind].w,
    h: STICKY_KINDS[kind].h,
    ...extra,
  });
  return {
    version: 1,
    frames: [
      { id: "f-invite", title: "スタッフ招待", codeName: "StaffInvitation", x: 0, y: 0, w: 1180, h: 640 },
      { id: "f-notify", title: "通知", codeName: "Notification", x: 1260, y: 0, w: 640, h: 640 },
    ],
    items: [
      s("a-admin", "actor", "清掃会社の管理者", 40, 70),
      s("c-issue", "command", "招待を送る", 40, 150, { codeName: "issue_invitation", creates: true }),
      s("e-issued", "event", "招待が送られた", 240, 150, { codeName: "InvitationIssued" }),
      s("a-staff", "actor", "スタッフ候補", 440, 70),
      s("c-accept", "command", "招待を受諾する", 440, 150, { codeName: "accept_invitation" }),
      s("e-accepted", "event", "招待が受諾された", 640, 150, { codeName: "InvitationAccepted" }),
      s("c-revoke", "command", "招待を取り消す", 440, 300, { codeName: "revoke_invitation" }),
      s("e-revoked", "event", "招待が取り消された", 640, 300, { codeName: "InvitationRevoked" }),
      s("ag-inv", "aggregate", "招待", 330, 440, { codeName: "Invitation" }),
      s("r-expiry", "rule", "期限切れの招待は受諾できない", 560, 450),
      s("r-once", "rule", "受諾・取り消し済みの招待は変更できない", 760, 450),
      s("h-resend", "hotspot", "期限切れの招待を再送できる？", 900, 150),
      s("x-mail", "external_system", "メール配信サービス", 1680, 300),
      s("p-welcome", "policy", "受諾されたら歓迎メールを送る", 1300, 150),
      s("c-welcome", "command", "歓迎メールを送る", 1500, 150, { codeName: "send_welcome_mail", creates: true }),
      s("e-welcome", "event", "歓迎メールが送られた", 1700, 150, { codeName: "WelcomeMailSent" }),
      s("ag-mail", "aggregate", "通知", 1500, 440, { codeName: "Notification" }),
      s("rm-list", "read_model", "未受諾の招待一覧", 900, 300),
    ],
    connectors: [
      { id: "k1", from: "a-admin", to: "c-issue" },
      { id: "k2", from: "c-issue", to: "e-issued" },
      { id: "k3", from: "a-staff", to: "c-accept" },
      { id: "k4", from: "c-accept", to: "e-accepted" },
      { id: "k5", from: "a-admin", to: "c-revoke" },
      { id: "k6", from: "c-revoke", to: "e-revoked" },
      { id: "k7", from: "c-issue", to: "ag-inv" },
      { id: "k8", from: "c-accept", to: "ag-inv" },
      { id: "k9", from: "c-revoke", to: "ag-inv" },
      { id: "k10", from: "e-accepted", to: "p-welcome" },
      { id: "k11", from: "p-welcome", to: "c-welcome" },
      { id: "k12", from: "c-welcome", to: "e-welcome" },
      { id: "k13", from: "c-welcome", to: "ag-mail" },
      { id: "k14", from: "c-welcome", to: "x-mail" },
      { id: "k15", from: "r-once", to: "ag-inv" },
    ],
  };
}
