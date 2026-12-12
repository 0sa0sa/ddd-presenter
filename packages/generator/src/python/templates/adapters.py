from __future__ import annotations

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
