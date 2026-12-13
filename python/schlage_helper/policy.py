"""Device-type classification and the pre-write command check.

Every devicetypeId form documented by pyschlage 2026.11.2 (PROTOCOL.md,
"Device type IDs") is classified explicitly. Decision D14: the command
allowlist is not frozen until the M2b probe reports a real devicetypeId, so
``COMMAND_ALLOWLIST`` is empty and no lock is command-eligible yet. Bluetooth
forms are always refused, whatever the allowlist says.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from enum import StrEnum


class Family(StrEnum):
    ENCODE = "encode"
    ENCODE_PLUS = "encode_plus"
    ENCODE_LEVER = "encode_lever"
    ARRIVE = "arrive"
    SENSE_PRO = "sense_pro"
    SELENE = "selene"
    SENSE = "sense"
    ADAPTER = "adapter"
    UNKNOWN = "unknown"


class Maturity(StrEnum):
    STANDARD = "standard"
    EXPERIMENTAL = "experimental"
    READ_ONLY = "read_only"
    UNSUPPORTED = "unsupported"


class Transport(StrEnum):
    WIFI = "wifi"
    BLE = "ble"
    GENERATION_FORM = "generation_form"
    FAMILY_FORM = "family_form"
    SENSE_BRIDGE = "sense_bridge"
    ADAPTER = "adapter"
    UNKNOWN = "unknown"


class CommandPolicy(StrEnum):
    ELIGIBLE = "eligible"  # allowlisted; per-request checks still apply
    PENDING_D14 = "pending_d14"  # may become eligible when D14 is frozen
    REFUSED = "refused"  # never: Bluetooth forms
    READ_ONLY = "read_only"  # never in this release
    NOT_A_LOCK = "not_a_lock"


@dataclass(frozen=True)
class FamilyInfo:
    family: Family
    maturity: Maturity
    suffixes: frozenset[str]  # documented suffixes for this prefix


def _s(*names: str) -> frozenset[str]:
    return frozenset(names)


# Prefix -> family, maturity and the documented suffix set.
FAMILIES: dict[str, FamilyInfo] = {
    "be489": FamilyInfo(Family.ENCODE, Maturity.STANDARD,
                        _s("", "ble", "ble2", "ble3", "wb", "wb2", "wb3", "wifi", "wifi2", "wifi3")),
    "be499": FamilyInfo(Family.ENCODE_PLUS, Maturity.STANDARD,
                        _s("", "ble", "ble2", "wb", "wb2", "wifi", "wifi2")),
    "fe789": FamilyInfo(Family.ENCODE_LEVER, Maturity.STANDARD,
                        _s("", "ble", "ble2", "wb", "wb2", "wifi", "wifi2")),
    "be459": FamilyInfo(Family.ARRIVE, Maturity.EXPERIMENTAL, _s("", "ble", "wifi")),
    "be889": FamilyInfo(Family.SENSE_PRO, Maturity.EXPERIMENTAL, _s("", "ble", "wifi")),
    "gselent": FamilyInfo(Family.SELENE, Maturity.EXPERIMENTAL, _s("", "ble", "wifi")),
    "gselsec": FamilyInfo(Family.SELENE, Maturity.EXPERIMENTAL, _s("", "ble", "wifi")),
    "sselent": FamilyInfo(Family.SELENE, Maturity.EXPERIMENTAL, _s("", "ble", "wifi")),
    "sselsec": FamilyInfo(Family.SELENE, Maturity.EXPERIMENTAL, _s("", "ble", "wifi")),
    "be479": FamilyInfo(Family.SENSE, Maturity.READ_ONLY, _s("")),
    "br400": FamilyInfo(Family.ADAPTER, Maturity.UNSUPPORTED, _s("")),
}

_SUFFIX_TRANSPORT: dict[str, Transport] = {
    "ble": Transport.BLE, "ble2": Transport.BLE, "ble3": Transport.BLE,
    "wifi": Transport.WIFI, "wifi2": Transport.WIFI, "wifi3": Transport.WIFI,
    "wb": Transport.GENERATION_FORM, "wb2": Transport.GENERATION_FORM,
    "wb3": Transport.GENERATION_FORM,
    "": Transport.FAMILY_FORM,
}

# D14: frozen at M2b from the probe's real devicetypeId plus documented forms.
# Empty until then, so no lock is command-eligible.
COMMAND_ALLOWLIST: frozenset[str] = frozenset()


@dataclass(frozen=True)
class DeviceClass:
    device_type: str
    family: Family
    maturity: Maturity
    transport: Transport
    command_policy: CommandPolicy
    documented: bool


def documented_device_types() -> list[str]:
    """Every devicetypeId pyschlage 2026.11.2 documents, in a stable order."""
    return [prefix + suffix
            for prefix, info in FAMILIES.items()
            for suffix in sorted(info.suffixes)]


def classify_device_type(device_type: object) -> DeviceClass:
    """Classify a devicetypeId. Unknown or malformed input is read-only."""
    raw = device_type if isinstance(device_type, str) else ""
    normalized = raw.strip().lower()

    prefix = next((p for p in sorted(FAMILIES, key=len, reverse=True)
                   if normalized.startswith(p)), None)
    if prefix is None:
        return DeviceClass(raw, Family.UNKNOWN, Maturity.UNSUPPORTED,
                           Transport.UNKNOWN, CommandPolicy.READ_ONLY, False)

    info = FAMILIES[prefix]
    suffix = normalized[len(prefix):]
    documented = suffix in info.suffixes

    if info.family is Family.ADAPTER:
        return DeviceClass(raw, info.family, info.maturity, Transport.ADAPTER,
                           CommandPolicy.NOT_A_LOCK, documented)
    if info.family is Family.SENSE:
        transport = Transport.SENSE_BRIDGE if documented else Transport.UNKNOWN
        return DeviceClass(raw, info.family, info.maturity, transport,
                           CommandPolicy.READ_ONLY, documented)

    transport = _SUFFIX_TRANSPORT.get(suffix, Transport.UNKNOWN)
    if transport is Transport.BLE:
        policy = CommandPolicy.REFUSED
    elif not documented or transport is Transport.UNKNOWN:
        policy = CommandPolicy.READ_ONLY
    elif normalized in COMMAND_ALLOWLIST:
        policy = CommandPolicy.ELIGIBLE
    else:
        policy = CommandPolicy.PENDING_D14
    return DeviceClass(raw, info.family, info.maturity, transport, policy, documented)


class RefusalReason(StrEnum):
    # "missing_from_list" (the lock is absent from the fresh read) is decided
    # in the service before this check runs; see service.REFUSED_MISSING.
    BLE_TRANSPORT = "ble_transport"
    NOT_ALLOWLISTED = "not_allowlisted"
    READ_ONLY_TYPE = "read_only_type"
    NOT_A_LOCK = "not_a_lock"
    DISCONNECTED = "disconnected"
    OPERATING_MODE = "operating_mode"
    NO_CONTACT_TIME = "no_contact_time"
    CONTACT_THRESHOLD_UNCALIBRATED = "contact_threshold_uncalibrated"
    CONTACT_STALE = "contact_stale"
    UNLOCK_NOT_ALLOWED = "unlock_not_allowed"


# Operating modes in which the Schlage cloud controls the lock. "not_reported"
# is accepted because older locks may not report opMode at all; a reported but
# unrecognised mode ("unknown") is refused. HomeKit modes are refused.
COMMAND_OPERATING_MODES = frozenset({"schlage", "not_reported"})

# A contact time this far in the future is treated as clock skew, not as fresh.
CONTACT_SKEW_SECONDS = 120.0


def command_refusal(
    snapshot: dict[str, object],
    *,
    locked: bool,
    allow_unlock: bool,
    now: datetime,
    contact_stale_after_s: float | None,
) -> RefusalReason | None:
    """Return why a write must be refused, or None if it may proceed.

    Runs in the command worker on a snapshot built from a fresh read,
    immediately before the write. ``contact_stale_after_s`` is calibrated from
    the M2b soak (Q7); until then it is None and every command is refused.
    """
    if now.tzinfo is None:
        raise ValueError("now must be timezone-aware")
    policy = snapshot.get("commandPolicy")
    if policy == CommandPolicy.REFUSED:
        return RefusalReason.BLE_TRANSPORT
    if policy == CommandPolicy.NOT_A_LOCK:
        return RefusalReason.NOT_A_LOCK
    if policy == CommandPolicy.READ_ONLY:
        return RefusalReason.READ_ONLY_TYPE
    if policy != CommandPolicy.ELIGIBLE:
        return RefusalReason.NOT_ALLOWLISTED
    if not locked and not allow_unlock:
        return RefusalReason.UNLOCK_NOT_ALLOWED
    if snapshot.get("connected") is not True:
        return RefusalReason.DISCONNECTED
    if snapshot.get("operatingMode") not in COMMAND_OPERATING_MODES:
        return RefusalReason.OPERATING_MODE
    contact = snapshot.get("lastContactAt")
    if snapshot.get("contactSource") != "lastTalkedTime" or not isinstance(contact, str):
        return RefusalReason.NO_CONTACT_TIME
    if contact_stale_after_s is None:
        return RefusalReason.CONTACT_THRESHOLD_UNCALIBRATED
    contact_at = datetime.fromisoformat(contact)
    age = (now.astimezone(timezone.utc) - contact_at).total_seconds()
    if age < -CONTACT_SKEW_SECONDS or age > contact_stale_after_s:
        return RefusalReason.CONTACT_STALE
    return None
