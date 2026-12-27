"""Device-type classification and the pre-write command check.

Every devicetypeId form documented by pyschlage 2026.11.2 (PROTOCOL.md,
"Device type IDs") is classified explicitly. Decision D14: a type enters
``COMMAND_ALLOWLIST`` only with evidence from a real lock. It holds
``be489wifi`` (frozen at M2b, personally tested by a maintainer) and four types
added 2026-12-27 that no maintainer of this project has tested:
``be489wifi2`` (a user's report, issue #2), ``be499wifi2`` (pyschlage PR 621),
``be889wifi`` (pyschlage issue 465 and PR 466) and ``be459wifi`` (Home
Assistant core issue 150961). Bluetooth forms are always refused, whatever the
allowlist says. An allowlisted type is still not commandable on its own: the
pre-write check below runs on a fresh read before every write.

The command clock is ``connectivityUpdatedAt`` (decision E1). Unlock (M5b) is
refused here unless the helper process was started with ``--unlock-enabled``
(passed in as ``unlock_enabled``) AND the request says ``allowUnlock: true``.
The backend refuses unlock a second time on its own copy of the opt-in.

This module also derives each lock's contact-freshness threshold
(``contact_stale_after_s``) from the check-in interval the lock reports.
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
    NOT_ALLOWLISTED = "not_allowlisted"  # documented, not in the D14 allowlist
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

# D14: only devicetypeIds with evidence from a real lock.
# - be489wifi: frozen at M2b (2026-12-13), a maintainer's own lock.
# - be489wifi2: added 2026-12-27 from issue #2, a user's BE489WB on plugin
#   0.1.0 and pyschlage 2026.11.2; lock and unlock both cloud-confirmed.
# The next three were tested with pyschlage, not with this plugin:
# - be499wifi2: added 2026-12-27 from pyschlage PR 621. The pyschlage
#   maintainer ran its end-to-end diagnostics on a real Encode Plus (firmware
#   05.00.01300215); Wi-Fi lock and unlock confirmed by a refresh after the write.
# - be889wifi: added 2026-12-27 from pyschlage issue 465 and merged PR 466. The
#   owner of a BE889WB (Sense Pro) reported that lock and unlock both work.
# - be459wifi: added 2026-12-27 from Home Assistant core issue 150961. After a
#   pyschlage fix, the reporter confirmed that lock and unlock work on their
#   Arrive. The evidence is the owner's word only. Their one diagnostics
#   snapshot showed connected: false; if that is normal for the Arrive, this
#   plugin shows it as No Response and refuses commands (DISCONNECTED).
# Other wifi forms, the wb<n> and bare-prefix forms and the experimental
# families stay out until someone supplies the same evidence for them; they
# classify as "not_allowlisted".
COMMAND_ALLOWLIST: frozenset[str] = frozenset({
    "be489wifi", "be489wifi2", "be499wifi2", "be889wifi", "be459wifi",
})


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
        policy = CommandPolicy.NOT_ALLOWLISTED
    return DeviceClass(raw, info.family, info.maturity, transport, policy, documented)


class RefusalReason(StrEnum):
    # "missing_from_list" (the lock is absent from the fresh read) is decided
    # in the service before this check runs; see service.REFUSED_MISSING.
    # JAMMED and UNLOCK_EXPIRED are decided there after it, right before the write.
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
    JAMMED = "jammed"
    UNLOCK_EXPIRED = "unlock_expired"


# The unlock send window (G2): Node's 5 s HomeKit hold, in ms.
UNLOCK_WINDOW_MS = 5000


def unlock_expired(send_by: object, now: datetime) -> bool:
    """Whether an unlock may no longer be sent (G2).

    ``send_by`` is Node's deadline in ms since the epoch, on the same machine's
    clock. A missing deadline, or one further away than the whole window (the
    clock was set back), counts as expired.
    """
    if type(send_by) is not int:
        return True
    left = send_by - now.timestamp() * 1000
    return not 0 < left <= UNLOCK_WINDOW_MS


# Operating modes in which the Schlage cloud controls the lock. "not_reported"
# is accepted because older locks may not report opMode at all; a reported but
# unrecognised mode ("unknown") is refused. HomeKit modes are refused.
COMMAND_OPERATING_MODES = frozenset({"schlage", "not_reported"})

# A contact time this far in the future is treated as clock skew, not as fresh.
CONTACT_SKEW_SECONDS = 120.0

# Contact freshness threshold (decision 2026-12-13, from the M2b soak). A Wi-Fi
# lock checks in with the cloud on its own schedule, which it reports as
# attributes.periodicDeepQueryTimeSetting. The soak observed a reported 60 and
# one check-in gap of 3550 s, so the setting is read as minutes. The threshold
# is two periods plus the skew allowance: one missed check-in is tolerated.
# Without a usable setting the fixed fallback applies.
DEFAULT_CONTACT_STALE_AFTER_S = 7200
# Settings outside this range (minutes) are treated as not reported. The
# bounds are a sanity check, not observed limits.
DEEP_QUERY_MINUTES_MIN = 1
DEEP_QUERY_MINUTES_MAX = 1440


def contact_stale_after_s(deep_query_minutes: object) -> int:
    """Seconds after which a lock's last contact counts as stale.

    ``2 x periodicDeepQueryTimeSetting x 60 s + 120 s`` when the lock reports a
    plausible whole number of minutes; otherwise 7200 s.
    """
    if (type(deep_query_minutes) is int
            and DEEP_QUERY_MINUTES_MIN <= deep_query_minutes <= DEEP_QUERY_MINUTES_MAX):
        return 2 * deep_query_minutes * 60 + int(CONTACT_SKEW_SECONDS)
    return DEFAULT_CONTACT_STALE_AFTER_S


def command_refusal(
    snapshot: dict[str, object],
    *,
    locked: bool,
    allow_unlock: bool,
    unlock_enabled: bool,
    now: datetime,
) -> RefusalReason | None:
    """Return why a write must be refused, or None if it may proceed.

    Runs in the command worker on a snapshot built from a fresh read,
    immediately before the write. Contact is judged on the snapshot's
    ``connectivityUpdatedAt`` (the command clock) against its own
    ``contactStaleAfterS`` (derived per lock by ``contact_stale_after_s``); a
    snapshot without a usable threshold is refused.

    Unlock (row 5) passes only when ``unlock_enabled`` (the helper's spawn
    flag, decision F1) and ``allow_unlock`` (the request) are both the bool
    True. This is one of four independent unlock refusals: Node's controller,
    Node's per-request ``allowUnlock``, this check, and the backend.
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
    if locked is not True and not (unlock_enabled is True and allow_unlock is True):
        return RefusalReason.UNLOCK_NOT_ALLOWED
    if snapshot.get("connected") is not True:
        return RefusalReason.DISCONNECTED
    if snapshot.get("operatingMode") not in COMMAND_OPERATING_MODES:
        return RefusalReason.OPERATING_MODE
    # The command clock (E1): the same timestamp Node's confirmation compares.
    contact = snapshot.get("connectivityUpdatedAt")
    if not isinstance(contact, str):
        return RefusalReason.NO_CONTACT_TIME
    threshold = snapshot.get("contactStaleAfterS")
    if type(threshold) is not int or threshold <= 0:
        return RefusalReason.CONTACT_THRESHOLD_UNCALIBRATED
    contact_at = datetime.fromisoformat(contact)
    age = (now.astimezone(timezone.utc) - contact_at).total_seconds()
    if age < -CONTACT_SKEW_SECONDS or age > threshold:
        return RefusalReason.CONTACT_STALE
    return None
