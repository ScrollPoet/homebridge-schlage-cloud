from __future__ import annotations

import json

import pytest
from fakes import (
    PLANTED,
    RAW_LOCK_STATES,
    SYNTHETIC_DEVICE_ID,
    BatteryState,
    DoorState,
    FakeLockStateMetadata,
    OperatingMode,
    diagnostics,
    make_lock,
)
from test_policy import EXPECTED

from schlage_helper.mapping import (
    SNAPSHOT_FIELDS,
    MappingError,
    build_snapshot,
    build_snapshots,
    lock_state,
    normalize_timestamp,
)
from schlage_helper.protocol import encode_ok

FETCHED_AT = "2026-12-12T20:00:05.000000Z"


def snapshot(lock):
    return build_snapshot(lock, fetched_at=FETCHED_AT, fetch_seq=7)


# All nine (is_locked, is_jammed) combinations. pyschlage 2026.11.2 produces
# only the first four; the rest must still map safely.
PAIRS = [
    ((True, False), "locked"),
    ((False, False), "unlocked"),
    ((False, True), "jammed"),
    ((None, None), "unknown"),
    ((True, True), "jammed"),
    ((None, True), "jammed"),
    ((True, None), "unknown"),
    ((False, None), "unknown"),
    ((None, False), "unknown"),
]


@pytest.mark.parametrize(("pair", "expected"), PAIRS)
def test_lock_state_pairs(pair, expected):
    assert lock_state(*pair) == expected


RAW_EXPECTED = {
    "INVALID": "unknown",
    "UNLOCKED": "unlocked",
    "LOCKED": "locked",
    "JAMMED": "jammed",
    "UNKNOWN": "unknown",
    "MOTOR_JAMMED": "jammed",
    "PASSAGE_MODE": "unlocked",
    "DEADLOCKED": "locked",
}


@pytest.mark.parametrize("name", sorted(RAW_LOCK_STATES))
def test_all_eight_raw_lock_states(name):
    assert snapshot(make_lock(RAW_LOCK_STATES[name]))["lockState"] == RAW_EXPECTED[name]


@pytest.mark.parametrize("raw", [None, 99, -7])
def test_missing_or_unrecognized_raw_lock_state(raw):
    assert snapshot(make_lock(raw))["lockState"] == "unknown"


@pytest.mark.parametrize("device_type", sorted(EXPECTED))
def test_snapshot_carries_device_classification(device_type):
    s = snapshot(make_lock(device_type=device_type))
    family, maturity, transport, command_policy = EXPECTED[device_type]
    assert (s["deviceType"], s["family"], s["maturity"], s["transportClass"], s["commandPolicy"],
            s["documentedType"]) == (device_type, family, maturity, transport, command_policy, True)


@pytest.mark.parametrize(("mode", "expected"), [
    (OperatingMode.SCHLAGE, "schlage"),
    (OperatingMode.HOMEKIT, "homekit"),
    (OperatingMode.SIMULTANEOUS, "simultaneous"),
    (OperatingMode.UNKNOWN, "unknown"),
    (None, "not_reported"),
])
def test_operating_modes(mode, expected):
    assert snapshot(make_lock(operating_mode=mode))["operatingMode"] == expected


@pytest.mark.parametrize(("state", "expected"), [
    (DoorState.OPEN, "open"), (DoorState.CLOSED, "closed"), (DoorState.FAULTY, "faulty"),
    (DoorState.UNKNOWN, "unknown"), (None, "not_reported"),
])
def test_door_states(state, expected):
    assert snapshot(make_lock(door_state=state))["doorState"] == expected


@pytest.mark.parametrize(("level", "expected"), [
    (87, 87), (0, 0), (100, 100), (None, None), (101, None), (-1, None), (True, None), ("87", None), (87.5, None),
])
def test_battery_level_is_never_invented(level, expected):
    assert snapshot(make_lock(battery_level=level))["batteryLevel"] == expected


