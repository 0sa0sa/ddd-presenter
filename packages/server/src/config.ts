import type { AppOptions } from "./app.ts";
import { isLoopback } from "./security.ts";

/**
 * Everything the server reads from the environment (documented in the README, "セキュアに動かす"), except the
 * variables handed to the AI CLIs themselves (ai.ts cliEnv, DDD_AI_PASS_ENV).
 */
export interface ServerConfig {
  port: number;
  host: string;
  loopback: boolean;
  sourceMaps: boolean;
  /** DDD_DB; undefined = packages/server/data/ddd.sqlite. */
  dbPath?: string;
  app: Omit<AppOptions, "assistants">;
  ai: AiConfig;
  warnings: string[];
}

/** Which assistants the server offers and how (ai.ts assistantsFrom). */
export interface AiConfig {
  /** DDD_AI: "off", or the providers to offer (api, claude-code, codex); undefined = all that are available. */
  providers?: string[] | "off";
  /** ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN is set: the Claude API is available. */
  apiKey: boolean;
  /** DDD_AI_MODEL / DDD_AI_INLINE_MODEL: models of the Claude API and Claude Code. */
  model?: string;
  inlineModel?: string;
  /** DDD_AI_CODEX_MODEL / DDD_AI_CODEX_INLINE_MODEL. */
  codexModel?: string;
  codexInlineModel?: string;
  /** DDD_CLAUDE_BIN / DDD_CODEX_BIN; undefined = found on PATH. */
  claudeBin?: string;
  codexBin?: string;
  /** DDD_AI_QUEUE: requests that may wait for a CLI process. */
  queue?: number;
  /** DDD_CODEX_USER_CONFIG=1: Codex loads the user's config.toml and rules. */
  codexUserConfig: boolean;
  /** DDD_AI_REDACT: strings removed from every AI answer (besides the Claude Code account's e-mail). */
  redact: string[];
}

const list = (v: string | undefined) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

