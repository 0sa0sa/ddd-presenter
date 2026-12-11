/**
 * Keeping the discovery board and the model in step after the first reflection.
 * The board → model direction is `boardToModel` (discovery.ts); this module covers the other one:
 * what the model has that the board does not, stickies whose element disappeared or was renamed,
 * and placing model elements on the board.
 */
import { frameOf, STICKY_KINDS, type Board, type BoardFrame, type BoardItem, type Subdomain } from "./discovery.ts";
import type { ContextIR, ModelIR } from "@ddd/core";

export type SyncKind = "context" | "aggregate" | "command" | "event" | "policy";

/** A model element, identified the way board stickies refer to it (their code name). */
export interface ModelElementRef {
  kind: SyncKind;
  context: string;
  name: string;
  /** Aggregate that owns an operation / event. */
  aggregate?: string;
  /** Text for a new sticky (description or glossary term when there is one). */
  label: string;
  /** Policies: the event they react to (without its context) and the operations their use case runs. */
  when?: string;
  runs?: string[];
}

export interface StaleSticky {
  /** Sticky (or frame) id. */
  id: string;
  kind: SyncKind;
  codeName: string;
  text: string;
  /** Model elements of the same kind nobody links to: likely the new name after a rename. */
  candidates: string[];
}

export interface BoardModelComparison {
  /** Elements of the model that no sticky refers to. */
  missing: ModelElementRef[];
  /** Stickies whose code name is no longer in the model. */
  stale: StaleSticky[];
  /** Stickies that could become model elements but have no code name yet (not reflected). */
  unreflected: string[];
  /** Stickies and frames that match a model element. */
  linked: string[];
  /** Context frames whose subdomain classification differs from the model's. */
  subdomains: { frameId: string; context: string; board?: Subdomain; model?: Subdomain }[];
}

/** Every element a sticky can stand for, per context. */
export function modelElements(model: ModelIR): ModelElementRef[] {
  const out: ModelElementRef[] = [];
  for (const ctx of model.contexts) {
    out.push({ kind: "context", context: ctx.name, name: ctx.name, label: ctx.description?.split("\n")[0] || ctx.name });
    const events = new Set<string>();
    for (const ag of ctx.aggregates) {
      out.push({ kind: "aggregate", context: ctx.name, name: ag.name, label: termFor(ctx, ag.name) ?? ag.description?.split("\n")[0] ?? ag.name });
      for (const op of [...ag.factories, ...ag.operations]) {
        out.push({ kind: "command", context: ctx.name, name: op.name, aggregate: ag.name, label: op.description?.split("\n")[0] || op.name });
        for (const e of op.emits) {
          if (events.has(e.name)) continue;
          events.add(e.name);
          out.push({ kind: "event", context: ctx.name, name: e.name, aggregate: ag.name, label: termFor(ctx, e.name) ?? e.name });
        }
      }
    }
    for (const p of ctx.policies ?? []) {
      const uc = ctx.useCases.find((u) => u.name === p.run);
      const runs = uc ? [...JSON.stringify(uc.steps).matchAll(/"(?:operation|factory)":"(\w+)"/g)].map((m) => m[1]!) : [];
      out.push({ kind: "policy", context: ctx.name, name: p.name, label: p.description?.split("\n")[0] || p.name, when: p.when.split(".").pop(), runs });
    }
  }
  return out;
}

function termFor(ctx: ContextIR, name: string): string | undefined {
  const lower = name.toLowerCase();
  return ctx.glossary.find((g) => g.definition.includes(name) || g.term.toLowerCase() === lower)?.term;
}

const STICKY_SYNC: Partial<Record<BoardItem["kind"], SyncKind>> = { aggregate: "aggregate", command: "command", event: "event", policy: "policy" };

/**
 * Identity of a model element. Names repeat across contexts, and operation names (`cancel`) across the
 * aggregates of one context, so a bare name is not enough.
 */
function elementKey(e: Pick<ModelElementRef, "kind" | "context" | "name" | "aggregate">): string {
  return `${e.kind}:${e.context}:${e.kind === "command" ? (e.aggregate ?? "") : ""}:${e.name}`;
}

/**
 * Where a sticky sits: the context of the frame around it and, for a command, the aggregate sticky it is
 * connected to. Stickies only store a bare code name, so this is what tells `Order.cancel` from `Subscription.cancel`.
 */
