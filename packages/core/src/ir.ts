/**
 * Canonical domain IR. Produced from YAML by `parseModel`, consumed by the
 * validator, the generators, the CLI and the Web editor. Plain JSON-serializable data.
 */
import type { TExpr } from "./checker.ts";
import type { Path } from "./diagnostics.ts";

export const SCHEMA_VERSION = 1 as const;

export interface ModelIR {
  schemaVersion: number;
  project: string;
  description?: string;
  generation: GenerationSettings;
  contexts: ContextIR[];
  /** Context map: how bounded contexts depend on each other (top level, between contexts). */
  relationships: RelationshipIR[];
  /** Authentication, authorization and rate limiting (`security`); absent → none is generated (docs/09 §20). */
  security?: SecurityIR;
}

// ---------------------------------------------------------------------------
// Security (docs/09 §20)
// ---------------------------------------------------------------------------

export const AUTH_SCHEMES = ["bearer_jwt", "custom"] as const;
export type AuthScheme = (typeof AUTH_SCHEMES)[number];
/** JWS algorithms a bearer JWT may be signed with (RFC 7518; `none` is never accepted, RFC 8725 §3.1). */
export const JWT_ALGORITHMS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA", "HS256", "HS384", "HS512"] as const;
export const RATE_LIMIT_UNITS = ["second", "minute", "hour", "day"] as const;
export type RateLimitUnit = (typeof RATE_LIMIT_UNITS)[number];
export const RATE_LIMIT_UNIT_SECONDS: Record<RateLimitUnit, number> = { second: 1, minute: 60, hour: 3600, day: 86400 };
/**
 * What a rate limit counts per: the authenticated principal, the client IP, all callers together, or the caller's
 * active tenant (`tenant`, only with `security.tenancy`: one bucket per tenant, for noisy-neighbour fairness).
 */
export const RATE_LIMIT_KEYS = ["principal", "ip", "global", "tenant"] as const;
export type RateLimitKey = (typeof RATE_LIMIT_KEYS)[number];
/** Types a principal claim may have (claims are shared by every context, so only context-free types). */
export const PRINCIPAL_CLAIM_TYPES = ["String", "UUID", "Integer", "Boolean", "List[String]"] as const;
export const PRINCIPAL_ID_TYPES = ["String", "UUID"] as const;
/** Errors every context can raise once `security` is declared (`then.raises` may name them). */
export const SECURITY_ERRORS = ["NotAuthorized", "Unauthenticated"] as const;

/** Types the tenant id may have (`security.tenancy.type`). */
export const TENANT_ID_TYPES = ["String", "UUID"] as const;
/** How tenants are isolated: `row` = shared schema, a `tenant_id` column and PostgreSQL row level security. */
export const TENANT_ISOLATIONS = ["row"] as const;
/** Name of the implicit tenant field of tenant-scoped aggregates, events and cross-tenant commands (reserved). */
export const TENANT_FIELD = "tenant_id";
/** Whether an aggregate's rows belong to one tenant (`tenant`, the default with tenancy) or are shared (`global`). */
export const AGGREGATE_TENANCIES = ["tenant", "global"] as const;
export type AggregateTenancy = (typeof AGGREGATE_TENANCIES)[number];
/** Permission names: dotted lowercase segments (`invitation.issue`). */
export const PERMISSION_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

export interface SecurityIR extends Located {
  /**
   * Declared (tenant) roles (snake_case); `authorize.roles` and `has_role` may only name these (or platform roles).
   * With `tenancy`, a role holds only in the caller's active tenant. `roleNames` lists their names.
   */
  tenantRoles: RoleDefIR[];
  /**
   * How `roles` is written: `map` (`admin: { inherits: [staff], permissions: [...] }`) or `list`, which declares flat
   * roles without inheritance or permissions (and generates exactly what it did before permissions existed).
   */
  rolesForm: "list" | "map";
  /** Global (cross-tenant) roles such as an operator or support; never tenant-scoped. Only with `tenancy`. */
  platformRoles: RoleDefIR[];
  /** Multi-tenancy (`security.tenancy`); absent → single-tenant, nothing tenant-related is generated. */
  tenancy?: TenancyIR;
  principal: {
    /** Type of `principal.id` (the JWT `sub`): String (default) or UUID. */
    idType: "String" | "UUID";
    /** Claims rules may read as `principal.<name>`, besides `id` and `roles`. */
    claims: PrincipalClaimIR[];
    path: Path;
  };
  authentication?: AuthenticationIR;
  rateLimits: { default?: RateLimitIR };
}

