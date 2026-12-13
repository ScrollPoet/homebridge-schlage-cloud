"""The boundary between the helper runtime and pyschlage.

The service talks to a Backend. In M1.2 the only production backend is
``UnavailableBackend``: the real pyschlage backend arrives in M2b. Loading
never imports pyschlage; it only asks the package metadata whether pyschlage
is installed, so ``hello`` can report the version.
"""

from __future__ import annotations

from importlib import metadata
from typing import Protocol


class Backend(Protocol):
    """What the service needs from a cloud backend.

    ``fetch_locks`` makes one cloud read and returns fresh Lock-like objects
    (see mapping.py). ``write_locked`` calls ``lock()`` or ``unlock()`` on one
    of those objects; whatever the write reports back is ignored.
    """

    available: bool
    pyschlage_version: str | None

    def login(self, username: str, password: str) -> None: ...

    def fetch_locks(self) -> list[object]: ...

    def write_locked(self, lock: object, locked: bool) -> None: ...


class UnavailableBackend:
    """Backend used when pyschlage is missing (or, until M2b, always)."""

    available = False

    def __init__(self, pyschlage_version: str | None) -> None:
        self.pyschlage_version = pyschlage_version

    def login(self, username: str, password: str) -> None:
        raise ModuleNotFoundError("pyschlage backend unavailable")

    def fetch_locks(self) -> list[object]:
        raise ModuleNotFoundError("pyschlage backend unavailable")

    def write_locked(self, lock: object, locked: bool) -> None:
        raise ModuleNotFoundError("pyschlage backend unavailable")


def installed_version(distribution: str) -> str | None:
    try:
        return metadata.version(distribution)
    except metadata.PackageNotFoundError:
        return None


def load_backend() -> Backend:
    return UnavailableBackend(installed_version("pyschlage"))
