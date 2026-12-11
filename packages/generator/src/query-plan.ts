/**
 * A query resolved for the generators (docs/09 §19): its table, parameters, filters, search and keyset order. The
 * table mapping it reads (`tableOf`, `columnAt`) is in `@ddd/core`, where validation uses it too.
 */
import { columnAt, PG_TRGM_DEFAULT_THRESHOLD, RELEVANCE, resolveType, tableOf, type AggregateIR, type ColumnIR, type ContextIR, type FieldIR, type QueryFilterIR, type QueryIR, type QuerySearchIR, type SearchMode, type SecurityIR, type TableIR, type Type } from "@ddd/core";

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

/** The inputs a scenario sets, in parameter order, then the search text. */
export function setInputs(plan: QueryPlan, params: Record<string, unknown>): ({ kind: "param"; name: string; value: unknown; type: Type } | { kind: "search"; text: string })[] {
  return [
    ...plan.params.filter((p) => p.field.name in params).map((p) => ({ kind: "param" as const, name: p.field.name, value: params[p.field.name], type: p.type })),
    ...(plan.search && plan.search.ir.param in params ? [{ kind: "search" as const, text: String(params[plan.search.ir.param]) }] : []),
  ];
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