/** A role of the map form: the roles it inherits (NIST RBAC1 hierarchy) and the permissions it grants itself. */
export interface RoleDefIR extends Located {
  name: string;
  inherits: string[];
  /** Dotted lowercase permission names (`invitation.issue`). */
  permissions: string[];
  description?: string;
}

export interface TenancyIR extends Located {
  /** JWT claim carrying the caller's active tenant (e.g. `org_id`). */
  claim: string;
  /** `type` as written; the analysis decides the tenant id's type from it (`tenantIdType`). */
  declaredType?: "String" | "UUID";
  isolation: "row";
  /**
   * PostgreSQL row level security as defense in depth (`rls: on`, the default): the DDL enables and forces a tenant
   * policy and repositories / readers set `app.tenant_id` per transaction. `off` generates neither; the tenant
   * filter in every generated statement (the primary control) is the same either way.
   */
  rls: boolean;
  /** JWT claim holding the platform roles (default `platform_roles`). */
  platformRolesClaim: string;
}

export interface PrincipalClaimIR extends Located {
  name: string;
  /** One of PRINCIPAL_CLAIM_TYPES. */
  type: string;
  required: boolean;
  /** Name of the JWT claim it is read from (default: `name`), e.g. `https://example.com/company_id`. */
  claim?: string;
  description?: string;
}

export interface AuthenticationIR extends Located {
  scheme: AuthScheme;
  /** Expected `iss` (the generated authenticator's default; overridable at runtime). */
  issuer?: string;
  /** Expected `aud` (default; overridable at runtime). */
  audience?: string;
  /** Accepted JWS algorithms (an allow-list; never `none`). */
  algorithms: string[];
  /** JWT claim holding the roles (a list of strings, or one space-separated string). Default `roles`. */
  rolesClaim: string;
  /** Allowed clock skew in seconds when checking `exp` / `nbf` / `iat` (default 30, at most 300). */
  clockTolerance: number;
}

export interface RateLimitIR extends Located {
  requests: number;
  per: RateLimitUnit;
  by: RateLimitKey;
}

/**
 * Who may run a use case (or read an aggregate through the generated read access): `public` (anyone, no principal),
 * `internal` (in-process only, e.g. a policy; never served over HTTP; use cases only), or `principal` (an
 * authenticated principal with any of `roles` — every role when `roles` is empty — for whom `allowIf` holds).
 */
export type AuthorizeIR = ({ kind: "public" } & Located) | ({ kind: "internal" } & Located) | PrincipalAuthorizeIR;

/** `authorize` when it admits principals (it has roles, permissions, allow_if, cross_tenant); else undefined. */
export function principalAuthorize(a: AuthorizeIR | undefined): PrincipalAuthorizeIR | undefined {
  return a?.kind === "principal" ? a : undefined;
}

export interface PrincipalAuthorizeIR extends Located {
  kind: "principal";
  /** Any of these roles (or a role inheriting one), or any of `permissions`, admits the principal. */
  roles: string[];
  /** Any of these permissions (granted by a held role, directly or by inheritance) admits the principal. */
  permissions?: string[];
  /** The use case acts inside the tenant its input names (`tenant_id`); only platform roles may (use cases only). */
  crossTenant?: boolean;
  allowIf?: string;
  typed?: { allowIf?: TExpr };
}

export const GENERATION_TARGETS = ["python", "typescript"] as const;
export type GenerationTarget = (typeof GENERATION_TARGETS)[number];
export const TEST_RUNNERS = ["vitest", "bun"] as const;
export type TestRunner = (typeof TEST_RUNNERS)[number];
export const API_CLIENTS = ["tanstack-query"] as const;
export type ApiClientKind = (typeof API_CLIENTS)[number];

