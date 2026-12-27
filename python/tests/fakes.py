"""Synthetic stand-ins for pyschlage objects and third-party exceptions.

Every value here is invented. Nothing comes from a real account or lock.

FakeLock exposes the attribute names of pyschlage 2026.11.2's ``Lock``
(``pyschlage.lock.LockFields``) plus ``get_diagnostics()``. The fake
exception classes carry the real modules' qualified names and the same
inheritance, but they are not registered in ``sys.modules``: importing
pyschlage, requests or boto3 still fails. M2a re-checks every name and base
class against the installed libraries.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import IntEnum
from typing import Any

# --- Planted secrets: tests assert these never appear in helper output. ---
# Contains spaces on purpose: it must be unique enough to search for, but not
# shaped like a real key, so the gitleaks pre-commit hook has nothing to flag.
PLANTED_SECRET = "planted secret marker q7Zx93"
PLANTED_EMAIL = "planted.user@example.invalid"
PLANTED_PASSWORD = "Planted-Pass-w0rd!"
PLANTED_TOKEN = "eyJplantedheader.eyJplantedpayload.plantedsignature"
PLANTED = (PLANTED_SECRET, PLANTED_EMAIL, PLANTED_PASSWORD, PLANTED_TOKEN)

SYNTHETIC_DEVICE_ID = "00000000-0000-4000-8000-00000000a001"


# --- Enums: same member names and values as pyschlage.device. ---
class BatteryState(IntEnum):
    UNKNOWN = -1
    NORMAL = 0
    LOW = 1
    CRITICALLY_LOW = 2


class DoorState(IntEnum):
    UNKNOWN = 0
    OPEN = 1
    CLOSED = 2
    FAULTY = 3


class OperatingMode(IntEnum):
    UNKNOWN = 0
    SCHLAGE = 1
    HOMEKIT = 2
    SIMULTANEOUS = 3


# Raw lockState values documented by pyschlage 2026.11.2.
RAW_LOCK_STATES = {
    "INVALID": -1,
    "UNLOCKED": 0,
    "LOCKED": 1,
    "JAMMED": 2,
    "UNKNOWN": 3,
    "MOTOR_JAMMED": 4,
    "PASSAGE_MODE": 5,
    "DEADLOCKED": 6,
}


def parse_lock_state(raw: int | None) -> tuple[bool | None, bool | None]:
    """Mirror of pyschlage.lock._parse_lock_state (2026.11.2)."""
    locked_states, unlocked_states, jammed_states = (1, 6), (0, 5), (2, 4)
    if raw in locked_states + unlocked_states + jammed_states:
        return raw in locked_states, raw in jammed_states
    return None, None


@dataclass
class FakeLockStateMetadata:
    action_type: str
    uuid: str | None = None
    name: str | None = None


@dataclass
class FakeLock:
    device_id: str = SYNTHETIC_DEVICE_ID
    device_type: str = "be489wifi"
    name: str = "Synthetic Front Door"
    model_name: str = "BE000XX0 000"
    connected: bool = True
    battery_level: int | None = 87
    battery_voltage: int | None = 6100
    is_locked: bool | None = True
    is_jammed: bool | None = False
    lock_state_metadata: FakeLockStateMetadata | None = None
    beeper_enabled: bool = False
    lock_and_leave_enabled: bool = False
    auto_lock_time: int = 0
    firmware_version: str | None = "10.00.00000000"
    ble_firmware_version: str | None = None
    wifi_firmware_version: str | None = None
    keypad_firmware_version: str | None = None
    mac_address: str | None = "02:00:5e:10:00:01"
    serial_number: str | None = PLANTED_SECRET
    manufacturer_name: str | None = "Synthetic"
    access_code_length: int | None = 4
    max_user_codes: int | None = 100
    battery_low_state: BatteryState | None = BatteryState.NORMAL
    door_state: DoorState | None = None
    alarm_mode: Any = None
    alarm_sensitivity: int | None = None
    operating_mode: OperatingMode | None = OperatingMode.SCHLAGE
    supported_features: Any = None
    users: dict[str, Any] = field(default_factory=lambda: {"u1": PLANTED_EMAIL})
    _cat: str = PLANTED_TOKEN
    diagnostics: dict[str, Any] = field(default_factory=dict)
    diagnostics_error: Exception | None = None

    def get_diagnostics(self) -> dict[str, Any]:
        if self.diagnostics_error is not None:
            raise self.diagnostics_error
        return dict(self.diagnostics)


def diagnostics(last_talked: Any = None, connectivity_updated: Any = None,
                deep_query_minutes: Any = None) -> dict[str, Any]:
    """A diagnostics dict shaped like pyschlage's redacted output."""
    attributes: dict[str, Any] = {"macAddress": "<REDACTED>", "CAT": "<REDACTED>"}
    if last_talked is not None:
        attributes["lastTalkedTime"] = last_talked
    if deep_query_minutes is not None:
        attributes["periodicDeepQueryTimeSetting"] = deep_query_minutes
    diag: dict[str, Any] = {"attributes": attributes, "CAT": "<REDACTED>"}
    if connectivity_updated is not None:
        diag["connectivityUpdated"] = connectivity_updated
    return diag


