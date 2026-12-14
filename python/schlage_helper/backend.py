"""The boundary between the helper runtime and pyschlage.

The service talks to a Backend. ``load_backend()`` returns:

- ``PyschlageBackend`` when pyschlage is installed and imports cleanly
  (``hello`` reports backend "available");
- ``UnavailableBackend`` otherwise ("unavailable"; every cloud method fails
  with ``backend_unavailable``).

pyschlage is imported only inside ``load_backend()`` and the backend's
methods, never at module import, so the helper's own modules stay importable
(and testable) without any cloud library installed.

M5a (lock-only): ``write_locked`` locks, and nothing else.

- ``locked=False`` raises ``UnlockDisabledError`` before touching the object.
  The policy already refuses every unlock; this is the second helper layer.
- A device type outside ``policy.COMMAND_ALLOWLIST`` raises
  ``CommandsDisabledError`` before touching the object. The only allowlisted
  type, ``be489wifi``, takes pyschlage's Wi-Fi path: one
  ``PUT devices/{id}`` with ``{"attributes": {"lockState": 1}}``.
- ``lock.lock()`` is called exactly once. pyschlage writes the PUT reply back
  into the object; the service discards the object without reading it.
"""

from __future__ import annotations

from importlib import metadata
from typing import Protocol


class Backend(Protocol):
    """What the service needs from a cloud backend.

    ``fetch_locks`` makes one cloud read and returns fresh Lock-like objects
    (see mapping.py). ``write_locked`` calls ``lock()`` on one of those
    objects (M5a: never ``unlock()``); whatever the write reports back is
    ignored.
    """

    available: bool
    pyschlage_version: str | None

    def login(self, username: str, password: str) -> None: ...

    def fetch_locks(self) -> list[object]: ...

    def write_locked(self, lock: object, locked: bool) -> None: ...


class CommandsDisabledError(RuntimeError):
    """Raised by PyschlageBackend.write_locked for a device type outside the allowlist."""


class UnlockDisabledError(RuntimeError):
    """Raised by PyschlageBackend.write_locked for any unlock (M5a). Nothing is sent."""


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
    """Thin adapter over pyschlage's synchronous API. Lock-only commands (M5a).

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
        from .policy import COMMAND_ALLOWLIST

        if locked is not True:
            raise UnlockDisabledError("unlock is not available in this version")
        device_type = getattr(lock, "device_type", None)
        normalized = device_type.strip().lower() if isinstance(device_type, str) else ""
        if normalized not in COMMAND_ALLOWLIST:
            raise CommandsDisabledError("device type is not allowlisted for commands")
        lock.lock()  # type: ignore[attr-defined]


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
