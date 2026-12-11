/**
 * The relational mapping the generated PostgreSQL code and DDL share: one table per aggregate, and the plan of a
 * query over it. Design: docs/09 §19.
 */
import { PG_TRGM_DEFAULT_THRESHOLD, RELEVANCE, TENANT_FIELD, type AggregateIR, type ContextIR, type FieldIR, type QueryFilterIR, type QueryIR, type QuerySearchIR, type SearchMode, type SecurityIR } from "./ir.ts";
import { toSnake } from "./names.ts";
import { tenantIdType, isTenantScoped } from "./security.ts";
import { resolveType, T, type Type } from "./types.ts";

/** PostgreSQL column types the mapping uses. */
export type SqlType = "text" | "bigint" | "numeric" | "boolean" | "uuid" | "timestamptz" | "date" | "jsonb";

export interface ColumnIR {
  /** Column name: the snake_case field path joined with `_` (`email_value`). */
  name: string;
  /** Field path from the aggregate (`["email", "value"]`). */
  path: string[];
  /** Model type of the value (optional unwrapped; for jsonb the whole field type). */
  type: Type;
  nullable: boolean;
  sql: SqlType;
  /** Enum values (text column with a CHECK constraint). */
  enumValues?: string[];
}

export interface TableIR {
  /** PostgreSQL schema: the context in snake_case. */
  schema: string;
  /** Table: the aggregate in snake_case. */
  name: string;
  aggregate: string;
  identity: ColumnIR;
  /** Every column except `version`, in field order (the identity among them). */
  columns: ColumnIR[];
  /**
   * The `tenant_id` column of a tenant-scoped aggregate (with `security.tenancy`; docs/09 §22). Not among `columns`:
   * it is set from the caller's tenant, never from a field, and every statement filters by it.
   */
  tenant?: ColumnIR;
}

/** The tenant column of a tenant-scoped aggregate's table (`security.tenancy.type` decides uuid or text). */
export function tenantColumn(type: "UUID" | "String"): ColumnIR {
  return { name: TENANT_FIELD, path: [TENANT_FIELD], type: type === "UUID" ? T.UUID : T.String, nullable: false, sql: type === "UUID" ? "uuid" : "text" };
}

/** Name of the optimistic-locking column every table has. */
export const VERSION_COLUMN = "version";
/** PostgreSQL identifiers are truncated beyond this many bytes. */
export const MAX_IDENTIFIER_LENGTH = 63;


/** SQL type of a scalar model type (undefined for value objects, lists, entities). */
export function scalarSqlType(ctx: ContextIR, fieldTypes: Map<string, Map<string, Type>>, t: Type): SqlType | undefined {
  switch (t.k) {
    case "primitive":
      return ({ String: "text", Integer: "bigint", Decimal: "numeric", Boolean: "boolean", UUID: "uuid", DateTime: "timestamptz", Date: "date" } as const)[t.name];
    case "enum":
      return "text";
    case "ref": {
      const target = ctx.aggregates.find((a) => a.name === t.target);
      const idType = target ? fieldTypes.get(target.name)?.get(target.identity) : undefined;
      return idType && idType.k !== "ref" ? (scalarSqlType(ctx, fieldTypes, idType) ?? "uuid") : "uuid";
    }
    default:
      return undefined;
  }
}

/**
 * Columns of the aggregate's table. Scalars map to their SQL type; a required value object is flattened into one
 * column per field (`email.value` → `email_value`, recursively); an optional value object, a list or an entity is
 * one jsonb column holding its JSON form (model field names). Enums are text with a CHECK constraint.
 */
export function tableOf(ctx: ContextIR, fieldTypes: Map<string, Map<string, Type>>, aggregate: AggregateIR, security?: SecurityIR): TableIR {
  const columns: ColumnIR[] = [];
  const enumValues = (t: Type) => (t.k === "enum" ? ctx.enums.find((e) => e.name === t.name)?.values : undefined);
  const visit = (path: string[], t: Type, nullable: boolean) => {
    if (t.k === "optional") {
      if (t.inner.k === "vo") columns.push({ name: path.join("_"), path, type: t.inner, nullable: true, sql: "jsonb" });
      else visit(path, t.inner, true);
      return;
    }
    if (t.k === "vo") {
      for (const [f, ft] of fieldTypes.get(t.name) ?? new Map<string, Type>()) visit([...path, f], ft, nullable);
      return;
    }
    const sql = scalarSqlType(ctx, fieldTypes, t);
    const values = enumValues(t);
    columns.push({ name: path.join("_"), path, type: t, nullable, sql: sql ?? "jsonb", ...(values ? { enumValues: values } : {}) });
  };
  for (const [f, t] of fieldTypes.get(aggregate.name) ?? new Map<string, Type>()) visit([f], t, false);
  const identity = columns.find((c) => c.path.length === 1 && c.path[0] === aggregate.identity) ?? { name: aggregate.identity, path: [aggregate.identity], type: T.UUID, nullable: false, sql: "uuid" as const };
  const tenant = security?.tenancy && isTenantScoped(security, aggregate) ? { tenant: tenantColumn(tenantIdType(security)) } : {};
  return { schema: toSnake(ctx.name), name: toSnake(aggregate.name), aggregate: aggregate.name, identity, columns, ...tenant };
}