def make_lock(raw_lock_state: int | None = 1, **overrides: Any) -> FakeLock:
    is_locked, is_jammed = parse_lock_state(raw_lock_state)
    values: dict[str, Any] = {"is_locked": is_locked, "is_jammed": is_jammed}
    values.setdefault("diagnostics", diagnostics("2026-12-12T20:00:00.000Z"))
    values.update(overrides)
    return FakeLock(**values)


# --- Fake exception classes with real qualified names. ---
def _exc(module: str, name: str, bases: tuple[type, ...], ns: dict[str, Any] | None = None) -> type:
    return type(name, bases, {"__module__": module, "__qualname__": name, **(ns or {})})


# pyschlage.exceptions
def _unknown_init(self, *args, status_code=None):
    Exception.__init__(self, *args)
    self.status_code = status_code


SchlageError = _exc("pyschlage.exceptions", "Error", (Exception,))
NotAuthenticatedError = _exc("pyschlage.exceptions", "NotAuthenticatedError", (SchlageError,))
NotAuthorizedError = _exc("pyschlage.exceptions", "NotAuthorizedError", (SchlageError,))
UnknownError = _exc("pyschlage.exceptions", "UnknownError", (SchlageError,),
                    {"__init__": _unknown_init})

# pycognito.exceptions
WarrantException = _exc("pycognito.exceptions", "WarrantException", (Exception,))
ForceChangePasswordException = _exc("pycognito.exceptions", "ForceChangePasswordException", (WarrantException,))
TokenVerificationException = _exc("pycognito.exceptions", "TokenVerificationException", (WarrantException,))
MFAChallengeException = _exc("pycognito.exceptions", "MFAChallengeException", (WarrantException,))
SoftwareTokenMFAChallengeException = _exc(
    "pycognito.exceptions", "SoftwareTokenMFAChallengeException", (MFAChallengeException,))
SMSMFAChallengeException = _exc("pycognito.exceptions", "SMSMFAChallengeException", (MFAChallengeException,))


# botocore.exceptions
def _client_error_init(self, error_response, operation_name):
    Exception.__init__(self, f"An error occurred ({operation_name}): {error_response}")
    self.response = error_response
    self.operation_name = operation_name


BotoCoreError = _exc("botocore.exceptions", "BotoCoreError", (Exception,))
ClientError = _exc("botocore.exceptions", "ClientError", (Exception,), {"__init__": _client_error_init})
BotoConnectionError = _exc("botocore.exceptions", "ConnectionError", (BotoCoreError,))
EndpointConnectionError = _exc("botocore.exceptions", "EndpointConnectionError", (BotoConnectionError,))
BotoConnectTimeoutError = _exc("botocore.exceptions", "ConnectTimeoutError", (BotoConnectionError,))
BotoHTTPClientError = _exc("botocore.exceptions", "HTTPClientError", (BotoCoreError,))
BotoReadTimeoutError = _exc("botocore.exceptions", "ReadTimeoutError", (BotoHTTPClientError,))

# urllib3.exceptions
Urllib3HTTPError = _exc("urllib3.exceptions", "HTTPError", (Exception,))


def _max_retry_init(self, pool, url, reason=None):
    Exception.__init__(self, f"Max retries exceeded with url: {url} (Caused by {reason!r})")
    self.pool, self.url, self.reason = pool, url, reason


MaxRetryError = _exc("urllib3.exceptions", "MaxRetryError", (Urllib3HTTPError,), {"__init__": _max_retry_init})
NewConnectionError = _exc("urllib3.exceptions", "NewConnectionError", (Urllib3HTTPError,))
NameResolutionError = _exc("urllib3.exceptions", "NameResolutionError", (NewConnectionError,))

# requests.exceptions
RequestException = _exc("requests.exceptions", "RequestException", (IOError,))
RequestsConnectionError = _exc("requests.exceptions", "ConnectionError", (RequestException,))
RequestsTimeout = _exc("requests.exceptions", "Timeout", (RequestException,))
ConnectTimeout = _exc("requests.exceptions", "ConnectTimeout", (RequestsConnectionError, RequestsTimeout))
ReadTimeout = _exc("requests.exceptions", "ReadTimeout", (RequestsTimeout,))


