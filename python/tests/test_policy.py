from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest

from schlage_helper import policy
from schlage_helper.policy import (
    COMMAND_ALLOWLIST,
    CommandPolicy,
    RefusalReason,
    classify_device_type,
    command_refusal,
    documented_device_types,
)

# Every devicetypeId listed in pyschlage 2026.11.2 PROTOCOL.md ("Full set of
# IDs observed", plus br400 from the prefix table), typed out by hand so the
# test does not just re-derive the implementation's own table.
# id: (family, maturity, transportClass, commandPolicy)
EXPECTED: dict[str, tuple[str, str, str, str]] = {
    # Encode (BE489): three generations
    "be489":      ("encode", "standard", "family_form", "pending_d14"),
    "be489ble":   ("encode", "standard", "ble", "refused"),
    "be489ble2":  ("encode", "standard", "ble", "refused"),
    "be489ble3":  ("encode", "standard", "ble", "refused"),
    "be489wb":    ("encode", "standard", "generation_form", "pending_d14"),
    "be489wb2":   ("encode", "standard", "generation_form", "pending_d14"),
    "be489wb3":   ("encode", "standard", "generation_form", "pending_d14"),
    "be489wifi":  ("encode", "standard", "wifi", "pending_d14"),
    "be489wifi2": ("encode", "standard", "wifi", "pending_d14"),
    "be489wifi3": ("encode", "standard", "wifi", "pending_d14"),
    # Encode Plus (BE499): two generations
    "be499":      ("encode_plus", "standard", "family_form", "pending_d14"),
    "be499ble":   ("encode_plus", "standard", "ble", "refused"),
    "be499ble2":  ("encode_plus", "standard", "ble", "refused"),
    "be499wb":    ("encode_plus", "standard", "generation_form", "pending_d14"),
    "be499wb2":   ("encode_plus", "standard", "generation_form", "pending_d14"),
    "be499wifi":  ("encode_plus", "standard", "wifi", "pending_d14"),
    "be499wifi2": ("encode_plus", "standard", "wifi", "pending_d14"),
    # Encode Lever (FE789): two generations
    "fe789":      ("encode_lever", "standard", "family_form", "pending_d14"),
    "fe789ble":   ("encode_lever", "standard", "ble", "refused"),
    "fe789ble2":  ("encode_lever", "standard", "ble", "refused"),
    "fe789wb":    ("encode_lever", "standard", "generation_form", "pending_d14"),
    "fe789wb2":   ("encode_lever", "standard", "generation_form", "pending_d14"),
    "fe789wifi":  ("encode_lever", "standard", "wifi", "pending_d14"),
    "fe789wifi2": ("encode_lever", "standard", "wifi", "pending_d14"),
    # Arrive (BE459), Sense Pro (BE889): experimental
    "be459":      ("arrive", "experimental", "family_form", "pending_d14"),
    "be459ble":   ("arrive", "experimental", "ble", "refused"),
    "be459wifi":  ("arrive", "experimental", "wifi", "pending_d14"),
    "be889":      ("sense_pro", "experimental", "family_form", "pending_d14"),
    "be889ble":   ("sense_pro", "experimental", "ble", "refused"),
    "be889wifi":  ("sense_pro", "experimental", "wifi", "pending_d14"),
    # Selene (four brands/variants): experimental
    "gselent":     ("selene", "experimental", "family_form", "pending_d14"),
    "gselentble":  ("selene", "experimental", "ble", "refused"),
    "gselentwifi": ("selene", "experimental", "wifi", "pending_d14"),
    "gselsec":     ("selene", "experimental", "family_form", "pending_d14"),
    "gselsecble":  ("selene", "experimental", "ble", "refused"),
    "gselsecwifi": ("selene", "experimental", "wifi", "pending_d14"),
    "sselent":     ("selene", "experimental", "family_form", "pending_d14"),
    "sselentble":  ("selene", "experimental", "ble", "refused"),
    "sselentwifi": ("selene", "experimental", "wifi", "pending_d14"),
    "sselsec":     ("selene", "experimental", "family_form", "pending_d14"),
    "sselsecble":  ("selene", "experimental", "ble", "refused"),
    "sselsecwifi": ("selene", "experimental", "wifi", "pending_d14"),
    # Sense (BE479) via the BR400 adapter, and the adapter itself
    "be479":      ("sense", "read_only", "sense_bridge", "read_only"),
    "br400":      ("adapter", "unsupported", "adapter", "not_a_lock"),
}


def test_documented_list_matches_protocol_md():
    assert len(EXPECTED) == 44
    assert sorted(documented_device_types()) == sorted(EXPECTED)


@pytest.mark.parametrize("device_type", sorted(EXPECTED))
def test_documented_device_type(device_type):
    family, maturity, transport, command_policy = EXPECTED[device_type]
    c = classify_device_type(device_type)
    assert (c.family, c.maturity, c.transport, c.command_policy) == (family, maturity, transport, command_policy)
    assert c.documented is True


