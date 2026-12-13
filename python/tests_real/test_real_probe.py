"""The M2b probe against the real pyschlage classes, network blocked.

Synthetic data only. Planted identifiers and credentials must never reach the
probe's output, and the read-only guard must refuse every request except
``GET devices`` before any network I/O.
"""

from __future__ import annotations

import json
import sys

import pytest

import pyschlage.auth
import pyschlage.lock
import pycognito

from schlage_helper import probe

PLANTED_DEVICE_ID = "0c7d3f2e-9a51-4b8e-b6d4-5e1f2a3b4c5d"
PLANTED_NAME = "Plantedfrontdoorname"
PLANTED_MAC = "AA:BB:CC:DD:EE:FF"
PLANTED_SERIAL = "PLANTEDSERIAL0123456789"
PLANTED_USER_EMAIL = "planted.user@example.invalid"
PLANTED_USER_ID = "9f8e7d6c-5b4a-4321-8fed-cba987654321"
PLANTED_CAT = "plantedcatvalue0123456789abcdefplanted"
USERNAME = "probe.tester.synthetic@example.invalid"
PASSWORD = "Synthetic-Pa55word-not-real"


def synthetic_lock_json(talked: str = "2026-12-13T17:00:00.000Z") -> dict:
    return {
        "deviceId": PLANTED_DEVICE_ID,
        "name": PLANTED_NAME,
        "modelName": "BE489WB",
        "devicetypeId": "be489wifi",
        "connected": True,
        "connectivityUpdated": "2026-12-13T16:59:00.000Z",
        "lastUpdated": "2026-12-13T17:00:01.000Z",
        "created": "2020-01-01T00:00:00.000Z",
        "role": "owner",
        "timezone": "America/Los_Angeles",
        "CAT": PLANTED_CAT,
        "macAddress": PLANTED_MAC,
        "users": [{"identityId": PLANTED_USER_ID, "email": PLANTED_USER_EMAIL,
                   "friendlyName": "Planted Person", "role": "owner"}],
        "attributes": {
            "lockState": 1,
            "batteryLevel": 87,
            "batteryLowState": 0,
            "mainFirmwareVersion": "10.00.00264",
            "macAddress": PLANTED_MAC,
            "serialNumber": PLANTED_SERIAL,
            "lastTalkedTime": talked,
            "opMode": 0,
            "periodicDeepQueryTimeSetting": 60,
            "lockStateMetadata": {"actionType": "thumbTurn", "UUID": PLANTED_USER_ID,
                                  "name": "Planted Person"},
        },
    }


def planted_values() -> list[str]:
    return [PLANTED_DEVICE_ID, PLANTED_NAME, PLANTED_MAC, PLANTED_SERIAL, PLANTED_USER_EMAIL,
            PLANTED_USER_ID, PLANTED_CAT, "Planted Person", "America/Los_Angeles",
            USERNAME, PASSWORD]


@pytest.fixture
def guarded(monkeypatch):
    """Install the guard, undoing every patch after the test."""
    for owner, name in ((pycognito.Cognito, "authenticate"),
                        (pycognito.Cognito, "renew_access_token"),
                        (pyschlage.auth.Auth, "request")):
        monkeypatch.setattr(owner, name, getattr(owner, name))
    for name, value in list(vars(pyschlage.lock.Lock).items()):
        if callable(value):
            monkeypatch.setattr(pyschlage.lock.Lock, name, value)
    counters = probe.Counters()
    probe.install_guard(counters)
    return counters


@pytest.mark.parametrize("method,path", [
    ("put", "devices/x"), ("post", "devices/x/commands"), ("delete", "devices/x"),
    ("get", "devices/x"), ("get", "devices/x/accesscodes"), ("get", "users/@me"),
    ("get", "devices/x/logs"),
])
def test_guard_refuses_everything_but_get_devices(guarded, method, path):
    auth = pyschlage.Auth(USERNAME, PASSWORD)
    with pytest.raises(probe.ProbeGuardError):
        auth.request(method, path)
    assert guarded.refused == 1
    assert guarded.api_get_devices == 0


def test_guard_lets_get_devices_reach_the_transport_only(guarded):
    auth = pyschlage.Auth(USERNAME, PASSWORD)
    # GET devices passes the guard and then hits the (blocked) network: the
    # failure must come from the network block, not from the guard.
    with pytest.raises(Exception) as excinfo:
        auth.request("get", "devices", params={"archetype": "lock"})
    assert not isinstance(excinfo.value, probe.ProbeGuardError)
    assert guarded.api_get_devices == 1
    assert guarded.password_logins == 1  # SRP attempted, then blocked
    assert guarded.password_login_failures == 1


@pytest.mark.parametrize("method", ["lock", "unlock", "refresh", "refresh_access_codes",
                                    "get_access_codes", "set_beeper", "logs"])
def test_guard_disables_writing_and_code_methods(guarded, method):
    lock = pyschlage.lock.Lock.from_json(pyschlage.Auth(USERNAME, PASSWORD), synthetic_lock_json())
    with pytest.raises(probe.ProbeGuardError):
        getattr(lock, method)()


