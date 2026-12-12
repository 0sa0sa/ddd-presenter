/**
 * Read side and PostgreSQL persistence (`queries:`): what both targets emit, that they embed the same SQL from the
 * shared emitter, that models without queries are untouched, and — with PGlite (PostgreSQL in WebAssembly, with
 * pg_trgm) — that the generated DDL, repositories and readers really run: keyset paging across pages, trigram results
 * and order equal to the in-memory readers, the trigram GIN index used, optimistic locking.
 */
import { describe, expect, test } from "bun:test";
import { planQuery } from "../src/query-plan.ts";
import { tableOf, validateModelText, type ColumnIR } from "@ddd/core";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { generatePython, generateTypeScript, type GenerationOutput } from "../src/index.ts";
import { psycopgText, queryStatements, repositorySql } from "../src/sql.ts";
import { TS_API_DEPENDENCIES, TS_DEPENDENCIES } from "../src/typescript/index.ts";

const fixture = (name: string) => readFileSync(join(import.meta.dir, "fixtures", name), "utf8");
const QUERIES = fixture("queries.ddd.yaml");
const OTHERS = ["kitchen-sink.ddd.yaml", "context-map.ddd.yaml", "ordering.ddd.yaml", "long-rules.ddd.yaml", "identities.ddd.yaml"].map(fixture);

function analyze(text: string) {
  const r = validateModelText(text);
  if (!r.ok) throw new Error(JSON.stringify(r.diagnostics.filter((d) => d.severity === "error"), null, 2));
  return r.analysis!;
}

function asTypeScript(text: string, api = true): string {
  return text.replace(/^generation:\n/m, `generation:\n  target: typescript\n  typescript:\n    test_runner: bun\n${api ? "    api: { base_path: /api }\n" : ""}`);
}

const ts = (text = QUERIES, api = true) => generateTypeScript(analyze(asTypeScript(text, api)), asTypeScript(text, api));
const py = (text = QUERIES) => generatePython(analyze(text), text);
const file = (out: GenerationOutput, path: string) => {
  const f = out.files.find((x) => x.path === path);
  if (!f) throw new Error(`no ${path} in ${out.files.map((x) => x.path).join(", ")}`);
  return f.content;
};

