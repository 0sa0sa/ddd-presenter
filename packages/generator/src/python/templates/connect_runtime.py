from __future__ import annotations

import base64
import json
import logging
import re
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass, is_dataclass
from dataclasses import fields as dataclass_fields
from datetime import UTC, datetime
from decimal import Decimal
from enum import Enum
from typing import Any, Literal, NamedTuple, Protocol
from urllib.parse import parse_qs
from uuid import UUID

from pydantic import BaseModel, ValidationError

__all__ = [
    "BOOL",
    "CONNECT_STATUS",
    "INT64",
    "STRING",
    "TIMESTAMP",
    "ConnectInputError",
    "Field",
    "Procedure",
    "RateDecision",
    "RequestTooLarge",
    "Response",
    "Type",
    "WsgiApp",
    "connect_app",
    "decode_message",
    "encode_message",
    "enum_of",
    "f",
    "lst",
    "message_from_python",
    "message_to_python",
    "msg",
    "page",
    "response_fields",
    "result",
]

_log = logging.getLogger(__name__)

TypeKind = Literal["string", "int64", "bool", "timestamp", "enum", "message", "list"]


@dataclass(frozen=True)
class Type:
    """Shape of a field in protobuf JSON: strings (also UUID, Decimal, Date), int64 as a decimal
    string, booleans, Timestamps (RFC 3339), enums by value name, messages and repeated fields.
    """

    t: TypeKind
    values: tuple[tuple[str, str], ...] = ()
    name: str = ""
    item: Type | None = None


STRING = Type("string")
INT64 = Type("int64")
BOOL = Type("bool")
TIMESTAMP = Type("timestamp")


def msg(name: str) -> Type:
    """A message type by full name (`ordering.v1.Money`)."""
    return Type("message", name=name)


def lst(item: Type) -> Type:
    return Type("list", item=item)


def enum_of(prefix: str, values: Iterable[str]) -> Type:
    """An enum: value `on_hold` of `OrderStatus` is `ORDER_STATUS_ON_HOLD`."""
    return Type("enum", values=tuple((prefix + v.upper(), v) for v in values))


def json_name(name: str) -> str:
    """protoc's JSON name: underscores dropped, the next character upper-cased."""
    return re.sub(r"_+(.?)", lambda m: m.group(1).upper(), name)


@dataclass(frozen=True)
class Field:
    """A message field: number, proto name (also the Python name), protobuf JSON name, type."""

    no: int
    name: str
    json: str
    type: Type
    optional: bool


def f(no: int, name: str, type_: Type, optional: bool = False) -> Field:
    return Field(no, name, json_name(name), type_, optional)


@dataclass(frozen=True)
class Response:
    """A use case's result (`result`), or a query's page (`items`, `next_cursor`)."""

    kind: Literal["result", "page"]
    type: Type | None = None
    item: str = ""


def result(type_: Type | None = None) -> Response:
    return Response("result", type=type_)


def page(item: str) -> Response:
    return Response("page", item=item)


@dataclass(frozen=True)
class Procedure:
    """An rpc of the contract and the use case / query that serves it."""

    service: str
    """The key of the service in `services` (the use case's or query's name)."""
    input: type[BaseModel]
    """The command (use case) or input (query) model the request message is validated into."""
    request: tuple[Field, ...]
    response: Response
    principal: bool
    """Whether the rpc needs a principal: the caller is authenticated before the request is read,
    and `execute` takes the principal. A public rpc never reads the Authorization header."""
    tenant: bool = False
    """Whether the rpc runs in the principal's active tenant (a token without one is refused)."""
    query: bool = False
    not_found: frozenset[str] = frozenset()
    """Domain error codes that mean "not found" for this rpc (its load steps)."""


Messages = Mapping[str, tuple[Field, ...]]


class ConnectInputError(Exception):
    """A request that is not valid protobuf JSON / wire format for its message."""


class RequestTooLarge(Exception):
    """A request message larger than the application accepts (`max_body_bytes`)."""


# ---------------------------------------------------------------------------
# protobuf JSON ↔ Python values
# ---------------------------------------------------------------------------