def test_lock_record_contains_no_planted_value():
    lock = pyschlage.lock.Lock.from_json(None, synthetic_lock_json())
    tracker = probe.Tracker()
    fetched = probe.utc_now()
    record = probe.lock_record(lock, fetched, 1, tracker)
    fields = probe.presence_record(lock)
    text = json.dumps([record, fields])
    for value in planted_values():
        assert value.lower() not in text.lower(), value
    assert record["deviceType"] == "be489wifi"
    assert record["role"] == "owner"
    assert record["lock"].startswith("lock#") and len(record["lock"]) == 17
    assert record["timestamps"]["attributes.lastTalkedTime"]["shape"] == "9999-99-99T99:99:99.999Z"
    assert record["timestamps"]["created"] == {"shape": "9999-99-99T99:99:99.999Z", "parsed": True}
    assert record["lockTimezone"] == "absent"
    assert record["accountTimezone"]["type"] == "iana"
    assert fields["lockAttributes"]["mac_address"] == "set"
    assert fields["deviceJsonKeys"]["attributes.macAddress"] == "redacted"


def test_naive_timestamp_reports_both_interpretations():
    now = probe.utc_now()
    report = probe.ts_report("2026-12-13T17:00:00", now)
    assert report["naive"] is True
    assert "ageIfMachineLocalS" in report
    assert probe.ts_shape("not a timestamp") == "<unexpected-shape>"


def test_tracker_measures_gaps_between_distinct_values():
    tracker = probe.Tracker()
    now = probe.utc_now()
    results = []
    for talked in ("2026-12-13T17:00:00Z", "2026-12-13T17:00:00Z", "2026-12-13T17:05:00Z"):
        results.append(tracker.observe("lock#x", "t", probe.ts_report(talked, now)))
    assert results == [None, False, True]
    assert tracker.summary()["lock#x"]["t"]["gapsBetweenDistinctValuesS"] == [300.0]


class FakeBackend:
    def __init__(self, version):
        self.logins = 0
        self.reads = 0

    def login(self, username, password):
        assert (username, password) == (USERNAME, PASSWORD)
        self.logins += 1

    def fetch_locks(self):
        self.reads += 1
        return [pyschlage.lock.Lock.from_json(None, synthetic_lock_json())]


def test_main_end_to_end_output_is_clean(tmp_path, monkeypatch, capsys, guarded):
    out = tmp_path / "probe.jsonl"
    answers = iter([USERNAME, PASSWORD])
    monkeypatch.setattr(probe.getpass, "getpass", lambda prompt="": next(answers))
    monkeypatch.setattr(sys.stdin, "isatty", lambda: True, raising=False)
    monkeypatch.setattr(probe, "PyschlageBackend", FakeBackend)
    monkeypatch.setattr(probe, "install_guard", lambda counters: None)
    monkeypatch.setattr(probe.signal, "signal", lambda *a: None)
    code = probe.main(["--account", "owner", "--out", str(out)])
    assert code == 0
    printed = capsys.readouterr().out
    written = out.read_text()
    for value in planted_values():
        assert value.lower() not in printed.lower(), value
        assert value.lower() not in written.lower(), value
    lines = [json.loads(line) for line in written.splitlines()]
    assert [line["type"] for line in lines] == ["start", "login", "read", "fields", "summary"]
    summary = lines[-1]
    assert summary["redactorHits"] == 0
    assert summary["readsOk"] == 1 and summary["stopReason"] == "completed"
    assert '"credentialsAbsentFromOutput": "pass"' in printed
    assert oct(out.stat().st_mode & 0o777) == "0o600"


def test_main_refuses_without_a_terminal(tmp_path, monkeypatch):
    monkeypatch.setattr(sys.stdin, "isatty", lambda: False, raising=False)
    called = []
    monkeypatch.setattr(probe.getpass, "getpass", lambda prompt="": called.append(1))
    assert probe.main(["--account", "owner", "--out", str(tmp_path / "x")]) == 2
    assert called == []
    assert not (tmp_path / "x").exists()


def test_server_skew_parses_http_date():
    from datetime import datetime, timezone
    fetched = datetime(2026, 12, 13, 17, 0, 2, tzinfo=timezone.utc)
    assert probe.server_skew("Sun, 13 Dec 2026 17:00:00 GMT", fetched) == 2.0
    assert probe.server_skew("garbage", fetched) is None
    assert probe.server_skew(None, fetched) is None


def test_action_type_is_reported_as_a_token():
    lock = pyschlage.lock.Lock.from_json(None, synthetic_lock_json())
    record = probe.lock_record(lock, probe.utc_now(), 1, probe.Tracker())
    assert record["actionType"] == "thumbTurn"


def test_interval_floor():
    with pytest.raises(SystemExit):
        probe.parse_args(["--account", "owner", "--out", "x", "--interval", "10"])
