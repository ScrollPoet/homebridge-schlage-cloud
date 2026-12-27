"""Map pyschlage Lock objects to protocol snapshots.

Input is a Lock-like object: anything exposing the pyschlage 2026.11.2
``Lock`` attributes read below plus ``get_diagnostics()``. Raw device JSON is
never read here. ``lastTalkedTime``, ``connectivityUpdated`` and
``periodicDeepQueryTimeSetting`` come only from ``get_diagnostics()``, which
pyschlage itself redacts to an allowlist.

Two clocks leave this module. ``lastContactAt`` (``lastTalkedTime``, else
``connectivityUpdated``) is the display-freshness clock. ``connectivityUpdatedAt``
is the command clock: the pre-write check and Node's confirmation predicate
compare it, and only it (decision E1, M5a).

The snapshot carries exactly ``SNAPSHOT_FIELDS``. Fields pyschlage exposes
but the plugin does not need (MAC address, serial number, users, access
codes, CAT) are never read, so they cannot leak.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from .policy import classify_device_type, contact_stale_after_s

SNAPSHOT_FIELDS = (
    "deviceId",
    "name",
    "modelName",
    "deviceType",
    "family",
    "maturity",
    "transportClass",
    "commandPolicy",
    "documentedType",
    "connected",
    "lockState",
    "batteryLevel",
    "batteryLow",
    "operatingMode",
    "doorState",
    "firmwareVersion",
    "lastActionKind",
    "lastContactAt",
    "contactSource",
    "contactStaleAfterS",
    "connectivityUpdatedAt",
    "fetchedAt",
    "fetchSeq",
)

# pyschlage LockStateMetadata.action_type -> protocol enum. "autoRelock" was
# observed for the lock's own auto-lock (door experiment, 2026-12-13).
ACTION_KINDS: dict[str, str] = {
    "thumbTurn": "thumbturn",
    "accesscode": "keypad",
    "virtualKey": "remote",
    "AppleHomeNFC": "nfc",
    "1touchLocking": "one_touch",
    "autoRelock": "auto_lock",
}

# The cloud querying the lock: nobody acted. Reported as "cloud_query" so Node
# can keep the previous action kind instead of overwriting it (decision E7).
# The helper keeps no state, so the "keep the previous kind" rule lives in Node.
CLOUD_QUERY_ACTIONS = frozenset({"deepQuery", "periodicDeepQuery"})
CLOUD_QUERY = "cloud_query"

# pyschlage enum member names -> protocol values. Enum members are read by
# name so this module never imports pyschlage.
BATTERY_LOW_STATES = {"NORMAL": "normal", "LOW": "low", "CRITICALLY_LOW": "critical"}
OPERATING_MODES = {"SCHLAGE": "schlage", "HOMEKIT": "homekit", "SIMULTANEOUS": "simultaneous"}
DOOR_STATES = {"OPEN": "open", "CLOSED": "closed", "FAULTY": "faulty"}

NOT_REPORTED = "not_reported"


class MappingError(ValueError):
    """The object cannot be mapped (for example, it has no device id)."""


def lock_state(is_locked: object, is_jammed: object) -> str:
    """Map pyschlage's (is_locked, is_jammed) pair to a protocol lock state.

    pyschlage 2026.11.2 produces (True, False) for LOCKED/DEADLOCKED,
    (False, False) for UNLOCKED/PASSAGE_MODE, (False, True) for
    JAMMED/MOTOR_JAMMED and (None, None) otherwise. Any other combination is
    unexpected and maps to "unknown" unless the lock says it is jammed.
    """
    if is_jammed is True:
        return "jammed"
    if is_jammed is False and is_locked is True:
        return "locked"
    if is_jammed is False and is_locked is False:
        return "unlocked"
    return "unknown"


def _enum_name(value: object) -> str | None:
    name = getattr(value, "name", None)
    return name if isinstance(name, str) else None


def _enum_value(value: object, table: dict[str, str]) -> str:
    if value is None:
        return NOT_REPORTED
    return table.get(_enum_name(value) or "", "unknown")


def battery_level(value: object) -> int | None:
    if type(value) is int and 0 <= value <= 100:
        return value
    return None


def action_kind(metadata: object) -> str:
    action_type = getattr(metadata, "action_type", None)
    if not isinstance(action_type, str):
        return "unknown"
    if action_type in CLOUD_QUERY_ACTIONS:
        return CLOUD_QUERY
    return ACTION_KINDS.get(action_type, "unknown")


def normalize_timestamp(value: object) -> str | None:
    """Parse an ISO 8601 string to a UTC ISO string ending in "Z".

    A value without an offset is assumed to be UTC (inference, checked by the
    M2b probe). Anything unparseable returns None.
    """
    if not isinstance(value, str) or not value or len(value) > 64:
        return None
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    utc = parsed.astimezone(timezone.utc)
    return utc.isoformat(timespec="microseconds").replace("+00:00", "Z")


def _diagnostics(lock: object) -> dict[str, Any]:
    getter = getattr(lock, "get_diagnostics", None)
    if not callable(getter):
        return {}
    try:
        diag = getter()
    except Exception:  # noqa: BLE001 - missing diagnostics only lose timestamps
        return {}
    return diag if isinstance(diag, dict) else {}


def contact(lock: object) -> tuple[str | None, str]:
    """Return (lastContactAt, contactSource) from the lock's diagnostics."""
    return _contact(_diagnostics(lock))