function placeOf(board: Board, item: BoardItem): { context?: string; aggregate?: string } {
  const context = frameOf(board, item)?.codeName;
  if (item.kind !== "command") return { context };
  for (const c of board.connectors) {
    const other = c.from === item.id ? c.to : c.to === item.id ? c.from : undefined;
    const o = other === undefined ? undefined : board.items.find((i) => i.id === other);
    if (o?.kind === "aggregate" && o.codeName) return { context, aggregate: o.codeName };
  }
  return { context };
}

/** Links stickies and frames to model elements: element key → sticky/frame id, plus the ids that match nothing. */
function linkBoard(board: Board, elements: ModelElementRef[]): { links: Map<string, string>; linked: string[]; stale: Omit<StaleSticky, "candidates">[]; unreflected: string[] } {
  const links = new Map<string, string>();
  const linked: string[] = [];
  const stale: Omit<StaleSticky, "candidates">[] = [];
  const unreflected: string[] = [];
  const pick = (kind: SyncKind, name: string, place: { context?: string; aggregate?: string }): ModelElementRef | undefined => {
    let candidates = elements.filter((e) => e.kind === kind && e.name === name);
    // Narrow by where the sticky sits, but a sticky outside its frame still links by name.
    const narrow = (keep: (e: ModelElementRef) => boolean) => {
      const n = candidates.filter(keep);
      if (n.length) candidates = n;
    };
    if (place.context) narrow((e) => e.context === place.context);
    if (place.aggregate) narrow((e) => e.aggregate === place.aggregate);
    return candidates.find((e) => !links.has(elementKey(e))) ?? candidates[0];
  };
  const link = (id: string, e: ModelElementRef) => {
    linked.push(id);
    if (!links.has(elementKey(e))) links.set(elementKey(e), id);
  };

  for (const f of board.frames) {
    if (!f.codeName) continue;
    const e = pick("context", f.codeName, {});
    if (e) link(f.id, e);
    else stale.push({ id: f.id, kind: "context", codeName: f.codeName, text: f.title });
  }
  for (const i of board.items) {
    const kind = STICKY_SYNC[i.kind];
    if (!kind) continue;
    if (!i.codeName) {
      if (i.text.trim()) unreflected.push(i.id);
      continue;
    }
    const e = pick(kind, i.codeName, placeOf(board, i));
    if (e) link(i.id, e);
    else stale.push({ id: i.id, kind, codeName: i.codeName, text: i.text });
  }
  return { links, linked, stale, unreflected };
}

export function compareBoardWithModel(board: Board, model: ModelIR): BoardModelComparison {
  const elements = modelElements(model);
  const { links, linked, stale: staleRaw, unreflected } = linkBoard(board, elements);
  const missing = elements.filter((e) => !links.has(elementKey(e)));
  const stale = staleRaw.map((s) => ({
    ...s,
    candidates: missing
      .filter((m) => m.kind === s.kind)
      .map((m) => m.name)
      .sort((a, b) => similarity(s.codeName, b) - similarity(s.codeName, a)),
  }));
  const subdomains = board.frames.flatMap((f) => {
    const ctx = f.codeName ? model.contexts.find((c) => c.name === f.codeName) : undefined;
    return ctx && (f.subdomain ?? undefined) !== (ctx.subdomain ?? undefined) ? [{ frameId: f.id, context: ctx.name, board: f.subdomain, model: ctx.subdomain }] : [];
  });
  return { missing, stale, unreflected, linked, subdomains };
}

/** Shared word parts (PascalCase / snake_case) — enough to rank rename candidates. */
function similarity(a: string, b: string): number {
  const words = (s: string) => new Set(s.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/_+/).filter(Boolean));
  const wa = words(a);
  let n = 0;
  for (const w of words(b)) if (wa.has(w)) n++;
  return n;
}

/**
 * Points the stickies (and frames) that used `from` at `to`, e.g. after a rename in the model. With `scope`, only
 * stickies in that context's frame (and, for commands, connected to that aggregate) change; stickies whose place
 * is unknown change too.
 */
