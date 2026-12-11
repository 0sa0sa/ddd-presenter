/** Generated TypeScript projects in temporary directories, for the tests that compile and run them. */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/**
 * `deps` installed once into a cache directory keyed by their versions (`dir`), or why they could not be (`reason`).
 * Every generated project links its node_modules there.
 */
export function installDependencies(deps: Record<string, string>, prefix: string): { dir?: string; reason?: string } {
  if (process.env.DDD_SKIP_TS_RUN) return { reason: "DDD_SKIP_TS_RUN is set" };
  const dir = join(tmpdir(), `${prefix}-${createHash("sha256").update(JSON.stringify(deps)).digest("hex").slice(0, 12)}`);
  const ready = join(dir, "node_modules/.ddd-ready");
  if (existsSync(ready)) return { dir };
  mkdirSync(dir, { recursive: true });
  const { zod, "decimal.js": decimal, ...dev } = deps;
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: prefix, private: true, type: "module", dependencies: { zod, "decimal.js": decimal }, devDependencies: dev }, null, 2));
  try {
    const r = Bun.spawnSync(["bun", "install"], { cwd: dir, stdout: "pipe", stderr: "pipe", timeout: 240_000 });
    if (r.exitCode !== 0) return { reason: `bun install failed (exit ${r.exitCode}): ${r.stderr.toString().trim().split("\n").slice(-3).join(" ")}` };
  } catch (e) {
    return { reason: `bun install could not run: ${(e as Error).message}` };
  }
  writeFileSync(ready, "");
  return { dir };
}

/** `files` written into a new temporary directory whose node_modules links to `modules` (an `installDependencies` dir). */
export function writeProject(files: { path: string; content: string }[], modules: string, prefix = "ddd-ts-gen-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  for (const f of files) {
    mkdirSync(dirname(join(dir, f.path)), { recursive: true });
    writeFileSync(join(dir, f.path), f.content);
  }
  symlinkSync(join(modules, "node_modules"), join(dir, "node_modules"));
  return dir;
}

export function run(cmd: string[], cwd: string, env: Record<string, string> = {}): { code: number; out: string } {
  const r = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", ...env } });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
}