UNDOCUMENTED = {
    "be459ble2": ("arrive", "ble", "refused"),  # Bluetooth is refused even if undocumented
    "be459wifi2": ("arrive", "wifi", "read_only"),  # well-formed but undocumented
    "be489wifi4": ("encode", "unknown", "read_only"),
    "be4890": ("encode", "unknown", "read_only"),
    "be479wifi": ("sense", "unknown", "read_only"),
    "zz999wifi": ("unknown", "unknown", "read_only"),
    "": ("unknown", "unknown", "read_only"),
}


@pytest.mark.parametrize("device_type", sorted(UNDOCUMENTED))
def test_undocumented_device_types_are_never_pending(device_type):
    family, transport, command_policy = UNDOCUMENTED[device_type]
    c = classify_device_type(device_type)
    assert (c.family, c.transport, c.command_policy) == (family, transport, command_policy)
    assert c.documented is False


@pytest.mark.parametrize("value", [None, 489, ["be489wifi"]])
def test_non_string_device_type_is_unknown(value):
    c = classify_device_type(value)
    assert (c.family, c.command_policy, c.documented) == ("unknown", "read_only", False)


def test_case_and_whitespace_are_normalized_for_matching():
    c = classify_device_type(" BE489WIFI ")
    assert (c.family, c.transport, c.command_policy, c.documented) == ("encode", "wifi", "pending_d14", True)


def test_allowlist_is_empty_until_d14():
    assert COMMAND_ALLOWLIST == frozenset()
    assert not any(classify_device_type(t).command_policy == CommandPolicy.ELIGIBLE
                   for t in documented_device_types())


def test_ble_is_refused_even_if_allowlisted(monkeypatch):
    monkeypatch.setattr(policy, "COMMAND_ALLOWLIST", frozenset({"be489ble", "be489wifi"}))
    assert classify_device_type("be489ble").command_policy == CommandPolicy.REFUSED
    assert classify_device_type("be489wifi").command_policy == CommandPolicy.ELIGIBLE


# ---- command_refusal: the pre-write check ----
NOW = datetime(2026, 12, 12, 20, 0, 0, tzinfo=timezone.utc)


def snap(**overrides):
    base = {
        "commandPolicy": "eligible",
        "connected": True,
        "operatingMode": "schlage",
        "lastContactAt": "2026-12-12T19:59:00.000000Z",
        "contactSource": "lastTalkedTime",
    }
    base.update(overrides)
    return base


def refusal(s, locked=True, allow_unlock=True, now=NOW, stale=300.0):
    return command_refusal(s, locked=locked, allow_unlock=allow_unlock, now=now, contact_stale_after_s=stale)


@pytest.mark.parametrize("device_type", sorted(EXPECTED))
def test_every_documented_type_is_refused_today(device_type):
    c = classify_device_type(device_type)
    expected = {
        "refused": RefusalReason.BLE_TRANSPORT,
        "pending_d14": RefusalReason.NOT_ALLOWLISTED,
        "read_only": RefusalReason.READ_ONLY_TYPE,
        "not_a_lock": RefusalReason.NOT_A_LOCK,
    }[c.command_policy]
    assert refusal(snap(commandPolicy=c.command_policy.value)) == expected


CASES = [
    (snap(), {}, None),
    (snap(), {"locked": False, "allow_unlock": True}, None),
    (snap(), {"locked": False, "allow_unlock": False}, RefusalReason.UNLOCK_NOT_ALLOWED),
    (snap(), {"locked": True, "allow_unlock": False}, None),
    (snap(connected=False), {}, RefusalReason.DISCONNECTED),
    (snap(connected=None), {}, RefusalReason.DISCONNECTED),
    (snap(operatingMode="homekit"), {}, RefusalReason.OPERATING_MODE),
    (snap(operatingMode="simultaneous"), {}, RefusalReason.OPERATING_MODE),
    (snap(operatingMode="unknown"), {}, RefusalReason.OPERATING_MODE),
    (snap(operatingMode="not_reported"), {}, None),
    (snap(contactSource="connectivityUpdated"), {}, RefusalReason.NO_CONTACT_TIME),
    (snap(contactSource="none", lastContactAt=None), {}, RefusalReason.NO_CONTACT_TIME),
    (snap(), {"stale": None}, RefusalReason.CONTACT_THRESHOLD_UNCALIBRATED),
    (snap(lastContactAt="2026-12-12T19:54:59.000000Z"), {}, RefusalReason.CONTACT_STALE),
    (snap(lastContactAt="2026-12-12T19:55:00.000000Z"), {}, None),
    (snap(lastContactAt="2026-12-12T20:02:00.000000Z"), {}, None),
    (snap(lastContactAt="2026-12-12T20:02:01.000000Z"), {}, RefusalReason.CONTACT_STALE),
]


@pytest.mark.parametrize(("s", "kwargs", "expected"), CASES)
def test_command_refusal_cases(s, kwargs, expected):
    assert refusal(s, **kwargs) == expected


def test_refusal_order_puts_type_before_unlock():
    assert refusal(snap(commandPolicy="refused"), locked=False, allow_unlock=False) == RefusalReason.BLE_TRANSPORT


def test_now_must_be_timezone_aware():
    with pytest.raises(ValueError):
        refusal(snap(), now=NOW.replace(tzinfo=None))


def test_non_utc_now_is_converted():
    plus_one = timezone(timedelta(hours=1))
    assert refusal(snap(), now=NOW.astimezone(plus_one)) is None