@pytest.mark.parametrize(("state", "expected"), [
    (BatteryState.NORMAL, "normal"), (BatteryState.LOW, "low"),
    (BatteryState.CRITICALLY_LOW, "critical"), (BatteryState.UNKNOWN, "unknown"), (None, "unknown"),
])
def test_battery_low_states(state, expected):
    assert snapshot(make_lock(battery_low_state=state))["batteryLow"] == expected


@pytest.mark.parametrize(("action", "expected"), [
    ("thumbTurn", "thumbturn"), ("accesscode", "keypad"), ("virtualKey", "remote"),
    ("AppleHomeNFC", "nfc"), ("1touchLocking", "one_touch"), ("autoRelock", "auto_lock"),
    ("deepQuery", "cloud_query"), ("periodicDeepQuery", "cloud_query"),
    ("somethingNew", "unknown"), ("", "unknown"),
])
def test_last_action_kinds(action, expected):
    meta = FakeLockStateMetadata(action_type=action, uuid=PLANTED[0], name=PLANTED[1])
    s = snapshot(make_lock(lock_state_metadata=meta))
    assert s["lastActionKind"] == expected
    assert PLANTED[0] not in json.dumps(s) and PLANTED[1] not in json.dumps(s)


def test_missing_metadata_is_unknown_action():
    assert snapshot(make_lock(lock_state_metadata=None))["lastActionKind"] == "unknown"


TIMESTAMPS = [
    ("2026-12-12T20:00:00.123Z", "2026-12-12T20:00:00.123000Z"),
    ("2026-12-12T20:00:00Z", "2026-12-12T20:00:00.000000Z"),
    ("2026-12-12T20:00:00", "2026-12-12T20:00:00.000000Z"),  # naive: assumed UTC
    ("2026-12-12T12:00:00-08:00", "2026-12-12T20:00:00.000000Z"),
    ("2026-12-13T01:30:00.5+05:30", "2026-12-12T20:00:00.500000Z"),
    ("2026-12-12T20:00:00.123456+00:00", "2026-12-12T20:00:00.123456Z"),
    ("<REDACTED>", None),
    ("yesterday", None),
    ("", None),
    (1765569600, None),
    (None, None),
    ("2026-12-12T20:00:00Z" + "0" * 60, None),
]


@pytest.mark.parametrize(("raw", "expected"), TIMESTAMPS)
def test_normalize_timestamp(raw, expected):
    assert normalize_timestamp(raw) == expected


def test_contact_prefers_last_talked_time():
    s = snapshot(make_lock(diagnostics=diagnostics("2026-12-12T20:00:00Z", "2026-12-12T19:00:00Z")))
    assert (s["lastContactAt"], s["contactSource"]) == ("2026-12-12T20:00:00.000000Z", "lastTalkedTime")


def test_contact_falls_back_to_connectivity_updated():
    for talked in (None, "<REDACTED>", "garbage"):
        s = snapshot(make_lock(diagnostics=diagnostics(talked, "2026-12-12T19:00:00Z")))
        assert (s["lastContactAt"], s["contactSource"]) == ("2026-12-12T19:00:00.000000Z", "connectivityUpdated")


def test_command_clock_is_connectivity_updated_even_when_last_talked_time_wins():
    # E1: lastContactAt follows lastTalkedTime when present; the command clock
    # stays on connectivityUpdated.
    s = snapshot(make_lock(diagnostics=diagnostics("2026-12-12T20:00:00Z", "2026-12-12T19:00:00Z")))
    assert s["contactSource"] == "lastTalkedTime"
    assert s["connectivityUpdatedAt"] == "2026-12-12T19:00:00.000000Z"


@pytest.mark.parametrize("raw", [None, "<REDACTED>", "garbage", 1765569600])
def test_command_clock_is_null_without_a_usable_connectivity_updated(raw):
    s = snapshot(make_lock(diagnostics=diagnostics("2026-12-12T20:00:00Z", raw)))
    assert s["connectivityUpdatedAt"] is None