def _fields(messages: Messages, name: str) -> tuple[Field, ...]:
    fields = messages.get(name)
    if fields is None:
        raise ValueError(f"Unknown message {name}")
    return fields


_NO_DEFAULT = object()


def _absent(type_: Type) -> object:
    """The value an absent proto3 field stands for (protobuf JSON leaves defaults out)."""
    defaults: dict[str, object] = {"string": "", "int64": 0, "bool": False}
    if type_.t == "list":
        return []
    return defaults.get(type_.t, _NO_DEFAULT)


def _to_python(messages: Messages, type_: Type, v: object, at: str) -> object:
    if type_.t in ("string", "timestamp"):
        if not isinstance(v, str):
            raise ConnectInputError(f"{at}: expected a string")
        return v
    if type_.t == "int64":
        if isinstance(v, int) and not isinstance(v, bool):
            return v
        if isinstance(v, str) and re.fullmatch(r"-?\d+", v):
            return int(v)
        raise ConnectInputError(f"{at}: expected an integer")
    if type_.t == "bool":
        if not isinstance(v, bool):
            raise ConnectInputError(f"{at}: expected true or false")
        return v
    if type_.t == "enum":
        for name, value in type_.values:
            if name == v:
                return value
        if isinstance(v, int) and 1 <= v <= len(type_.values):
            return type_.values[v - 1][1]
        raise ConnectInputError(f"{at}: unknown enum value {v!r}")
    if type_.t == "message":
        if not isinstance(v, dict):
            raise ConnectInputError(f"{at}: expected an object")
        return message_to_python(messages, _fields(messages, type_.name), v, at)
    if not isinstance(v, list) or type_.item is None:
        raise ConnectInputError(f"{at}: expected a list")
    item = type_.item
    return [_to_python(messages, item, x, f"{at}[{i}]") for i, x in enumerate(v)]


def message_to_python(
    messages: Messages, fields: Iterable[Field], message: Mapping[str, object], at: str = "message"
) -> dict[str, object]:
    """A protobuf JSON message as the keyword data of a Python model (unknown fields ignored)."""
    out: dict[str, object] = {}
    for field in fields:
        v = message.get(field.json, message.get(field.name))
        if v is None:
            default = _NO_DEFAULT if field.optional else _absent(field.type)
            if default is not _NO_DEFAULT:
                out[field.name] = default
            continue
        out[field.name] = _to_python(messages, field.type, v, f"{at}.{field.json}")
    return out


def _jsonable(v: object) -> object:
    """A Python value (models, UUIDs, datetimes, decimals, enums) as JSON data."""
    if isinstance(v, BaseModel):
        return v.model_dump(mode="json")
    if is_dataclass(v) and not isinstance(v, type):
        return {field.name: _jsonable(getattr(v, field.name)) for field in dataclass_fields(v)}
    if isinstance(v, Enum):
        return _jsonable(v.value)
    if isinstance(v, UUID | Decimal):
        return str(v)
    if isinstance(v, datetime):
        return v.astimezone(UTC).isoformat().replace("+00:00", "Z")
    if isinstance(v, list | tuple):
        return [_jsonable(x) for x in v]
    if isinstance(v, dict):
        return {str(k): _jsonable(x) for k, x in v.items()}
    return v


def _from_python(messages: Messages, type_: Type, v: object) -> object:
    if type_.t in ("string", "timestamp"):
        return v if isinstance(v, str) else json.dumps(v)
    if type_.t == "int64":
        return str(v) if isinstance(v, int) else v
    if type_.t == "enum":
        return next((name for name, value in type_.values if value == v), v)
    if type_.t == "message":
        if isinstance(v, dict):
            return message_from_python(messages, _fields(messages, type_.name), v)
        return v
    if type_.t == "list" and type_.item is not None and isinstance(v, list):
        item = type_.item
        return [_from_python(messages, item, x) for x in v]
    return v


