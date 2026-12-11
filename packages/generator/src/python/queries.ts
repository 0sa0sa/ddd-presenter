/**
 * Read side and PostgreSQL persistence of the Python target, for contexts that declare `queries:` (mirrors
 * typescript/queries.ts): application/queries.py, persistence/{rows,postgres}.py, in-memory readers (testing.py) and
 * generated tests. The SQL text comes from the shared emitter (../sql.ts) with psycopg placeholders.
 *
 * Contract: docs/05 §9; decisions: docs/09 §19.
 */
import {
  makePrincipal,
  otherRoles,
  planQuery,
  queryParamsOwner,
  scenarioPrincipal,
  tableOf,
  type ColumnIR,
  type QueryPlan,
  type QueryScenarioIR,
  type TableIR,
  type Type,
  usesPermissions,
} from "@ddd/core";
import { requirementKwargs, rolesTuple, securityModule } from "./security.ts";
import { constructAggregate, defaultTenantPy, otherTenantPy, principalPy, tenantPy } from "./tests.ts";

import { psycopgText, queryStatements, repositorySql, type SqlArg } from "../sql.ts";
import { fieldLines, type PyFile } from "./domain.ts";
import { repoAttr } from "./application.ts";
import { assemble, ModuleImports, type Layout } from "./layout.ts";
import { assertEquals, Code, EXIT_PARAMS, Imports, MAX_LINE, pascal, pyString, pyType, pyValue, toSnake, type ValueContext } from "./support.ts";
import { otherPrincipalId, otherValue, protectedQuery, requirementText, scopeMembers, spaced, valueKind } from "../shared.ts";


export function pyContextPlans(L: Layout): QueryPlan[] {
  return (L.ca.ir.queries ?? []).map((q) => planQuery(L.ca.ir, L.ca.fieldTypes, q, L.model.security)!);
}

export function pyHasQueries(L: Layout): boolean {
  return (L.ca.ir.queries ?? []).length > 0;
}

function tables(L: Layout): TableIR[] {
  return L.ca.ir.aggregates.map((a) => tableOf(L.ca.ir, L.ca.fieldTypes, a, L.model.security));
}

const Q = (plan: QueryPlan) => pascal(plan.query.name);
const queryClass = (plan: QueryPlan) => `${Q(plan)}Query`;
const readerName = (plan: QueryPlan) => `${Q(plan)}Reader`;
const itemName = (plan: QueryPlan) => `${Q(plan)}Item`;
const inputName = (plan: QueryPlan) => `${Q(plan)}Input`;
const specName = (plan: QueryPlan) => `${plan.query.name.toUpperCase()}_SPEC`;
const sqlName = (plan: QueryPlan) => `${plan.query.name.toUpperCase()}_SQL`;
const itemFromRow = (plan: QueryPlan) => `${plan.query.name}_item_from_row`;
const snake = (aggregate: string) => toSnake(aggregate);
const toRowName = (aggregate: string) => `${snake(aggregate)}_to_row`;
const fromRowName = (aggregate: string) => `${snake(aggregate)}_from_row`;
const toValuesName = (aggregate: string) => `${snake(aggregate)}_to_values`;
const columnsName = (aggregate: string) => `${snake(aggregate).toUpperCase()}_COLUMNS`;
const tableName = (aggregate: string) => `${snake(aggregate).toUpperCase()}_TABLE`;
const adapterName = (aggregate: string, c: ColumnIR) => `_${snake(aggregate).toUpperCase()}_${c.name.toUpperCase()}`;

const SEARCH_MAX = 200;
export const PY_TEST_SECRET = "generated-tests-cursor-secret-0123456789";

function vctxOf(L: Layout, imp: Imports): ValueContext {
  return { imports: imp, typeModule: L.typeModule, fieldTypes: L.ca.fieldTypes };
}

/** A literal filter value as the row holds it (enums as their value, other scalars native). */
function literal(L: Layout, v: unknown, c: ColumnIR, imp: Imports): string {
  if (c.type.k === "enum") return pyString(String(v));
  return pyValue(v, c.type, vctxOf(L, imp));
}

/**
 * `(a, b)` over several lines (magic trailing comma), `()`, or `(a,)` on one line when it fits (ruff format does not
 * treat the comma of a one-element tuple as magic). `depth` is the indentation level of the line.
 */
function tupleLines(c: Code, head: string, items: string[], tail = ",", depth = 1): void {
  if (!items.length) {
    c.line(`${head}()${tail}`);
    return;
  }
  const one = `${head}(${items[0]},)${tail}`;
  if (items.length === 1 && 4 * depth + one.length <= 100) {
    c.line(one);
    return;
  }
  c.line(`${head}(`);
  c.indent(() => items.forEach((x) => c.line(`${x},`)));
  c.line(`)${tail}`);
}

// ---------------------------------------------------------------------------
// application/queries.py
// ---------------------------------------------------------------------------