/** HTTP API (contract, server handler, client) generated for the TypeScript target (`generation.typescript.api`). */
export interface ApiSettings {
  /** Path prefix of every endpoint, e.g. `/api` (starts with `/`, no trailing `/`; `""` for none). */
  basePath: string;
  /** Client library the generated client code targets. */
  client: ApiClientKind;
  /**
   * Also serve the use cases and queries over the Connect protocol (unary, JSON; `connect: true`): the rpcs of the
   * model's .proto contract, in protobuf JSON (docs/09 §25).
   */
  connect?: boolean;
}

/** Settings of the TypeScript target (`generation.typescript`). */
export interface TypeScriptSettings {
  testRunner: TestRunner;
  api?: ApiSettings;
}

/**
 * Language of the generated code (`generation.target`, default python) and its settings. A Python model carries
 * `generation.typescript` only when it writes it (`ddd generate --target typescript` reads it).
 */
export type GenerationSettings = GenerationCommon & ({ target: "python"; typescript?: TypeScriptSettings } | { target: "typescript"; typescript: TypeScriptSettings });

/** The TypeScript settings a generation for the TypeScript target uses (the defaults when the model has none). */
export function typescriptSettings(generation: GenerationSettings): TypeScriptSettings {
  return generation.typescript ?? { testRunner: "vitest" };
}

interface GenerationCommon {
  package: string;
  srcDir: string;
  testsDir: string;
  /** Settings of the Python target (`generation.python`): the Connect protocol as a WSGI app (docs/09 §25). */
  python?: { connect: boolean; basePath: string };
  /**
   * Property tests of the aggregates (`property_tests: true`, docs/09 §29): Hypothesis / fast-check run random
   * factories and operations; each call must succeed or raise a domain error the model declares for it.
   */
  propertyTests?: boolean;
}

interface Located {
  /** YAML path of the element; used to attach diagnostics. */
  path: Path;
}

// An element with expressions has `typed`: the checked form of each expression, under the key that holds its source.
// `analyzeModel` sets it (not enumerable, so the IR stays plain data); an expression that does not check has none.

export const SUBDOMAIN_KINDS = ["core", "supporting", "generic"] as const;
export type SubdomainKind = (typeof SUBDOMAIN_KINDS)[number];

export interface ContextIR extends Located {
  name: string;
  description?: string;
  /** Strategic classification: core (where to invest), supporting, generic (buy or reuse). */
  subdomain?: SubdomainKind;
  glossary: GlossaryEntryIR[];
  errors: ErrorIR[];
  enums: EnumIR[];
  valueObjects: ValueObjectIR[];
  aggregates: AggregateIR[];
  extensionPoints: ExtensionPointIR[];
  useCases: UseCaseIR[];
  /** Reactions to domain events: when an event happens, run a use case of this context. */
  policies: PolicyIR[];
  /** Read side: list / search / paging over one aggregate each (`queries:`, see queries.ts). */
  queries: QueryIR[];
}

export interface GlossaryEntryIR {
  term: string;
  definition: string;
}

export interface ErrorIR extends Located {
  name: string;
  code: string;
  message: string;
  description?: string;
  /** Extra diagnostic fields carried by the exception (internal, not shown to end users). */
  details: FieldIR[];
}

export interface EnumIR extends Located {
  name: string;
  description?: string;
  values: string[];
}

export interface Constraints {
  min_length?: number;
  max_length?: number;
  pattern?: string;
  min?: number;
  max?: number;
  max_digits?: number;
  decimal_places?: number;
  min_items?: number;
  max_items?: number;
}

export interface FieldIR extends Located {
  name: string;
  /** Raw type expression, e.g. `String`, `List[EmailAddress]`, `Ref[Order]`. */
  type: string;
  required: boolean;
  description?: string;
  constraints: Constraints;
  /** Protobuf field number on the wire; without it the field is numbered by declaration order (see `fieldNumbers`). */
  number?: number;
}

/** Largest protobuf field number. */
export const MAX_FIELD_NUMBER = 536_870_911;
/** Field numbers protobuf keeps for its own implementation. */
export const RESERVED_FIELD_NUMBERS = { from: 19_000, to: 19_999 } as const;