def _contact(diag: dict[str, Any]) -> tuple[str | None, str]:
    attributes = diag.get("attributes")
    talked = attributes.get("lastTalkedTime") if isinstance(attributes, dict) else None
    normalized = normalize_timestamp(talked)
    if normalized is not None:
        return normalized, "lastTalkedTime"
    normalized = normalize_timestamp(diag.get("connectivityUpdated"))
    if normalized is not None:
        return normalized, "connectivityUpdated"
    return None, "none"


def connectivity_updated_at(diag: dict[str, Any]) -> str | None:
    """The command clock: diagnostics ``connectivityUpdated``, normalized, or None.

    Independent of ``lastTalkedTime``: a lock reporting both still confirms on
    ``connectivityUpdated``, the signal the door experiment proved.
    """
    return normalize_timestamp(diag.get("connectivityUpdated"))


def deep_query_minutes(diag: dict[str, Any]) -> object:
    """The lock's reported check-in interval (periodicDeepQueryTimeSetting).

    Returned as found; ``policy.contact_stale_after_s`` validates it.
    """
    attributes = diag.get("attributes")
    return attributes.get("periodicDeepQueryTimeSetting") if isinstance(attributes, dict) else None


def _text(value: object, limit: int = 200) -> str:
    return value[:limit] if isinstance(value, str) else ""


def build_snapshot(lock: object, *, fetched_at: str, fetch_seq: int) -> dict[str, Any]:
    device_id = getattr(lock, "device_id", None)
    if not isinstance(device_id, str) or not device_id:
        raise MappingError("missing device id")
    device_type = _text(getattr(lock, "device_type", None), 64)
    device_class = classify_device_type(device_type)
    diag = _diagnostics(lock)
    last_contact_at, contact_source = _contact(diag)
    battery_low = _enum_value(getattr(lock, "battery_low_state", None), BATTERY_LOW_STATES)
    if battery_low == NOT_REPORTED:
        battery_low = "unknown"

    snapshot: dict[str, Any] = {
        "deviceId": device_id,
        "name": _text(getattr(lock, "name", None)),
        "modelName": _text(getattr(lock, "model_name", None), 64),
        "deviceType": device_type,
        "family": device_class.family.value,
        "maturity": device_class.maturity.value,
        "transportClass": device_class.transport.value,
        "commandPolicy": device_class.command_policy.value,
        "documentedType": device_class.documented,
        "connected": getattr(lock, "connected", None) is True,
        "lockState": lock_state(getattr(lock, "is_locked", None), getattr(lock, "is_jammed", None)),
        "batteryLevel": battery_level(getattr(lock, "battery_level", None)),
        "batteryLow": battery_low,
        "operatingMode": _enum_value(getattr(lock, "operating_mode", None), OPERATING_MODES),
        "doorState": _enum_value(getattr(lock, "door_state", None), DOOR_STATES),
        "firmwareVersion": _text(getattr(lock, "firmware_version", None), 64) or None,
        "lastActionKind": action_kind(getattr(lock, "lock_state_metadata", None)),
        "lastContactAt": last_contact_at,
        "contactSource": contact_source,
        "contactStaleAfterS": contact_stale_after_s(deep_query_minutes(diag)),
        "connectivityUpdatedAt": connectivity_updated_at(diag),
        "fetchedAt": fetched_at,
        "fetchSeq": fetch_seq,
    }
    if tuple(snapshot) != SNAPSHOT_FIELDS:  # not assert: must survive python -O
        raise RuntimeError("snapshot fields drifted from SNAPSHOT_FIELDS")
    return snapshot


def build_snapshots(
    locks: list[object], *, fetched_at: str, fetch_seq: int
) -> tuple[list[dict[str, Any]], int]:
    """Map a list of locks. Returns (snapshots, number skipped as unmappable)."""
    snapshots: list[dict[str, Any]] = []
    skipped = 0
    for lock in locks:
        try:
            snapshots.append(build_snapshot(lock, fetched_at=fetched_at, fetch_seq=fetch_seq))
        except MappingError:
            skipped += 1
    return snapshots, skipped


def server_skew(date_header: str | None, fetched: datetime) -> float | None:
    """Local clock minus the server's HTTP Date (1 s resolution)."""
    if not date_header:
        return None
    try:
        from email.utils import parsedate_to_datetime

        server = parsedate_to_datetime(date_header)
    except Exception:  # noqa: BLE001
        return None
    if server is None or server.tzinfo is None:
        return None
    return round((fetched - server).total_seconds(), 1)