export function pyQueriesFile(L: Layout): PyFile {
  const mod = L.queries;
  const imp = new ModuleImports(mod);
  const c = new Code();
  imp.from("typing", "Final", "Protocol");
  imp.from(L.runtime, "DomainModel");
  imp.from(L.persistenceRuntime, "CursorCodec", "KeySpec", "Page", "QueryRequest", "QueryResult", "QuerySpec", "run_query");
  for (const plan of pyContextPlans(L)) {
    const q = plan.query;
    const ag = plan.aggregate;
    // Input.
    c.line().line();
    c.line(`class ${inputName(plan)}(DomainModel):`);
    c.indent(() => {
      c.docstring(
        [
          `Input of ${q.name}.`,
          ...(q.description ? ["", q.description] : []),
          "",
          `Parameters are optional unless the model requires them (an absent one disables its filter).${plan.search ? ` \`${plan.search.ir.param}\` is the search text (${plan.search.mode}; blank = no search).` : ""} \`cursor\` is the \`next_cursor\` of the previous page, \`limit\` the page size (default ${q.page.size}, at most ${q.page.maxSize}).`,
        ].join("\n"),
      );
      c.line();
      c.lines_(fieldLines(L, queryParamsOwner(q.name), q.params, imp));
      imp.from("pydantic", "Field");
      if (plan.search) c.line(`${plan.search.ir.param}: str | None = Field(default=None, max_length=${SEARCH_MAX})`);
      c.line("cursor: str | None = Field(default=None, max_length=4096)");
      c.line("limit: int | None = Field(default=None, ge=1)");
    });
    // Item.
    c.line().line();
    c.line(`class ${itemName(plan)}(DomainModel):`);
    c.indent(() => {
      c.docstring(`One result of ${q.name}: ${plan.returns.length === L.fieldTypes(ag.name).size ? `the fields of ${ag.name}` : `${plan.returns.join(", ")} of ${ag.name}`} (validated when read).`);
      c.line();
      c.lines_(fieldLines(L, ag.name, ag.fields.filter((f) => plan.returns.includes(f.name)), imp));
    });
    // Spec.
    c.line().line();
    c.line(`# What ${q.name} filters, searches and orders by (columns of ${plan.table.schema}.${plan.table.name}).`);
    c.line(`${specName(plan)}: Final = QuerySpec(`);
    c.indent(() => {
      c.line(`name=${pyString(q.name)},`);
      if (plan.filters.length) imp.from(L.persistenceRuntime, "FilterSpec");
      tupleLines(
        c,
        "filters=",
        plan.filters.map(({ filter, column }) => {
          const target =
            filter.param !== undefined ? `param=${pyString(filter.param)}` : filter.principal !== undefined ? `principal=${pyString(filter.principal)}` : `value=${literal(L, filter.value, column, imp)}`;
          return `FilterSpec(column=${pyString(column.name)}, kind=${pyString(valueKind(column))}, op=${pyString(filter.op)}, ${target})`;
        }),
      );
      if (!plan.search) c.line("search=None,");
      else {
        imp.from(L.persistenceRuntime, "SearchSpec");
        const s = plan.search;
        const cols = s.columns.map((x) => pyString(x.name));
        c.line("search=SearchSpec(");
        c.indent(() => {
          c.line(`param=${pyString(s.ir.param)},`);
          c.line(`columns=(${cols.join(", ")}${cols.length === 1 ? "," : ""}),`);
          c.line(`mode=${pyString(s.mode)},`);
          c.line(`min_similarity=${s.minSimilarity},`);
        });
        c.line("),");
      }
      tupleLines(
        c,
        "keys=",
        plan.keys.map((k) => (k.relevance ? 'KeySpec(column=None, kind="score", direction="desc")' : `KeySpec(column=${pyString(k.column!.name)}, kind=${pyString(valueKind(k.column!))}, direction=${pyString(k.direction)})`)),
      );
      c.line(`size=${q.page.size},`);
      c.line(`max_size=${q.page.maxSize},`);
      if (plan.table.tenant) c.line(`tenant=${pyString(plan.table.tenant.name)},`);
    });
    c.line(")");
    // Reader port.
    c.line().line();
    c.line(`class ${readerName(plan)}(Protocol):`);
    c.indent(() => {
      c.docstring(`Reads ${q.name}: one page after \`request.after\`, plus the keys of its last item when more follow.`);
      c.line();
      c.line(`def read(self, request: QueryRequest) -> QueryResult[${itemName(plan)}]: ...`);
    });
    // Query service.
    const secured = protectedQuery(L, plan);
    const scope = scopeMembers(L, plan);
    const required = secured || plan.params.some((p) => p.type.k !== "optional");
    const auth = q.authorize;
    const tenant = !!plan.table.tenant;
    const rbac = usesPermissions(L.model.security) || !!L.model.security?.tenancy;
    c.line().line();
    c.line(`class ${queryClass(plan)}:`);
    c.indent(() => {
      c.docstring(
        [
          ...(q.description ? [q.description, ""] : []),
          `Query ${q.name} (reads ${ag.name}).`,
          ...(secured
            ? [
                "",
                `Authorize: ${requirementText(auth!.roles, auth!.permissions ?? [])}. \`principal\` is checked first, before anything is read: Unauthenticated without one${tenant ? " or without an active tenant" : ""}${[...(auth!.roles.length || auth!.permissions?.length ? [`without a required ${auth!.permissions?.length ? "role or permission" : "role"}`] : []), ...scope.filter((m) => m.optional).map((m) => `without principal.${m.member}`)].map((x, i) => `${i ? " or " : ", NotAuthorized "}${x}`).join("")}.${tenant ? " The rows are those of the caller's tenant only." : ""}${scope.length ? ` The rows are scoped to the caller (${scope.map((m) => `principal.${m.member}`).join(", ")}), in SQL like every filter.` : ""} Cursors are bound to the principal${tenant ? " and its tenant" : ""}.`,
              ]
            : L.model.security && auth?.kind === "public"
              ? ["", "Authorize: public (no principal needed)."]
              : []),
          "",
          `Validates the input (ConstraintViolation), clamps \`limit\` to ${q.page.maxSize}, checks the cursor (InvalidCursor: tampered, expired, or made for other parameters${secured ? " or another principal" : ""}) and returns a page whose \`next_cursor\` is None at the end.`,
        ].join("\n"),
      );
      c.line();
      c.line(`def __init__(self, *, reader: ${readerName(plan)}, cursors: CursorCodec) -> None:`);
      c.indent(() => {
        c.line("self._reader = reader");
        c.line("self._cursors = cursors");
      });
      c.line();
      const sig = `def execute(self, params: ${inputName(plan)}${required ? "" : " | None = None"}${secured ? ", principal: Principal | None" : ""}) -> Page[${itemName(plan)}]:`;
      if (secured) imp.from(securityModule(L.model), "Principal");
      if (4 + sig.length <= 100) c.line(sig);
      else {
        c.line("def execute(");
        c.indent(() => {
          c.line("self,");
          c.line(`params: ${inputName(plan)}${required ? "" : " | None = None"},`);
          if (secured) c.line("principal: Principal | None,");
        });
        c.line(`) -> Page[${itemName(plan)}]:`);
      }
      c.indent(() => {
        if (secured && rbac && tenant) {
          imp.from(securityModule(L.model), "authorize_in_tenant");
          c.line(`principal, tenant = authorize_in_tenant(principal, ${pyString(q.name)}${requirementKwargs(auth!.roles, auth!.permissions ?? [])})`);
        } else if (secured && rbac) {
          imp.from(securityModule(L.model), "authorize");
          c.line(`principal = authorize(principal, ${pyString(q.name)}${requirementKwargs(auth!.roles, auth!.permissions ?? [])})`);
        } else if (secured) {
          imp.from(securityModule(L.model), "authorize");
          c.line(`principal = authorize(principal, ${pyString(q.name)}, ${rolesTuple(auth!.roles)})`);
        }
        if (secured) {
          for (const m of scope.filter((x) => x.optional)) {
            imp.from(securityModule(L.model), "NotAuthorized");
            c.line(`${m.member} = principal.${m.member}`);
            c.line(`if ${m.member} is None:`);
            c.indent(() => c.line(`raise NotAuthorized(action=${pyString(q.name)}, missing_claim=${pyString(m.member)})`));
          }
        }
        c.line(required ? "query = params" : `query = params if params is not None else ${inputName(plan)}()`);
        c.line("return run_query(");
        c.indent(() => {
          c.line(`${specName(plan)},`);
          c.line("self._cursors,");
          c.line(`{${plan.params.map((p) => `${pyString(p.field.name)}: query.${p.field.name}`).join(", ")}},`);
          c.line(`search=${plan.search ? `query.${plan.search.ir.param}` : "None"},`);
          c.line("cursor=query.cursor,");
          c.line("limit=query.limit,");
          c.line("read=self._reader.read,");
          if (secured) {
            imp.from(L.persistenceRuntime, "QueryScope");
            const values = scope.map((m) => `${pyString(m.member)}: ${m.optional ? m.member : `principal.${m.member}`}`);
            const one = `scope=QueryScope(principal=str(principal.id), values={${values.join(", ")}}${tenant ? ", tenant=tenant" : ""}),`;
            if (12 + one.length <= 100) c.line(one);
            else {
              c.line("scope=QueryScope(");
              c.indent(() => {
                c.line("principal=str(principal.id),");
                c.line(`values={${values.join(", ")}},`);
                if (tenant) c.line("tenant=tenant,");
              });
              c.line("),");
            }
          }
        });
        c.line(")");
      });
    });
  }
  return { path: L.path(mod), content: assemble(L.model, `Queries (read side) of the ${L.ca.ir.name} context: inputs, items, reader ports and query services.`, imp, c.toString()) };
}

// ---------------------------------------------------------------------------
// persistence/rows.py
// ---------------------------------------------------------------------------

function pathAccess(self: string, c: ColumnIR): string {
  return `${self}.${c.path.join(".")}`;
}

function columnValue(t: TableIR, c: ColumnIR): string {
  const access = pathAccess("aggregate", c);
  const wrap = (v: string) => (c.nullable ? `None if ${access} is None else ${v}` : v);
  if (c.sql === "jsonb") return wrap(`${adapterName(t.aggregate, c)}.dump_json(${access}).decode()`);
  if (c.type.k === "enum") return wrap(`${access}.value`);
  return access;
}

function decode(c: ColumnIR): string {
  return c.sql === "jsonb" ? `sql_json(row[${pyString(c.name)}])` : `row[${pyString(c.name)}]`;
}

/** `{"field": <decoded>, …}` lines for the top-level `fields` (value objects rebuilt from their columns). */
function rowDict(table: TableIR, fields: string[]): string[] {
  const build = (prefix: string[], indent: string, only?: string[]): string[] => {
    const lines: string[] = [];
    const seen = new Set<string>();
    for (const c of table.columns) {
      if (!(c.path.length > prefix.length && prefix.every((p, i) => c.path[i] === p))) continue;
      const name = c.path[prefix.length]!;
      if (seen.has(name) || (only && !only.includes(name))) continue;
      seen.add(name);
      if (c.path.length === prefix.length + 1) lines.push(`${indent}${pyString(name)}: ${decode(c)},`);
      else lines.push(`${indent}${pyString(name)}: {`, ...build([...prefix, name], `${indent}    `), `${indent}},`);
    }
    return lines;
  };
  return build([], "", fields);
}