/** The wire numbers of a message's fields: the declared `number`, else `first` + the declaration index. */
export function fieldNumbers(fields: readonly FieldIR[], first = 1): number[] {
  return fields.map((f, i) => f.number ?? first + i);
}

export type NormalizeStep = "strip" | "lower" | "upper";

export interface ValueObjectIR extends Located {
  name: string;
  description?: string;
  fields: FieldIR[];
  normalize: Record<string, NormalizeStep[]>;
  invariants: InvariantIR[];
}

export interface EntityIR extends Located {
  name: string;
  description?: string;
  identity: string;
  fields: FieldIR[];
  invariants: InvariantIR[];
}

export interface AggregateIR extends EntityIR {
  entities: EntityIR[];
  stateGuards: StateGuardIR[];
  factories: FactoryIR[];
  operations: OperationIR[];
  scenarios: AggregateScenarioIR[];
  /** Who may read it by identity (the generated read access / GET endpoint); required once `security` is declared. */
  authorize?: AuthorizeIR;
  /** Rate limit of its GET endpoint; `"none"` opts out of the default. */
  rateLimit?: RateLimitIR | "none";
  /** `tenancy: tenant | global` as written (with `security.tenancy` the default is tenant; see `isTenantScoped`). */
  tenancy?: AggregateTenancy;
}

export type CheckTiming = "construct" | "transition";
/** When an invariant is checked unless `check_on` says otherwise. */
export const DEFAULT_CHECK_ON = ["construct", "transition"] as const satisfies readonly CheckTiming[];

export interface InvariantIR extends Located {
  name: string;
  description?: string;
  expression: string;
  error: string;
  /** At least one timing. */
  checkOn: [CheckTiming, ...CheckTiming[]];
  typed?: { expression?: TExpr };
}

export interface ParameterIR extends Located {
  name: string;
  type: string;
  required: boolean;
  description?: string;
}

export interface StateGuardIR extends Located {
  name: string;
  description?: string;
  parameters: ParameterIR[];
  expression: string;
  error: string;
  typed?: { expression?: TExpr };
}

export interface EventEmissionIR extends Located {
  name: string;
  /** Payload: `name` alone copies a parameter or (post-transition) field; `value` is an expression. */
  fields: { name: string; value?: string; path: Path; typed?: { value?: TExpr } }[];
  /** Optional condition expression; the event is emitted only when it holds. */
  when?: string;
  typed?: { when?: TExpr };
}

export interface FactoryIR extends Located {
  name: string;
  description?: string;
  parameters: ParameterIR[];
  require: string[];
  /** field name → expression */
  fields: Record<string, string>;
  emits: EventEmissionIR[];
  typed?: { fields: Record<string, TExpr> };
}

export interface OperationIR extends Located {
  name: string;
  description?: string;
  parameters: ParameterIR[];
  /** Guard calls applied automatically before the change, e.g. `pending_until_expiry(at)`. */
  require: string[];
  /** field name → expression evaluated against the pre-transition state. */
  changes: Record<string, string>;
  emits: EventEmissionIR[];
  typed?: { require: (TExpr | undefined)[]; changes: Record<string, TExpr> };
}

export interface ExtensionPointIR extends Located {
  name: string;
  description?: string;
  parameters: ParameterIR[];
  returns: string;
  /** Value returned by the generated test double when a scenario does not stub it. */
  testDefault?: unknown;
}

export type TransactionMode = "required" | "none";

export interface UseCaseIR extends Located {
  name: string;
  description?: string;
  actor?: string;
  command: string;
  input: FieldIR[];
  transaction: TransactionMode;
  idempotencyKey?: string;
  retry: boolean;
  steps: StepIR[];
  scenarios: UseCaseScenarioIR[];
  /** Who may run it (`authorize`); required once `security` is declared. */
  authorize?: AuthorizeIR;
  /** Rate limit of its HTTP endpoint (`rate_limit`); `"none"` opts out of `security.rate_limits.default`. */
  rateLimit?: RateLimitIR | "none";
}

export interface PolicyIR extends Located {
  name: string;
  description?: string;
  /** Consumed event: `Event` (this context) or `Context.Event` (another context, through a relationship). */
  when: string;
  /** Use case of this context that the policy runs. */
  run: string;
  /** Use case input name → expression (`event.<field>`, `clock.now`, `ids.new`, literals, enum values). */
  args: Record<string, string>;
  typed?: { args: Record<string, TExpr> };
}