def raise_from(top: BaseException, cause: BaseException | None) -> BaseException:
    """Return ``top`` as it looks after ``raise top from cause``."""
    try:
        raise top from cause
    except BaseException as caught:  # noqa: BLE001
        return caught


def raise_during(top: BaseException, context: BaseException) -> BaseException:
    """Return ``top`` as raised while handling ``context`` (implicit chaining)."""
    try:
        try:
            raise context
        except BaseException:  # noqa: BLE001
            raise top
    except BaseException as caught:  # noqa: BLE001
        return caught


def cognito_client_error(code: str) -> BaseException:
    return ClientError(
        {"Error": {"Code": code, "Message": f"{PLANTED_SECRET} {PLANTED_EMAIL}"}},
        "InitiateAuth",
    )


SECRET_URL = f"/v1/devices/{SYNTHETIC_DEVICE_ID}?token={PLANTED_SECRET}"


# --- Fake backend for the runtime (service.py) and the fake helper process. ---
import os  # noqa: E402
import threading  # noqa: E402
import time  # noqa: E402
from datetime import datetime, timedelta, timezone  # noqa: E402


WRITE_OUTCOMES = frozenset({"apply", "never", "jam", "query"})
SPEC_OPTIONS = frozenset({"raw_lock_state", "deep_query_minutes", "last_talked", "contact_age_s",
                          "on_write", "confirm_delay_s"})


