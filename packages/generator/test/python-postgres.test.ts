/**
 * The Python target's PostgreSQL adapters on a real driver: the example is generated into a temporary directory, its
 * DDL is loaded into PGlite (with pg_trgm) on Node, served over the PostgreSQL protocol by pglite-socket, and
 * fixtures/postgres-psycopg.test.py.txt runs under pytest with psycopg 3, as a non-owner role under row level security.
 * Needs Node, the example's venv, `uv` and network access for the first install (cached in the temp directory afterwards);
 * without them it is skipped with the reason printed.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { validateModelText } from "@ddd/core";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { generatePython } from "../src/index.ts";

const ROOT = join(import.meta.dir, "../../..");
const VENV = join(ROOT, "examples/cleaning-platform/.venv/bin/python");
const MODEL = readFileSync(join(ROOT, "examples/cleaning-platform/model.ddd.yaml"), "utf8");
const PG_DEPS = { "@electric-sql/pglite": "^0.5.8", "@electric-sql/pglite-socket": "^0.3.3" };
const PSYCOPG = "psycopg[binary]>=3.2,<4";

const SERVER = `
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { readFileSync } from "node:fs";
const [ddl, schema, port] = process.argv.slice(2);
const db = await PGlite.create({ extensions: { pg_trgm } });
await db.exec(readFileSync(ddl, "utf8"));
await db.exec(\`CREATE ROLE app; GRANT USAGE ON SCHEMA \${schema} TO app; GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA \${schema} TO app;\`);
// PGlite has one session: every client connection runs as the non-owner role, so row level security applies.
await db.exec("SET ROLE app");
// A unit of work opens a fresh connection per call, often before the server has seen the last one close. With the
// default of one connection that new connection is dropped; the server's query queue keeps each transaction on its
// own connection, so a few at once are safe.
const server = new PGLiteSocketServer({ db, port: Number(port), host: "127.0.0.1", maxConnections: 8 });
await server.start();
console.log("ready");
`;

/** The cached install of pglite + pglite-socket and of psycopg (for the example's Python), or why there is none. */
function prepare(): { modules?: string; site?: string; reason?: string } {
  if (process.env.DDD_SKIP_PG_RUN) return { reason: "DDD_SKIP_PG_RUN is set" };
  if (!existsSync(VENV)) return { reason: `no Python venv at ${VENV}` };
  // Bun's WebAssembly cannot link PGlite's pg_trgm, so the server runs on Node.
  if (spawnSync("node", ["--version"]).error) return { reason: "no node on PATH (the PGlite server needs Node)" };
  const key = createHash("sha256").update(JSON.stringify([PG_DEPS, PSYCOPG])).digest("hex").slice(0, 12);
  const modules = join(tmpdir(), `ddd-py-pglite-${key}`);
  if (!existsSync(join(modules, "node_modules/.ddd-ready"))) {
    mkdirSync(modules, { recursive: true });
    writeFileSync(join(modules, "package.json"), JSON.stringify({ name: "ddd-py-pglite", private: true, type: "module", dependencies: PG_DEPS }));
    const r = spawnSync("bun", ["install"], { cwd: modules, encoding: "utf8", timeout: 240_000 });
    if (r.status !== 0) return { reason: `bun install of pglite failed: ${(r.stderr ?? "").trim().split("\n").slice(-2).join(" ")}` };
    writeFileSync(join(modules, "node_modules/.ddd-ready"), "");
  }
  const site = join(modules, "python-site");
  if (!existsSync(join(site, ".ddd-ready"))) {
    const r = spawnSync("uv", ["pip", "install", "--quiet", "--python", VENV, "--target", site, PSYCOPG], { encoding: "utf8", timeout: 240_000 });
    if (r.error) return { reason: `uv could not run (${r.error.message}): psycopg is needed` };
    if (r.status !== 0) return { reason: `uv pip install psycopg failed: ${(r.stderr ?? "").trim().split("\n").slice(-2).join(" ")}` };
    writeFileSync(join(site, ".ddd-ready"), "");
  }
  return { modules, site };
}

const READY = prepare();
if (READY.reason) console.warn(`skipping the Python PostgreSQL run on psycopg + PGlite: ${READY.reason}`);

/** A free TCP port on 127.0.0.1. */
async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

describe.skipIf(!!READY.reason)("generated Python PostgreSQL adapters on psycopg 3 and PGlite", () => {
  let dir = "";
  let server: ChildProcess | undefined;
  let port = 0;

  beforeAll(async () => {
    const analysis = validateModelText(MODEL).analysis!;
    dir = mkdtempSync(join(tmpdir(), "ddd-py-pg-"));
    for (const f of generatePython(analysis, MODEL).files) {
      mkdirSync(dirname(join(dir, f.path)), { recursive: true });
      writeFileSync(join(dir, f.path), f.content);
    }
    writeFileSync(join(dir, "test_postgres.py"), readFileSync(join(import.meta.dir, "fixtures/postgres-psycopg.test.py.txt"), "utf8"));
    port = await freePort();
    // Next to its node_modules: ESM resolves packages from the script's directory.
    writeFileSync(join(READY.modules!, "server.mjs"), SERVER);
    server = spawn("node", [join(READY.modules!, "server.mjs"), join(dir, "sql/cleaning_staff.sql"), "cleaning_staff", String(port)], {
      cwd: READY.modules,
    });
    await new Promise<void>((resolve, reject) => {
      let err = "";
      server!.stderr!.on("data", (d: Buffer) => (err += d.toString()));
      server!.stdout!.on("data", (d: Buffer) => d.toString().includes("ready") && resolve());
      server!.once("exit", () => reject(new Error(`the PGlite server exited: ${err}`)));
    });
  }, 60_000);

  afterAll(() => {
    server?.kill();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("unit of work, optimistic locking, rollback, tenant isolation and keyset paging", () => {
    const r = spawnSync(VENV, ["-m", "pytest", "-q", "-p", "no:cacheprovider", "test_postgres.py"], {
      cwd: dir,
      encoding: "utf8",
      timeout: 120_000,
      env: {
        ...process.env,
        PYTHONPATH: [join(dir, "src"), READY.site!].join(":"),
        DDD_PG_DSN: `host=127.0.0.1 port=${port} user=postgres dbname=postgres sslmode=disable`,
      },
    });
    const out = r.stdout + r.stderr;
    expect({ status: r.status, out: out.includes(" failed") || r.status !== 0 ? out : "" }).toEqual({ status: 0, out: "" });
    expect(out).toContain("6 passed");
  }, 180_000);
});