def test_command_clock_is_null_when_diagnostics_fail():
    assert snapshot(make_lock(diagnostics_error=RuntimeError(PLANTED[0])))["connectivityUpdatedAt"] is None


def test_contact_none_when_both_missing():
    s = snapshot(make_lock(diagnostics=diagnostics()))
    assert (s["lastContactAt"], s["contactSource"]) == (None, "none")


def test_contact_none_when_diagnostics_fail():
    s = snapshot(make_lock(diagnostics_error=RuntimeError(PLANTED[0])))
    assert (s["lastContactAt"], s["contactSource"]) == (None, "none")
    assert PLANTED[0] not in json.dumps(s)


@pytest.mark.parametrize(("minutes", "expected"), [
    (60, 7320), (15, 1920), (None, 7200), ("<REDACTED>", 7200), (0, 7200), (True, 7200),
])
def test_contact_threshold_comes_from_the_locks_deep_query_setting(minutes, expected):
    diag = diagnostics(None, "2026-12-12T19:00:00Z", deep_query_minutes=minutes)
    assert snapshot(make_lock(diagnostics=diag))["contactStaleAfterS"] == expected


def test_contact_threshold_falls_back_when_diagnostics_fail():
    s = snapshot(make_lock(diagnostics_error=RuntimeError(PLANTED[0])))
    assert s["contactStaleAfterS"] == 7200


def test_diagnostics_are_read_once_per_snapshot():
    lock = make_lock(diagnostics=diagnostics("2026-12-12T20:00:00Z", deep_query_minutes=60))
    calls = []
    original = lock.get_diagnostics
    lock.get_diagnostics = lambda: calls.append(1) or original()
    s = snapshot(lock)
    assert len(calls) == 1
    assert (s["contactSource"], s["contactStaleAfterS"]) == ("lastTalkedTime", 7320)


def test_snapshot_has_exactly_the_documented_fields():
    s = snapshot(make_lock())
    assert tuple(s) == SNAPSHOT_FIELDS
    assert s["deviceId"] == SYNTHETIC_DEVICE_ID
    assert (s["fetchedAt"], s["fetchSeq"]) == (FETCHED_AT, 7)


def test_unused_sensitive_lock_fields_never_reach_the_snapshot():
    # FakeLock carries planted values in serial_number, users and _cat, and a
    # MAC address. None of them may appear in the snapshot.
    out = json.dumps(snapshot(make_lock()))
    for planted in PLANTED:
        assert planted not in out
    assert "02:00:5e:10:00:01" not in out


def test_snapshot_round_trips_through_protocol():
    s = snapshot(make_lock())
    assert json.loads(encode_ok(1, {"locks": [s]}))["result"]["locks"][0] == s


@pytest.mark.parametrize("device_id", [None, "", 123])
def test_missing_device_id_raises(device_id):
    with pytest.raises(MappingError):
        snapshot(make_lock(device_id=device_id))


def test_build_snapshots_skips_unmappable():
    snaps, skipped = build_snapshots([make_lock(), make_lock(device_id=""), make_lock(device_id="d2")],
                                     fetched_at=FETCHED_AT, fetch_seq=3)
    assert [s["deviceId"] for s in snaps] == [SYNTHETIC_DEVICE_ID, "d2"] and skipped == 1


def test_connected_must_be_true_not_truthy():
    assert snapshot(make_lock(connected=1))["connected"] is False
    assert snapshot(make_lock(connected=True))["connected"] is True


def test_long_text_fields_are_capped():
    s = snapshot(make_lock(name="n" * 500, model_name="m" * 500, firmware_version="f" * 500))
    assert (len(s["name"]), len(s["modelName"]), len(s["firmwareVersion"])) == (200, 64, 64)
