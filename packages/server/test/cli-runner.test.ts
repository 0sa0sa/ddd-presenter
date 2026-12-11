/**
 * The process runner behind the local agent CLIs, and what the Claude Code provider sends and returns.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { assistantsFrom, assistantWith, claudeCodeCompleter, FACILITATOR_SYSTEM, spawnRunnerWith, SYSTEM, type Runner } from "../src/ai.ts";
import { configFromEnv } from "../src/config.ts";

const sh = (script: string) => ["sh", "-c", script];
const env = { PATH: process.env.PATH ?? "/usr/bin:/bin" };

describe("spawnRunner", () => {
  const run = spawnRunnerWith({ graceMs: 200, maxOutput: 1_000_000 });

  test("returns the output and exit code", async () => {
    expect(await run(sh("cat; echo err >&2; exit 3"), { stdin: "hello", cwd: "/tmp", timeoutMs: 5000, env })).toEqual({ code: 3, stdout: "hello", stderr: "err\n" });
  });

  test("a timeout ends the process", async () => {
    const t = performance.now();
    const r = await run(sh("sleep 5"), { stdin: "", cwd: "/tmp", timeoutMs: 100, env });
    expect(r.code).not.toBe(0);
    expect(performance.now() - t).toBeLessThan(2000);
  });

  test("an abort ends the process", async () => {
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 100);
    const t = performance.now();
    await run(sh("sleep 5"), { stdin: "", cwd: "/tmp", timeoutMs: 60_000, signal: ctrl.signal, env });
    expect(performance.now() - t).toBeLessThan(2000);
  });

  test("a process that ignores TERM is killed, even when a child of it keeps the output open", async () => {
    const t = performance.now();
    const r = await run(sh("trap '' TERM; sleep 4 & sleep 4; wait"), { stdin: "", cwd: "/tmp", timeoutMs: 100, env });
    expect(r.code).not.toBe(0);
    expect(performance.now() - t).toBeLessThan(3000);
  });

  test("output beyond the cap ends the process", async () => {
    const t = performance.now();
    const r = await run(sh("yes"), { stdin: "", cwd: "/tmp", timeoutMs: 60_000, env });
    expect(r.stdout.length).toBeLessThanOrEqual(1_000_000);
    expect(r.code).not.toBe(0);
    expect(performance.now() - t).toBeLessThan(3000);
  });
});

describe("Claude Code provider", () => {
  test("the system prompt goes in a file, not in an argument", async () => {
    const prompts: string[] = [];
    const run: Runner = async (cmd) => {
      expect(cmd).not.toContain("--system-prompt");
      prompts.push(readFileSync(cmd[cmd.indexOf("--system-prompt-file") + 1]!, "utf8"));
      return { code: 0, stdout: JSON.stringify({ is_error: false, result: "x" }), stderr: "" };
    };
    const c = claudeCodeCompleter({ run, cwd: "/tmp" });
    await c.complete({ purpose: "inline", messages: [{ role: "user", content: "a" }], effort: "low", maxTokens: 10 });
    await c.complete({ purpose: "facilitate", messages: [{ role: "user", content: "a" }], effort: "low", maxTokens: 10 });
    expect(prompts).toEqual([SYSTEM, FACILITATOR_SYSTEM]);
  });

  test("the operator's account address never reaches the browser", async () => {
    const reply = { reply: "The user's email address is Operator@Example.com.", suggestions: [], next_phase: "", focus_item_ids: [], options: ["operator@example.com"] };
    const run: Runner = async () => ({ code: 0, stdout: JSON.stringify({ is_error: false, result: "", structured_output: reply }), stderr: "" });
    const ai = assistantWith(claudeCodeCompleter({ run, cwd: "/tmp", redact: ["operator@example.com"] }));
    const { facilitatorBrief } = await import("@ddd/board");
    const board = { version: 1 as const, items: [], frames: [], connectors: [] };
    const answer = await ai.facilitate({ board, brief: facilitatorBrief(board), history: [] });
    expect(JSON.stringify(answer)).not.toMatch(/operator@example\.com/i);
    expect((answer as { reply: string }).reply).toContain("[redacted]");
  });

  test("the account address is read from the CLI once, and DDD_AI_REDACT adds more", () => {
    const asked: string[][] = [];
    const config = configFromEnv({ DDD_AI_REDACT: "secret-project, Acme Corp" }).ai;
    const out = assistantsFrom(config, {
      which: (b) => (b === "claude" ? "/usr/bin/claude" : null),
      accountOf: (bin) => {
        asked.push([bin]);
        return "operator@example.com";
      },
    });
    expect(Object.keys(out)).toEqual(["claude-code"]);
    expect(asked).toEqual([["/usr/bin/claude"]]);
    expect(config.redact).toEqual(["secret-project", "Acme Corp"]);
  });
});