export const RELATIONSHIP_PATTERNS = [
  "customer_supplier",
  "conformist",
  "anticorruption_layer",
  "open_host_service",
  "published_language",
  "shared_kernel",
  "partnership",
  "separate_ways",
] as const;
export type RelationshipPattern = (typeof RELATIONSHIP_PATTERNS)[number];

export interface RelationshipIR extends Located {
  upstream: string;
  downstream: string;
  pattern: RelationshipPattern;
  /** Event contract: upstream events the downstream may consume. */
  events: string[];
  description?: string;
}

export type StepIR =
  | ({ kind: "load"; aggregate: string; by: string; as: string; notFound?: string; typed?: { by?: TExpr } } & Located)
  | ({ kind: "create"; aggregate: string; factory: string; as: string; args: Record<string, string>; typed?: { args: Record<string, TExpr> } } & Located)
  | ({ kind: "invoke"; target: string; operation: string; args: Record<string, string>; typed?: { args: Record<string, TExpr> } } & Located)
  | ({ kind: "save"; target: string } & Located)
  | ({ kind: "publish"; event: string; afterCommit: boolean } & Located)
  | ({ kind: "if"; condition: string; then: StepIR[]; else: StepIR[]; typed?: { condition?: TExpr } } & Located)
  | ({ kind: "fail"; error: string } & Located)
  | ({ kind: "return"; value: string; typed?: { value?: TExpr } } & Located)
  /** Names a computed value for later steps. Scoped like `as`: a value named inside an if-branch stays in that branch. */
  | ({ kind: "let"; name: string; value: string; typed?: { value?: TExpr } } & Located);

/** Literal scenario data as written in YAML (strings, numbers, booleans, nested maps). */
export type ScenarioValue = unknown;

export interface AggregateScenarioIR extends Located {
  name: string;
  description?: string;
  given?: { aggregate: Record<string, ScenarioValue>; path: Path };
  when:
    | { kind: "construct"; fields: Record<string, ScenarioValue>; path: Path }
    | { kind: "operation"; operation: string; args: Record<string, ScenarioValue>; path: Path }
    | { kind: "factory"; factory: string; args: Record<string, ScenarioValue>; path: Path };
  then: AggregateThenIR;
}

export interface UseCaseScenarioIR extends Located {
  name: string;
  description?: string;
  given: {
    clock?: string;
    ids: string[];
    aggregates: { type: string; fields: Record<string, ScenarioValue>; path: Path }[];
    extensions: Record<string, ScenarioValue>;
    /** Who runs the use case (`given.principal`); `anonymous` for `principal: null`. Absent → a default principal. */
    principal?: ScenarioPrincipalIR;
    path: Path;
  };
  when: { input: Record<string, ScenarioValue>; path: Path };
  then: UseCaseThenIR;
}

interface ThenIR extends Located {
  raises?: string;
  emits?: { event: string; fields: Record<string, ScenarioValue>; path: Path }[];
}

/** `then` of an aggregate scenario: the resulting state as one map. */
export interface AggregateThenIR extends ThenIR {
  state?: Record<string, ScenarioValue>;
}

/** `then` of a use case scenario: the stored aggregates, and the returned value. */
export interface UseCaseThenIR extends ThenIR {
  state?: { aggregate: string; id: ScenarioValue; fields: Record<string, ScenarioValue>; path: Path }[];
  /** `returns:` as written (`null` included); absent when the scenario does not check the result. */
  returns?: { value: ScenarioValue };
}

export type ScenarioThenIR = AggregateThenIR | UseCaseThenIR;

/** Who runs a scenario: nobody (`principal: null`), or a principal with roles and claims. */
export type ScenarioPrincipalIR = ({ anonymous: true } & Located) | KnownPrincipalIR;

export interface KnownPrincipalIR extends Located {
  anonymous: false;
  id?: ScenarioValue;
  roles: string[];
  claims: Record<string, ScenarioValue>;
  /** The active tenant (`tenant:`, with `security.tenancy`). Absent → the default test tenant; null → none. */
  tenant?: ScenarioValue;
  /** Platform roles (`platform_roles:`, with `security.tenancy`). */
  platformRoles?: string[];
}