export function pyRowsFile(L: Layout): PyFile {
  const mod = L.rows;
  const imp = new ModuleImports(mod);
  const c = new Code();
  imp.from("typing", "Any", "Final");
  imp.from("collections.abc", "Mapping");
  for (const t of tables(L)) {
    const ag = t.aggregate;
    imp.from(L.mod("aggregates"), ag);
    c.line().line();
    const json = t.columns.filter((x) => x.sql === "jsonb");
    for (const col of json) {
      imp.from("pydantic", "TypeAdapter");
      c.line(`${adapterName(ag, col)}: Final = TypeAdapter(${pyType(col.type, imp, L.typeModule, { field: true })})`);
    }
    if (json.length) imp.from(L.persistenceRuntime, "sql_json");
    c.line(`# Columns of ${t.schema}.${t.name} in the order the INSERT / UPDATE statements bind them.`);
    c.line(`${columnsName(ag)}: Final = (`);
    c.indent(() => [...(t.tenant ? [t.tenant] : []), ...t.columns].forEach((x) => c.line(`${pyString(x.name)},`)));
    c.line(")");
    c.line().line();
    c.line(`def ${toRowName(ag)}(aggregate: ${ag}) -> dict[str, object]:`);
    c.indent(() => {
      c.docstring(`A ${ag} as a row: what the repository binds and the in-memory readers filter and order on. Value objects are flattened; lists, entities and optional value objects are JSON (model field names).`);
      c.line("return {");
      c.indent(() => {
        if (t.tenant) c.line(`${pyString(t.tenant.name)}: aggregate.tenant_id,`);
        t.columns.forEach((col) => c.line(`${pyString(col.name)}: ${columnValue(t, col)},`));
      });
      c.line("}");
    });
    c.line().line();
    c.line(`def ${toValuesName(ag)}(aggregate: ${ag}) -> list[object]:`);
    c.indent(() => {
      c.line(`row = ${toRowName(ag)}(aggregate)`);
      c.line(`return [row[column] for column in ${columnsName(ag)}]`);
    });
    c.line().line();
    c.line(`def ${fromRowName(ag)}(row: Mapping[str, Any]) -> ${ag}:`);
    c.indent(() => {
      c.docstring(`The ${ag} of a row, validated like any new instance (constraints, normalization, invariants).`);
      c.line(`return ${ag}.model_validate(`);
      c.indent(() => {
        c.line("{");
        c.indent(() => c.lines_([...(t.tenant ? [`${pyString(t.tenant.name)}: row[${pyString(t.tenant.name)}],`] : []), ...rowDict(t, [...L.fieldTypes(ag).keys()])]));
        c.line("}");
      });
      c.line(")");
    });
  }
  for (const plan of pyContextPlans(L)) {
    imp.from(L.queries, itemName(plan));
    if (plan.table.columns.some((x) => x.sql === "jsonb" && plan.returns.includes(x.path[0]!))) imp.from(L.persistenceRuntime, "sql_json");
    c.line().line();
    c.line(`def ${itemFromRow(plan)}(row: Mapping[str, Any]) -> ${itemName(plan)}:`);
    c.indent(() => {
      c.docstring(`One ${plan.query.name} item from a row (the reader's SELECT, or a row of the in-memory reader).`);
      c.line(`return ${itemName(plan)}.model_validate(`);
      c.indent(() => {
        c.line("{");
        c.indent(() => c.lines_(rowDict(plan.table, plan.returns)));
        c.line("}");
      });
      c.line(")");
    });
  }
  return { path: L.path(mod), content: assemble(L.model, `Rows of the ${L.ca.ir.name} tables: aggregates ↔ rows (validated on load) and query items.`, imp, c.toString()) };
}

// ---------------------------------------------------------------------------
// persistence/postgres.py
// ---------------------------------------------------------------------------

