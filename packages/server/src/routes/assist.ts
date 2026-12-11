/** AI assistance: inline predictions, proposals, board ideas and the workshop facilitator. */
import { type BoardGhost, boardGhosts, facilitatorBrief, facilitatorTurn, placeSuggestions, proposalScope, type ProposalKind, proposeLocally } from "@ddd/board";
import type { Hono } from "hono";
import type { Deps } from "../deps.ts";
import { fitToCursor } from "../fit.ts";
import { body, BODY_BOARD, BODY_MODEL, fail, MAX_FACILITATOR_HISTORY, type Env } from "../http.ts";
import { BusyError } from "../jobs.ts";

export function assistRoutes(app: Hono<Env>, deps: Deps): void {
  const { db, assistants, providerIds, providerOf, loadProject, validate, checkModelSize, aiBucket, spendAi, aiFor, checkedBoard } = deps;

  /** A full model queue answers 429 (the client may retry later); other failures are reported as "no answer". */
  const busy = (e: unknown) => {
    if (e instanceof BusyError) fail(429, "busy", "The AI is busy with other requests; try again shortly");
  };
  const capped = (v: unknown, name: string, max: number): string | undefined => {
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "string") fail(400, "invalid_request", `${name} must be a string`);
    if ((v as string).length > max) fail(413, "body_too_large", `${name} is longer than ${max} characters`);
    return v as string;
  };

  const errorCount = (yaml: string) => validate(yaml).diagnostics.filter((d) => d.severity === "error").length;

  app.get("/api/projects/:projectId/assist", (c) => {
    const { project } = loadProject(c);
    const row = db.query("SELECT ai_enabled, ai_provider FROM workspaces WHERE id = ?").get(project.workspace_id) as { ai_enabled: number; ai_provider: string | null };
    const provider = providerOf(row.ai_provider);
    return c.json({ available: providerIds.length > 0, enabled: !!row.ai_enabled, active: !!aiFor(project.workspace_id), model: provider ? assistants[provider]!.model : null, provider: provider ?? null });
  });

  /** Ghost text from the LLM. Suggestions that break the YAML or add validation errors are dropped. */
  app.post("/api/projects/:projectId/assist/inline", async (c) => {
    const { project } = loadProject(c, "editor");
    const ai = aiFor(project.workspace_id);
    if (!ai) fail(403, "ai_disabled", "AI assistance is not enabled for this workspace");
    const { yaml, offset } = await body<{ yaml?: string; offset?: number }>(c, BODY_MODEL);
    if (typeof yaml !== "string" || typeof offset !== "number" || offset < 0 || offset > yaml.length) fail(400, "invalid_request", "yaml and offset are required");
    checkModelSize(yaml!);
    spendAi(c);
    let text: string | undefined;
    try {
      // The browser aborts when the user keeps typing; that also stops a local CLI process.
      text = await ai!.inline({ yaml: yaml!, offset: offset!, signal: c.req.raw.signal });
    } catch (e) {
      busy(e);
      console.error("assist.inline failed:", (e as Error).message);
      return c.json({ suggestion: null, error: "AI の応答を取得できませんでした" });
    }
    if (!text || !text.trim()) return c.json({ suggestion: null });
    text = fitToCursor(yaml!, offset!, text);
    const next = yaml!.slice(0, offset) + text + yaml!.slice(offset);
    if (errorCount(next) > errorCount(yaml!)) return c.json({ suggestion: null, dropped: true });
    return c.json({ suggestion: { text, label: "AI の提案", source: "llm" } });
  });

  /** Proposal for an aggregate (or the whole context): LLM when enabled, local rules otherwise. */
  app.post("/api/projects/:projectId/assist/propose", async (c) => {
    const { project } = loadProject(c, "editor");
    const b = await body<{ yaml?: string; context?: string; aggregate?: string; kind?: string; instruction?: string }>(c, BODY_MODEL);
    if (typeof b.yaml !== "string" || typeof b.context !== "string" || typeof b.kind !== "string") fail(400, "invalid_request", "yaml, context and kind are required");
    checkModelSize(b.yaml!);
    const context = capped(b.context, "context", 200)!;
    const aggregate = capped(b.aggregate, "aggregate", 200) || undefined;
    const kind = capped(b.kind, "kind", 40)!;
    const instruction = capped(b.instruction, "instruction", 2000);
    const ai = aiFor(project.workspace_id);
    if (!ai) {
      if (kind === "custom" || !aggregate) fail(403, "ai_disabled", "Free-form proposals need AI to be enabled for this workspace");
      const p = proposeLocally(b.yaml!, context, aggregate!, kind as ProposalKind);
      if (!p) return c.json({ proposal: null, message: "モデルの構造から提案できることはありません" });
      return c.json({ proposal: p, diagnostics: validate(p.yaml).diagnostics, scope: proposalScope(b.yaml!, p.yaml, context, aggregate) });
    }
    spendAi(c);
    const req = { yaml: b.yaml!, context, aggregate, kind, instruction, signal: c.req.raw.signal };
    try {
      let p = await ai.propose(req);
      if (!p) return c.json({ proposal: null, message: "AI が提案を返しませんでした" });
      let v = validate(p.yaml);
      if (!v.ok) {
        // One repair round with the validator's errors.
        const errors = v.diagnostics.filter((d) => d.severity === "error").map((d) => `${d.line ? `line ${d.line}: ` : ""}${d.element ? `${d.element}: ` : ""}${d.message}`);
        // The repair is another model call: without a token left, the unrepaired proposal goes back with its diagnostics.
        const repaired = aiBucket.take(c.get("user").id).ok ? await ai.propose({ ...req, repair: { yaml: p.yaml, errors } }) : undefined;
        if (repaired) {
          p = repaired;
          v = validate(p.yaml);
        }
      }
      return c.json({ proposal: { ...p, source: "llm" }, diagnostics: v.diagnostics, scope: proposalScope(b.yaml!, p.yaml, context, aggregate) });
    } catch (e) {
      busy(e);
      console.error("assist.propose failed:", (e as Error).message);
      return c.json({ proposal: null, message: "AI の応答を取得できませんでした" });
    }
  });

  /** Ghost stickies for the discovery board: structural predictions plus LLM ideas when enabled. */
  app.post("/api/projects/:projectId/assist/board", async (c) => {
    const { project } = loadProject(c, "editor");
    const raw = await body<{ board?: unknown; instruction?: string; llm?: boolean }>(c, BODY_BOARD);
    const board = checkedBoard(raw.board);
    const instruction = capped(raw.instruction, "instruction", 500);
    const ghosts: BoardGhost[] = boardGhosts(board);
    const ai = aiFor(project.workspace_id);
    if (ai && raw.llm) {
      spendAi(c);
      try {
        const suggestions = await ai.board({ board, instruction, signal: c.req.raw.signal });
        ghosts.push(...placeSuggestions(board, suggestions, `ghost-llm-${Date.now().toString(36)}`));
      } catch (e) {
        busy(e);
        console.error("assist.board failed:", (e as Error).message);
      }
    }
    return c.json({ ghosts, ai: !!ai });
  });

  /**
   * One turn of the AI facilitator of an EventStorming workshop (docs/reference/discovery-and-editing.md §4). The transcript lives in the browser and
   * comes with each turn; the answer is checked against the board (known steps and stickies, placed ghosts). The
   * facilitator never changes the board: its stickies and its next step are proposals people accept.
   */
  app.post("/api/projects/:projectId/assist/facilitate", async (c) => {
    const { project } = loadProject(c, "editor");
    const raw = await body<{ board?: unknown; history?: unknown; message?: unknown }>(c, BODY_BOARD);
    const board = checkedBoard(raw.board);
    if (raw.history !== undefined && !Array.isArray(raw.history)) fail(400, "invalid_request", "history must be an array");
    const entries = (raw.history ?? []) as unknown[];
    if (entries.length > MAX_FACILITATOR_HISTORY) fail(413, "body_too_large", `history can hold up to ${MAX_FACILITATOR_HISTORY} messages`);
    const history = entries.map((h) => {
      const m = h as { role?: unknown; text?: unknown; author?: unknown };
      if (typeof m !== "object" || m === null || (m.role !== "user" && m.role !== "assistant")) fail(400, "invalid_request", "history entries need a role (user or assistant)");
      const text = capped(m.text, "history text", 6000) ?? "";
      const author = capped(m.author, "history author", 100);
      return { role: m.role as "user" | "assistant", text, ...(author ? { author } : {}) };
    });
    const message = capped(raw.message, "message", 2000)?.trim();
    const ai = aiFor(project.workspace_id);
    if (!ai) fail(403, "ai_disabled", "AI assistance is not enabled for this workspace");
    spendAi(c);
    try {
      const answer = await ai!.facilitate({ board, brief: facilitatorBrief(board), history, ...(message ? { message: { text: message, author: c.get("user").username } } : {}), signal: c.req.raw.signal });
      const turn = answer ? facilitatorTurn(board, answer, `ghost-fac-${Date.now().toString(36)}`) : undefined;
      if (!turn) return c.json({ turn: null, message: "AI が返答しませんでした" });
      return c.json({ turn });
    } catch (e) {
      busy(e);
      console.error("assist.facilitate failed:", (e as Error).message);
      return c.json({ turn: null, message: "AI の応答を取得できませんでした" });
    }
  });
}
