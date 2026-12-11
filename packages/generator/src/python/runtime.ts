/**
 * Shared base classes emitted once per generated package. Plain Pydantic v2 + stdlib,
 * so customers do not depend on a DDD Presenter runtime library.
 */
export const RUNTIME_PY = `from __future__ import annotations

import hashlib
import json
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass
from decimal import Decimal
from typing import Any, ClassVar, Generic, Self, TypeAlias, TypeVar

from pydantic import (
    BaseModel,
    ConfigDict,
    ModelWrapValidatorHandler,
    TypeAdapter,
    ValidationError,
    model_validator,
)
from pydantic_core import ErrorDetails

__all__ = [
    "AggregateNotFound",
    "AggregateRoot",
    "ConstraintViolation",
    "DomainError",
    "DomainEvent",
    "DomainModel",
    "Entity",
    "EventHandler",
    "IdempotencyKeyReused",
    "StateGuard",
    "Transition",
    "ValueObject",
    "command_sha256",
    "dispatch",
    "divide",
    "idempotency_key",
    "parse_with",
]


class DomainError(Exception):
    """Base class of all domain errors.

    \`message\` is safe to show to end users; \`details\` is internal diagnostic data.
    Domain errors never depend on HTTP or web framework types.
    """

    code: ClassVar[str] = "domain_error"
    default_message: ClassVar[str] = "A domain rule was violated"

    def __init__(self, message: str | None = None, **details: object) -> None:
        self.message = message or self.default_message
        self.details: dict[str, object] = details
        super().__init__(self.message)

    def __repr__(self) -> str:
        return (
            f"{type(self).__name__}(code={self.code!r}, message={self.message!r}, "
            f"details={self.details!r})"
        )


class ConstraintViolation(DomainError):
    """A field constraint (type, length, range, pattern, ...) was violated.

    \`details["errors"]\` holds Pydantic's error list; the \`ValidationError\` is kept as \`__cause__\`.
    """

    code = "constraint_violation"
    default_message = "A field constraint was violated"


class AggregateNotFound(DomainError):
    """Raised by a use case when a load step finds nothing and no specific error is declared."""

    code = "aggregate_not_found"
    default_message = "The requested aggregate does not exist"


class IdempotencyKeyReused(DomainError):
    """An idempotency key that already succeeded came back with another command."""

    code = "idempotency_key_reused"
    default_message = "This idempotency key was already used for another request"


def idempotency_key(*parts: object) -> str:
    """The key an idempotent use case records under: its scope (e.g. the caller) and the
    command's key, JSON-encoded so that no separator inside a part can make two keys equal."""
    return json.dumps([str(part) for part in parts], ensure_ascii=False)


def command_sha256(command: BaseModel) -> str:
    """What a recorded result is bound to: a repeated key must come with the same command."""
    return hashlib.sha256(command.model_dump_json().encode()).hexdigest()


def divide(dividend: Decimal | int, divisor: Decimal | int) -> Decimal:
    """The model's \`/\`: a Decimal quotient. Dividing by zero is a ConstraintViolation (the proofs
    treat it as one), not Python's undeclared DivisionByZero or InvalidOperation."""
    if divisor == 0:
        raise ConstraintViolation("Division by zero")
    return Decimal(dividend) / divisor


def _constraint_violation(subject: str, exc: ValidationError) -> ConstraintViolation:
    errors = exc.errors(include_url=False, include_input=False)
    return ConstraintViolation(f"{subject}: {_describe(errors)}", model=subject, errors=errors)


def _describe(errors: Sequence[ErrorDetails]) -> str:
    return "; ".join(
        f"{'.'.join(str(p) for p in e['loc']) or '(root)'}: {e['msg']}" for e in errors
    )


class DomainModel(BaseModel):
    """Immutable Pydantic model whose validation failures surface as \`ConstraintViolation\`.

    Every way of making a new state validates it: the constructor, \`model_validate\`,
    \`model_copy(update=...)\` and \`_replace\`. Only \`model_construct\` skips validation (Pydantic's
    escape hatch for data that is already known to be valid).
    """

    model_config = ConfigDict(frozen=True, extra="forbid", validate_default=True)

    @model_validator(mode="wrap")
    @classmethod
    def _constraint_errors_as_domain_errors(
        cls, data: Any, handler: ModelWrapValidatorHandler[Self]
    ) -> Self:
        try:
            return handler(data)
        except ValidationError as exc:
            raise _constraint_violation(cls.__name__, exc) from exc

    def model_copy(self, *, update: Mapping[str, Any] | None = None, deep: bool = False) -> Self:
        """Copy of this model; with \`update\`, the copy is validated like a new instance.

        Pydantic's own \`model_copy(update=...)\` does not validate, which would let field
        constraints, normalization and invariants be bypassed. Raises \`ConstraintViolation\` or the
        declared domain error instead.
        """
        copied = super().model_copy(deep=deep)
        return copied._replace(**update) if update else copied

    def _replace(self, **changes: object) -> Self:
        """Build a candidate state; constraints and construct-time invariants run on it."""
        data = {name: getattr(self, name) for name in type(self).model_fields}
        data.update(changes)
        return type(self).model_validate(data)


class ValueObject(DomainModel):
    """Compared by value; immutable."""


class Entity(DomainModel):
    """Compared by identity; state changes go through named operations that return new instances."""

    identity_field: ClassVar[str] = "id"

    @property
    def identity(self) -> object:
        return getattr(self, self.identity_field)

    def __eq__(self, other: object) -> bool:
        if type(other) is not type(self):
            return NotImplemented
        assert isinstance(other, Entity)
        return bool(self.identity == other.identity)

    def __hash__(self) -> int:
        return hash((type(self).__name__, self.identity))

    def same_state_as(self, other: Self) -> bool:
        """Full structural comparison (identity equality ignores the other fields)."""
        return self.model_dump() == other.model_dump()


class AggregateRoot(Entity):
    """Consistency boundary. Only the root is loaded and saved through a repository."""


class DomainEvent(DomainModel):
    """Something that happened in the domain. Immutable payload.

    Each generated event has an \`event_type\` field ("<Context>.<Event>") that tags its
    serialized form; \`parse_event\` in the context's events module rebuilds the right class.
    """


T = TypeVar("T")


def parse_with(adapter: TypeAdapter[T], data: object, subject: str) -> T:
    """Validates \`data\` with \`adapter\`; failures raise \`ConstraintViolation\` (as models do)."""
    try:
        return adapter.validate_python(data)
    except ValidationError as exc:
        raise _constraint_violation(subject, exc) from exc


EventHandler: TypeAlias = Callable[[DomainEvent], None]
"""Reacts to a domain event, e.g. a generated policy (see \`subscriptions()\` in policies.py)."""


def dispatch(
    subscriptions: Mapping[type[DomainEvent], Sequence[EventHandler]], events: Iterable[DomainEvent]
) -> None:
    """Minimal in-process event bus: runs the handlers subscribed to each event's exact type,
    in order.

    Production buses (outbox, message broker) call the same handlers; this helper is for tests
    and simple apps.
    """
    for event in events:
        for handler in subscriptions.get(type(event), ()):
            handler(event)


A = TypeVar("A", bound=AggregateRoot)


@dataclass(frozen=True, slots=True)
class Transition(Generic[A]):
    """Result of a factory or operation: the new aggregate state plus the events it emitted."""

    aggregate: A
    events: tuple[DomainEvent, ...] = ()


@dataclass(frozen=True, slots=True)
class StateGuard:
    """A named condition evaluated at a specific moment.

    \`checks()\` answers the question; \`assert_holds()\` raises the declared domain error.
    (\`assert\` is a Python keyword, hence the name.)
    """

    name: str
    holds: bool
    error: Callable[[], DomainError]

    def checks(self) -> bool:
        return self.holds

    def assert_holds(self) -> None:
        if not self.holds:
            raise self.error()

    def __bool__(self) -> bool:
        raise TypeError(
            f"Use {self.name}(...).checks() or .assert_holds() "
            "instead of truth-testing a StateGuard"
        )
`;

export const ADAPTERS_PY = `from __future__ import annotations

from datetime import UTC, datetime
from uuid import UUID, uuid4

__all__ = ["RandomIds", "SystemClock"]


class SystemClock:
    """Clock backed by the system time. Always returns an aware UTC datetime."""

    def now(self) -> datetime:
        return datetime.now(UTC)


class RandomIds:
    """IdGenerator producing random UUID4 identities."""

    def new_id(self) -> UUID:
        return uuid4()
`;
