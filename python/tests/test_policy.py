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
    contact_stale_after_s,
    documented_device_types,
)

# Every devicetypeId listed in pyschlage 2026.11.2 PROTOCOL.md ("Full set of
# IDs observed", plus br400 from the prefix table), typed out by hand so the
# test does not just re-derive the implementation's own table.
# id: (family, maturity, transportClass, commandPolicy)
EXPECTED: dict[str, tuple[str, str, str, str]] = {
    # Encode (BE489): three generations
    "be489":      ("encode", "standard", "family_form", "not_allowlisted"),
    "be489ble":   ("encode", "standard", "ble", "refused"),
    "be489ble2":  ("encode", "standard", "ble", "refused"),
    "be489ble3":  ("encode", "standard", "ble", "refused"),
    "be489wb":    ("encode", "standard", "generation_form", "not_allowlisted"),
    "be489wb2":   ("encode", "standard", "generation_form", "not_allowlisted"),
    "be489wb3":   ("encode", "standard", "generation_form", "not_allowlisted"),
    "be489wifi":  ("encode", "standard", "wifi", "eligible"),
    "be489wifi2": ("encode", "standard", "wifi", "eligible"),
    "be489wifi3": ("encode", "standard", "wifi", "not_allowlisted"),
    # Encode Plus (BE499): two generations
    "be499":      ("encode_plus", "standard", "family_form", "not_allowlisted"),
    "be499ble":   ("encode_plus", "standard", "ble", "refused"),
    "be499ble2":  ("encode_plus", "standard", "ble", "refused"),
    "be499wb":    ("encode_plus", "standard", "generation_form", "not_allowlisted"),
    "be499wb2":   ("encode_plus", "standard", "generation_form", "not_allowlisted"),
    "be499wifi":  ("encode_plus", "standard", "wifi", "not_allowlisted"),
    "be499wifi2": ("encode_plus", "standard", "wifi", "eligible"),
    # Encode Lever (FE789): two generations
    "fe789":      ("encode_lever", "standard", "family_form", "not_allowlisted"),
    "fe789ble":   ("encode_lever", "standard", "ble", "refused"),
    "fe789ble2":  ("encode_lever", "standard", "ble", "refused"),
    "fe789wb":    ("encode_lever", "standard", "generation_form", "not_allowlisted"),
    "fe789wb2":   ("encode_lever", "standard", "generation_form", "not_allowlisted"),
    "fe789wifi":  ("encode_lever", "standard", "wifi", "not_allowlisted"),
    "fe789wifi2": ("encode_lever", "standard", "wifi", "not_allowlisted"),
    # Arrive (BE459), Sense Pro (BE889): experimental
    "be459":      ("arrive", "experimental", "family_form", "not_allowlisted"),
    "be459ble":   ("arrive", "experimental", "ble", "refused"),
    "be459wifi":  ("arrive", "experimental", "wifi", "eligible"),
    "be889":      ("sense_pro", "experimental", "family_form", "not_allowlisted"),
    "be889ble":   ("sense_pro", "experimental", "ble", "refused"),
    "be889wifi":  ("sense_pro", "experimental", "wifi", "eligible"),
    # Selene (four brands/variants): experimental
    "gselent":     ("selene", "experimental", "family_form", "not_allowlisted"),
    "gselentble":  ("selene", "experimental", "ble", "refused"),
    "gselentwifi": ("selene", "experimental", "wifi", "not_allowlisted"),
    "gselsec":     ("selene", "experimental", "family_form", "not_allowlisted"),
    "gselsecble":  ("selene", "experimental", "ble", "refused"),
    "gselsecwifi": ("selene", "experimental", "wifi", "not_allowlisted"),
    "sselent":     ("selene", "experimental", "family_form", "not_allowlisted"),
    "sselentble":  ("selene", "experimental", "ble", "refused"),
    "sselentwifi": ("selene", "experimental", "wifi", "not_allowlisted"),
    "sselsec":     ("selene", "experimental", "family_form", "not_allowlisted"),
    "sselsecble":  ("selene", "experimental", "ble", "refused"),
    "sselsecwifi": ("selene", "experimental", "wifi", "not_allowlisted"),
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
    assert (c.family, c.transport, c.command_policy, c.documented) == ("encode", "wifi", "eligible", True)


def test_allowlist_is_frozen_to_the_evidenced_types():
    # D14: be489wifi (M2b, a maintainer's lock), be489wifi2 (issue #2),
    # be499wifi2 (pyschlage PR 621), be889wifi (pyschlage PR 466) and
    # be459wifi (Home Assistant core issue 150961).
    evidenced = {"be489wifi", "be489wifi2", "be499wifi2", "be889wifi", "be459wifi"}
    assert COMMAND_ALLOWLIST == evidenced
    eligible = {t for t in documented_device_types()
                if classify_device_type(t).command_policy == CommandPolicy.ELIGIBLE}
    assert eligible == evidenced


@pytest.mark.parametrize("device_type", [
    "be489wifi3", "be489wb", "be489wb2", "be489wb3", "be489",
    "be499wifi", "be499wb", "be499wb2", "be499",
    "fe789wifi", "fe789wifi2", "fe789wb", "fe789wb2", "fe789",
    "be459", "be889", "gselentwifi", "sselsecwifi",
])
def test_other_wifi_wb_bare_and_experimental_forms_stay_unallowlisted(device_type):
    assert classify_device_type(device_type).command_policy == CommandPolicy.NOT_ALLOWLISTED


@pytest.mark.parametrize("device_type", [
    "be489ble", "be489ble2", "be489ble3", "be499ble", "be499ble2", "be459ble", "be889ble",
])
def test_bluetooth_forms_of_allowlisted_families_stay_refused(device_type):
    assert classify_device_type(device_type).command_policy == CommandPolicy.REFUSED


def test_every_allowlisted_type_is_documented_and_not_bluetooth():
    for device_type in COMMAND_ALLOWLIST:
        c = classify_device_type(device_type)
        assert c.documented and c.transport == "wifi"
        # be459wifi and be889wifi are in experimental families, allowlisted on evidence.
        assert c.maturity in ("standard", "experimental")


def test_ble_is_refused_even_if_allowlisted(monkeypatch):
    monkeypatch.setattr(policy, "COMMAND_ALLOWLIST", frozenset({"be489ble", "be489wifi"}))
    assert classify_device_type("be489ble").command_policy == CommandPolicy.REFUSED
    assert classify_device_type("be489wifi").command_policy == CommandPolicy.ELIGIBLE


# ---- command_refusal: the pre-write check ----
NOW = datetime(2026, 12, 12, 20, 0, 0, tzinfo=timezone.utc)


def snap(**overrides):
    # The command clock is connectivityUpdatedAt (E1). lastContactAt and
    # contactSource are the display clock; the pre-write check ignores them.
    base = {
        "commandPolicy": "eligible",
        "connected": True,
        "operatingMode": "schlage",
        "lastContactAt": "2026-12-12T19:59:00.000000Z",
        "contactSource": "connectivityUpdated",
        "connectivityUpdatedAt": "2026-12-12T19:59:00.000000Z",
        "contactStaleAfterS": 300,
    }
    base.update(overrides)
    return base


def refusal(s, locked=True, allow_unlock=True, unlock_enabled=False, now=NOW):
    return command_refusal(s, locked=locked, allow_unlock=allow_unlock, unlock_enabled=unlock_enabled, now=now)


@pytest.mark.parametrize("device_type", sorted(EXPECTED))
def test_every_documented_type_maps_to_its_refusal(device_type):
    c = classify_device_type(device_type)
    expected = {
        "eligible": None,
        "refused": RefusalReason.BLE_TRANSPORT,
        "not_allowlisted": RefusalReason.NOT_ALLOWLISTED,
        "read_only": RefusalReason.READ_ONLY_TYPE,
        "not_a_lock": RefusalReason.NOT_A_LOCK,
    }[c.command_policy]
    assert refusal(snap(commandPolicy=c.command_policy.value)) == expected


CASES = [
    (snap(), {}, None),
    # Row 5 (M5b): unlock passes only with the spawn flag AND the request bit.
    (snap(), {"locked": False, "allow_unlock": True}, RefusalReason.UNLOCK_NOT_ALLOWED),
    (snap(), {"locked": False, "allow_unlock": False}, RefusalReason.UNLOCK_NOT_ALLOWED),
    (snap(), {"locked": False, "allow_unlock": False, "unlock_enabled": True}, RefusalReason.UNLOCK_NOT_ALLOWED),
    (snap(), {"locked": False, "allow_unlock": True, "unlock_enabled": True}, None),
    (snap(), {"locked": True, "allow_unlock": False}, None),
    (snap(), {"locked": True, "allow_unlock": False, "unlock_enabled": True}, None),
    # An opted-in unlock still needs every other check.
    (snap(connected=False), {"locked": False, "allow_unlock": True, "unlock_enabled": True}, RefusalReason.DISCONNECTED),
    (snap(operatingMode="homekit"), {"locked": False, "allow_unlock": True, "unlock_enabled": True},
     RefusalReason.OPERATING_MODE),
    (snap(connectivityUpdatedAt="2026-12-12T10:00:00.000000Z"),
     {"locked": False, "allow_unlock": True, "unlock_enabled": True}, RefusalReason.CONTACT_STALE),
    (snap(commandPolicy="not_allowlisted"), {"locked": False, "allow_unlock": True, "unlock_enabled": True},
     RefusalReason.NOT_ALLOWLISTED),
    (snap(connected=False), {}, RefusalReason.DISCONNECTED),
    (snap(connected=None), {}, RefusalReason.DISCONNECTED),
    (snap(operatingMode="homekit"), {}, RefusalReason.OPERATING_MODE),
    (snap(operatingMode="simultaneous"), {}, RefusalReason.OPERATING_MODE),
    (snap(operatingMode="unknown"), {}, RefusalReason.OPERATING_MODE),
    (snap(operatingMode="not_reported"), {}, None),
    # Row 8: the command clock must be present.
    (snap(connectivityUpdatedAt=None), {}, RefusalReason.NO_CONTACT_TIME),
    (snap(connectivityUpdatedAt=None, contactSource="lastTalkedTime"), {}, RefusalReason.NO_CONTACT_TIME),
    (snap(connectivityUpdatedAt=None, contactSource="none", lastContactAt=None), {}, RefusalReason.NO_CONTACT_TIME),
    # A lock that also reports lastTalkedTime is still commandable on connectivityUpdated.
    (snap(contactSource="lastTalkedTime"), {}, None),
    # The display clock is not the command clock: a stale lastContactAt does not
    # refuse, a fresh one does not rescue a stale connectivityUpdatedAt.
    (snap(lastContactAt="2026-12-12T10:00:00.000000Z"), {}, None),
    (snap(connectivityUpdatedAt="2026-12-12T10:00:00.000000Z"), {}, RefusalReason.CONTACT_STALE),
    (snap(contactStaleAfterS=None), {}, RefusalReason.CONTACT_THRESHOLD_UNCALIBRATED),
    (snap(contactStaleAfterS=0), {}, RefusalReason.CONTACT_THRESHOLD_UNCALIBRATED),
    (snap(contactStaleAfterS=-300), {}, RefusalReason.CONTACT_THRESHOLD_UNCALIBRATED),
    (snap(contactStaleAfterS=300.0), {}, RefusalReason.CONTACT_THRESHOLD_UNCALIBRATED),
    (snap(contactStaleAfterS=True), {}, RefusalReason.CONTACT_THRESHOLD_UNCALIBRATED),
    (snap(contactStaleAfterS="300"), {}, RefusalReason.CONTACT_THRESHOLD_UNCALIBRATED),
    (snap(connectivityUpdatedAt="2026-12-12T18:00:00.000000Z", contactStaleAfterS=7320), {}, None),
    (snap(connectivityUpdatedAt="2026-12-12T17:57:59.000000Z", contactStaleAfterS=7320), {},
     RefusalReason.CONTACT_STALE),
    (snap(connectivityUpdatedAt="2026-12-12T19:54:59.000000Z"), {}, RefusalReason.CONTACT_STALE),
    (snap(connectivityUpdatedAt="2026-12-12T19:55:00.000000Z"), {}, None),
    (snap(connectivityUpdatedAt="2026-12-12T20:02:00.000000Z"), {}, None),
    (snap(connectivityUpdatedAt="2026-12-12T20:02:01.000000Z"), {}, RefusalReason.CONTACT_STALE),
]


@pytest.mark.parametrize(("s", "kwargs", "expected"), CASES)
def test_command_refusal_cases(s, kwargs, expected):
    assert refusal(s, **kwargs) == expected


def test_module_has_no_unlock_constant():
    # M5b: the opt-in arrives as a parameter (the spawn flag); no module-level
    # switch exists that a test or a patch could flip for every request.
    assert not hasattr(policy, "UNLOCK_ENABLED")


@pytest.mark.parametrize("unlock_enabled", [True, False, None, 1, "true"])
@pytest.mark.parametrize("allow_unlock", [True, False, None, 1, "true"])
def test_row_5_table(unlock_enabled, allow_unlock):
    got = refusal(snap(), locked=False, allow_unlock=allow_unlock, unlock_enabled=unlock_enabled)
    expected = None if (unlock_enabled is True and allow_unlock is True) else RefusalReason.UNLOCK_NOT_ALLOWED
    assert got == expected


@pytest.mark.parametrize("locked", [None, 0, "false"])
def test_a_non_bool_locked_is_treated_as_an_unlock(locked):
    assert refusal(snap(), locked=locked, allow_unlock=False) == RefusalReason.UNLOCK_NOT_ALLOWED


def test_unlock_enabled_is_required():
    with pytest.raises(TypeError):
        command_refusal(snap(), locked=False, allow_unlock=True, now=NOW)  # type: ignore[call-arg]


def test_refusal_order_puts_type_before_unlock():
    assert refusal(snap(commandPolicy="refused"), locked=False, allow_unlock=False) == RefusalReason.BLE_TRANSPORT
    assert refusal(snap(connected=False), locked=False, allow_unlock=False) == RefusalReason.UNLOCK_NOT_ALLOWED


def test_now_must_be_timezone_aware():
    with pytest.raises(ValueError):
        refusal(snap(), now=NOW.replace(tzinfo=None))


def test_non_utc_now_is_converted():
    plus_one = timezone(timedelta(hours=1))
    assert refusal(snap(), now=NOW.astimezone(plus_one)) is None


def test_observed_lock_shape_is_eligible_for_lock_only():
    # The M2b owner read: allowlisted type, connected, no opMode, contact only
    # from connectivityUpdated. Lock is eligible; unlock only when opted in.
    s = snap(operatingMode="not_reported", contactSource="connectivityUpdated",
             lastContactAt="2026-12-12T19:59:50.000000Z",
             connectivityUpdatedAt="2026-12-12T19:59:50.000000Z", contactStaleAfterS=7320)
    assert classify_device_type("be489wifi").command_policy == CommandPolicy.ELIGIBLE
    assert refusal(s) is None
    assert refusal(s, locked=False, allow_unlock=True) == RefusalReason.UNLOCK_NOT_ALLOWED
    assert refusal(s, locked=False, allow_unlock=True, unlock_enabled=True) is None


@pytest.mark.parametrize(("overrides", "kwargs", "expected"), [
    ({}, {}, None),
    ({}, {"locked": False, "unlock_enabled": True}, None),
    ({}, {"locked": False}, RefusalReason.UNLOCK_NOT_ALLOWED),
    ({}, {"locked": False, "allow_unlock": False, "unlock_enabled": True}, RefusalReason.UNLOCK_NOT_ALLOWED),
    ({"connected": False}, {}, RefusalReason.DISCONNECTED),
    ({"operatingMode": "homekit"}, {}, RefusalReason.OPERATING_MODE),
    ({"connectivityUpdatedAt": None}, {}, RefusalReason.NO_CONTACT_TIME),
    ({"contactStaleAfterS": None}, {}, RefusalReason.CONTACT_THRESHOLD_UNCALIBRATED),
    ({"connectivityUpdatedAt": "2026-12-12T10:00:00.000000Z"}, {}, RefusalReason.CONTACT_STALE),
])
@pytest.mark.parametrize("device_type", ["be489wifi2", "be499wifi2", "be889wifi", "be459wifi"])
def test_added_types_pass_the_type_gate_and_keep_every_other_check(device_type, overrides, kwargs, expected):
    # The type no longer refuses; the per-request checks still do.
    command_policy = classify_device_type(device_type).command_policy.value
    assert refusal(snap(commandPolicy=command_policy, **overrides), **kwargs) == expected


# ---- contact_stale_after_s: per-lock threshold ----
@pytest.mark.parametrize(("minutes", "expected"), [
    (60, 7320),     # observed setting: 2 x 60 x 60 + 120
    (1, 240),
    (15, 1920),
    (1440, 172920),
    (None, 7200),   # not reported
    (0, 7200),
    (-60, 7200),
    (1441, 7200),
    (60.0, 7200),   # not an int
    ("60", 7200),
    (True, 7200),   # bool is not a count of minutes
    ("<REDACTED>", 7200),
])
def test_contact_stale_after_s(minutes, expected):
    assert contact_stale_after_s(minutes) == expected


def test_fallback_and_skew_constants():
    assert policy.DEFAULT_CONTACT_STALE_AFTER_S == 7200
    assert policy.CONTACT_SKEW_SECONDS == 120.0