def message_from_python(
    messages: Messages, fields: Iterable[Field], value: Mapping[str, object]
) -> dict[str, object]:
    """JSON data of a Python model as a protobuf JSON message (None fields are left out)."""
    out: dict[str, object] = {}
    for field in fields:
        v = value.get(field.name)
        if v is None:
            continue
        out[field.json] = _from_python(messages, field.type, v)
    return out


def response_fields(response: Response) -> list[Field]:
    """Fields of a response message: `result` (1), or `items` (1) and `next_cursor` (2)."""
    if response.kind == "page":
        return [f(1, "items", lst(msg(response.item))), f(2, "next_cursor", STRING, True)]
    return [f(1, "result", response.type, True)] if response.type else []


def _reply(messages: Messages, response: Response, value: object) -> dict[str, object]:
    data = _jsonable(value)
    if response.kind == "page":
        if not isinstance(data, dict):
            return {}
        fields = _fields(messages, response.item)
        items = data.get("items")
        out: dict[str, object] = {
            "items": [
                message_from_python(messages, fields, i) if isinstance(i, dict) else i
                for i in (items if isinstance(items, list) else [])
            ]
        }
        if isinstance(data.get("next_cursor"), str):
            out["nextCursor"] = data["next_cursor"]
        return out
    if response.type is None or data is None:
        return {}
    return {"result": _from_python(messages, response.type, data)}


# ---------------------------------------------------------------------------
# The binary codec (protobuf wire format)
# ---------------------------------------------------------------------------

_TIMESTAMP_FIELDS = (f(1, "seconds", INT64), f(2, "nanos", INT64))
_PACKABLE = frozenset({"int64", "bool", "enum"})


def _varint(value: int) -> bytes:
    v = value & 0xFFFFFFFFFFFFFFFF
    out = bytearray()
    while v > 0x7F:
        out.append((v & 0x7F) | 0x80)
        v >>= 7
    out.append(v)
    return bytes(out)


class _Instant(NamedTuple):
    seconds: int
    nanos: int


