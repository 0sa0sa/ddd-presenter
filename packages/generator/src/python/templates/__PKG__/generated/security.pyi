# What authentication.py needs from the model-specific `generated/security.py`, so that the
# template type-checks on its own. The real module is checked in the generated examples.
from collections.abc import Mapping
from typing import Final

from _runtime import DomainError, DomainModel

JWT_ISSUER: Final[str | None]
JWT_AUDIENCE: Final[str | None]
JWT_ALGORITHMS: Final[tuple[str, ...]]
JWT_LEEWAY: Final[int]

class Principal(DomainModel):
    id: str

class Unauthenticated(DomainError): ...

def principal_from_claims(claims: Mapping[str, object]) -> Principal | None: ...