class FakeBackend:
    """Synthetic cloud backend. Builds fresh FakeLock objects on every read,
    like ``PyschlageBackend.fetch_locks()``. ``unreadable`` adds records that
    could not be read, by exception class name.

    By default each lock reports contact the way the M2b and door-experiment
    reads showed: ``connectivityUpdated`` only, no ``lastTalkedTime``. The
    stamp starts ``contact_age_s`` (default 5) seconds before the backend is
    built and advances only when something happens to the lock.

    Per-lock spec options (besides FakeLock field overrides):

    - ``raw_lock_state``: pyschlage's raw state (default 1, locked).
    - ``deep_query_minutes``: reported ``periodicDeepQueryTimeSetting``.
    - ``last_talked``: also report ``lastTalkedTime`` (same value as the stamp).
    - ``on_write``: what a write does: ``apply`` (default: target state, stamp
      advances, ``virtualKey``), ``never`` (nothing changes), ``jam`` (jammed,
      stamp advances) or ``query`` (stamp advances, state unchanged,
      ``deepQuery``: the case the predicate's state half must reject).
    - ``confirm_delay_s``: the write's effect becomes visible to reads only this
      long after the write returns (default 0).

    ``lost_replies``: the first n writes take effect, but the reply is lost
    (a read timeout), so the caller cannot know the outcome.

    Delays and hangs apply only on the thread they name, so a slow read worker
    can run alongside a fast command worker.

    ``write_locked`` mirrors ``PyschlageBackend``'s guards: a non-bool
    ``locked`` raises ``TypeError``, and an unlock raises
    ``UnlockDisabledError`` unless this backend was built with
    ``unlock_enabled=True`` and the call passes ``allow_unlock=True``. Refused
    calls are recorded in ``refused_writes``, never in ``writes``.
    """

    available = True
    pyschlage_version = "0.0.0+fake"

    def __init__(
        self,
        specs: list[dict[str, Any]] | None = None,
        *,
        accept_login: bool = True,
        read_delay_s: float = 0.0,
        command_read_delay_s: float = 0.0,
        lost_replies: int = 0,
        hang_read: bool = False,
        hang_write: bool = False,
        print_on_fetch: bool = False,
        try_network: bool = False,
        fetch_error: BaseException | None = None,
        write_error: BaseException | None = None,
        unlock_enabled: bool = False,
        unreadable: tuple[str, ...] = (),
        server_date: str | None = None,
    ) -> None:
        self.specs = [dict(s) for s in (specs or [{}])]
        for spec in self.specs:
            if spec.get("on_write", "apply") not in WRITE_OUTCOMES:
                raise ValueError("unknown on_write")
        self.accept_login = accept_login
        self.read_delay_s = read_delay_s
        self.command_read_delay_s = command_read_delay_s
        self.lost_replies = lost_replies
        self.hang_read = hang_read
        self.hang_write = hang_write
        self.print_on_fetch = print_on_fetch
        self.try_network = try_network
        self.fetch_error = fetch_error
        self.write_error = write_error
        self.unlock_enabled = unlock_enabled is True
        self.unreadable = unreadable
        self.server_date = server_date
        self.never = threading.Event()
        self.events: list[tuple[str, str]] = []
        self.writes: list[tuple[str, bool]] = []
        self.refused_writes: list[tuple[str, bool]] = []
        self._mu = threading.Lock()
        built = datetime.now(timezone.utc)
        # Per-lock mutable state, kept apart from the specs.
        self._state: list[dict[str, Any]] = [{
            "raw": spec.get("raw_lock_state", 1),
            "stamp": built - timedelta(seconds=spec.get("contact_age_s", 5)),
            "action": None,
            "pending": [],  # (visible_at, raw or None, action) changes not yet visible
        } for spec in self.specs]

    def _record(self, event: str) -> None:
        with self._mu:
            self.events.append((event, threading.current_thread().name))

    def login(self, username: str, password: str) -> None:
        self._record("login")
        if not self.accept_login:
            raise raise_from(NotAuthorizedError(f"{PLANTED_SECRET} {password}"),
                             cognito_client_error("NotAuthorizedException"))

    def fetch_locks(self) -> Any:
        from schlage_helper.backend import FetchResult

        on_read_worker = threading.current_thread().name == "read-worker"
        if self.print_on_fetch:
            print("BACKEND-PRINT-MARKER")
            os.write(1, b"BACKEND-FD1-MARKER\n")
        if self.try_network:
            import socket
            socket.create_connection(("api.allegion.yonomi.cloud", 443), timeout=1)
        if on_read_worker and self.hang_read:
            self.never.wait()
        if on_read_worker and self.read_delay_s:
            time.sleep(self.read_delay_s)
        if not on_read_worker and self.command_read_delay_s:
            time.sleep(self.command_read_delay_s)
        if self.fetch_error is not None:
            raise self.fetch_error
        now = datetime.now(timezone.utc)
        with self._mu:
            locks = []
            for spec, state in zip(self.specs, self._state):
                self._apply_due(state, now)
                values = {k: v for k, v in spec.items() if k not in SPEC_OPTIONS}
                stamp = state["stamp"].isoformat()
                values.setdefault("diagnostics", diagnostics(
                    stamp if spec.get("last_talked") else None, stamp,
                    deep_query_minutes=spec.get("deep_query_minutes")))
                if state["action"] is not None:
                    values.setdefault("lock_state_metadata", FakeLockStateMetadata(state["action"]))
                locks.append(make_lock(state["raw"], **values))
        self._record("fetch_returned")
        return FetchResult(locks, self.unreadable, self.server_date)

    @staticmethod
    def _apply_due(state: dict[str, Any], now: datetime) -> None:
        keep = []
        for visible_at, raw, action in state["pending"]:
            if visible_at <= now:
                if raw is not None:
                    state["raw"] = raw
                state["stamp"] = visible_at
                state["action"] = action
            else:
                keep.append((visible_at, raw, action))
        state["pending"] = keep

    def write_locked(self, lock: object, locked: bool, *, allow_unlock: bool) -> None:
        from schlage_helper.backend import UnlockDisabledError

        if type(locked) is not bool:
            raise TypeError("locked must be a bool")
        if locked is False and not (self.unlock_enabled and allow_unlock is True):
            with self._mu:
                self.refused_writes.append((getattr(lock, "device_id"), locked))
            raise UnlockDisabledError("unlock is not enabled")
        if self.hang_write:
            self.never.wait()
        if self.write_error is not None:
            raise self.write_error
        device_id = getattr(lock, "device_id")
        now = datetime.now(timezone.utc)
        with self._mu:
            self.writes.append((device_id, locked))
            for spec, state in zip(self.specs, self._state):
                if spec.get("device_id", SYNTHETIC_DEVICE_ID) != device_id:
                    continue
                outcome = spec.get("on_write", "apply")
                visible_at = now + timedelta(seconds=spec.get("confirm_delay_s", 0.0))
                if outcome == "apply":
                    state["pending"].append((visible_at, 1 if locked else 0, "virtualKey"))
                elif outcome == "jam":
                    state["pending"].append((visible_at, 2, "virtualKey"))
                elif outcome == "query":
                    state["pending"].append((visible_at, None, "deepQuery"))
        # Simulate a write echo that must be ignored.
        lock.is_locked = None  # type: ignore[attr-defined]
        lock.is_jammed = None  # type: ignore[attr-defined]
        if self.lost_replies > 0:
            self.lost_replies -= 1
            raise raise_from(UnknownError("synthetic"), ReadTimeout("synthetic"))
        self._record("write_returned")