export function renameOnBoard(
  board: Board,
  from: string,
  to: string,
  kinds: SyncKind[] = ["aggregate", "event", "command", "context", "policy"],
  scope?: { context: string; aggregate?: string },
): Board {
  let changed = false;
  const inScope = (i: BoardItem) => {
    if (!scope) return true;
    const place = placeOf(board, i);
    return (!place.context || place.context === scope.context) && (!scope.aggregate || !place.aggregate || place.aggregate === scope.aggregate);
  };
  const items = board.items.map((i) => {
    const kind = STICKY_SYNC[i.kind];
    if (!kind || !kinds.includes(kind) || i.codeName !== from || !inScope(i)) return i;
    changed = true;
    return { ...i, codeName: to };
  });
  const frames = kinds.includes("context")
    ? board.frames.map((f) => {
        if (f.codeName !== from) return f;
        changed = true;
        return { ...f, codeName: to };
      })
    : board.frames;
  return changed ? { ...board, items, frames } : board;
}

let seq = 0;
const newId = (p: string) => `${p}${Date.now().toString(36)}${(seq++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/**
 * Places model elements on the board, linked by code name: a frame per context (reused when one is linked),
 * and per aggregate a row of command → aggregate with the events each command emits.
 * Elements already on the board are left where they are.
 */
export function addModelElementsToBoard(board: Board, model: ModelIR, elements: ModelElementRef[]): { board: Board; added: string[] } {
  if (!elements.length) return { board, added: [] };
  let b: Board = { ...board, items: [...board.items], frames: [...board.frames], connectors: [...board.connectors] };
  const added: string[] = [];
  const want = new Set(elements.map((e) => `${e.kind}:${e.context}:${e.name}`));
  const { links } = linkBoard(board, modelElements(model));
  const byId = (id: string | undefined) => (id === undefined ? undefined : b.items.find((i) => i.id === id));
  const linkedItem = (kind: SyncKind, context: string, name: string, aggregate?: string) => byId(links.get(elementKey({ kind, context, name, aggregate })));
  const remember = (kind: SyncKind, context: string, name: string, item: BoardItem, aggregate?: string) => links.set(elementKey({ kind, context, name, aggregate }), item.id);
  const connect = (from: string, to: string) => {
    if (!b.connectors.some((c) => c.from === from && c.to === to)) b.connectors.push({ id: newId("k"), from, to });
  };
  const content = [...b.items, ...b.frames];
  let nextY = content.length ? Math.max(...content.map((x) => x.y + x.h)) + 120 : 0;
  const left = content.length ? Math.min(...content.map((x) => x.x)) : 0;

  for (const ctx of model.contexts) {
    const inCtx = elements.filter((e) => e.context === ctx.name);
    if (!inCtx.length) continue;
    let frame: BoardFrame | undefined = b.frames.find((f) => f.codeName === ctx.name);
    const rows: { y: number; x: number }[] = [];
    // New stickies go to the right of the frame's existing content (the timeline runs left to right, and
    // growing sideways does not run into frames stacked below), or into a new frame below the board.
    const inFrame = frame ? b.items.filter((i) => frameOf(b, i)?.id === frame!.id) : [];
    const baseY = frame ? frame.y + 60 : nextY + 60;
    const baseX = frame ? (inFrame.length ? Math.max(...inFrame.map((i) => i.x + i.w)) + 80 : frame.x + 40) : left + 40;
    let y = baseY;
    for (const ag of ctx.aggregates) {
      const ops = [...ag.factories, ...ag.operations];
      const needs = want.has(`aggregate:${ctx.name}:${ag.name}`) || ops.some((op) => want.has(`command:${ctx.name}:${op.name}`) || op.emits.some((e) => want.has(`event:${ctx.name}:${e.name}`)));
      if (!needs) continue;
      let agItem = linkedItem("aggregate", ctx.name, ag.name);
      const rowStart = y;
      ops.forEach((op, k) => {
        const rowY = rowStart + k * 130;
        let cmd = linkedItem("command", ctx.name, op.name, ag.name);
        if (!cmd && (want.has(`command:${ctx.name}:${op.name}`) || want.has(`aggregate:${ctx.name}:${ag.name}`))) {
          cmd = sticky("command", op.description?.split("\n")[0] || op.name, op.name, baseX, rowY, k < ag.factories.length);
          remember("command", ctx.name, op.name, cmd, ag.name);
          b.items.push(cmd);
          added.push(cmd.id);
        }
        op.emits.forEach((e, n) => {
          let ev = linkedItem("event", ctx.name, e.name);
          if (!ev && want.has(`event:${ctx.name}:${e.name}`)) {
            ev = sticky("event", termFor(ctx, e.name) ?? e.name, e.name, baseX + 460 + n * 190, rowY);
            remember("event", ctx.name, e.name, ev);
            b.items.push(ev);
            added.push(ev.id);
          }
          if (cmd && ev) connect(cmd.id, ev.id);
        });
      });
      if (!agItem && want.has(`aggregate:${ctx.name}:${ag.name}`)) {
        agItem = sticky("aggregate", termFor(ctx, ag.name) ?? ag.name, ag.name, baseX + 220, rowStart + Math.max(0, (ops.length - 1) * 65) - 10);
        remember("aggregate", ctx.name, ag.name, agItem);
        b.items.push(agItem);
        added.push(agItem.id);
      }
      if (agItem) for (const op of ops) {
        const cmd = linkedItem("command", ctx.name, op.name, ag.name);
        if (cmd) connect(cmd.id, agItem.id);
      }
      y = rowStart + Math.max(1, ops.length) * 130 + 40;
      rows.push({ y: rowStart, x: baseX });
    }
    const placed = b.items.filter((i) => i.y >= baseY - 10 && i.y < y && i.x >= baseX - 10);
    if (!frame && (want.has(`context:${ctx.name}:${ctx.name}`) || placed.length)) {
      const right = placed.length ? Math.max(...placed.map((i) => i.x + i.w)) + 40 : baseX + 600;
      frame = { id: newId("f"), title: ctx.description?.split("\n")[0] || ctx.name, codeName: ctx.name, ...(ctx.subdomain ? { subdomain: ctx.subdomain } : {}), x: baseX - 40, y: baseY - 60, w: Math.max(600, right - baseX + 40), h: Math.max(240, y - baseY + 60) };
      b.frames.push(frame);
      added.push(frame.id);
    } else if (frame && placed.length) {
      // Grow the frame so the new stickies stay inside it.
      const right = Math.max(frame.x + frame.w, ...placed.map((i) => i.x + i.w + 40));
      const bottom = Math.max(frame.y + frame.h, ...placed.map((i) => i.y + i.h + 40));
      b.frames = b.frames.map((f) => (f.id === frame!.id ? { ...f, w: right - f.x, h: bottom - f.y } : f));
    }
    nextY = Math.max(nextY, y + 40);
  }
  // Policies: "event → policy → command", next to the command their use case runs.
  for (const p of elements.filter((e) => e.kind === "policy")) {
    if (linkedItem("policy", p.context, p.name)) continue;
    const ctx = model.contexts.find((c) => c.name === p.context);
    // The event may come from another context (`when: Billing.InvoicePaid`).
    const event = p.when ? (linkedItem("event", p.context, p.when) ?? model.contexts.map((c) => linkedItem("event", c.name, p.when!)).find(Boolean)) : undefined;
    const command = p.runs
      ?.map((r) => {
        const owner = ctx?.aggregates.find((a) => [...a.factories, ...a.operations].some((op) => op.name === r));
        return owner ? linkedItem("command", p.context, r, owner.name) : undefined;
      })
      .find(Boolean);
    const frame = b.frames.find((f) => f.codeName === p.context);
    const at = command ? { x: command.x - 200, y: command.y } : event ? { x: event.x + event.w + 40, y: event.y } : frame ? { x: frame.x + 40, y: frame.y + frame.h - 140 } : { x: left + 40, y: nextY + 60 };
    const item = sticky("policy", p.label, p.name, at.x, at.y);
    remember("policy", p.context, p.name, item);
    b.items.push(item);
    added.push(item.id);
    if (event) connect(event.id, item.id);
    if (command) connect(item.id, command.id);
  }
  if (!added.length) return { board, added };
  b = { ...b };
  return { board: b, added };
}

function sticky(kind: BoardItem["kind"], text: string, codeName: string, x: number, y: number, creates = false): BoardItem {
  const meta = STICKY_KINDS[kind];
  const item: BoardItem = { id: newId("s"), kind, text, codeName, x: Math.round(x), y: Math.round(y), w: meta.w, h: meta.h };
  if (creates) item.creates = true;
  return item;
}