describe("queries: what the generators emit", () => {
  test("plans resolve (identity appended, relevance only with search)", () => {
    const ca = validateModelText(QUERIES).analysis!.contexts.get("Directory")!;
    const plans = ca.ir.queries.map((q) => planQuery(ca.ir, ca.fieldTypes, q)!);
    expect(plans.map((p) => p.keys.map((k) => (k.relevance ? "relevance" : `${k.column!.name} ${k.direction}`)))).toEqual([
      ["relevance", "joined_at desc", "id desc"],
      ["status asc", "points desc", "id desc"],
      ["display_name asc", "id asc"],
      ["joined_at asc", "id asc"],
    ]);
    // Parameters are optional unless `required: true`.
    expect(plans[0]!.params.map((p) => p.type.k)).toEqual(["optional", "optional"]);
    expect(plans[2]!.params.map((p) => p.type.k)).toEqual(["primitive"]);
    expect(plans[0]!.search).toMatchObject({ mode: "trigram", minSimilarity: 0.3, prefilter: true });
  });

  test("layout: read side, persistence and DDL for contexts with queries, in both targets", () => {
    const t = ts().files.map((f) => f.path);
    for (const p of [
      "sql/directory.sql",
      "src/member_directory/generated/persistence.ts",
      "src/member_directory/generated/directory/application/queries.ts",
      "src/member_directory/generated/directory/persistence/rows.ts",
      "src/member_directory/generated/directory/persistence/postgres.ts",
      "src/member_directory/generated/api/query-runtime.ts",
      "tests/generated/directory-search-members.test.ts",
      "tests/generated/directory-persistence.test.ts",
    ]) {
      expect(t).toContain(p);
    }
    const p = py().files.map((f) => f.path);
    for (const x of [
      "sql/directory.sql",
      "src/member_directory/generated/_persistence.py",
      "src/member_directory/generated/directory/application/queries.py",
      "src/member_directory/generated/directory/persistence/__init__.py",
      "src/member_directory/generated/directory/persistence/rows.py",
      "src/member_directory/generated/directory/persistence/postgres.py",
      "tests/generated/test_directory_search_members.py",
      "tests/generated/test_directory_persistence.py",
    ]) {
      expect(p).toContain(x);
    }
  });

  test("models without queries get none of it (their output is unchanged)", () => {
    for (const text of OTHERS) {
      const paths = [...py(text).files, ...ts(text).files].map((f) => f.path);
      expect(paths.filter((x) => /(^sql\/|persistence|queries\.(py|ts)$|query-runtime)/.test(x) && !x.endsWith("/api/queries.ts"))).toEqual([]);
      // The API runtime keeps its private `send` (exported only for the query runtime).
      const runtime = ts(text).files.find((f) => f.path.endsWith("/api/runtime.ts"));
      if (runtime) expect(runtime.content).toContain("\nasync function send<");
    }
    expect(file(ts(), "src/member_directory/generated/api/runtime.ts")).toContain("\nexport async function send<");
  });

  test("both targets embed the same SQL: identical DDL, every statement in psycopg form in Python", () => {
    expect(file(py(), "sql/directory.sql")).toBe(file(ts(), "sql/directory.sql"));
    const ca = analyze(QUERIES).contexts.get("Directory")!;
    const tsPg = file(ts(), "src/member_directory/generated/directory/persistence/postgres.ts");
    const pyPg = file(py(), "src/member_directory/generated/directory/persistence/postgres.py");
    const plans = ca.ir.queries.map((q) => planQuery(ca.ir, ca.fieldTypes, q)!);
    const statements = [...plans.flatMap((p) => Object.values(queryStatements(p))), ...Object.values(repositorySql(plans[0]!.table))];
    expect(statements.length).toBe(4 * 3 + 2 + 3);
    for (const s of statements) {
      expect(tsPg).toContain(`\`${s.text}\``);
      expect(pyPg).toContain(`"""${psycopgText(s.text)}"""`);
    }
  });

  test("DDL: pg_trgm, a schema per context, a table per aggregate with version, trigram GIN / prefix / equality / order indexes", () => {
    const ddl = file(ts(), "sql/directory.sql");
    expect(ddl).toContain("CREATE EXTENSION IF NOT EXISTS pg_trgm;");
    expect(ddl).toContain("CREATE SCHEMA IF NOT EXISTS directory;");
    expect(ddl).toContain("CREATE TABLE IF NOT EXISTS directory.member (");
    expect(ddl).toContain("  status text NOT NULL CHECK (status IN ('active', 'suspended', 'left')),");
    expect(ddl).toContain("  balance_amount numeric NOT NULL,");
    expect(ddl).toContain("  badges jsonb NOT NULL,");
    expect(ddl).toContain("  version bigint NOT NULL\n);");
    expect(ddl).toContain("CREATE INDEX IF NOT EXISTS member_display_name_trgm_idx\n  ON directory.member USING gin (lower(display_name) gin_trgm_ops);");
    expect(ddl).toContain("ON directory.member (lower(display_name) text_pattern_ops);");
    expect(ddl).toContain("ON directory.member (lower(email_value));");
    expect(ddl).toContain('ON directory.member (status COLLATE "C" ASC, points DESC, id DESC);');
  });

  test("keyset SQL: row comparison when directions agree, OR-of-ANDs when they differ, the score as a float4 key", () => {
    const ca = analyze(QUERIES).contexts.get("Directory")!;
    const [search, list] = ca.ir.queries.map((q) => queryStatements(planQuery(ca.ir, ca.fieldTypes, q)!));
    const s = search!.searchNext!.text;
    expect(s).toContain("AND (lower(display_name) % lower($3::text) OR lower(email_value) % lower($3::text))");
    expect(s).toContain("AND _s._score >= 0.3");
    expect(s).toContain("AND (_s._score, member.joined_at, member.id) < ($4::real, $5::timestamptz, $6::uuid)");
    expect(s).toContain("_s._score::float8::text AS _k0");
    expect(s).toContain("ORDER BY _s._score DESC, member.joined_at DESC, member.id DESC");
    expect(s).toContain("LIMIT $7::integer");
    expect(search!.first!.text).not.toContain("_score");
    const l = list!.next!.text;
    expect(l).toContain('(member.status COLLATE "C" > $3::text)');
    expect(l).toContain('OR (member.status COLLATE "C" = $3::text AND member.points < $4::bigint)');
    expect(l).not.toContain("OFFSET");
  });

  test("a threshold below pg_trgm's default drops the % prefilter (it would miss rows) and keeps the exact threshold", () => {
    const low = QUERIES.replace("mode: trigram, min_similarity: 0.3", "mode: trigram, min_similarity: 0.2");
    const ca = analyze(low).contexts.get("Directory")!;
    const text = queryStatements(planQuery(ca.ir, ca.fieldTypes, ca.ir.queries[0]!)!).searchFirst!.text;
    expect(text).not.toContain(" % ");
    expect(text).toContain("_s._score >= 0.2");
  });

  test("TypeScript API: GET endpoint with invalid_cursor 400, client caller, infiniteQueryOptions under lists(), 409 for saving use cases", () => {
    const out = ts();
    const contract = file(out, "src/member_directory/generated/directory/api/contract.ts");
    expect(contract).toContain('path: "/api/directory/queries/search-members",');
    expect(contract).toContain("errors: { constraint_violation: 400, invalid_cursor: 400 },");
    expect(contract).toContain("joined_after: { key: \"joinedAfter\", kind: \"string\" },");
    expect(contract).toContain("errors: { constraint_violation: 400, concurrency_conflict: 409 },");
    expect(contract).toContain("member_already_suspended: 409,\n        concurrency_conflict: 409,");
    const queries = file(out, "src/member_directory/generated/directory/api/queries.ts");
    expect(queries).toContain("infiniteQueryOptions({");
    expect(queries).toContain('queryKey: [{ ...memberKey, kind: "list", query: "search-members", params }] as const,');
    expect(queries).toContain("queryFn: ({ queryKey: [{ params }], pageParam, signal }) =>");
    expect(queries).toContain("initialPageParam: null as string | null,");
    expect(queries).toContain("getNextPageParam: (lastPage) => lastPage.nextCursor,");
    expect(file(out, "src/member_directory/generated/api/client.ts")).toContain("searchMembers: queryCaller(transport, queries.searchMembers, errors),");
    // Without queries, use cases keep their statuses (no concurrency_conflict: there is no PostgreSQL repository).
    const plain = generateTypeScript(analyze(asTypeScript(OTHERS[1]!)), asTypeScript(OTHERS[1]!));
    expect(plain.files.map((f) => f.content).join("\n")).not.toContain("concurrency_conflict");
  });

  test("protected queries: the role check first, the claim the rows are scoped by, the scope bound into the cursor (both targets)", () => {
    const secure = fixture("secure-queries.ddd.yaml");
    const out = ts(secure);
    const q = file(out, "src/secure_board/generated/board/application/queries.ts");
    // Role check, then the claim, then the input: nothing is read (or even parsed) for a caller who may not run it.
    const body = q.slice(q.indexOf("async execute(input: CompanyJobsInput, principal: Principal | null)"));
    const order = ['authorize(principal, "company_jobs", ["admin", "staff"]);', "const companyId = principal.companyId;", "missingClaim: \"company_id\"", "parseWith(", "const scope = { principal: principal.id, values: { companyId } };", "scope,\n    );"];
    const at = order.map((x) => body.indexOf(x));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(q).toContain('{ column: "company_id", kind: "uuid", op: "eq", principal: "companyId" },');
    expect(q).toContain("async execute(\n    input: MyApplicationsInput,\n    principal: Principal | null,\n  ): Promise<MyApplicationsPage> {");
    expect(q).toContain("const scope = { principal: principal.id, values: { id: principal.id } };");
    // A public query keeps its signature.
    expect(q).toContain("async execute(input: OpenJobsInput = {}): Promise<OpenJobsPage> {");
    // SQL: the scoped filter always applies (no IS NULL escape); the order index leads with the scoped column.
    const sql = file(out, "src/secure_board/generated/board/persistence/postgres.ts");
    expect(sql).toContain("WHERE company_id = $1::uuid\n  AND ($2::text IS NULL OR status = $2::text)");
    expect(sql).toContain('args: [{ principal: "companyId" }, { param: "status" }, { limit: true }],');
    expect(file(out, "sql/board.sql")).toContain('CREATE INDEX IF NOT EXISTS job_company_jobs_order_idx\n  ON board.job (company_id, posted_at DESC, id DESC);');
    // The runtime: the scope reaches the readers and the fingerprint (only in models with security).
    const runtime = file(out, "src/secure_board/generated/persistence.ts");
    expect(runtime).toContain("if (scope !== undefined) parts.push(scope.principal, canonicalValues(scope.values));");
    expect(runtime).toContain('if ("principal" in arg) return sqlParam(request.scope?.[arg.principal]);');
    expect(runtime).not.toContain("//#");
    expect(file(ts(), "src/member_directory/generated/persistence.ts")).not.toContain("scope");
    // HTTP: the route takes the principal; the contract records auth, rate limit and 401 / 403.
    const route = file(out, "src/secure_board/generated/api/query-runtime.ts");
    expect(route).toContain("): Route<D, P> {");
    expect(route).toContain("const page = await query.execute(input as z.input<I>, principal);");
    expect(route).not.toContain("//#");
    expect(file(ts(), "src/member_directory/generated/api/query-runtime.ts")).toContain("): Route<D, P> {");
    const contract = file(out, "src/secure_board/generated/board/api/contract.ts");
    expect(contract).toContain('auth: { kind: "principal", roles: ["admin", "staff"] },\n      rateLimit: { name: "company_jobs", requests: 10, windowSeconds: 60, by: "principal" },');
    expect(contract).toContain('errors: { constraint_violation: 400, invalid_cursor: 400 },\n      auth: { kind: "public" },\n      rateLimit: { name: "open_jobs", requests: 30, windowSeconds: 60, by: "ip" },');
    // Python: the same order and the same SQL; RATE_LIMITS names the queries.
    const p = py(secure);
    const pq = file(p, "src/secure_board/generated/board/application/queries.py");
    const pbody = pq.slice(pq.indexOf("class CompanyJobsQuery"));
    const porder = ['principal = authorize(principal, "company_jobs", ("admin", "staff"))', "company_id = principal.company_id", 'raise NotAuthorized(action="company_jobs", missing_claim="company_id")', "run_query(", 'scope=QueryScope(principal=str(principal.id), values={"company_id": company_id}),'];
    const pat = porder.map((x) => pbody.indexOf(x));
    expect(pat.every((i) => i >= 0)).toBe(true);
    expect([...pat].sort((a, b) => a - b)).toEqual(pat);
    expect(pq).toContain('FilterSpec(column="company_id", kind="uuid", op="eq", principal="company_id"),');
    expect(file(p, "src/secure_board/generated/security.py")).toContain('"company_jobs": RateLimit("company_jobs", 10, 60, "principal"),');
    expect(file(p, "src/secure_board/generated/board/persistence/postgres.py")).toContain('("principal", "company_id")');
    expect(file(p, "sql/board.sql")).toBe(file(out, "sql/board.sql"));
    // Generated tests: refused before the reader is read, cursors bound to the principal, HTTP 401 / 403 / 429.
    const t = file(out, "tests/generated/board-company-jobs.test.ts");
    expect(t).toContain('test("authorization: refused before anything is read", async () => {');
    expect(t).toContain('throw new Error("read before authorization");');
    expect(t).toContain('expect(unscopedError.details).toEqual({ action: "company_jobs", missingClaim: "company_id" });');
    expect(t).toContain('test("a cursor is bound to the principal it was issued to", async () => {');
    const api = file(out, "tests/generated/board-api.test.ts");
    for (const name of ["company_jobs: 401 without or with an invalid token", "company_jobs: without a required role is 403", "rate limit: company_jobs answers 429 when used up, then refills"]) {
      expect(api).toContain(`test(${JSON.stringify(name)}, async () => {`);
    }
    const pt = file(p, "tests/generated/test_board_company_jobs.py");
    expect(pt).toContain("def test_authorization_is_refused_before_anything_is_read() -> None:");
    expect(pt).toContain("def test_a_cursor_is_bound_to_the_principal_it_was_issued_to() -> None:");
  });

  test("a cursor reused with other parameters gets a value other than the scenario's, in both targets", () => {
    const since = `      - name: members_joined_since
        from: Member
        params:
          - { name: since, type: DateTime }
        where:
          - { field: joined_at, op: gte, param: since }
        order_by:
          - { field: joined_at, direction: asc }
        page: { size: 1, max_size: 10 }
        scenarios:
          - name: joined_since_the_start
            given:
              aggregates: *members
            when: { params: { since: "2000-01-01T00:00:00+00:00" }, limit: 1, pages: 5 }
            then:
              items: ["00000000-0000-0000-0000-000000000001", "00000000-0000-0000-0000-000000000002", "00000000-0000-0000-0000-000000000003", "00000000-0000-0000-0000-000000000004", "00000000-0000-0000-0000-000000000005"]
              next_cursor: absent

      - name: list_members
`;
    const text = QUERIES.replace("      - name: list_members\n", since);
    // The call that must be rejected, from `from` to `to` inside the test.
    const rejected = (code: string, test: string, from: string, to: string) => {
      const body = code.slice(code.indexOf(test));
      const start = body.indexOf(from) + from.length;
      return body.slice(start, body.indexOf(to, start));
    };
    const python = rejected(file(py(text), "tests/generated/test_directory_members_joined_since.py"), "def test_a_cursor_reused_with_other_parameters_is_rejected", "pytest.raises(InvalidCursor)", "assert");
    expect(python).toContain('since=datetime.fromisoformat("2000-01-02T00:00:00+00:00")');
    const typescript = rejected(file(ts(text), "tests/generated/directory-members-joined-since.test.ts"), "a cursor reused with other parameters is rejected", "expectRejects", "InvalidCursor");
    expect(typescript).toContain('"2000-01-02T00:00:00+00:00"');
  });

  test("the reader port, the query service and the Postgres adapters", () => {
    const app = file(ts(), "src/member_directory/generated/directory/application/queries.ts");
    expect(app).toContain("export interface SearchMembersReader {");
    expect(app).toContain("export class SearchMembersQuery {");
    expect(app).toContain("return await runQuery(SEARCH_MEMBERS_SPEC, this.#cursors, params, page, (request) =>");
    const pg = file(ts(), "src/member_directory/generated/directory/persistence/postgres.ts");
    expect(pg).toContain("export class PostgresMemberRepository implements MemberRepository {");
    expect(pg).toContain("export class PostgresSearchMembersReader implements SearchMembersReader {");
    const pyPg = file(py(), "src/member_directory/generated/directory/persistence/postgres.py");
    expect(pyPg).toContain("class PostgresMemberRepository:");
    expect(pyPg).toContain("WHERE id = %(p1)s::uuid");
  });
});