def _timestamp_parts(value: str) -> _Instant:
    try:
        moment = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as exc:
        raise ConnectInputError(f"Invalid timestamp {value}") from exc
    fraction = re.search(r"\.(\d+)", re.sub(r"(Z|[+-]\d{2}:\d{2})$", "", value))
    nanos = int((fraction.group(1) if fraction else "").ljust(9, "0")[:9])
    return _Instant(int(moment.timestamp() // 1), nanos)


def _timestamp_text(seconds: int, nanos: int) -> str:
    base = datetime.fromtimestamp(seconds, UTC).replace(tzinfo=None).isoformat()
    if nanos == 0:
        return f"{base}Z"
    digits = str(nanos).rjust(9, "0").rstrip("0")
    width = 3 if len(digits) <= 3 else 6 if len(digits) <= 6 else 9
    return f"{base}.{digits.ljust(width, '0')}Z"


def _encode_value(messages: Messages, out: bytearray, no: int, type_: Type, v: object) -> None:
    def length_delimited(data: bytes) -> None:
        out.extend(_varint((no << 3) | 2))
        out.extend(_varint(len(data)))
        out.extend(data)

    if type_.t == "string":
        length_delimited((v if isinstance(v, str) else json.dumps(v)).encode())
    elif type_.t in ("int64", "bool", "enum"):
        if type_.t == "bool":
            n = 1 if v is True else 0
        elif type_.t == "enum":
            names = [name for name, _ in type_.values]
            n = names.index(v) + 1 if v in names else v if isinstance(v, int) else 0
        else:
            n = int(v) if isinstance(v, int | str) else 0
        out.extend(_varint(no << 3))
        out.extend(_varint(n))
    elif type_.t == "timestamp":
        seconds, nanos = _timestamp_parts(v if isinstance(v, str) else "")
        parts = {"seconds": str(seconds), "nanos": str(nanos)}
        length_delimited(encode_message(messages, _TIMESTAMP_FIELDS, parts))
    elif type_.t == "message":
        fields = _fields(messages, type_.name)
        length_delimited(encode_message(messages, fields, v if isinstance(v, dict) else {}))
    elif type_.t == "list" and type_.item is not None:
        for x in v if isinstance(v, list) else []:
            _encode_value(messages, out, no, type_.item, x)


def encode_message(
    messages: Messages, fields: Iterable[Field], message: Mapping[str, object]
) -> bytes:
    """A protobuf JSON message in the protobuf wire format."""
    out = bytearray()
    for field in fields:
        v = message.get(field.json)
        if v is not None:
            _encode_value(messages, out, field.no, field.type, v)
    return bytes(out)


# google.protobuf.Timestamp: 0001-01-01T00:00:00Z to 9999-12-31T23:59:59.999999999Z.
_MIN_SECONDS = -62135596800
_MAX_SECONDS = 253402300799
# The nesting limit of the protobuf runtimes.
_MAX_DEPTH = 100
_WIRE_TYPE: dict[str, int] = {
    "int64": 0,
    "bool": 0,
    "enum": 0,
    "string": 2,
    "timestamp": 2,
    "message": 2,
}


class _Reader:
    def __init__(self, data: bytes, depth: int) -> None:
        self.data = data
        self.pos = 0
        self.depth = depth

    @property
    def done(self) -> bool:
        return self.pos >= len(self.data)

    def varint(self) -> int:
        result = 0
        for shift in range(0, 64, 7):
            if self.pos >= len(self.data):
                raise ConnectInputError("Truncated message")
            b = self.data[self.pos]
            self.pos += 1
            if shift == 63 and b > 1:
                break
            result |= (b & 0x7F) << shift
            if not b & 0x80:
                return result
        raise ConnectInputError("Invalid varint")

    def take(self, length: int) -> bytes:
        if self.pos + length > len(self.data):
            raise ConnectInputError("Truncated message")
        out = self.data[self.pos : self.pos + length]
        self.pos += length
        return out

    def chunk(self) -> bytes:
        return self.take(self.varint())

    def skip(self, wire_type: int) -> None:
        if wire_type == 0:
            self.varint()
        elif wire_type == 1:
            self.take(8)
        elif wire_type == 2:
            self.chunk()
        elif wire_type == 5:
            self.take(4)
        else:
            raise ConnectInputError(f"Unsupported wire type {wire_type}")


def _signed64(n: int) -> int:
    return n - (1 << 64) if n >= 1 << 63 else n


def _decode_scalar(messages: Messages, type_: Type, r: _Reader) -> object:
    if type_.t == "string":
        try:
            return r.chunk().decode()
        except UnicodeDecodeError as error:
            raise ConnectInputError("Invalid UTF-8 in a string field") from error
    if type_.t == "int64":
        return str(_signed64(r.varint()))
    if type_.t == "bool":
        return r.varint() != 0
    if type_.t == "enum":
        n = r.varint()
        return type_.values[n - 1][0] if 1 <= n <= len(type_.values) else n
    if type_.t == "timestamp":
        t = _decode(messages, _TIMESTAMP_FIELDS, r.chunk(), r.depth + 1)
        seconds, nanos = int(str(t.get("seconds", "0"))), int(str(t.get("nanos", "0")))
        if not (_MIN_SECONDS <= seconds <= _MAX_SECONDS and 0 <= nanos <= 999_999_999):
            raise ConnectInputError("Timestamp out of range")
        return _timestamp_text(seconds, nanos)
    if type_.t == "message":
        return _decode(messages, _fields(messages, type_.name), r.chunk(), r.depth + 1)
    raise ConnectInputError("Nested repeated fields are not supported")


def _expect_wire_type(type_: Type, wire_type: int) -> None:
    if _WIRE_TYPE.get(type_.t) != wire_type:
        raise ConnectInputError(f"Wire type {wire_type} does not match the field")


def decode_message(messages: Messages, fields: Iterable[Field], data: bytes) -> dict[str, object]:
    """A message in the protobuf wire format as protobuf JSON values (unknown fields skipped).

    Raises ConnectInputError for any bytes that are not the message.
    """
    return _decode(messages, fields, data, 0)


def _decode(
    messages: Messages, fields: Iterable[Field], data: bytes, depth: int
) -> dict[str, object]:
    if depth > _MAX_DEPTH:
        raise ConnectInputError("The message is nested too deeply")
    by_number = {field.no: field for field in fields}
    r = _Reader(data, depth)
    out: dict[str, object] = {}
    while not r.done:
        key = r.varint()
        no, wire_type = key >> 3, key & 7
        field = by_number.get(no)
        if field is None:
            r.skip(wire_type)
            continue
        if field.type.t == "list" and field.type.item is not None:
            item = field.type.item
            existing = out.get(field.json)
            items: list[object] = existing if isinstance(existing, list) else []
            if wire_type == 2 and item.t in _PACKABLE:
                packed = _Reader(r.chunk(), depth)
                while not packed.done:
                    items.append(_decode_scalar(messages, item, packed))
            else:
                _expect_wire_type(item, wire_type)
                items.append(_decode_scalar(messages, item, r))
            out[field.json] = items
        else:
            _expect_wire_type(field.type, wire_type)
            out[field.json] = _decode_scalar(messages, field.type, r)
    return out


# ---------------------------------------------------------------------------
# The Connect protocol (unary; JSON and binary codecs) as a WSGI application
# ---------------------------------------------------------------------------

CONNECT_STATUS: dict[str, int] = {
    "canceled": 499,
    "unknown": 500,
    "invalid_argument": 400,
    "deadline_exceeded": 504,
    "not_found": 404,
    "already_exists": 409,
    "permission_denied": 403,
    "resource_exhausted": 429,
    "failed_precondition": 400,
    "aborted": 409,
    "out_of_range": 400,
    "unimplemented": 501,
    "internal": 500,
    "unavailable": 503,
    "data_loss": 500,
    "unauthenticated": 401,
}

_REASONS = {
    200: "OK",
    400: "Bad Request",
    401: "Unauthorized",
    403: "Forbidden",
    404: "Not Found",
    409: "Conflict",
    415: "Unsupported Media Type",
    429: "Too Many Requests",
    499: "Client Closed Request",
    500: "Internal Server Error",
    501: "Not Implemented",
    503: "Service Unavailable",
    504: "Gateway Timeout",
}

StartResponse = Callable[[str, list[tuple[str, str]]], object]
WsgiApp = Callable[[Mapping[str, Any], StartResponse], Iterable[bytes]]


class Executes(Protocol):
    """A use case or query service (`execute(command[, principal])`)."""

    def execute(self, *args: Any) -> Any: ...


class RateDecision(NamedTuple):
    """Whether a request may proceed under its rate limit, and the RateLimit headers to send."""

    allowed: bool
    headers: dict[str, str]


class RateCheck(Protocol):
    """Takes a token for the procedure and caller."""

    def __call__(self, procedure: Procedure, principal: Any, client_ip: str) -> RateDecision: ...


def connect_code(error: Exception, procedure: Procedure) -> str:
    """The Connect code of an error a use case or query raised."""
    if isinstance(error, ValidationError | ConnectInputError):
        return "invalid_argument"
    if isinstance(error, RequestTooLarge):
        return "resource_exhausted"
    code = getattr(error, "code", None)
    if code in procedure.not_found or code == "aggregate_not_found":
        return "not_found"
    if code == "unauthenticated":
        return "unauthenticated"
    if code == "not_authorized":
        return "permission_denied"
    # A repository refusing another tenant's data is a programming error, not the caller's.
    if code == "tenant_mismatch":
        return "internal"
    if code in ("constraint_violation", "invalid_cursor"):
        return "invalid_argument"
    if code == "concurrency_conflict":
        return "aborted"
    if isinstance(code, str):
        return "failed_precondition"
    return "internal"


def _challenge(error: Exception) -> str:
    """RFC 6750 §3: `Bearer`, plus `error="invalid_token"` when the token was rejected."""
    details = getattr(error, "details", None)
    reason = details.get("error") if isinstance(details, Mapping) else None
    if reason == "invalid_token":
        return 'Bearer error="invalid_token"'
    if reason == "missing_tenant":
        return _MISSING_TENANT
    return "Bearer"


_MISSING_TENANT = 'Bearer error="invalid_token", error_description="no active tenant"'


def _error(start: StartResponse, code: str, message: str, headers: dict[str, str]) -> list[bytes]:
    status = CONNECT_STATUS[code]
    body = json.dumps({"code": code, "message": message}).encode()
    out = [*headers.items(), ("Content-Type", "application/json")]
    start(f"{status} {_REASONS.get(status, 'Error')}", out)
    return [body]


class _Read(NamedTuple):
    message: dict[str, object]
    codec: Literal["json", "proto"]


_CONTENT_LENGTH = re.compile(r"[0-9]+")


def _read_message(
    messages: Messages, procedure: Procedure, environ: Mapping[str, Any], max_body_bytes: int
) -> _Read | int:
    """The request message as protobuf JSON values and its codec, or an HTTP status to answer.

    Raises ConnectInputError for bytes that are not the message, RequestTooLarge above the limit.
    """
    try:
        return _decode_request(messages, procedure, environ, max_body_bytes)
    except ValueError as error:  # JSON, UTF-8 and base64 errors of the caller's bytes
        raise ConnectInputError(f"The request message could not be read: {error}") from error


def _decode_request(
    messages: Messages, procedure: Procedure, environ: Mapping[str, Any], max_body_bytes: int
) -> _Read | int:
    method = str(environ.get("REQUEST_METHOD", "GET"))
    if method == "POST":
        content_type = str(environ.get("CONTENT_TYPE", "")).split(";")[0].strip().lower()
        declared = str(environ.get("CONTENT_LENGTH") or "0")
        if not _CONTENT_LENGTH.fullmatch(declared):
            raise ConnectInputError("Invalid Content-Length")
        length = int(declared)
        if length > max_body_bytes:
            raise RequestTooLarge(f"The request body is larger than {max_body_bytes} bytes")
        body: bytes = environ["wsgi.input"].read(length) if length else b""
        if content_type == "application/proto":
            return _Read(decode_message(messages, procedure.request, body), "proto")
        if content_type != "application/json":
            return 415
        data: object = json.loads(body) if body.strip() else {}
        if not isinstance(data, dict):
            raise ConnectInputError("The request message must be a JSON object")
        return _Read(data, "json")
    if method == "GET" and procedure.query:
        query = parse_qs(str(environ.get("QUERY_STRING", "")))
        raw = query.get("message", [""])[0]
        if len(raw) > max_body_bytes:
            raise RequestTooLarge(f"The request message is larger than {max_body_bytes} bytes")
        encoded = query.get("base64", [""])[0] == "1"
        encoding = query.get("encoding", [""])[0]
        raw_bytes = (
            base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4)) if encoded else raw.encode()
        )
        if encoding == "proto":
            return _Read(decode_message(messages, procedure.request, raw_bytes), "proto")
        if encoding != "json":
            raise ConnectInputError("GET requests need encoding=json or proto")
        data = json.loads(raw_bytes) if raw_bytes else {}
        if not isinstance(data, dict):
            raise ConnectInputError("The request message must be a JSON object")
        return _Read(data, "json")
    return 405


