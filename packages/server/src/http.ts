/** Request-level helpers and limits shared by every route module. */
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";

export type User = { id: string; username: string };
export type Env = { Variables: { user: User } };

export const SESSION_COOKIE = "ddd_session";
export const SESSION_DAYS = 14;
export const MAX_MODEL_BYTES = 1_000_000;
/** Request body caps (bytes), checked before JSON is parsed. Bun.serve's maxRequestBodySize (4 MB) is the outer bound. */
export const BODY_SMALL = 64_000;
export const BODY_MODEL = MAX_MODEL_BYTES + 256_000; // the model plus JSON escaping and the other fields
export const BODY_BOARD = 2_000_000;
export const BODY_LAYOUT = 1_000_000;
export const MAX_LAYOUT_KEYS = 5000;
export const MAX_BOARD_ITEMS = 3000;
export const MAX_BOARD_FRAMES = 1000;
export const MAX_BOARD_CONNECTORS = 10_000;
/** Messages of a facilitation chat sent with each turn (the browser keeps the most recent ones). */
export const MAX_FACILITATOR_HISTORY = 80;
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 200;
/** Generated previews kept in memory (versions never change, so entries never go stale). */
export const GENERATION_CACHE = 64;

/** The stable `code` of every error body; clients branch on it (and localize it) instead of parsing `error`. */
export const ERROR_CODES = [
  "not_logged_in",
  "invalid_credentials",
  "locked_out",
  "forbidden",
  "not_found",
  "conflict",
  "board_limit",
  "board_count_limit",
  "model_too_large",
  "body_too_large",
  "rate_limited",
  "busy",
  "ai_disabled",
  "invalid_request",
  "invalid_model",
  "internal",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

/** The body of an error response: `{ error, code, ...extra }`. */
export const errorBody = (code: ErrorCode, message: string, extra: Record<string, unknown> = {}) => ({ error: message, code, ...extra });

/** Answers the request with `status` and `{ error: message, code, ...extra }`. */
export const fail = (status: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 421 | 429, code: ErrorCode, message: string, extra: Record<string, unknown> = {}): never => {
  throw new HTTPException(status, { res: Response.json(errorBody(code, message, extra), { status }) });
};

/** Reads a JSON object body of at most `max` bytes; the size is checked before anything is parsed. */
export const body = async <T>(c: Context<Env>, max = BODY_SMALL): Promise<T> => {
  const tooLarge = () => fail(413, "body_too_large", `The request body is larger than ${max >= 1_000_000 ? `${Math.round(max / 100_000) / 10} MB` : `${Math.round(max / 1000)} KB`}`);
  const declared = Number(c.req.header("content-length"));
  if (Number.isFinite(declared) && declared > max) tooLarge();
  const raw = await c.req.text();
  if (raw.length > max || Buffer.byteLength(raw) > max) tooLarge();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return fail(400, "invalid_request", "Request body must be JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) fail(400, "invalid_request", "Request body must be a JSON object");
  return parsed as T;
};

export const str = (v: unknown, name: string, max = 200): string => {
  if (typeof v !== "string" || !v.trim()) fail(400, "invalid_request", `${name} is required`);
  if ((v as string).length > max) fail(400, "invalid_request", `${name} is too long`);
  return (v as string).trim();
};

export function safeFile(name: string): string {
  return name.replace(/[^A-Za-z0-9_.-]+/g, "_").slice(0, 60) || "model";
}