// ---------------------------------------------------------------------------
// PGlite: the generated SQL on a real PostgreSQL (18, in WebAssembly)
// ---------------------------------------------------------------------------

const PGLITE_DEPENDENCIES = { ...TS_DEPENDENCIES, ...TS_API_DEPENDENCIES, "@electric-sql/pglite": "^0.5.8" };

/** Installs the TypeScript dependencies plus PGlite once into a cache directory keyed by their versions. */
function installPglite(): { dir?: string; reason?: string } {
  if (process.env.DDD_SKIP_TS_RUN) return { reason: "DDD_SKIP_TS_RUN is set" };
  if (process.env.DDD_SKIP_PGLITE) return { reason: "DDD_SKIP_PGLITE is set" };
  const dir = join(tmpdir(), `ddd-ts-pglite-${createHash("sha256").update(JSON.stringify(PGLITE_DEPENDENCIES)).digest("hex").slice(0, 12)}`);
  const ready = join(dir, "node_modules/.ddd-ready");
  if (existsSync(ready)) return { dir };
  mkdirSync(dir, { recursive: true });
  const { zod, "decimal.js": decimal, ...dev } = PGLITE_DEPENDENCIES;
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "ddd-ts-pglite", private: true, type: "module", dependencies: { zod, "decimal.js": decimal }, devDependencies: dev }, null, 2));
  try {
    const r = Bun.spawnSync(["bun", "install"], { cwd: dir, stdout: "pipe", stderr: "pipe", timeout: 240_000 });
    if (r.exitCode !== 0 || !existsSync(join(dir, "node_modules/@electric-sql/pglite/package.json"))) {
      return { reason: `bun install failed (exit ${r.exitCode}): ${r.stderr.toString().trim().split("\n").slice(-3).join(" ")}` };
    }
  } catch (e) {
    return { reason: `bun install could not run: ${(e as Error).message}` };
  }
  writeFileSync(ready, "");
  return { dir };
}

