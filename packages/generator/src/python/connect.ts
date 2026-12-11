/**
 * The Connect protocol for the Python target (`generation.python.connect`, docs/09 §25): `generated/_connect.py`
 * (model-independent: protobuf JSON and wire format, the WSGI application) and `generated/connect.py` (the
 * procedures of the model's contract over its use cases and queries), plus `tests/generated/test_connect.py`.
 */
import { tenantIdType, DEFAULT_TENANT_IDS, pascal, toSnake, type ModelIR } from "@ddd/core";
import type { CField, ServicePlan, CType } from "../service-plan.ts";
import { assemble, header, ModuleImports } from "./layout.ts";
import type { PyFile } from "./domain.ts";
import { Code, docstringLines, pyString } from "./support.ts";
import { rateLimitModule, securityModule } from "./security.ts";
import { CONNECT_RUNTIME_PY } from "./runtime.ts";

const WIDTH = 100;

function connectModule(model: ModelIR, name: "_connect" | "connect"): string {
  return `${model.generation.package}.generated.${name}`;
}

function modulePath(model: ModelIR, module: string): string {
  return `${model.generation.srcDir}/${module.replace(/\./g, "/")}.py`;
}

/** `_CLEANING_STAFF_INVITATION_STATUS`: the module constant of an enum's protobuf JSON shape. */
function enumConst(context: string, name: string): string {
  return `_${toSnake(context).toUpperCase()}_${toSnake(name).toUpperCase()}`;
}

function typeExpr(t: CType): string {
  switch (t.t) {
    case "string":
    case "int64":
    case "bool":
    case "timestamp":
      return t.t.toUpperCase();
    case "enum":
      return enumConst(t.context, t.name);
    case "message":
      return `msg(${pyString(t.name)})`;
    case "list":
      return `lst(${typeExpr(t.item)})`;
  }
}

function fieldExpr(field: CField): string {
  return `f(${field.no}, ${pyString(field.name)}, ${typeExpr(field.type)}${field.optional ? ", True" : ""})`;
}

/** A tuple literal as ruff format prints it: `()`, `(x,)`, or exploded one item per line (magic trailing comma). */
function tuple(c: Code, head: string, items: string[], tail: string): void {
  if (!items.length) c.line(`${head}()${tail}`);
  else if (items.length === 1 && 4 * 2 + `${head}(${items[0]},)${tail}`.length <= WIDTH) c.line(`${head}(${items[0]},)${tail}`);
  else {
    c.line(`${head}(`);
    c.indent(() => items.forEach((i) => c.line(`${i},`)));
    c.line(`)${tail}`);
  }
}

