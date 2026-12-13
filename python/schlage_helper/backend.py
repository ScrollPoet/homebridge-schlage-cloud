"""The boundary between the helper runtime and pyschlage.

The service talks to a Backend. ``load_backend()`` returns:

- ``PyschlageBackend`` when pyschlage is installed and imports cleanly
  (``hello`` reports backend "available");
- ``UnavailableBackend`` otherwise ("unavailable"; every cloud method fails
  with ``backend_unavailable``).

pyschlage is imported only inside ``load_backend()`` and the backend's
methods, never at module import, so the helper's own modules stay importable
(and testable) without any cloud library installed.

Commands are disabled in the backend until milestone M5a: ``write_locked``
raises ``CommandsDisabledError`` without touching the lock object. The
service never reaches it today, because the device-type allowlist is empty
and every ``set_locked`` is refused before the write.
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


class CommandsDisabledError(RuntimeError):
    """Raised by PyschlageBackend.write_locked until commands are enabled (M5a)."""


class UnavailableBackend:
    """Backend used when pyschlage is missing or fails to import."""

    available = False

    def __init__(self, pyschlage_version: str | None) -> None:
        self.pyschlage_version = pyschlage_version

    def login(self, username: str, password: str) -> None:
        raise ModuleNotFoundError("pyschlage backend unavailable")

    def fetch_locks(self) -> list[object]:
        raise ModuleNotFoundError("pyschlage backend unavailable")

    def write_locked(self, lock: object, locked: bool) -> None:
        raise ModuleNotFoundError("pyschlage backend unavailable")


class PyschlageBackend:
    """Thin adapter over pyschlage's synchronous API. Read-only until M5a.

    - ``login``: ``Auth(username, password)``, then an explicit
      ``authenticate()``, then a new ``Schlage`` client. The previous client
      is replaced only if the new login succeeds.
    - ``fetch_locks``: one ``Schlage.locks()`` call (one HTTP request for all
      locks; access codes are not requested).
    """

    available = True

    def __init__(self, pyschlage_version: str | None) -> None:
        self.pyschlage_version = pyschlage_version
        self._api: object | None = None

    def login(self, username: str, password: str) -> None:
        import pyschlage

        auth = pyschlage.Auth(username, password)
        auth.authenticate()
        self._api = pyschlage.Schlage(auth)

    def fetch_locks(self) -> list[object]:
        if self._api is None:
            from pyschlage.exceptions import NotAuthenticatedError

            raise NotAuthenticatedError("login required")
        return list(self._api.locks())  # type: ignore[attr-defined]

    def write_locked(self, lock: object, locked: bool) -> None:
        raise CommandsDisabledError("lock and unlock commands are disabled until M5a")


def installed_version(distribution: str) -> str | None:
    try:
        return metadata.version(distribution)
    except metadata.PackageNotFoundError:
        return None


def load_backend() -> Backend:
    version = installed_version("pyschlage")
    if version is None:
        return UnavailableBackend(None)
    try:
        import pyschlage  # noqa: F401
    except Exception:  # noqa: BLE001 - installed but broken (e.g. a native wheel fails to load)
        return UnavailableBackend(version)
    return PyschlageBackend(version)