def connect_app(
    procedures: Mapping[str, Procedure],
    messages: Messages,
    services: Mapping[str, Executes],
    *,
    base_path: str = "",
    authenticate: Callable[[str | None], Any] | None = None,
    rate_check: RateCheck | None = None,
    on_error: Callable[[Exception], None] | None = None,
    max_body_bytes: int = 1 << 20,
) -> WsgiApp:
    """Serves the Connect protocol (unary rpcs; JSON and binary codecs) as a WSGI application.

    `POST <base_path>/<package>.<Service>/<Method>` with a protobuf JSON (`application/json`) or
    binary (`application/proto`) body, and `GET ?encoding=json|proto&message=` for queries. The
    request message is validated into the rpc's command / input model; the use case or query runs
    with the authenticated principal; the result comes back in the request's codec. Errors answer
    Connect error codes (JSON), with the domain error code in the `ddd-error-code` header.

    The flow is the TypeScript target's (the service plan, docs/13 §2.4): an rpc that needs a
    principal authenticates the caller (no credentials or no active tenant where the rpc needs one:
    `unauthenticated`), then the rate limit applies, all before the body is read; a missing or
    rejected token takes a token of the client IP's bucket. A public rpc is neither authenticated
    nor given the principal. Bodies above `max_body_bytes` (default 1 MiB) answer
    `resource_exhausted`, bytes that are not the message `invalid_argument`.
    """
    report = on_error or (lambda error: _log.exception("Connect handler failed", exc_info=error))

    def app(environ: Mapping[str, Any], start: StartResponse) -> Iterable[bytes]:
        path = str(environ.get("PATH_INFO", ""))
        if base_path and path.startswith(base_path):
            path = path[len(base_path) :]
        procedure = procedures.get(path)
        if procedure is None:
            return _error(start, "unimplemented", f"Unknown procedure {path}", {})
        service = services.get(procedure.service)
        if service is None:
            return _error(start, "unimplemented", f"{path} is not served here", {})
        headers: dict[str, str] = {}
        client_ip = str(environ.get("REMOTE_ADDR", ""))
        try:
            principal: Any = None
            if procedure.principal:
                authorization = environ.get("HTTP_AUTHORIZATION")
                refusal: tuple[str, str] | None = None
                try:
                    if authenticate is not None:
                        principal = authenticate(str(authorization) if authorization else None)
                except Exception as error:
                    if rate_check is None or connect_code(error, procedure) != "unauthenticated":
                        raise
                    allowed, headers = rate_check(procedure, None, client_ip)
                    if allowed:
                        raise
                    return _error(start, "resource_exhausted", "Too many requests", headers)
                if principal is None:
                    refusal = ("Authentication required", "Bearer")
                elif procedure.tenant and getattr(principal, "tenant_id", None) is None:
                    refusal = ("The token has no active tenant", _MISSING_TENANT)
                if refusal is not None:
                    if rate_check is not None:
                        allowed, headers = rate_check(procedure, None, client_ip)
                        if not allowed:
                            return _error(start, "resource_exhausted", "Too many requests", headers)
                    headers["WWW-Authenticate"] = refusal[1]
                    headers["ddd-error-code"] = "unauthenticated"
                    return _error(start, "unauthenticated", refusal[0], headers)
            if rate_check is not None:
                allowed, headers = rate_check(procedure, principal, client_ip)
                if not allowed:
                    return _error(start, "resource_exhausted", "Too many requests", headers)
            read = _read_message(messages, procedure, environ, max_body_bytes)
            if read == 415:
                accept = "application/json, application/proto"
                start("415 Unsupported Media Type", [("Accept-Post", accept)])
                return [b""]
            if isinstance(read, int):
                allow = "GET, POST" if procedure.query else "POST"
                return _error(start, "unimplemented", "Method not allowed", {"Allow": allow})
            message, codec = read
            data = message_to_python(messages, procedure.request, message)
            command = procedure.input.model_validate(data)
            value = (
                service.execute(command, principal)
                if procedure.principal
                else service.execute(command)
            )
        except Exception as error:  # every failure becomes a Connect error
            code = connect_code(error, procedure)
            if code == "internal":
                report(error)
                return _error(start, code, "Internal server error", headers)
            domain_code = getattr(error, "code", None)
            if isinstance(domain_code, str):
                headers["ddd-error-code"] = domain_code
            if code == "unauthenticated":
                headers["WWW-Authenticate"] = _challenge(error)
            text = getattr(error, "message", None)
            return _error(start, code, text if isinstance(text, str) else str(error), headers)
        reply = _reply(messages, procedure.response, value)
        if codec == "proto":
            body = encode_message(messages, response_fields(procedure.response), reply)
            start("200 OK", [*headers.items(), ("Content-Type", "application/proto")])
            return [body]
        start("200 OK", [*headers.items(), ("Content-Type", "application/json")])
        return [json.dumps(reply).encode()]

    return app