export function pyConnectFiles(model: ModelIR, plan: ServicePlan): PyFile[] {
  const py = model.generation.python!;
  const sec = model.security;
  const files: PyFile[] = [];
  files.push({
    path: modulePath(model, connectModule(model, "_connect")),
    content: `${header(model)}\n\n${docstringLines("The Connect protocol (unary; JSON and binary codecs) as a WSGI application, independent of the model: protobuf JSON and the protobuf wire format ↔ Python values, procedures, Connect errors (Pydantic + stdlib only).", "").join("\n")}\n\n${CONNECT_RUNTIME_PY}`,
  });

  const mod = connectModule(model, "connect");
  const imp = new ModuleImports(mod);
  const rt = connectModule(model, "_connect");
  imp.from("collections.abc", "Callable", "Mapping");
  imp.from("typing", "Final");
  imp.from(rt, "Executes", "Field", "Procedure", "WsgiApp", "connect_app", "f", "result");
  const c = new Code();
  const body = [...plan.procedures.flatMap((p) => [...p.request, ...(p.result ? [{ no: 0, name: "", type: p.result, optional: false }] : [])]), ...plan.messages.flatMap((m) => m.fields)];
  const kinds = new Set<string>();
  const visit = (t: CType) => {
    kinds.add(t.t);
    if (t.t === "list") visit(t.item);
  };
  body.forEach((x) => visit(x.type));
  for (const k of ["string", "int64", "bool", "timestamp"]) if (kinds.has(k)) imp.from(rt, k.toUpperCase());
  if (kinds.has("message")) imp.from(rt, "msg");
  if (kinds.has("list")) imp.from(rt, "lst");
  if (plan.enums.length) imp.from(rt, "enum_of");
  if (plan.procedures.some((p) => p.kind === "query")) imp.from(rt, "page");

  if (plan.enums.length) {
    c.line().line();
    c.line("# Enums in protobuf JSON: each value travels as its name in the contract (ORDER_STATUS_OPEN).");
    for (const e of plan.enums) {
      c.line(`${enumConst(e.ca.ir.name, e.name)}: Final = enum_of(`);
      c.indent(() => {
        c.line(`${pyString(e.prefix)},`);
        c.line(`(${e.values.map(pyString).join(", ")}${e.values.length === 1 ? "," : ""}),`);
      });
      c.line(")");
    }
  }
  c.line().line();
  c.line("MESSAGES: Final[Mapping[str, tuple[Field, ...]]] = {" + (plan.messages.length ? "" : "}"));
  if (plan.messages.length) {
    c.indent(() => {
      for (const m of plan.messages) tuple(c, `${pyString(m.name)}: `, m.fields.map(fieldExpr), ",");
    });
    c.line("}");
  }
  c.line('"""Fields of each message of the contract, by full name (`generated/proto/`)."""');
  c.line();
  c.line("PROCEDURES: Final[Mapping[str, Procedure]] = {" + (plan.procedures.length ? "" : "}"));
  if (plan.procedures.length) {
    c.indent(() => {
      for (const p of plan.procedures) {
        const L = { base: `${model.generation.package}.generated.${toSnake(p.ca.ir.name)}` };
        let input: string;
        if (p.kind === "useCase") {
          input = p.useCase!.command;
          imp.from(`${L.base}.domain.commands`, input);
        } else {
          input = `${pascal(p.plan!.query.name)}Input`;
          imp.from(`${L.base}.application.queries`, input);
        }
        c.line(`${pyString(p.path)}: Procedure(`);
        c.indent(() => {
          c.line(`service=${pyString(p.name)},`);
          c.line(`input=${input},`);
          tuple(c, "request=", p.request.map(fieldExpr), ",");
          c.line(`response=${p.kind === "query" ? `page(${pyString(p.item!)})` : p.result ? `result(${typeExpr(p.result)})` : "result()"},`);
          c.line(`principal=${p.auth.kind === "principal" ? "True" : "False"},`);
          if (p.auth.kind === "principal" && p.auth.tenant) c.line("tenant=True,");
          if (p.kind === "query") c.line("query=True,");
          // aggregate_not_found answers not_found in every procedure (the runtime knows it).
          const notFound = [...p.errors].filter(([code, status]) => status === 404 && code !== "aggregate_not_found").map(([code]) => code);
          if (notFound.length) c.line(`not_found=frozenset({${notFound.map(pyString).join(", ")}}),`);
        });
        c.line("),");
      }
    });
    c.line("}");
  }
  c.line('"""The rpcs of the contract and the use case or query (by name in `services`) that serves each."""');
  c.line().line();

  const doc = [
    `The model's use cases and queries over the Connect protocol, as a WSGI application: \`POST ${py.basePath}/<package>.<Service>/<Method>\` with a protobuf JSON or binary body (queries also \`GET ?encoding=json|proto&message=\`), for any Connect client of the contract in \`generated/proto/\`.`,
    "",
    "`services` maps each use case / query name to its service (anything with `execute`); an rpc whose service is not given answers `unimplemented`. The services are built once and shared by every request (and WSGI thread): give use cases a unit of work factory and readers a connection factory (e.g. psycopg_pool's `pool.connection`), so each call gets its own connection and transaction.",
    ...(sec
      ? [
          "",
          "`authenticate` turns the Authorization header into the principal (e.g. `BearerJwtAuthenticator(...).authenticate`); the use cases and queries authorize it. Rate limits follow `RATE_LIMITS` (`rate_limiter`, per principal, tenant, client IP or for everyone).",
        ]
      : []),
    "",
    "A request body above `max_body_bytes` (default 1 MiB) answers `resource_exhausted` before it is read.",
    "",
    "Mount it with any WSGI server or framework (`wsgiref`, gunicorn, Flask's `DispatcherMiddleware`, Django).",
  ].join("\n");
  c.line("def create_connect_app(");
  c.indent(() => {
    c.line("services: Mapping[str, Executes],");
    c.line("*,");
    if (sec) {
      imp.from(securityModule(model), "Principal");
      imp.from(rateLimitModule(model), "RateLimiter", "rate_limit_headers");
      imp.from(securityModule(model), "RATE_LIMITS");
      imp.from(connectModule(model, "_connect"), "RateDecision");
      c.line("authenticate: Callable[[str | None], Principal | None] | None = None,");
      c.line("rate_limiter: RateLimiter | None = None,");
    }
    c.line("on_error: Callable[[Exception], None] | None = None,");
    c.line("max_body_bytes: int = 1 << 20,");
  });
  c.line(") -> WsgiApp:");
  c.indent(() => {
    c.docstring(doc);
    if (sec) {
      c.line("limiter = rate_limiter if rate_limiter is not None else RateLimiter()");
      c.line();
      c.line("def rate_check(");
      c.indent(() => c.line("procedure: Procedure, principal: Principal | None, client_ip: str"));
      c.line(") -> RateDecision:");
      c.indent(() => {
        c.line("limit = RATE_LIMITS.get(procedure.service)");
        c.line('early = limit is not None and (limit.by in ("ip", "global") or not procedure.principal)');
        c.line("if limit is None or early != (principal is None):");
        c.indent(() => c.line("return RateDecision(allowed=True, headers={})"));
        c.line("if principal is None:");
        c.indent(() => c.line('subject = "*" if limit.by == "global" else client_ip'));
        if (sec.tenancy) {
          c.line('elif limit.by == "tenant" and principal.tenant_id is not None:');
          c.indent(() => c.line("subject = str(principal.tenant_id)"));
        }
        c.line("else:");
        c.indent(() => c.line("subject = str(principal.id)"));
        c.line("decision = limiter.consume(limit, subject)");
        c.line("return RateDecision(decision.allowed, rate_limit_headers(limit, decision))");
      });
      c.line();
    }
    c.line("return connect_app(");
    c.indent(() => {
      c.line("PROCEDURES,");
      c.line("MESSAGES,");
      c.line("services,");
      c.line(`base_path=${pyString(py.basePath)},`);
      if (sec) {
        c.line("authenticate=authenticate,");
        c.line("rate_check=rate_check,");
      }
      c.line("on_error=on_error,");
      c.line("max_body_bytes=max_body_bytes,");
    });
    c.line(")");
  });
  files.push({
    path: modulePath(model, mod),
    content: assemble(model, "The Connect protocol for the model's protobuf contract (`generated/proto/`): its procedures over the use cases and queries, as a WSGI application.", imp, c.toString()),
  });
  return files;
}