const PGLITE = installPglite();
if (!PGLITE.dir) console.warn(`skipping "generated PostgreSQL code runs on PGlite": ${PGLITE.reason} (needs network once to install @electric-sql/pglite)`);

describe.skipIf(!PGLITE.dir)("generated PostgreSQL code runs on PGlite", () => {
  test("DDL applies twice; keyset paging and trigram search equal the in-memory readers; the GIN / order indexes serve the SQL; optimistic locking", () => {
    const dir = mkdtempSync(join(tmpdir(), "ddd-pglite-"));
    try {
      const text = asTypeScript(QUERIES);
      for (const f of generateTypeScript(analyze(text), text).files) {
        mkdirSync(dirname(join(dir, f.path)), { recursive: true });
        writeFileSync(join(dir, f.path), f.content);
      }
      symlinkSync(join(PGLITE.dir!, "node_modules"), join(dir, "node_modules"));
      writeFileSync(join(dir, "tests/pglite.test.ts"), fixture("queries-pglite.test.ts.txt"));
      const r = Bun.spawnSync(["bun", "test", "tests/pglite.test.ts"], { cwd: dir, stdout: "pipe", stderr: "pipe", env: { ...process.env, NO_COLOR: "1" } });
      const out = r.stdout.toString() + r.stderr.toString();
      expect({ code: r.exitCode, fail: /(\d+) fail/.exec(out)?.[1], out: r.exitCode ? out : "" }).toEqual({ code: 0, fail: "0", out: "" });
      expect(out).toMatch(/\b3 pass/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 600_000);

  test("protected queries: rows scoped to the caller in SQL equal the in-memory readers; cursors bound to the caller; the order index leads with the scoped column", () => {
    const dir = mkdtempSync(join(tmpdir(), "ddd-pglite-"));
    try {
      const text = asTypeScript(fixture("secure-queries.ddd.yaml"));
      for (const f of generateTypeScript(analyze(text), text).files) {
        mkdirSync(dirname(join(dir, f.path)), { recursive: true });
        writeFileSync(join(dir, f.path), f.content);
      }
      symlinkSync(join(PGLITE.dir!, "node_modules"), join(dir, "node_modules"));
      writeFileSync(join(dir, "tests/pglite.test.ts"), fixture("secure-queries-pglite.test.ts.txt"));
      const r = Bun.spawnSync(["bun", "test", "tests/pglite.test.ts"], { cwd: dir, stdout: "pipe", stderr: "pipe", env: { ...process.env, NO_COLOR: "1" } });
      const out = r.stdout.toString() + r.stderr.toString();
      expect({ code: r.exitCode, fail: /(\d+) fail/.exec(out)?.[1], out: r.exitCode ? out : "" }).toEqual({ code: 0, fail: "0", out: "" });
      expect(out).toMatch(/\b2 pass/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 600_000);
});

/** A value of a column for rows inserted by hand (the column's own type; enums take their first value). */
function sampleCell(c: ColumnIR): unknown {
  if (c.enumValues) return c.enumValues[0];
  const sample: Record<string, unknown> = { uuid: "00000000-0000-0000-0000-000000000099", timestamptz: "2026-01-01T00:00:00Z", date: "2026-01-01", numeric: "1", bigint: 1, boolean: false, jsonb: "[]" };
  return c.sql in sample ? sample[c.sql] : c.nullable ? null : "x";
}

async function pglite(ddl: string) {
  const { PGlite } = await import(join(PGLITE.dir!, "node_modules/@electric-sql/pglite/dist/index.js"));
  const { pg_trgm } = await import(join(PGLITE.dir!, "node_modules/@electric-sql/pglite/dist/contrib/pg_trgm.js"));
  const db = new PGlite({ extensions: { pg_trgm } });
  await db.exec(ddl);
  return db as { query(text: string, args: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; exec(text: string): Promise<unknown>; close(): Promise<void> };
}

describe.skipIf(!PGLITE.dir)("the shared SQL on PGlite", () => {
  test("a key read under one DateStyle / TimeZone seeks to the same place under another (keys are ISO 8601 UTC text)", async () => {
    const db = await pglite(file(py(), "sql/directory.sql"));
    const ca = analyze(QUERIES).contexts.get("Directory")!;
    const plan = ca.ir.queries.map((q) => planQuery(ca.ir, ca.fieldTypes, q)!).find((p) => p.keys.some((k) => k.column?.sql === "timestamptz"))!;
    const table = plan.table;
    // Days <= 12, so a key written as DD/MM and read as MM/DD lands on another valid date.
    const joined = ["2026-03-05T10:00:00Z", "2026-03-04T10:00:00Z", "2026-03-02T10:00:00Z", "2026-02-03T11:00:00Z", "2026-02-01T10:00:00Z"];
    const timeColumn = plan.keys.find((k) => k.column?.sql === "timestamptz")!.column!.name;
    const value = (c: ColumnIR, i: number): unknown => (c.name === timeColumn ? joined[i] : c === table.identity ? `00000000-0000-0000-0000-00000000000${i + 1}` : sampleCell(c));
    const insert = repositorySql(table).insert;
    for (let i = 0; i < joined.length; i++) {
      await db.query(insert.text, insert.args.map((a) => value(table.columns.find((c) => a.kind === "column" && c.name === a.column)!, i)));
    }
    const { first, next } = queryStatements(plan);
    const bind = (s: { args: { kind: string; index?: number }[] }, keys: unknown[] = []) => s.args.map((a) => (a.kind === "limit" ? 3 : a.kind === "key" ? keys[a.index!] : null));
    await db.exec("SET DateStyle = 'SQL, DMY'; SET TimeZone = 'Asia/Tokyo'");
    const page1 = (await db.query(first!.text, bind(first!))).rows;
    const keys = plan.keys.filter((k) => k.column).map((_, i) => page1[1]![`_k${i}`]);
    await db.exec("SET DateStyle = 'ISO, MDY'; SET TimeZone = 'UTC'");
    const page2 = (await db.query(next!.text, bind(next!, keys))).rows;
    expect(page2.map((r) => r[table.identity.name])).toEqual(["00000000-0000-0000-0000-000000000003", "00000000-0000-0000-0000-000000000004", "00000000-0000-0000-0000-000000000005"]);
    await db.close();
  }, 120_000);

  test("tenant-scoped rows are keyed per tenant: two tenants store the same identity, each reads its own", async () => {
    const text = fixture("tenancy.ddd.yaml");
    const a = analyze(text);
    const db = await pglite(file(generatePython(a, text), "sql/hiring.sql"));
    const ca = a.contexts.get("Hiring")!;
    const table = tableOf(ca.ir, ca.fieldTypes, ca.ir.aggregates.find((g) => g.name === "Invitation")!, a.model.security);
    const { insert, select } = repositorySql(table);
    const id = "00000000-0000-0000-0000-000000000001";
    const tenants = ["00000000-0000-4000-8000-0000000000a1", "00000000-0000-4000-8000-0000000000b2"];
    const row = (tenant: string) => insert.args.map((x) => (x.kind !== "column" ? null : x.column === table.tenant!.name ? tenant : x.column === table.identity.name ? id : sampleCell([table.tenant!, ...table.columns].find((c) => c.name === x.column)!)));
    for (const t of tenants) expect((await db.query(insert.text, row(t))).rows).toEqual([{ version: 1 }]);
    // The same identity again in the same tenant is a conflict (no row comes back).
    expect((await db.query(insert.text, row(tenants[0]!))).rows).toEqual([]);
    for (const t of tenants) expect((await db.query(select.text, [t, id])).rows.map((r) => r[table.tenant!.name])).toEqual([t]);
    await db.close();
  }, 120_000);
});
