/** Discovery boards (EventStorming canvas). */
import { applyBoardOps, type Board, emptyBoard, parseBoardOps } from "@ddd/core";
import type { Context, Hono } from "hono";
import { checkAuthorship } from "../board-authorship.ts";
import { newId, now } from "../db.ts";
import type { Deps } from "../deps.ts";
import { body, BODY_BOARD, fail, str, type Env } from "../http.ts";

export function boardsRoutes(app: Hono<Env>, deps: Deps): void {
  const { db, audit, loadProject, checkedBoard } = deps;

  const MAIN_BOARD = "main";
  const MAX_BOARDS = 20;

  type BoardRow = { board_id: string; name: string; position: number; version: number; json: string; updated_at: string | null; updated_by: string | null };
  const boardRow = (projectId: string, boardId: string) =>
    db
      .query("SELECT b.board_id, b.name, b.position, b.version, b.json, b.updated_at, u.username AS updated_by FROM project_boards b LEFT JOIN users u ON u.id = b.updated_by WHERE b.project_id = ? AND b.board_id = ?")
      .get(projectId, boardId) as BoardRow | null;
  /** The main board always exists (it is created on first save); other boards must have been created. */
  const requireBoard = (projectId: string, boardId: string) => {
    const row = boardRow(projectId, boardId);
    if (!row && boardId !== MAIN_BOARD) fail(404, "not_found", "Board not found");
    return row;
  };

  const getBoard = (c: Context<Env>, boardId: string) => {
    const { project, role } = loadProject(c);
    const row = requireBoard(project.id, boardId);
    return c.json({ id: boardId, name: row?.name ?? "メイン", version: row?.version ?? 0, board: row ? JSON.parse(row.json) : emptyBoard(), updated_at: row?.updated_at ?? null, updated_by: row?.updated_by ?? null, role, user: c.get("user").username });
  };

  const putBoard = async (c: Context<Env>, boardId: string) => {
    const { project } = loadProject(c, "editor");
    const b = await body<{ board?: unknown; base_version?: unknown }>(c, BODY_BOARD);
    if (typeof b.base_version !== "number") fail(400, "invalid_request", "base_version is required");
    const sent = checkedBoard(b.board);
    let board = sent;
    let version = 0;
    db.transaction(() => {
      const row = requireBoard(project.id, boardId);
      const current = row?.version ?? 0;
      const stored: Board = row ? JSON.parse(row.json) : emptyBoard();
      if (current !== b.base_version) fail(409, "conflict", "The board was changed by someone else", { current_version: current, board: stored });
      const checked = checkAuthorship(stored, sent, c.get("user").username);
      if ("error" in checked) fail(403, "forbidden", checked.error);
      else board = checked.board;
      const json = JSON.stringify(board);
      if (row && row.json === json) {
        version = current;
        return;
      }
      version = current + 1;
      if (row) db.query("UPDATE project_boards SET version = ?, json = ?, updated_by = ?, updated_at = ? WHERE project_id = ? AND board_id = ?").run(version, json, c.get("user").id, now(), project.id, boardId);
      else
        db.query("INSERT INTO project_boards (project_id, board_id, name, position, created_at, version, json, updated_by, updated_at) VALUES (?, ?, 'メイン', 0, ?, ?, ?, ?, ?)").run(project.id, boardId, now(), version, json, c.get("user").id, now());
    })();
    return c.json({ version, board });
  };

  /** Applies the sender's item-level changes on top of the board as it is now: concurrent edits never conflict. */
  const applyOps = async (c: Context<Env>, boardId: string) => {
    const { project } = loadProject(c, "editor");
    const b = await body<{ ops?: unknown }>(c, BODY_BOARD);
    const ops = parseBoardOps(b.ops);
    if (!ops) return fail(400, "invalid_request", "ops is invalid");
    let board = emptyBoard();
    let version = 0;
    db.transaction(() => {
      const row = requireBoard(project.id, boardId);
      const stored: Board = row ? JSON.parse(row.json) : emptyBoard();
      const applied = applyBoardOps(stored, ops, c.get("user").username);
      if ("error" in applied) return fail(403, "forbidden", applied.error);
      board = checkedBoard(applied.board);
      const json = JSON.stringify(board);
      version = row?.version ?? 0;
      if (row && row.json === json) return;
      version++;
      if (row) db.query("UPDATE project_boards SET version = ?, json = ?, updated_by = ?, updated_at = ? WHERE project_id = ? AND board_id = ?").run(version, json, c.get("user").id, now(), project.id, boardId);
      else
        db.query("INSERT INTO project_boards (project_id, board_id, name, position, created_at, version, json, updated_by, updated_at) VALUES (?, ?, 'メイン', 0, ?, ?, ?, ?, ?)").run(project.id, boardId, now(), version, json, c.get("user").id, now());
    })();
    return c.json({ version, board });
  };

  app.get("/api/projects/:projectId/boards", (c) => {
    const { project } = loadProject(c);
    const rows = db
      .query(
        "SELECT b.board_id AS id, b.name, b.position, b.version, json_array_length(b.json, '$.items') AS stickies, b.updated_at, u.username AS updated_by FROM project_boards b LEFT JOIN users u ON u.id = b.updated_by WHERE b.project_id = ? ORDER BY b.position, b.created_at",
      )
      .all(project.id) as (Omit<BoardRow, "board_id" | "json"> & { id: string; stickies: number })[];
    const boards = rows;
    if (!boards.some((b) => b.id === MAIN_BOARD)) boards.unshift({ id: MAIN_BOARD, name: "メイン", position: 0, version: 0, updated_at: null, updated_by: null, stickies: 0 });
    return c.json({ boards });
  });

  app.post("/api/projects/:projectId/boards", async (c) => {
    const { project } = loadProject(c, "editor");
    const { name } = await body<{ name?: string }>(c);
    const title = str(name, "name", 80);
    const count = (db.query("SELECT COUNT(*) AS n FROM project_boards WHERE project_id = ?").get(project.id) as { n: number }).n;
    if (count >= MAX_BOARDS) fail(413, "board_count_limit", `A project can have up to ${MAX_BOARDS} boards`);
    const id = `b${newId().replace(/-/g, "").slice(0, 12)}`;
    const position = (db.query("SELECT COALESCE(MAX(position), 0) + 1 AS p FROM project_boards WHERE project_id = ?").get(project.id) as { p: number }).p;
    db.query("INSERT INTO project_boards (project_id, board_id, name, position, created_at, version, json) VALUES (?, ?, ?, ?, ?, 0, ?)").run(project.id, id, title, position, now(), JSON.stringify(emptyBoard()));
    audit(project.workspace_id, c.get("user").id, "board.create", title, { project: project.id, board: id });
    return c.json({ id, name: title }, 201);
  });

  app.patch("/api/projects/:projectId/boards/:boardId", async (c) => {
    const { project } = loadProject(c, "editor");
    const boardId = c.req.param("boardId");
    const { name } = await body<{ name?: string }>(c);
    const title = str(name, "name", 80);
    if (!boardRow(project.id, boardId)) {
      if (boardId !== MAIN_BOARD) fail(404, "not_found", "Board not found");
      db.query("INSERT INTO project_boards (project_id, board_id, name, position, created_at, version, json) VALUES (?, ?, ?, 0, ?, 0, ?)").run(project.id, boardId, title, now(), JSON.stringify(emptyBoard()));
    } else db.query("UPDATE project_boards SET name = ? WHERE project_id = ? AND board_id = ?").run(title, project.id, boardId);
    audit(project.workspace_id, c.get("user").id, "board.rename", title, { project: project.id, board: boardId });
    return c.json({ id: boardId, name: title });
  });

  app.delete("/api/projects/:projectId/boards/:boardId", (c) => {
    const { project } = loadProject(c, "editor");
    const boardId = c.req.param("boardId");
    if (boardId === MAIN_BOARD) fail(400, "invalid_request", "The main board cannot be deleted");
    const row = boardRow(project.id, boardId);
    if (!row) fail(404, "not_found", "Board not found");
    db.query("DELETE FROM project_boards WHERE project_id = ? AND board_id = ?").run(project.id, boardId);
    audit(project.workspace_id, c.get("user").id, "board.delete", row!.name, { project: project.id, board: boardId });
    return c.json({ ok: true });
  });

  app.get("/api/projects/:projectId/boards/:boardId", (c) => getBoard(c, c.req.param("boardId")));
  app.put("/api/projects/:projectId/boards/:boardId", (c) => putBoard(c, c.req.param("boardId")));
  app.post("/api/projects/:projectId/boards/:boardId/ops", (c) => applyOps(c, c.req.param("boardId")));
}