/**
 * `tests/generated/test_connect.py`: every rpc has a procedure; request messages round-trip between protobuf JSON
 * and Python values and through the binary codec; the protocol's edges (unknown procedure, other codecs, method,
 * unwired services) answer Connect errors.
 */
export function pyConnectTestFile(model: ModelIR, plan: ServicePlan): PyFile {
  const pkg = model.generation.package;
  const imp = new ModuleImports("tests.generated.test_connect");
  imp.from("io", "BytesIO");
  imp.from("typing", "Any", "NamedTuple");
  imp.import("json");
  imp.from(`${pkg}.generated._connect`, "CONNECT_STATUS", "Field", "Type", "decode_message", "encode_message", "message_from_python", "message_to_python");
  imp.from(`${pkg}.generated.connect`, "MESSAGES", "PROCEDURES", "create_connect_app");
  const c = new Code();
  const paths = plan.procedures.map((p) => p.path).sort();
  const firstUseCase = plan.procedures.find((p) => p.kind === "useCase")?.path;
  c.line();
  c.line(`BASE_PATH = ${pyString(model.generation.python!.basePath)}`);
  c.line().line();
  c.line("class Reply(NamedTuple):");
  c.indent(() => {
    c.line("status: int");
    c.line("headers: dict[str, str]");
    c.line("body: bytes");
  });
  c.line().line();
  c.line("def call(");
  c.indent(() => {
    c.line("path: str,");
    c.line('body: bytes = b"{}",');
    c.line('content_type: str = "application/json",');
    c.line('method: str = "POST",');
    c.line("*,");
    c.line("app: WsgiApp | None = None,");
    c.line("length: str | None = None,");
    c.line('query: str = "",');
    c.line("authorization: str | None = None,");
  });
  c.line(") -> Reply:");
  c.indent(() => {
    c.docstring("Runs one request through the WSGI application (by default one with nothing wired).");
    c.line("environ: dict[str, Any] = {");
    c.indent(() => {
      c.line('"REQUEST_METHOD": method,');
      c.line("\"PATH_INFO\": BASE_PATH + path,");
      c.line('"CONTENT_TYPE": content_type,');
      c.line('"CONTENT_LENGTH": str(len(body)) if length is None else length,');
      c.line('"QUERY_STRING": query,');
      c.line('"REMOTE_ADDR": "192.0.2.1",');
      c.line('"wsgi.input": BytesIO(body),');
    });
    c.line("}");
    c.line("if authorization is not None:");
    c.indent(() => c.line('environ["HTTP_AUTHORIZATION"] = authorization'));
    c.line("status: list[str] = []");
    c.line("headers: dict[str, str] = {}");
    c.line();
    c.line("def start(line: str, pairs: list[tuple[str, str]]) -> None:");
    c.indent(() => {
      c.line("status.append(line)");
      c.line("headers.update(pairs)");
    });
    c.line();
    c.line('out = b"".join((app or create_connect_app({}))(environ, start))');
    c.line("return Reply(int(status[0].split()[0]), headers, out)");
  });
  c.line().line();
  c.line("class Raises:");
  c.indent(() => {
    c.docstring("A service that raises `error`: the request got as far as the use case or query.");
    c.line();
    c.line("def __init__(self, error: Exception) -> None:");
    c.indent(() => c.line("self.error = error"));
    c.line();
    c.line("def execute(self, *args: Any) -> Any:");
    c.indent(() => c.line("raise self.error"));
  });
  c.line().line();
  const sec = model.security;
  if (sec) {
    // A caller every procedure accepts (the services are stubs and never read it).
    const secMod = `${model.generation.package}.generated.security`;
    imp.from(secMod, "Principal");
    let tenant = "";
    if (sec.tenancy) {
      imp.from(secMod, "TenantId");
      const id = DEFAULT_TENANT_IDS[tenantIdType(sec)];
      if (tenantIdType(sec) === "UUID") imp.from("uuid", "UUID");
      tenant = `, tenant_id=TenantId(${tenantIdType(sec) === "UUID" ? `UUID(${pyString(id)})` : pyString(id)})`;
    }
    const callerId = sec.principal.idType === "UUID" ? (imp.from("uuid", "UUID"), 'UUID("00000000-0000-4000-8000-00000000c411")') : '"caller"';
    c.line(`CALLER = Principal.model_construct(id=${callerId}${tenant}, roles=())`);
    c.line().line();
    c.line("def accept(authorization: str | None) -> Principal:");
    c.indent(() => {
      c.docstring("An authenticator that accepts every request as CALLER.");
      c.line("return CALLER");
    });
    c.line().line();
  }
  c.line("def serving(error: Exception | None = None, **options: Any) -> WsgiApp:");
  c.indent(() => {
    c.docstring(sec ? "The application with every procedure served by `Raises(error)`, every caller accepted unless `authenticate` is given." : "The application with every procedure served by `Raises(error)`.");
    c.line('reached = error or AssertionError("the request reached the service")');
    c.line("services = {procedure.service: Raises(reached) for procedure in PROCEDURES.values()}");
    if (sec) c.line('options.setdefault("authenticate", accept)');
    c.line("return create_connect_app(services, **options)");
  });
  c.line().line();
  c.line("def codes(*replies: Reply) -> list[tuple[int, str]]:");
  c.indent(() => c.line('return [(reply.status, json.loads(reply.body)["code"]) for reply in replies]'));
  c.line().line();
  c.line("def sample(fields: tuple[Field, ...], depth: int = 0) -> dict[str, object]:");
  c.indent(() => {
    c.docstring("A protobuf JSON value of every field: strings, int64 as decimal strings, first enum values.");
    c.line("return {field.json: sample_value(field.type, depth) for field in fields}");
  });
  c.line().line();
  c.line("def sample_value(type_: Type, depth: int) -> object:");
  c.indent(() => {
    c.line('if type_.t == "string":');
    c.indent(() => c.line('return "x"'));
    c.line('if type_.t == "timestamp":');
    c.indent(() => c.line('return "2026-01-02T03:04:05.678Z"'));
    c.line('if type_.t == "int64":');
    c.indent(() => c.line('return "7"'));
    c.line('if type_.t == "bool":');
    c.indent(() => c.line("return True"));
    c.line('if type_.t == "enum":');
    c.indent(() => c.line("return type_.values[0][0]"));
    c.line('if type_.t == "message":');
    c.indent(() => c.line("return {} if depth > 6 else sample(MESSAGES[type_.name], depth + 1)"));
    c.line("assert type_.item is not None");
    c.line("return [sample_value(type_.item, depth)]");
  });
  c.line().line();
  c.line("def test_every_rpc_of_the_contract_has_a_procedure() -> None:");
  c.indent(() => {
    c.line("assert sorted(PROCEDURES) == [");
    c.indent(() => paths.forEach((p) => c.line(`${pyString(p)},`)));
    c.line("]");
  });
  c.line().line();
  c.line("def test_request_messages_round_trip_through_python_values_and_the_binary_codec() -> None:");
  c.indent(() => {
    c.line("for path, procedure in PROCEDURES.items():");
    c.indent(() => {
      c.line("message = sample(procedure.request)");
      c.line("values = message_to_python(MESSAGES, procedure.request, message)");
      c.line("assert (path, message_from_python(MESSAGES, procedure.request, values)) == (path, message)");
      c.line("data = encode_message(MESSAGES, procedure.request, message)");
      c.line("assert (path, decode_message(MESSAGES, procedure.request, data)) == (path, message)");
    });
  });
  c.line().line();
  c.line("def test_unknown_procedures_other_codecs_and_unwired_services() -> None:");
  c.indent(() => {
    c.line('status, _, body = call("/no.such.v1.Service/Method")');
    c.line("assert status == 501");
    c.line('assert json.loads(body)["code"] == "unimplemented"');
    if (firstUseCase) {
      c.line(`status, _, _ = call(${pyString(firstUseCase)}, content_type="application/xml")`);
      c.line("assert status in (415, 501)");
    }
    c.line("for path in PROCEDURES:");
    c.indent(() => {
      c.line("status, headers, body = call(path)");
      c.line('assert headers["Content-Type"] == "application/json"');
      c.line('code = json.loads(body)["code"]');
      c.line("assert CONNECT_STATUS[code] == status");
    });
  });
  negativePathTests(model, plan, c, imp);
  return { path: `${model.generation.testsDir}/generated/test_connect.py`, content: assemble(model, "The Connect protocol for the model's contract: procedures, codecs and the protocol's edges.", imp, c.toString(), { exports: false }) };
}

