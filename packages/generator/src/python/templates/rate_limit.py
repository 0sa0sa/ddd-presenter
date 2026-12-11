from __future__ import annotations

import math
import threading
import time
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass
from typing import Literal, NamedTuple, Protocol

__all__ = [
    "BucketState",
    "InMemoryRateLimitStore",
    "RateLimit",
    "RateLimitDecision",
    "RateLimitStore",
    "RateLimiter",
    "TokenStep",
    "rate_limit_headers",
    "take_token",
]


@dataclass(frozen=True)
class RateLimit:
    """Rate limit of an endpoint (`rate_limit` in the model): a token bucket.

    The bucket holds `requests` tokens and refills them evenly over `window_seconds`, counted per
    principal, per client IP or for every caller together (`by`). `name` names the policy in the
    RateLimit headers.
    """

    name: str
    requests: int
    window_seconds: int
    by: Literal["principal", "ip", "global", "tenant"]


@dataclass(frozen=True)
class BucketState:
    """A bucket as a store keeps it: the tokens left at `updated_at` (seconds since the epoch)."""

    tokens: float
    updated_at: float


@dataclass(frozen=True)
class RateLimitDecision:
    """The answer for one request."""

    allowed: bool
    remaining: int
    """Whole tokens left after this request."""
    retry_after: int
    """Seconds until the next token (0 when allowed): the `Retry-After` of a 429."""
    reset: int
    """Seconds until the bucket is full again."""


class TokenStep(NamedTuple):
    """The bucket after a request and the answer for it."""

    state: BucketState
    decision: RateLimitDecision


def take_token(state: BucketState | None, limit: RateLimit, now: float) -> TokenStep:
    """One token-bucket step, pure: refill `state` for the time since saved, then take a token.

    Store implementations (Redis, a database row) run exactly this on the stored state, atomically
    per key.
    """
    capacity = limit.requests
    per_second = limit.requests / limit.window_seconds
    if state is None:
        available = float(capacity)
    else:
        available = min(capacity, state.tokens + max(0.0, now - state.updated_at) * per_second)
    allowed = available >= 1
    tokens = available - 1 if allowed else available
    decision = RateLimitDecision(
        allowed=allowed,
        remaining=math.floor(tokens),
        retry_after=0 if allowed else math.ceil((1 - tokens) / per_second),
        reset=math.ceil((capacity - tokens) / per_second),
    )
    return TokenStep(BucketState(tokens=tokens, updated_at=now), decision)


class RateLimitStore(Protocol):
    """Where buckets live. `consume` must be atomic per key (two requests never take one token)."""

    def consume(self, key: str, limit: RateLimit, now: float) -> RateLimitDecision: ...


class InMemoryRateLimitStore:
    """Buckets in a dict of this process, guarded by a lock (one process only).

    At most `max_keys` buckets are kept: above that the least recently used one is forgotten
    (it comes back full), so memory and the work per request stay bounded when every request
    brings a new key. Several processes or hosts need a shared store, e.g. Redis running
    `take_token` in a Lua script.
    """

    def __init__(self, max_keys: int = 10_000) -> None:
        self._buckets: OrderedDict[str, BucketState] = OrderedDict()
        self._max_keys = max_keys
        self._lock = threading.Lock()

    def consume(self, key: str, limit: RateLimit, now: float) -> RateLimitDecision:
        with self._lock:
            state, decision = take_token(self._buckets.get(key), limit, now)
            self._buckets[key] = state
            self._buckets.move_to_end(key)
            if len(self._buckets) > self._max_keys:
                self._buckets.popitem(last=False)
            return decision


class RateLimiter:
    """Takes tokens from a store; `clock` is injectable so tests can move time."""

    def __init__(
        self, store: RateLimitStore | None = None, clock: Callable[[], float] = time.time
    ) -> None:
        self._store: RateLimitStore = store if store is not None else InMemoryRateLimitStore()
        self._clock = clock

    def consume(self, limit: RateLimit, subject: str) -> RateLimitDecision:
        """Takes a token of `limit` for `subject` (a principal id, a client IP or "*")."""
        key = f"{limit.name}\x00{limit.by}\x00{subject}"
        return self._store.consume(key, limit, self._clock())


def rate_limit_headers(limit: RateLimit, decision: RateLimitDecision) -> dict[str, str]:
    """The IETF RateLimit header fields (draft-ietf-httpapi-ratelimit-headers).

    `RateLimit-Policy: "name";q=5;w=60` and `RateLimit: "name";r=4;t=12`, plus `Retry-After`
    (RFC 9110 §10.2.3) when the request is refused.
    """
    window = decision.reset if decision.allowed else decision.retry_after
    headers = {
        "RateLimit-Policy": f'"{limit.name}";q={limit.requests};w={limit.window_seconds}',
        "RateLimit": f'"{limit.name}";r={decision.remaining};t={window}',
    }
    if not decision.allowed:
        headers["Retry-After"] = str(decision.retry_after)
    return headers