// ---------------------------------------------------------------------------
// Queries: the read side of a context (`queries:`; docs/09 §19, docs/reference/dsl.md §10)
// ---------------------------------------------------------------------------

/** Comparison of a filter: `field <op> param` (or a literal `value`). */
export const QUERY_OPS = ["eq", "ne", "lt", "lte", "gt", "gte"] as const;
export type QueryOp = (typeof QUERY_OPS)[number];

/** How the search parameter matches: pg_trgm similarity, case-insensitive prefix, or case-insensitive equality. */
export const SEARCH_MODES = ["trigram", "prefix", "exact"] as const;
export type SearchMode = (typeof SEARCH_MODES)[number];

/** Pseudo field of `order_by`: the search score (trigram similarity), highest first. */
export const RELEVANCE = "relevance";

/** Defaults of `page:` and `search.min_similarity` (pg_trgm's default `similarity_threshold` is 0.3). */
export const DEFAULT_PAGE_SIZE = 20;
export const DEFAULT_MAX_PAGE_SIZE = 100;
export const MAX_PAGE_SIZE_LIMIT = 1000;
export const DEFAULT_MIN_SIMILARITY = 0.3;
/** pg_trgm's default `pg_trgm.similarity_threshold`: the GIN index prefilter (`%`) is only exact at or above it. */
export const PG_TRGM_DEFAULT_THRESHOLD = 0.3;
/** Longest accepted search text (trigram extraction is linear, but there is no reason to accept megabytes). */
export const SEARCH_MAX_LENGTH = 200;

/** HTTP query-string names the generated API reserves next to the parameters. */
export const RESERVED_QUERY_PARAMS = ["cursor", "limit"] as const;

export interface QueryFilterIR extends Located {
  /** Field path of the aggregate: `status`, `email.value` (through value objects). */
  field: string;
  op: QueryOp;
  /** Parameter compared with; an optional parameter that is absent disables the filter. */
  param?: string;
  /** Literal compared with (instead of a parameter): the filter always applies. */
  value?: unknown;
  /**
   * Member of the authenticated principal compared with (`id` or a declared claim, `security`): the filter always
   * applies and scopes the rows to the caller (a missing optional claim is NotAuthorized, never "no filter").
   */
  principal?: string;
}

export interface QuerySearchIR extends Located {
  /** Name of the (optional String) search parameter, e.g. `q`. */
  param: string;
  /** String field paths searched (a row matches when any of them matches). */
  fields: string[];
  mode: SearchMode;
  /** trigram only: rows below this similarity (0 < x ≤ 1) do not match. */
  minSimilarity: number;
}

export interface QueryOrderIR extends Located {
  /** Field path, or `relevance`. */
  field: string;
  direction: "asc" | "desc";
}

export interface QueryScenarioIR extends Located {
  name: string;
  description?: string;
  given: { aggregates: { type?: string; fields: Record<string, unknown>; path: Path }[]; principal?: ScenarioPrincipalIR; path: Path };
  when: { params: Record<string, unknown>; limit?: number; pages: number; path: Path };
  then: { items?: unknown[]; nextCursor?: "present" | "absent"; path: Path };
}

export interface QueryIR extends Located {
  name: string;
  description?: string;
  /** Aggregate the query reads. */
  from: string;
  /** Typed parameters (optional unless `required: true`). */
  params: FieldIR[];
  where: QueryFilterIR[];
  search?: QuerySearchIR;
  /** Declared order; the identity is appended as the tie-breaker. */
  orderBy: QueryOrderIR[];
  page: { size: number; maxSize: number; path: Path };
  /** Projection (top-level fields of the aggregate); undefined = every field. */
  returns?: string[];
  scenarios: QueryScenarioIR[];
  /** Who may run it (`authorize`: public / authenticated / roles); required once `security` is declared. */
  authorize?: AuthorizeIR;
  /** Rate limit of its HTTP endpoint (`rate_limit`); `"none"` opts out of `security.rate_limits.default`. */
  rateLimit?: RateLimitIR | "none";
}