function sqlLiteral(text: string): string {
  if (/"""|\\/.test(text)) throw new Error("unexpected character in generated SQL");
  return `"""${psycopgText(text)}"""`;
}

/** `head"""first` … `last"""tail` with the continuation lines of the string at column 0. */
function rawString(c: Code, head: string, text: string, tail: string): void {
  const lines = sqlLiteral(text).split("\n");
  if (lines.length === 1) {
    c.line(`${head}${lines[0]}${tail}`);
    return;
  }
  c.line(`${head}${lines[0]}`);
  lines.slice(1).forEach((l, i, a) => c.raw(i === a.length - 1 ? `${l}${tail}` : l));
}

function argLiteral(L: Layout, a: SqlArg, imp: Imports): string {
  switch (a.kind) {
    case "param":
      return `("param", ${pyString(a.name)})`;
    case "value":
      return `("value", ${literal(L, a.value, a.column, imp)})`;
    case "principal":
      return `("principal", ${pyString(a.name)})`;
    case "tenant":
      return '("tenant", None)';
    case "search":
      return '("search", None)';
    case "key":
      return `("key", ${a.index})`;
    case "limit":
      return '("limit", None)';
    default:
      throw new Error(`unexpected query argument ${a.kind}`);
  }
}

export function pyPostgresFile(L: Layout): PyFile {
  const mod = L.postgres;
  const imp = new ModuleImports(mod);
  const c = new Code();
  imp.from("typing", "Final");
  imp.from(L.persistenceRuntime, "SqlConnection");
  for (const t of tables(L)) {
    const ag = t.aggregate;
    const agIr = L.ca.ir.aggregates.find((a) => a.name === ag)!;
    const idType = pyType(L.fieldTypes(ag).get(agIr.identity)!, imp, L.typeModule, { field: false });
    const sql = repositorySql(t);
    imp.from(L.persistenceRuntime, t.tenant ? "PostgresTenantStore" : "PostgresStore", "TableMapping");
    imp.from(L.mod("aggregates"), ag);
    imp.from(L.rows, toValuesName(ag), fromRowName(ag));
    c.line().line();
    c.line(`# How ${ag} maps to ${t.schema}.${t.name} (see sql/${t.schema}.sql).`);
    c.line(`${tableName(ag)}: Final[TableMapping[${ag}, ${idType}]] = TableMapping(`);
    c.indent(() => {
      c.line(`aggregate=${pyString(ag)},`);
      rawString(c, "select=", sql.select.text, ",");
      rawString(c, "insert=", sql.insert.text, ",");
      rawString(c, "update=", sql.update.text, ",");
      c.line(`identity=lambda aggregate: aggregate.${agIr.identity},`);
      c.line(`to_values=${toValuesName(ag)},`);
      c.line(`from_row=${fromRowName(ag)},`);
    });
    c.line(")");
    c.line().line();
    c.line(`class Postgres${ag}Repository:`);
    if (t.tenant) {
      imp.from(L.securityModule, "TenantId");
      c.indent(() => {
        c.docstring(
          [
            `${ag}Repository on PostgreSQL with optimistic locking, one tenant per call: every statement filters by the tenant (another tenant's ${ag} is not found; saving one for another tenant is TenantMismatch). PostgresUnitOfWork creates one per block (it remembers the versions it read).`,
            ...(L.model.security?.tenancy?.rls ? ["", "Row level security: it sets `app.tenant_id` for the transaction before its statements, so the connection must be inside a transaction (the unit of work's)."] : []),
          ].join("\n"),
        );
        c.line();
        c.line("def __init__(self, connection: SqlConnection) -> None:");
        c.indent(() => c.line(`self._store = PostgresTenantStore(connection, ${tableName(ag)})`));
        c.line();
        c.line(`def get(self, tenant: TenantId, ${agIr.identity}: ${idType}) -> ${ag} | None:`);
        c.indent(() => c.line(`return self._store.get(tenant, ${agIr.identity})`));
        c.line();
        c.line(`def save(self, tenant: TenantId, aggregate: ${ag}) -> None:`);
        c.indent(() => c.line("self._store.save(tenant, aggregate)"));
      });
      continue;
    }
    c.indent(() => {
      c.docstring(
        `${ag}Repository on PostgreSQL with optimistic locking: \`save\` inserts what it did not load and updates what it loaded only if the row still has the loaded version (else ConcurrencyConflict). PostgresUnitOfWork creates one per block (it remembers the versions it read).`,
      );
      c.line();
      c.line("def __init__(self, connection: SqlConnection) -> None:");
      c.indent(() => c.line(`self._store = PostgresStore(connection, ${tableName(ag)})`));
      c.line();
      c.line(`def get(self, ${agIr.identity}: ${idType}) -> ${ag} | None:`);
      c.indent(() => c.line(`return self._store.get(${agIr.identity})`));
      c.line();
      c.line(`def save(self, aggregate: ${ag}) -> None:`);
      c.indent(() => c.line("self._store.save(aggregate)"));
    });
  }
  postgresUnitOfWork(L, c, imp);
  const KEYS: Record<string, string> = { first: "first", next: "next", searchFirst: "search_first", searchNext: "search_next" };
  for (const plan of pyContextPlans(L)) {
    const inTenant = !!plan.table.tenant && !!L.model.security?.tenancy?.rls;
    imp.from(L.persistenceRuntime, "QueryRequest", "QueryResult", "QueryStatements", "SqlStatement", inTenant ? "read_sql_in_tenant" : "read_sql");
    imp.from(L.queries, specName(plan), itemName(plan));
    imp.from(L.rows, itemFromRow(plan));
    c.line().line();
    c.line(`# Statements of ${plan.query.name}: keyset pagination (no OFFSET), first and next page${plan.search ? ", with and without the search" : ""}.`);
    c.line(`${sqlName(plan)}: Final = QueryStatements(`);
    c.indent(() => {
      for (const [key, s] of Object.entries(queryStatements(plan))) {
        c.line(`${KEYS[key]}=SqlStatement(`);
        c.indent(() => {
          rawString(c, "text=", s.text, ",");
          tupleLines(c, "args=", s.args.map((a) => argLiteral(L, a, imp)), ",", 2);
        });
        c.line("),");
      }
    });
    c.line(")");
    c.line().line();
    c.line(`class Postgres${readerName(plan)}:`);
    c.indent(() => {
      imp.from(L.persistenceRuntime, "SqlConnect");
      const doc = inTenant
        ? `${readerName(plan)} on PostgreSQL: each page is read on a connection of its own (\`connect\`), in a transaction with \`app.tenant_id\` set for row level security; the statement filters by the tenant as well.`
        : `${readerName(plan)} on PostgreSQL: each page is read on a connection of its own (\`connect\`, e.g. psycopg_pool's \`pool.connection\`)${plan.table.tenant ? "; every statement filters by the request's tenant" : ""}.`;
      c.docstring(doc);
      c.line();
      c.line("def __init__(self, connect: SqlConnect) -> None:");
      c.indent(() => c.line("self._connect = connect"));
      c.line();
      c.line(`def read(self, request: QueryRequest) -> QueryResult[${itemName(plan)}]:`);
      c.indent(() => {
        const fn = inTenant ? "read_sql_in_tenant" : "read_sql";
        const args = ["connection", specName(plan), sqlName(plan), "request", itemFromRow(plan)];
        c.line("with self._connect() as connection:");
        c.indent(() => {
          const call = `return ${fn}(${args.join(", ")})`;
          if (call.length + 12 <= MAX_LINE) c.line(call);
          else if (args.join(", ").length + 16 <= MAX_LINE) {
            c.line(`return ${fn}(`);
            c.indent(() => c.line(args.join(", ")));
            c.line(")");
          } else {
            c.line(`return ${fn}(`);
            c.indent(() => args.forEach((a) => c.line(`${a},`)));
            c.line(")");
          }
        });
      });
    });
  }
  return { path: L.path(mod), content: assemble(L.model, `PostgreSQL adapters of the ${L.ca.ir.name} context: repositories (optimistic locking) and query readers over a psycopg 3 compatible connection.`, imp, c.toString()) };
}

/** `PostgresUnitOfWork`: the context's UnitOfWork on PostgreSQL, its repositories bound to the block's connection. */
function postgresUnitOfWork(L: Layout, c: Code, imp: Imports): void {
  const idempotent = L.ca.ir.useCases.some((u) => u.idempotencyKey);
  imp.from(L.persistenceRuntime, "SqlUnitOfWork");
  c.line().line();
  c.line("class PostgresUnitOfWork(SqlUnitOfWork):");
  c.indent(() => {
    c.docstring(
      [
        `UnitOfWork of the ${L.ca.ir.name} context on PostgreSQL: per \`with\` block a connection of its own from \`connect\` (e.g. psycopg_pool's \`pool.connection\`), one transaction, and repositories bound to both.`,
        "",
        `Give use cases a factory, e.g. \`unit_of_work=lambda: PostgresUnitOfWork(pool.connection${idempotent ? ", idempotency_store=MyStore" : ""})\`, so each call gets its own connection, transaction and loaded versions.${idempotent ? " `idempotency_store` builds the IdempotencyStore on the block's connection, so records commit with the aggregates." : ""}`,
      ].join("\n"),
    );
    c.line();
    for (const ag of L.ca.ir.aggregates) c.line(`${repoAttr(ag.name)}: Postgres${ag.name}Repository`);
    if (idempotent) {
      imp.from(L.ports, "IdempotencyStore");
      imp.from("collections.abc", "Callable");
      imp.from(L.persistenceRuntime, "SqlConnect");
      c.line("idempotency_store: IdempotencyStore");
      c.line();
      c.line("def __init__(");
      c.indent(() => c.line("self, connect: SqlConnect, *, idempotency_store: Callable[[SqlConnection], IdempotencyStore]"));
      c.line(") -> None:");
      c.indent(() => {
        c.line("super().__init__(connect)");
        c.line("self._idempotency_store = idempotency_store");
      });
    }
    c.line();
    c.line("def _bind(self, connection: SqlConnection) -> None:");
    c.indent(() => {
      for (const ag of L.ca.ir.aggregates) c.line(`self.${repoAttr(ag.name)} = Postgres${ag.name}Repository(connection)`);
      if (idempotent) c.line("self.idempotency_store = self._idempotency_store(connection)");
    });
  });
}

// ---------------------------------------------------------------------------
// testing.py: in-memory readers
// ---------------------------------------------------------------------------

export function pyInMemoryReaders(L: Layout, c: Code, imp: Imports): void {
  for (const plan of pyContextPlans(L)) {
    const ag = plan.aggregate.name;
    imp.from(L.persistenceRuntime, "QueryRequest", "QueryResult", "read_rows");
    imp.from(L.queries, specName(plan), itemName(plan));
    imp.from(L.rows, toRowName(ag), itemFromRow(plan));
    c.line().line();
    c.line(`class InMemory${readerName(plan)}:`);
    c.indent(() => {
      c.docstring(`In-memory ${readerName(plan)} over a repository's committed aggregates, with the semantics of the generated SQL.`);
      c.line();
      c.line(`def __init__(self, source: InMemory${ag}Repository) -> None:`);
      c.indent(() => c.line("self._source = source"));
      c.line();
      c.line(`def read(self, request: QueryRequest) -> QueryResult[${itemName(plan)}]:`);
      c.indent(() => {
        c.line(`rows = [${toRowName(ag)}(aggregate) for aggregate in self._source.all()]`);
        c.line(`return read_rows(${specName(plan)}, request, rows, ${itemFromRow(plan)})`);
      });
    });
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

function construct(L: Layout, name: string, rec: Record<string, unknown>, imp: Imports): string {
  return constructAggregate(L, name, rec, vctxOf(L, imp), imp);
}

class Givens {
  readonly consts = new Map<string, string>();
  name(rows: QueryScenarioIR["given"]["aggregates"]): string {
    const key = JSON.stringify(rows.map((r) => r.fields));
    let n = this.consts.get(key);
    if (!n) {
      n = `GIVEN_${this.consts.size + 1}`;
      this.consts.set(key, n);
    }
    return n;
  }
}

/** `SearchMembersInput(status=MemberStatus.ACTIVE, q="x", limit=1)`. */
function inputCall(L: Layout, plan: QueryPlan, params: Record<string, unknown>, imp: Imports, extra: string[] = []): string {
  const parts: string[] = [];
  for (const p of plan.params) if (p.field.name in params) parts.push(`${p.field.name}=${pyValue(params[p.field.name], p.type, vctxOf(L, imp))}`);
  if (plan.search && plan.search.ir.param in params) parts.push(`${plan.search.ir.param}=${pyString(String(params[plan.search.ir.param]))}`);
  parts.push(...extra);
  return `${inputName(plan)}(${parts.join(", ")})`;
}

/** `otherValue` as a Python expression. */
function otherInput(L: Layout, t: Type, avoid: unknown, imp: Imports): string {
  const b = t.k === "optional" ? t.inner : t;
  const value = otherValue(L, t, avoid);
  if (value === null) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "number") return String(value);
  if (b.k === "primitive" && b.name === "String") return pyString(String(value));
  return pyValue(value, b, vctxOf(L, imp));
}

export function pyQueryTestFile(L: Layout, plan: QueryPlan): PyFile {
  const imp = new Imports();
  imp.from("__future__", "annotations");
  imp.from("collections.abc", "Sequence");
  const c = new Code();
  const body = new Code();
  const q = plan.query;
  const ag = plan.aggregate;
  const givens = new Givens();
  const idProjected = plan.returns.includes(ag.identity);
  const idType = L.fieldTypes(ag.name).get(ag.identity)!;
  imp.from(L.persistenceRuntime, "HmacCursorCodec", "Page");
  imp.from(L.queries, queryClass(plan), inputName(plan), itemName(plan));
  imp.from(L.testing, `InMemory${ag.name}Repository`, `InMemory${readerName(plan)}`);
  imp.from(L.mod("aggregates"), ag.name);
  const sec = L.model.security;
  const secured = protectedQuery(L, plan);
  /** `query.execute(params)`, plus the test's principal for a protected query. */
  const exec = (query: string, input: string) => `${query}.execute(${input}${secured ? ", principal" : ""})`;
  /** Declares `principal` (the caller of a scenario) for a protected query. */
  const caller = (sc: QueryScenarioIR | undefined) => {
    if (secured) body.line(`principal = ${principalPy(L, scenarioPrincipal(sec!, q, sc ?? { given: {} }), imp)}`);
  };
  for (const sc of q.scenarios) {
    const data = givens.name(sc.given.aggregates);
    body.line().line();
    body.line(`def test_${sc.name}() -> None:`);
    body.indent(() => {
      const then: string[] = [];
      if (sc.then.items) then.push(`items ${spaced(sc.then.items)}`);
      if (sc.then.nextCursor) then.push(`next_cursor ${sc.then.nextCursor}`);
      body.docstring([sc.description ?? "Scenario generated from the model.", "", `Given: ${sc.given.aggregates.length} ${ag.name}`, `When: ${spaced(sc.when.params)}${sc.when.limit ? `, limit ${sc.when.limit}` : ""}, ${sc.when.pages} page(s)`, `Then: ${then.join("; ")}`].join("\n"));
      const extra = sc.when.limit !== undefined ? [`limit=${sc.when.limit}`] : [];
      caller(sc);
      body.line(`pages = _fetch_pages(_setup(${data}), ${inputCall(L, plan, sc.when.params, imp, extra)}, ${sc.when.pages}${secured ? ", principal" : ""})`);
      body.line("items = [item for page in pages for item in page.items]");
      const items = sc.then.items;
      if (items) {
        if (items.every((it) => typeof it !== "object" || it === null) && idProjected) {
          body.line(`assert [item.${ag.identity} for item in items] == [${items.map((it) => pyValue(it, idType, vctxOf(L, imp))).join(", ")}]`);
        } else {
          body.line(`assert len(items) == ${items.length}`);
          items.forEach((it, j) => {
            if (it !== null && typeof it === "object") {
              for (const [k, v] of Object.entries(it as Record<string, unknown>)) body.line(assertEquals(`items[${j}].${k}`, pyValue(v, L.fieldTypes(ag.name).get(k)!, vctxOf(L, imp))));
            } else body.line(assertEquals(`items[${j}].${ag.identity}`, pyValue(it, idType, vctxOf(L, imp))));
          });
        }
      }
      if (sc.then.nextCursor === "absent") body.line("assert pages[-1].next_cursor is None");
      if (sc.then.nextCursor === "present") body.line("assert pages[-1].next_cursor is not None");
    });
  }
  const sample = q.scenarios.find((sc) => (sc.then.items?.length ?? 0) >= 2);
  const params = sample?.when.params ?? q.scenarios[0]?.when.params ?? {};
  const clampData = givens.name(sample?.given.aggregates ?? q.scenarios[0]?.given.aggregates ?? []);
  imp.import("pytest");
  imp.from(L.runtime, "ConstraintViolation");
  body.line().line();
  body.line("def test_limit_is_clamped_to_the_maximum_page_size() -> None:");
  body.indent(() => {
    body.docstring(`\`limit\` above the maximum page size (${q.page.maxSize}) is clamped, not rejected; below 1 it is a ConstraintViolation.`);
    caller(sample ?? q.scenarios[0]);
    body.line(`page = ${exec(`_setup(${clampData})`, inputCall(L, plan, params, imp, [`limit=${q.page.maxSize + 1}`]))}`);
    body.line(`assert len(page.items) <= ${q.page.maxSize}`);
    body.line("with pytest.raises(ConstraintViolation):");
    body.indent(() => body.line(`${inputCall(L, plan, params, imp, ["limit=0"])}`));
  });
  if (plan.table.tenant) {
    const sc = sample ?? q.scenarios[0];
    const data = givens.name(sc?.given.aggregates ?? []);
    body.line().line();
    body.line("def test_tenancy_another_tenants_rows_are_not_read() -> None:");
    body.indent(() => {
      body.docstring(`Tenant isolation: the same data stored in another tenant (${otherTenantPy(L)}) is never read for a caller of ${defaultTenantPy(L)}.`);
      caller(sc);
      body.line(`elsewhere = tuple(a.model_copy(update={"tenant_id": ${tenantPy(L, imp, otherTenantPy(L))}}) for a in ${data})`);
      body.line(`page = ${exec("_setup(elsewhere)", inputCall(L, plan, sc?.when.params ?? {}, imp))}`);
      body.line("assert page.items == ()");
      body.line("assert page.next_cursor is None");
    });
  }
  if (secured && (q.scenarios[0] || !plan.params.some((p) => p.type.k !== "optional"))) {
    const auth = q.authorize!;
    const base = scenarioPrincipal(sec!, q, q.scenarios[0] ?? { given: {} });
    const lacking = auth.roles.length || auth.permissions?.length ? otherRoles(sec!, auth) : undefined;
    const tenant = !!plan.table.tenant;
    const missing = scopeMembers(L, plan).filter((m) => m.optional);
    const secMod = securityModule(L.model);
    imp.from(secMod, "Unauthenticated");
    if (lacking || missing.length) imp.from(secMod, "NotAuthorized");
    body.line().line();
    body.line("def test_authorization_is_refused_before_anything_is_read() -> None:");
    body.indent(() => {
      body.docstring(
        [
          `${q.name} checks the caller first: without a principal Unauthenticated${tenant ? ", without an active tenant Unauthenticated" : ""}${lacking ? `, without ${[...auth.roles, ...(auth.permissions ?? [])].join(" / ")} NotAuthorized` : ""}${missing.length ? `, without ${missing.map((m) => `principal.${m.member}`).join(" / ")} (the rows are scoped by it) NotAuthorized` : ""}.`,
          "",
          "Nothing is read before: the reader fails the test when called.",
        ].join("\n"),
      );
      body.line(`query = ${queryClass(plan)}(reader=_UnreadableReader(), cursors=CURSORS)`);
      body.line(`params = ${inputCall(L, plan, q.scenarios[0]?.when.params ?? {}, imp)}`);
      body.line("with pytest.raises(Unauthenticated) as anonymous:");
      body.indent(() => body.line("query.execute(params, None)"));
      body.line(`assert anonymous.value.details == {"action": ${pyString(q.name)}}`);
      if (tenant) {
        body.line(`tenantless = ${principalPy(L, { ...base, tenant: null }, imp)}`);
        body.line("with pytest.raises(Unauthenticated) as no_tenant:");
        body.indent(() => body.line("query.execute(params, tenantless)"));
        body.line(`assert no_tenant.value.details == {"action": ${pyString(q.name)}, "error": "missing_tenant"}`);
      }
      if (lacking) {
        body.line(`lacking = ${principalPy(L, makePrincipal(sec!, { id: base.id, roles: lacking, claims: base.claims, ...(base.tenant !== undefined ? { tenant: base.tenant } : {}) }), imp)}`);
        body.line("with pytest.raises(NotAuthorized) as refused:");
        body.indent(() => body.line("query.execute(params, lacking)"));
        body.line(`assert refused.value.details == {`);
        body.indent(() => {
          body.line(`"action": ${pyString(q.name)},`);
          if (auth.roles.length) body.line(`"required_roles": [${auth.roles.map(pyString).join(", ")}],`);
          if (auth.permissions?.length) body.line(`"required_permissions": [${auth.permissions.map(pyString).join(", ")}],`);
        });
        body.line("}");
      }
      missing.forEach((m) => {
        const p = makePrincipal(sec!, { id: base.id, roles: base.roles, claims: { ...base.claims, [m.member]: null }, ...(base.tenant !== undefined ? { tenant: base.tenant } : {}) });
        body.line(`unscoped = ${principalPy(L, p, imp)}`);
        body.line("with pytest.raises(NotAuthorized) as missing:");
        body.indent(() => body.line("query.execute(params, unscoped)"));
        body.line(`assert missing.value.details == {"action": ${pyString(q.name)}, "missing_claim": ${pyString(m.member)}}`);
      });
    });
  }
  if (sample) {
    const data = givens.name(sample.given.aggregates);
    imp.from(L.persistenceRuntime, "InvalidCursor");
    body.line().line();
    body.line("def test_pages_of_one_item_cover_the_whole_result_in_order() -> None:");
    body.indent(() => {
      body.docstring(`Paging through ${sample.name}'s data one item at a time gives exactly the single-page result: same items, same order, nothing twice, nothing missing.`);
      body.line(`query = _setup(${data})`);
      caller(sample);
      body.line(`whole = ${exec("query", inputCall(L, plan, params, imp, [`limit=${q.page.maxSize}`]))}`);
      body.line("assert whole.next_cursor is None");
      body.line(`pages = _fetch_pages(query, ${inputCall(L, plan, params, imp, ["limit=1"])}, len(whole.items) + 1${secured ? ", principal" : ""})`);
      body.line("assert all(len(page.items) == 1 for page in pages)");
      body.line("assert pages[-1].next_cursor is None");
      body.line("paged = [item for page in pages for item in page.items]");
      body.line("assert [item.model_dump() for item in paged] == [item.model_dump() for item in whole.items]");
      if (idProjected) body.line(`assert len({item.${ag.identity} for item in paged}) == len(paged)`);
    });
    body.line().line();
    body.line("def test_a_tampered_cursor_is_rejected() -> None:");
    body.indent(() => {
      body.docstring("A cursor whose payload or signature was changed is rejected (it is signed with HMAC-SHA256).");
      body.line(`query = _setup(${data})`);
      caller(sample);
      body.line(`cursor = ${exec("query", inputCall(L, plan, params, imp, ["limit=1"]))}.next_cursor`);
      body.line("assert cursor is not None");
      body.line('tampered = ("f" if cursor.startswith("e") else "e") + cursor[1:]');
      body.line('resigned = cursor[:-2] + ("BB" if cursor.endswith("AA") else "AA")');
      body.line('for bad in (tampered, resigned, "not-a-cursor"):');
      body.indent(() => {
        body.line("with pytest.raises(InvalidCursor):");
        body.indent(() => body.line(exec("query", inputCall(L, plan, params, imp, ["cursor=bad"]))));
      });
    });
    let changed: string | undefined;
    if (plan.search) changed = inputCall(L, plan, { ...params, [plan.search.ir.param]: `${typeof params[plan.search.ir.param] === "string" ? String(params[plan.search.ir.param]) : ""}zz` }, imp, ["cursor=cursor"]);
    else if (plan.params[0]) {
      const p = plan.params[0];
      const rest = Object.fromEntries(Object.entries(params).filter(([k]) => k !== p.field.name));
      changed = inputCall(L, plan, rest, imp, [`${p.field.name}=${otherInput(L, p.type, params[p.field.name], imp)}`, "cursor=cursor"]);
    }
    if (changed) {
      body.line().line();
      body.line("def test_a_cursor_reused_with_other_parameters_is_rejected() -> None:");
      body.indent(() => {
        body.docstring("A cursor only continues the query it was made for: with other parameters (or search text) it is rejected instead of returning a wrong page.");
        body.line(`query = _setup(${data})`);
        caller(sample);
        body.line(`cursor = ${exec("query", inputCall(L, plan, params, imp, ["limit=1"]))}.next_cursor`);
        body.line("assert cursor is not None");
        body.line("with pytest.raises(InvalidCursor):");
        body.indent(() => body.line(exec("query", changed!)));
        body.line(`assert len(${exec("query", inputCall(L, plan, params, imp, ["cursor=cursor", "limit=1"]))}.items) == 1`);
      });
    }
    if (plan.table.tenant) {
      const p = scenarioPrincipal(sec!, q, sample);
      body.line().line();
      body.line("def test_tenancy_a_cursor_is_rejected_in_another_tenant() -> None:");
      body.indent(() => {
        body.docstring("A cursor is bound to the tenant it was issued in: the same principal acting in another tenant gets InvalidCursor.");
        body.line(`query = _setup(${data})`);
        caller(sample);
        body.line(`cursor = ${exec("query", inputCall(L, plan, params, imp, ["limit=1"]))}.next_cursor`);
        body.line("assert cursor is not None");
        body.line(`elsewhere = ${principalPy(L, { ...p, tenant: otherTenantPy(L) }, imp)}`);
        body.line("with pytest.raises(InvalidCursor):");
        body.indent(() => body.line(`query.execute(${inputCall(L, plan, params, imp, ["cursor=cursor"])}, elsewhere)`));
      });
    }
    if (secured) {
      const p = scenarioPrincipal(sec!, q, sample);
      const other = makePrincipal(sec!, { id: otherPrincipalId(sec!, p.id), roles: p.roles, claims: p.claims, ...(p.tenant !== undefined ? { tenant: p.tenant } : {}), ...(p.platformRoles ? { platformRoles: p.platformRoles } : {}) });
      body.line().line();
      body.line("def test_a_cursor_is_bound_to_the_principal_it_was_issued_to() -> None:");
      body.indent(() => {
        body.docstring("Another caller (same roles and claims, another id) gets InvalidCursor: a leaked cursor cannot page through someone else's result.");
        body.line(`query = _setup(${data})`);
        caller(sample);
        body.line(`cursor = ${exec("query", inputCall(L, plan, params, imp, ["limit=1"]))}.next_cursor`);
        body.line("assert cursor is not None");
        body.line(`other = ${principalPy(L, other, imp)}`);
        body.line("with pytest.raises(InvalidCursor):");
        body.indent(() => body.line(`query.execute(${inputCall(L, plan, params, imp, ["cursor=cursor"])}, other)`));
        body.line(`assert len(${exec("query", inputCall(L, plan, params, imp, ["cursor=cursor", "limit=1"]))}.items) == 1`);
      });
    }
  }
  // Module-level helpers.
  c.line();
  c.line(`CURSORS = HmacCursorCodec([${pyString(PY_TEST_SECRET)}])`);
  for (const [key, n] of givens.consts) {
    const rows = JSON.parse(key) as Record<string, unknown>[];
    c.line();
    c.line(`${n}: tuple[${ag.name}, ...] = (`);
    c.indent(() => rows.forEach((r) => c.line(`${construct(L, ag.name, r, imp)},`)));
    c.line(")");
  }
  c.line().line();
  c.line(`def _setup(aggregates: Sequence[${ag.name}]) -> ${queryClass(plan)}:`);
  c.indent(() => {
    c.line(`repository = InMemory${ag.name}Repository()`);
    c.line("repository.seed(*aggregates)");
    c.line(`return ${queryClass(plan)}(reader=InMemory${readerName(plan)}(repository), cursors=CURSORS)`);
  });
  if (secured) {
    imp.from(L.persistenceRuntime, "QueryRequest", "QueryResult");
    c.line().line();
    c.line("class _UnreadableReader:");
    c.indent(() => {
      c.docstring("A reader that fails the test when read: authorization must come first.");
      c.line();
      c.line(`def read(self, request: QueryRequest) -> QueryResult[${itemName(plan)}]:`);
      c.indent(() => c.line('raise AssertionError("read before authorization")'));
    });
  }
  c.line().line();
  if (secured) {
    imp.from(securityModule(L.model), "Principal");
    c.line("def _fetch_pages(");
    c.indent(() => {
      c.line(`query: ${queryClass(plan)},`);
      c.line(`params: ${inputName(plan)},`);
      c.line("count: int,");
      c.line("principal: Principal | None,");
    });
    c.line(`) -> list[Page[${itemName(plan)}]]:`);
  } else c.line(`def _fetch_pages(query: ${queryClass(plan)}, params: ${inputName(plan)}, count: int) -> list[Page[${itemName(plan)}]]:`);
  c.indent(() => {
    c.docstring("Up to `count` pages from the first one, following `next_cursor`.");
    c.line(`pages: list[Page[${itemName(plan)}]] = []`);
    c.line("cursor: str | None = None");
    c.line("for _ in range(count):");
    c.indent(() => {
      c.line(`page = query.execute(params.model_copy(update={"cursor": cursor})${secured ? ", principal" : ""})`);
      c.line("pages.append(page)");
      c.line("cursor = page.next_cursor");
      c.line("if cursor is None:");
      c.indent(() => c.line("break"));
    });
    c.line("return pages");
  });
  c.lines_(body.toString().split("\n"));
  return { path: L.testPath(q.name), content: assemble(L.model, `Query ${q.name} (${L.ca.ir.name}): scenarios and keyset paging over the in-memory reader.`, imp, c.toString(), { exports: false }) };
}

/** Field values of every aggregate the context's scenarios mention (for the row mapping tests). */
function samples(L: Layout): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  for (const q of L.ca.ir.queries ?? []) for (const sc of q.scenarios) for (const a of sc.given.aggregates) if (!out.has(q.from)) out.set(q.from, a.fields);
  for (const uc of L.ca.ir.useCases) for (const sc of uc.scenarios) for (const a of sc.given.aggregates) if (!out.has(a.type)) out.set(a.type, a.fields);
  for (const ag of L.ca.ir.aggregates) for (const sc of ag.scenarios) if (sc.given && !out.has(ag.name)) out.set(ag.name, sc.given.aggregate);
  return out;
}

/**
 * The PostgreSQL repository of a tenant-scoped aggregate against a scripted connection: the tenant is the first value of
 * every statement, saving for another tenant never reaches the database, optimistic locking as usual, and (with row
 * level security) the tenant is set per transaction and checked to hold.
 */
function pyTenantRepositoryTests(L: Layout, c: Code, t: TableIR, aggregate: string, identity: string, imp: Imports): void {
  const ag = t.aggregate;
  const s = snake(ag);
  const security = !!L.model.security?.tenancy?.rls;
  const versionParam = `p${t.columns.length + 2}`;
  imp.from(L.securityModule, "TenantMismatch");
  const tenant = tenantPy(L, imp, defaultTenantPy(L));
  const other = tenantPy(L, imp, otherTenantPy(L));
  c.line().line();
  c.line(`def test_${s}_tenant_bound_insert_update_and_conflicts() -> None:`);
  c.indent(() => {
    c.docstring(
      `Optimistic locking per tenant: the tenant is the first value of every statement, what the repository did not load is inserted, what it loaded is updated at the loaded version, a lost race is a ConcurrencyConflict.${security ? " Each call first sets app.tenant_id for the transaction (row level security); the first one checks that it holds." : ""}`,
    );
    c.line(`aggregate = ${aggregate}`);
    c.line(`tenant = ${tenant}`);
    if (security) {
      c.line("connection = _ScriptedConnection(");
      c.indent(() => c.line('[], [{"tenant": str(tenant)}], [{"version": 1}], [], [{"version": 2}], [], []'));
      c.line(")");
    } else c.line('connection = _ScriptedConnection([{"version": 1}], [{"version": 2}], [])');
    c.line(`repository: ${ag}Repository = Postgres${ag}Repository(connection)`);
    c.line("repository.save(tenant, aggregate)");
    c.line("repository.save(tenant, aggregate)");
    c.line("with pytest.raises(ConcurrencyConflict):");
    c.indent(() => c.line("repository.save(tenant, aggregate)"));
    c.line("pairs = list(zip(connection.queries, connection.params, strict=True))");
    c.line('data = [(q, p) for q, p in pairs if "app.tenant_id" not in q]');
    c.line(`assert [q for q, _ in data] == [${tableName(ag)}.insert, ${tableName(ag)}.update, ${tableName(ag)}.update]`);
    c.line('assert [p["p1"] for _, p in data] == [tenant, tenant, tenant]');
    c.line(`assert [p.get(${pyString(versionParam)}) for _, p in data] == [None, 1, 2]`);
    c.line(`row = {**_database_row(${toRowName(ag)}(aggregate)), "version": 7}`);
    c.line(`loaded = _ScriptedConnection(${security ? '[], [{"tenant": str(tenant)}], ' : ""}[row])`);
    c.line(`found = Postgres${ag}Repository(loaded).get(tenant, aggregate.${identity})`);
    c.line("assert found is not None");
    c.line("assert found.same_state_as(aggregate)");
    c.line(`assert loaded.params[-1] == {"p1": tenant, "p2": aggregate.${identity}}`);
  });
  c.line().line();
  c.line(`def test_${s}_saving_for_another_tenant_is_refused() -> None:`);
  c.indent(() => {
    c.docstring("An aggregate of one tenant is never stored for another: TenantMismatch before any statement.");
    c.line("connection = _ScriptedConnection()");
    c.line("with pytest.raises(TenantMismatch):");
    c.indent(() => c.line(`Postgres${ag}Repository(connection).save(${other}, ${aggregate})`));
    c.line("assert connection.queries == []");
  });
  if (security) {
    c.line().line();
    c.line(`def test_${s}_row_level_security_needs_a_transaction() -> None:`);
    c.indent(() => {
      c.docstring("Outside a transaction (autocommit) the tenant setting does not hold: the repository refuses to run instead of silently reading nothing.");
      c.line('connection = _ScriptedConnection([], [{"tenant": ""}])');
      c.line(`with pytest.raises(RuntimeError, match="transaction"):`);
      c.indent(() => c.line(`Postgres${ag}Repository(connection).get(${tenant}, ${aggregate}.${identity})`));
    });
  }
}

/** `show_trgm('staff@example.com')` on PostgreSQL 18 (pg_trgm), sorted. */
const PG_TRGM_STAFF = ["  c", "  e", "  s", " co", " ex", " st", "aff", "amp", "com", "exa", "ff ", "le ", "mpl", "om ", "ple", "sta", "taf", "xam"];

export function pyPersistenceTestFile(L: Layout): PyFile {
  const imp = new Imports();
  imp.from("__future__", "annotations");
  imp.from("collections.abc", "Mapping", "Sequence");
  imp.from("typing", "Any");
  imp.import("pytest");
  imp.from(L.persistenceRuntime, "ConcurrencyConflict", "HmacCursorCodec", "InvalidCursor", "similarity", "trigrams");
  const c = new Code();
  const data = samples(L);
  c.line().line();
  c.line("class _Cursor:");
  c.indent(() => {
    c.line("def __init__(self, rows: list[dict[str, Any]]) -> None:");
    c.indent(() => c.line("self._rows = rows"));
    c.line();
    c.line("@property");
    c.line("def description(self) -> Sequence[Any] | None:");
    c.indent(() => c.line("return None"));
    c.line();
    c.line("def fetchall(self) -> Sequence[Any]:");
    c.indent(() => c.line("return self._rows"));
  });
  imp.from("types", "TracebackType");
  c.line().line();
  c.line("class _Transaction:");
  c.indent(() => {
    c.line("def __init__(self, events: list[str]) -> None:");
    c.indent(() => c.line("self._events = events"));
    c.line();
    c.line("def __enter__(self) -> None:");
    c.indent(() => c.line('self._events.append("begin")'));
    c.line();
    c.line("def __exit__(");
    c.indent(() => EXIT_PARAMS.forEach((p) => c.line(p)));
    c.line(") -> None:");
    c.indent(() => c.line('self._events.append("commit" if exc_type is None else "rollback")'));
  });
  c.line().line();
  c.line("class _ScriptedConnection:");
  c.indent(() => {
    c.docstring("A SqlConnection that records the statements and answers each with the next scripted rows.");
    c.line();
    c.line("def __init__(self, *answers: list[dict[str, Any]]) -> None:");
    c.indent(() => {
      c.line("self._answers = list(answers)");
      c.line("self.queries: list[str] = []");
      c.line("self.params: list[Mapping[str, Any]] = []");
      c.line("self.transactions: list[str] = []");
    });
    c.line();
    c.line("def execute(self, query: str, params: Mapping[str, Any]) -> _Cursor:");
    c.indent(() => {
      c.line("self.queries.append(query)");
      c.line("self.params.append(params)");
      c.line("return _Cursor(self._answers.pop(0) if self._answers else [])");
    });
    c.line();
    c.line("def transaction(self) -> _Transaction:");
    c.indent(() => c.line("return _Transaction(self.transactions)"));
  });
  imp.from("datetime", "UTC", "date", "datetime");
  imp.from("decimal", "Decimal");
  imp.from("uuid", "UUID");
  c.line().line();
  c.line("def _database_row(row: Mapping[str, object]) -> dict[str, Any]:");
  c.indent(() => {
    c.docstring("A row as the generated SELECT returns it: instants and dates as ISO text, numerics and uuids as text.");
    c.line("out: dict[str, Any] = {}");
    c.line("for name, value in row.items():");
    c.indent(() => {
      c.line("if isinstance(value, datetime):");
      c.indent(() => c.line('out[name] = value.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%S.%fZ")'));
      c.line("elif isinstance(value, (date, Decimal, UUID)):");
      c.indent(() => c.line("out[name] = str(value)"));
      c.line("else:");
      c.indent(() => c.line("out[name] = value"));
    });
    c.line("return out");
  });
  for (const t of tables(L)) {
    const ag = t.aggregate;
    const rec = data.get(ag);
    if (!rec) continue;
    const agIr = L.ca.ir.aggregates.find((a) => a.name === ag)!;
    imp.from(L.mod("aggregates"), ag);
    imp.from(L.rows, toRowName(ag), fromRowName(ag));
    imp.from(L.postgres, `Postgres${ag}Repository`, tableName(ag));
    imp.from(L.ports, `${ag}Repository`);
    const s = snake(ag);
    c.line().line();
    c.line(`def test_${s}_row_round_trip() -> None:`);
    c.indent(() => {
      c.docstring(`A ${ag} written as a row and read back (also in the SELECT's text form) is the same aggregate.`);
      c.line(`aggregate = ${construct(L, ag, rec, imp)}`);
      c.line(`assert ${fromRowName(ag)}(${toRowName(ag)}(aggregate)).same_state_as(aggregate)`);
      c.line(`assert ${fromRowName(ag)}(_database_row(${toRowName(ag)}(aggregate))).same_state_as(aggregate)`);
    });
    if (t.tenant) {
      pyTenantRepositoryTests(L, c, t, construct(L, ag, rec, imp), agIr.identity, imp);
      continue;
    }
    const versionParam = `p${t.columns.length + 1}`;
    c.line().line();
    c.line(`def test_${s}_insert_update_at_the_loaded_version_and_conflicts() -> None:`);
    c.indent(() => {
      c.docstring("Optimistic locking: what the repository did not load is inserted (version 1); what it loaded is updated only at the loaded version. No row back (a lost race) is a ConcurrencyConflict.");
      c.line(`aggregate = ${construct(L, ag, rec, imp)}`);
      c.line('connection = _ScriptedConnection([{"version": 1}], [{"version": 2}], [])');
      c.line(`repository: ${ag}Repository = Postgres${ag}Repository(connection)`);
      c.line("repository.save(aggregate)");
      c.line("repository.save(aggregate)");
      c.line("with pytest.raises(ConcurrencyConflict):");
      c.indent(() => c.line("repository.save(aggregate)"));
      c.line(`assert connection.queries == [${tableName(ag)}.insert, ${tableName(ag)}.update, ${tableName(ag)}.update]`);
      c.line(`assert [params.get(${pyString(versionParam)}) for params in connection.params] == [None, 1, 2]`);
      c.line(`loaded = _ScriptedConnection([{**_database_row(${toRowName(ag)}(aggregate)), "version": 7}], [])`);
      c.line(`other = Postgres${ag}Repository(loaded)`);
      c.line(`found = other.get(aggregate.${agIr.identity})`);
      c.line("assert found is not None");
      c.line("assert found.same_state_as(aggregate)");
      c.line("with pytest.raises(ConcurrencyConflict):");
      c.indent(() => c.line("other.save(aggregate)"));
      c.line(`assert loaded.params[1][${pyString(versionParam)}] == 7`);
    });
  }
  unitOfWorkTest(L, c, imp, data);
  const NEW = "new-secret-0123456789-0123456789-0123";
  const OLD = "old-secret-0123456789-0123456789-0123";
  c.line().line();
  c.line("def test_cursor_codec_signature_fingerprint_rotation_and_expiry() -> None:");
  c.indent(() => {
    c.docstring("Cursors are signed: another secret, another fingerprint or an expired token is rejected; rotation accepts the old secret.");
    c.line(`old = HmacCursorCodec([${pyString(OLD)}])`);
    c.line('token = old.encode(["a", 1, True], "fingerprint")');
    c.line(`rotated = HmacCursorCodec([${pyString(NEW)}, ${pyString(OLD)}])`);
    c.line('assert rotated.decode(token, "fingerprint") == ("a", 1, True)');
    c.line("with pytest.raises(InvalidCursor) as signature:");
    c.indent(() => c.line(`HmacCursorCodec([${pyString(NEW)}]).decode(token, "fingerprint")`));
    c.line('assert signature.value.details["reason"] == "signature"');
    c.line("with pytest.raises(InvalidCursor) as mismatch:");
    c.indent(() => c.line('rotated.decode(token, "other")'));
    c.line('assert mismatch.value.details["reason"] == "mismatch"');
    c.line("clock = [1000.0]");
    c.line(`expiring = HmacCursorCodec([${pyString(NEW)}], ttl_seconds=60, now=lambda: clock[0])`);
    c.line('short = expiring.encode(["x"], "fingerprint")');
    c.line('assert expiring.decode(short, "fingerprint") == ("x",)');
    c.line("clock[0] += 60");
    c.line("with pytest.raises(InvalidCursor) as expired:");
    c.indent(() => c.line('expiring.decode(short, "fingerprint")'));
    c.line('assert expired.value.details["reason"] == "expired"');
    c.line('with pytest.raises(ValueError, match="32 characters"):');
    c.indent(() => c.line('HmacCursorCodec(["short"])'));
  });
  c.line().line();
  c.line("def test_trigram_similarity_follows_pg_trgm() -> None:");
  c.indent(() => {
    c.docstring("The in-memory trigram similarity is pg_trgm's (expected values from PostgreSQL's show_trgm / similarity).");
    c.line('assert sorted(trigrams("staff@example.com")) == [');
    c.indent(() => PG_TRGM_STAFF.forEach((t) => c.line(`${pyString(t)},`)));
    c.line("]");
    c.line('assert sorted(trigrams("ab-cd")) == ["  a", "  c", " ab", " cd", "ab ", "cd "]');
    c.line(`assert similarity("staff@example.com", "staf") == ${String(Math.fround(4 / 19))}`);
    c.line(`assert similarity("abc", "abd") == ${String(Math.fround(2 / 6))}`);
    c.line('assert similarity("", "abc") == 0.0');
  });
  return { path: L.testPath("persistence"), content: assemble(L.model, `PostgreSQL mapping, optimistic locking, cursor codec and trigram similarity of the ${L.ca.ir.name} context (no database needed).`, imp, c.toString(), { exports: false }) };
}

/**
 * The unit of work of the context on scripted connections: two blocks never share the versions their repositories
 * loaded (a stale save conflicts instead of overwriting the other block's commit), and only commit() commits.
 */
function unitOfWorkTest(L: Layout, c: Code, imp: Imports, data: Map<string, Record<string, unknown>>): void {
  const t = tables(L).find((x) => data.has(x.aggregate));
  if (!t) return;
  const ag = t.aggregate;
  const agIr = L.ca.ir.aggregates.find((a) => a.name === ag)!;
  const rls = !!t.tenant && !!L.model.security?.tenancy?.rls;
  const idempotent = L.ca.ir.useCases.some((u) => u.idempotencyKey);
  const repo = `uow.${repoAttr(ag)}`;
  const tenant = t.tenant ? tenantPy(L, imp, defaultTenantPy(L)) : undefined;
  const bound = tenant ? "tenant, " : "";
  imp.from("contextlib", "nullcontext");
  imp.from(L.postgres, "PostgresUnitOfWork", tableName(ag));
  if (idempotent) {
    imp.from(L.ports, "IdempotencyStore", "RecordedResult");
    imp.from(L.persistenceRuntime, "SqlConnection");
    c.line().line();
    c.line("class _UnusedIdempotencyStore:");
    c.indent(() => {
      c.line("def get(self, use_case: str, key: str) -> RecordedResult | None:");
      c.indent(() => c.line('raise AssertionError("not used")'));
      c.line();
      c.line("def record(self, use_case: str, key: str, result: RecordedResult) -> None:");
      c.indent(() => c.line('raise AssertionError("not used")'));
    });
    c.line().line();
    c.line("def _unused_idempotency_store(connection: SqlConnection) -> IdempotencyStore:");
    c.indent(() => c.line("return _UnusedIdempotencyStore()"));
  }
  const open = (conn: string) => `PostgresUnitOfWork(lambda: nullcontext(${conn})${idempotent ? ", idempotency_store=_unused_idempotency_store" : ""})`;
  const get = rls ? '[], [{"tenant": str(tenant)}], [row]' : "[row]";
  const save = (answer: string) => (rls ? `[], ${answer}` : answer);
  const versionParam = `p${t.columns.length + (t.tenant ? 2 : 1)}`;
  c.line().line();
  c.line("def test_unit_of_work_blocks_do_not_share_loaded_versions() -> None:");
  c.indent(() => {
    c.docstring(
      "Two concurrent units of work load the same row at version 1. The second saves and commits; the first one's stale save then expects version 1 (its own load) and conflicts instead of overwriting. Each block has its own connection and transaction, and only commit() commits.",
    );
    if (tenant) c.line(`tenant = ${tenant}`);
    c.line(`aggregate = ${construct(L, ag, data.get(ag)!, imp)}`);
    c.line(`row = {**_database_row(${toRowName(ag)}(aggregate)), "version": 1}`);
    c.line(`first = _ScriptedConnection(${get}, ${save("[]")})`);
    c.line(`second = _ScriptedConnection(${get}, ${save('[{"version": 2}]')})`);
    c.line(`with ${open("first")} as uow:`);
    c.indent(() => {
      c.line(`stale = ${repo}.get(${bound}aggregate.${agIr.identity})`);
      c.line("assert stale is not None");
      c.line(`with ${open("second")} as other:`);
      c.indent(() => {
        c.line(`fresh = other.${repoAttr(ag)}.get(${bound}aggregate.${agIr.identity})`);
        c.line("assert fresh is not None");
        c.line(`other.${repoAttr(ag)}.save(${bound}fresh)`);
        c.line("other.commit()");
      });
      c.line("with pytest.raises(ConcurrencyConflict):");
      c.indent(() => c.line(`${repo}.save(${bound}stale)`));
    });
    c.line("pairs = zip(first.queries, first.params, strict=True)");
    c.line(`updates = [p for q, p in pairs if q == ${tableName(ag)}.update]`);
    c.line(`assert [p[${pyString(versionParam)}] for p in updates] == [1]`);
    c.line('assert first.transactions == ["begin", "rollback"]');
    c.line('assert second.transactions == ["begin", "commit", "begin", "rollback"]');
  });
}

