"""The boundary between the helper runtime and pyschlage.

The service talks to a Backend. ``load_backend()`` returns:

- ``PyschlageBackend`` when pyschlage is installed and imports cleanly
  (``hello`` reports backend "available");
- ``UnavailableBackend`` otherwise ("unavailable"; every cloud method fails
  with ``backend_unavailable``).

pyschlage is imported only inside ``load_backend()`` and the backend's
methods, never at module import, so the helper's own modules stay importable
(and testable) without any cloud library installed.

Commands (M5a lock, M5b unlock behind an opt-in): ``write_locked`` calls
``lock()`` or ``unlock()`` exactly once, after its own guards.

- ``locked`` must be a bool, else ``TypeError`` before anything happens.
- An unlock (``locked is False``) raises ``UnlockDisabledError`` before
  touching the object unless the backend was **constructed** with
  ``unlock_enabled=True`` (the helper's ``--unlock-enabled`` spawn flag) and
  the call passes ``allow_unlock=True`` (keyword-only, no default). This is
  the fourth of four independent unlock refusals.
- A device type outside ``policy.COMMAND_ALLOWLIST`` raises
  ``CommandsDisabledError`` before touching the object. The allowlisted
  types, ``be489wifi``, ``be489wifi2``, ``be499wifi2``, ``be889wifi`` and
  ``be459wifi``, take pyschlage's Wi-Fi path: one
  ``PUT devices/{id}`` with ``{"attributes": {"lockState": 1}}`` (lock) or
  ``{"attributes": {"lockState": 0}}`` (unlock).
- pyschlage writes the PUT reply back into the object; the service discards
  the object without reading it.
"""

from __future__ import annotations

from dataclasses import dataclass
from importlib import metadata
from typing import Protocol


@dataclass(frozen=True)
class FetchResult:
    """One cloud read of all locks."""

    locks: list[object]
    """Fresh Lock-like objects (see mapping.py)."""

    unreadable: tuple[str, ...] = ()
    """For each record that could not be read, the exception's class name. Never its text."""

    server_date: str | None = None
    """The reply's HTTP ``Date`` header, if any."""


class Backend(Protocol):
    """What the service needs from a cloud backend.

    ``fetch_locks`` makes one cloud read. ``write_locked`` calls ``lock()`` or, only when every
    guard allows it, ``unlock()`` on one of those objects; whatever the write
    reports back is ignored.
    """

    available: bool
    pyschlage_version: str | None

    def login(self, username: str, password: str) -> None: ...

    def fetch_locks(self) -> FetchResult: ...

    def write_locked(self, lock: object, locked: bool, *, allow_unlock: bool) -> None: ...


class CommandsDisabledError(RuntimeError):
    """Raised by PyschlageBackend.write_locked for a device type outside the allowlist."""


class UnlockDisabledError(RuntimeError):
    """Raised by PyschlageBackend.write_locked for an unlock that is not opted in. Nothing is sent."""


class UnavailableBackend:
    """Backend used when pyschlage is missing or fails to import."""

    available = False

    def __init__(self, pyschlage_version: str | None) -> None:
        self.pyschlage_version = pyschlage_version

    def login(self, username: str, password: str) -> None:
        raise ModuleNotFoundError("pyschlage backend unavailable")

    def fetch_locks(self) -> FetchResult:
        raise ModuleNotFoundError("pyschlage backend unavailable")

    def write_locked(self, lock: object, locked: bool, *, allow_unlock: bool) -> None:
        raise ModuleNotFoundError("pyschlage backend unavailable")


class PyschlageBackend:
    """Thin adapter over pyschlage's synchronous API.

    - ``login``: ``Auth(username, password)``, then an explicit
      ``authenticate()``. The previous session is replaced only if the new
      login succeeds.
    - ``fetch_locks``: the one HTTP request ``Schlage.locks()`` makes (access
      codes are not requested), then ``Lock.from_json`` per record. Unlike
      ``Schlage.locks()``, one bad record does not lose the good ones. If every
      record is bad, the read fails: a changed cloud format must not look like
      an empty account. This uses parts pyschlage marks private; the version is
      pinned, and a real-class test compares the result with ``Schlage.locks()``.
    """

    available = True

    def __init__(self, pyschlage_version: str | None, *, unlock_enabled: bool = False) -> None:
        self.pyschlage_version = pyschlage_version
        # Only the bool True opts in; anything else leaves unlock refused.
        self._unlock_enabled = unlock_enabled is True
        self._auth: object | None = None

    def login(self, username: str, password: str) -> None:
        import pyschlage

        auth = pyschlage.Auth(username, password)
        auth.authenticate()
        self._auth = auth

    def fetch_locks(self) -> FetchResult:
        if self._auth is None:
            from pyschlage.exceptions import NotAuthenticatedError

            raise NotAuthenticatedError("login required")
        from pyschlage import request
        from pyschlage.common import send
        from pyschlage.lock import Lock

        response = send(self._auth, request.get_locks())  # type: ignore[arg-type]
        locks: list[object] = []
        unreadable: list[str] = []
        error: Exception | None = None
        for record in response.json():
            try:
                locks.append(Lock.from_json(self._auth, record))  # type: ignore[arg-type]
            except Exception as exc:  # noqa: BLE001 - any shape the library does not expect
                unreadable.append(type(exc).__name__)
                error = exc
        if error is not None and not locks:
            raise error
        return FetchResult(locks, tuple(unreadable), response.headers.get("Date"))

    def write_locked(self, lock: object, locked: bool, *, allow_unlock: bool) -> None:
        from .policy import COMMAND_ALLOWLIST

        if type(locked) is not bool:
            raise TypeError("locked must be a bool")
        if locked is False and not (self._unlock_enabled and allow_unlock is True):
            raise UnlockDisabledError("unlock is not enabled")
        device_type = getattr(lock, "device_type", None)
        normalized = device_type.strip().lower() if isinstance(device_type, str) else ""
        if normalized not in COMMAND_ALLOWLIST:
            raise CommandsDisabledError("device type is not allowlisted for commands")
        if locked:
            lock.lock()  # type: ignore[attr-defined]
        else:
            lock.unlock()  # type: ignore[attr-defined]


def installed_version(distribution: str) -> str | None:
    try:
        return metadata.version(distribution)
    except metadata.PackageNotFoundError:
        return None


def load_backend(*, unlock_enabled: bool = False) -> Backend:
    version = installed_version("pyschlage")
    if version is None:
        return UnavailableBackend(None)
    try:
        import pyschlage  # noqa: F401
    except Exception:  # noqa: BLE001 - installed but broken (e.g. a native wheel fails to load)
        return UnavailableBackend(version)
    return PyschlageBackend(version, unlock_enabled=unlock_enabled)