export function configFromEnv(env: Record<string, string | undefined> = process.env): ServerConfig {
  /** Default port; 8787 is commonly taken by other local dev servers. Override with PORT or DDD_PORT. */
  const port = Number(env.PORT ?? env.DDD_PORT ?? 4870);
  // Loopback unless the operator asks otherwise (DDD_HOST first: zsh keeps a HOST shell variable).
  const host = (env.DDD_HOST ?? env.HOST ?? "127.0.0.1").trim() || "127.0.0.1";
  const warnings: string[] = [];

  const dev = env.DDD_DEV_LOGIN;
  const devLogin: AppOptions["devLogin"] = dev === "1" ? true : dev === "0" ? false : "auto";
  const trustedUserHeader = env.DDD_TRUSTED_USER_HEADER?.trim() || undefined;
  const allowed = list(env.DDD_ALLOWED_HOSTS);
  // "Only this machine reaches the server": a loopback address, and no other host names allowed (those mean a
  // reverse proxy on this machine relays requests from the network), and no proxy-authenticated users.
  const loopback = isLoopback(host) && allowed.every(isLoopback) && !trustedUserHeader;
  const wildcardBind = host === "0.0.0.0" || host === "::" || host === "[::]";
  const allowedHosts: AppOptions["allowedHosts"] = allowed.includes("*") ? "*" : [...allowed, ...(!isLoopback(host) && !wildcardBind ? [host] : [])];
  const workspaces = list(env.DDD_AI_WORKSPACES);
  const app: ServerConfig["app"] = {
    secureCookies: env.DDD_SECURE_COOKIES === "1",
    loopback,
    devLogin,
    trustedUserHeader,
    // Off loopback, anyone who can reach the server could sign up: closed unless the operator opens it.
    registration: env.DDD_REGISTRATION === "open" || env.DDD_REGISTRATION === "closed" ? env.DDD_REGISTRATION : loopback ? "open" : "closed",
    trustProxy: env.DDD_TRUST_PROXY === "1",
    allowedHosts,
    aiAdmins: env.DDD_AI_ADMINS !== undefined ? list(env.DDD_AI_ADMINS) : undefined,
    aiWorkspaces: env.DDD_AI_WORKSPACES !== undefined ? (workspaces.includes("*") ? "*" : workspaces) : undefined,
    aiRate: { perMinute: Number(env.DDD_AI_RATE_PER_MIN) || 30, burst: Number(env.DDD_AI_BURST) || 10 },
    proofs: {
      enabled: env.DDD_PROOFS !== "off",
      ...(env.DDD_PROOF_WAIT_MS ? { waitMs: Number(env.DDD_PROOF_WAIT_MS) } : {}),
      ...(env.DDD_PROOF_BUDGET_MS ? { budgetMs: Number(env.DDD_PROOF_BUDGET_MS) } : {}),
    },
  };

  if (!isLoopback(host)) {
    warnings.push(`警告: ${host} で待ち受けます（このマシンの外からも接続できます）。パスワードでのログインが必要です。HTTPS の裏で動かし DDD_SECURE_COOKIES=1 を設定してください。`);
    if (devLogin === true) warnings.push("警告: DDD_DEV_LOGIN=1 です。ネットワークの誰でもユーザー名だけで任意のユーザーになれます。");
    if (env.DDD_REGISTRATION === undefined) warnings.push("注意: 新規登録は閉じています。アカウントは bun run admin set-password <名前> で作るか、DDD_REGISTRATION=open で登録を開いてください。");
    if (wildcardBind && allowedHosts !== "*" && allowed.length === 0) warnings.push("注意: DDD_ALLOWED_HOSTS が未設定のため、localhost 以外のホスト名でのアクセスは 421 で拒否されます。");
  }
  if (isLoopback(host) && !loopback && devLogin === true) warnings.push("警告: DDD_DEV_LOGIN=1 です。DDD_ALLOWED_HOSTS のホスト名で届く要求も、ユーザー名だけで任意のユーザーになれます。");
  if (allowedHosts === "*") warnings.push("警告: DDD_ALLOWED_HOSTS=* です。DNS リバインディング対策が無効になります。");
  if (trustedUserHeader) warnings.push(`注意: ${trustedUserHeader} ヘッダーをユーザー名として信頼します。このサーバーに届くのが認証プロキシ経由の要求だけで、プロキシがクライアントからの同名ヘッダーを消すことを確認してください。`);
  const providers = (env.DDD_AI ?? "").trim();
  const ai: AiConfig = {
    ...(providers ? { providers: providers === "off" ? ("off" as const) : list(providers) } : {}),
    apiKey: !!(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN),
    ...(env.DDD_AI_MODEL ? { model: env.DDD_AI_MODEL } : {}),
    ...(env.DDD_AI_INLINE_MODEL ? { inlineModel: env.DDD_AI_INLINE_MODEL } : {}),
    ...(env.DDD_AI_CODEX_MODEL ? { codexModel: env.DDD_AI_CODEX_MODEL } : {}),
    ...(env.DDD_AI_CODEX_INLINE_MODEL ? { codexInlineModel: env.DDD_AI_CODEX_INLINE_MODEL } : {}),
    ...(env.DDD_CLAUDE_BIN ? { claudeBin: env.DDD_CLAUDE_BIN } : {}),
    ...(env.DDD_CODEX_BIN ? { codexBin: env.DDD_CODEX_BIN } : {}),
    ...(Number(env.DDD_AI_QUEUE) > 0 ? { queue: Number(env.DDD_AI_QUEUE) } : {}),
    codexUserConfig: env.DDD_CODEX_USER_CONFIG === "1",
    redact: list(env.DDD_AI_REDACT),
  };
  return { port, host, loopback, sourceMaps: env.DDD_SERVE_SOURCEMAPS === "1", ...(env.DDD_DB ? { dbPath: env.DDD_DB } : {}), app, ai, warnings };
}