/** The protocol's negative paths: malformed or oversized requests, authentication first, errors that are the server's fault. */
function negativePathTests(model: ModelIR, plan: ServicePlan, c: Code, imp: ModuleImports): void {
  const pkg = model.generation.package;
  const sec = model.security;
  const useCase = plan.procedures.find((p) => p.kind === "useCase");
  const query = plan.procedures.find((p) => p.kind === "query");
  const path = (useCase ?? query)?.path;
  if (!path) return;
  imp.from(`${pkg}.generated._connect`, "WsgiApp");
  const stringField = plan.procedures.flatMap((p) => p.request.filter((f) => f.type.t === "string" && f.no < 16).map((f) => ({ p, f })))[0];
  c.line().line();
  c.line("def test_malformed_requests_answer_invalid_argument() -> None:");
  c.indent(() => {
    c.docstring("Bytes that are not the message (bad JSON, UTF-8 or base64, a bad Content-Length) are the caller's mistake: 400, never 500.");
    c.line("app = serving()");
    c.line("replies = [");
    c.indent(() => {
      c.line(`call(${pyString(path)}, b"{not json", app=app),`);
      c.line(`call(${pyString(path)}, b"[]", app=app),`);
      c.line(`call(${pyString(path)}, app=app, length="abc"),`);
      c.line(`call(${pyString(path)}, app=app, length="-1"),`);
      if (stringField) {
        const key = (stringField.f.no << 3) | 2;
        c.line(`call(${pyString(stringField.p.path)}, bytes([${key}, 1, 0xFF]), "application/proto", app=app),`);
      }
      if (query) {
        c.line(`call(${pyString(query.path)}, method="GET", query="encoding=json&base64=1&message=a", app=app),`);
        c.line(`call(${pyString(query.path)}, method="GET", query="encoding=json&message=%7Bnot", app=app),`);
      }
    });
    c.line("]");
    c.line('assert codes(*replies) == [(400, "invalid_argument")] * len(replies)');
  });
  c.line().line();
  c.line("def test_an_oversized_body_answers_resource_exhausted_before_it_is_read() -> None:");
  c.indent(() => {
    c.line("app = serving(max_body_bytes=16)");
    c.line(`too_long = call(${pyString(path)}, b"{" + b" " * 16 + b"}", app=app)`);
    c.line(`claimed = call(${pyString(path)}, app=app, length=str(1 << 40))`);
    c.line('assert codes(too_long, claimed) == [(429, "resource_exhausted")] * 2');
  });
  if (!sec) return;
  const secMod = `${pkg}.generated.security`;
  imp.from(secMod, "Unauthenticated");
  c.line().line();
  c.line("def reject(authorization: str | None) -> None:");
  c.indent(() => {
    c.docstring("An authenticator that rejects every token.");
    c.line('raise Unauthenticated("The token is invalid", error="invalid_token")');
  });
  c.line().line();
  const secured = plan.procedures.find((p) => p.auth.kind === "principal");
  if (secured) {
    c.line("def test_a_rejected_token_answers_401_with_the_challenge_before_the_body_is_read() -> None:");
    c.indent(() => {
      c.docstring('RFC 6750 §3: `WWW-Authenticate: Bearer error="invalid_token"`; the body is not decoded for an unauthenticated caller.');
      c.line(`reply = call(${pyString(secured.path)}, b"{not json", app=serving(authenticate=reject), authorization="Bearer x")`);
      c.line('assert codes(reply) == [(401, "unauthenticated")]');
      c.line('assert reply.headers["WWW-Authenticate"] == \'Bearer error="invalid_token"\'');
    });
    c.line().line();
    c.line("def test_a_missing_token_answers_401_before_the_body_is_read() -> None:");
    c.indent(() => {
      c.line(`reply = call(${pyString(secured.path)}, b"{not json", app=serving(authenticate=lambda authorization: None))`);
      c.line('assert codes(reply) == [(401, "unauthenticated")]');
      c.line('assert reply.headers["WWW-Authenticate"] == "Bearer"');
    });
  }
  const open = plan.procedures.find((p) => p.auth.kind === "public");
  if (open) {
    c.line().line();
    c.line("def test_a_public_procedure_never_reads_the_token() -> None:");
    c.indent(() => {
      c.docstring("Like the TypeScript server: a public rpc is not authenticated, so a bad token does not refuse it.");
      c.line(`reply = call(${pyString(open.path)}, b"{not json", app=serving(authenticate=reject), authorization="Bearer x")`);
      c.line('assert codes(reply) == [(400, "invalid_argument")]');
    });
  }
  const limitedPrincipal = (early: boolean) =>
    plan.procedures.find((p) => p.auth.kind === "principal" && p.rateLimit && (p.rateLimit.by === "ip" || p.rateLimit.by === "global") === early);
  const early = limitedPrincipal(true);
  const late = limitedPrincipal(false);
  if (early || late) {
    imp.from(`${pkg}.generated.rate_limit`, "InMemoryRateLimitStore", "RateLimiter");
    imp.from(secMod, "RATE_LIMITS");
  }
  if (early) {
    c.line().line();
    c.line("def test_a_limit_per_ip_or_for_everyone_refuses_a_flood_before_authentication() -> None:");
    c.indent(() => {
      c.docstring("The service plan's order, as in the TypeScript server: the authenticator never sees a refused request.");
      c.line(`path = ${pyString(early.path)}`);
      c.line("limit = RATE_LIMITS[PROCEDURES[path].service]");
      c.line("limiter = RateLimiter(InMemoryRateLimitStore(), clock=lambda: 0.0)");
      c.line("tokens: list[str | None] = []");
      c.line("app = serving(authenticate=tokens.append, rate_limiter=limiter)");
      c.line('statuses = [call(path, app=app, authorization="Bearer x").status for _ in range(limit.requests + 1)]');
      c.line("assert statuses == [401] * limit.requests + [429]");
      c.line("assert len(tokens) == limit.requests");
    });
  }
  if (late) {
    c.line().line();
    c.line("def test_a_limit_per_principal_counts_only_authenticated_callers() -> None:");
    c.indent(() => {
      c.docstring("It applies after authentication, as in the TypeScript server: a rejected token takes no token.");
      c.line(`path = ${pyString(late.path)}`);
      c.line("limit = RATE_LIMITS[PROCEDURES[path].service]");
      c.line("limiter = RateLimiter(InMemoryRateLimitStore(), clock=lambda: 0.0)");
      c.line("app = serving(authenticate=reject, rate_limiter=limiter)");
      c.line('statuses = [call(path, app=app, authorization="Bearer x").status for _ in range(limit.requests + 1)]');
      c.line("assert statuses == [401] * (limit.requests + 1)");
    });
  }
  if (sec.tenancy) {
    imp.from(secMod, "TenantMismatch");
    imp.from("dataclasses", "replace");
    imp.from("pydantic", "BaseModel");
    imp.from(`${pkg}.generated._connect`, "connect_app");
    c.line().line();
    c.line("class AnyMessage(BaseModel):");
    c.indent(() => c.docstring("Accepts every request message, so a request reaches its service."));
    c.line().line();
    c.line("def test_tenant_mismatch_is_an_internal_error_and_is_reported() -> None:");
    c.indent(() => {
      c.docstring("A repository refusing another tenant's data is a programming error (docs/09 §22): 500, reported, never 403.");
      c.line("reported: list[Exception] = []");
      c.line("procedures = {path: replace(p, input=AnyMessage) for path, p in PROCEDURES.items()}");
      c.line("services = {p.service: Raises(TenantMismatch()) for p in PROCEDURES.values()}");
      c.line("app = connect_app(procedures, MESSAGES, services, base_path=BASE_PATH, authenticate=accept, on_error=reported.append)");
      c.line(`assert codes(call(${pyString(path)}, app=app)) == [(500, "internal")]`);
      c.line("assert [type(error) for error in reported] == [TenantMismatch]");
    });
  }
}