/** The column a field path maps to, or why it maps to none. */
export function columnAt(table: TableIR, path: string[]): { column: ColumnIR } | { error: "json" | "none" } {
  const exact = table.columns.find((c) => c.path.length === path.length && c.path.every((p, i) => p === path[i]));
  if (exact) return exact.sql === "jsonb" ? { error: "json" } : { column: exact };
  const inside = table.columns.find((c) => c.sql === "jsonb" && c.path.length < path.length && c.path.every((p, i) => p === path[i]));
  return { error: inside ? "json" : "none" };
}

// ---------------------------------------------------------------------------
// Plan: what the generators need, resolved
// ---------------------------------------------------------------------------

export interface QueryKeyPlan {
  /** Undefined for the relevance key. */
  column?: ColumnIR;
  relevance: boolean;
  direction: "asc" | "desc";
}

export interface QueryPlan {
  query: QueryIR;
  aggregate: AggregateIR;
  table: TableIR;
  /** Declared parameters with their types (optional wrapped unless required). */
  params: { field: FieldIR; type: Type }[];
  filters: { filter: QueryFilterIR; column: ColumnIR }[];
  search?: { ir: QuerySearchIR; columns: ColumnIR[]; mode: SearchMode; minSimilarity: number; prefilter: boolean };
  /** Order keys; the identity is the last one (appended unless declared last). */
  keys: QueryKeyPlan[];
  /** Fields of the projection, in declaration order. */
  returns: string[];
}

/** Resolves a validated query. Returns undefined if something does not resolve (the model has errors). */
export function planQuery(ctx: ContextIR, fieldTypes: Map<string, Map<string, Type>>, q: QueryIR, security?: SecurityIR): QueryPlan | undefined {
  const aggregate = ctx.aggregates.find((a) => a.name === q.from);
  if (!aggregate) return undefined;
  const table = tableOf(ctx, fieldTypes, aggregate, security);
  const col = (field: string) => {
    const r = columnAt(table, field.split("."));
    return "column" in r ? r.column : undefined;
  };
  const params: QueryPlan["params"] = [];
  for (const p of q.params) {
    const r = resolveType(p.type, { context: ctx });
    if (!r.ok) return undefined;
    params.push({ field: p, type: p.required ? r.type : { k: "optional", inner: r.type } });
  }
  const filters: QueryPlan["filters"] = [];
  for (const f of q.where) {
    const column = col(f.field);
    if (!column) return undefined;
    filters.push({ filter: f, column });
  }
  let search: QueryPlan["search"];
  if (q.search) {
    const columns = q.search.fields.map(col);
    if (columns.some((c) => !c)) return undefined;
    search = {
      ir: q.search,
      columns: columns as ColumnIR[],
      mode: q.search.mode,
      minSimilarity: q.search.minSimilarity,
      prefilter: q.search.mode !== "trigram" || q.search.minSimilarity >= PG_TRGM_DEFAULT_THRESHOLD,
    };
  }
  const keys: QueryKeyPlan[] = [];
  for (const o of q.orderBy) {
    if (o.field === RELEVANCE) {
      keys.push({ relevance: true, direction: "desc" });
      continue;
    }
    const column = col(o.field);
    if (!column) return undefined;
    keys.push({ column, relevance: false, direction: o.direction });
  }
  const last = keys[keys.length - 1];
  if (!last?.column || last.column.name !== table.identity.name) {
    keys.push({ column: table.identity, relevance: false, direction: last?.direction ?? "asc" });
  }
  const returns = q.returns ?? [...(fieldTypes.get(aggregate.name)?.keys() ?? [])];
  return { query: q, aggregate, table, params, filters, ...(search ? { search } : {}), keys, returns };
}
