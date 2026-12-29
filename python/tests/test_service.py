"""In-process runtime tests: workers, ordering, outcomes, logging."""

from __future__ import annotations

import io
import json
import sys
import threading
import time
import types

from datetime import datetime, timedelta, timezone

import pytest
from fakes import (
    PLANTED, PLANTED_EMAIL, PLANTED_PASSWORD, PLANTED_SECRET, SYNTHETIC_DEVICE_ID, FakeBackend, NotAuthorizedError, UnknownError,
    make_lock,
)

from schlage_helper import policy
from schlage_helper.backend import PyschlageBackend, UnavailableBackend
from schlage_helper.errors import MESSAGES, Kind
from schlage_helper.redact import log_id
from schlage_helper.service import Service


class Capture(io.TextIOBase):
    """Collects written lines and lets a test wait for them."""

    def __init__(self) -> None:
        self.lines: list[tuple[float, dict]] = []
        self.raw: list[str] = []
        self._cv = threading.Condition()

    def write(self, text: str) -> int:
        with self._cv:
            self.raw.append(text)
            for part in text.splitlines():
                self.lines.append((time.monotonic(), json.loads(part)))
            self._cv.notify_all()
        return len(text)

    def wait(self, count: int, timeout: float = 5.0) -> list[dict]:
        with self._cv:
            assert self._cv.wait_for(lambda: len(self.lines) >= count, timeout), self.lines
            return [obj for _, obj in self.lines]

    def by_id(self, request_id) -> dict:
        return next(obj for _, obj in self.lines if obj.get("id") == request_id)

    def arrival(self, request_id) -> float:
        return next(t for t, obj in self.lines if obj.get("id") == request_id)

    def text(self) -> str:
        with self._cv:
            return "".join(self.raw)


def make_service(backend=None, **kwargs):
    out, log = Capture(), Capture()
    return Service(backend or FakeBackend(), out, log, **kwargs), out, log


def send(service, obj) -> bool:
    return service.handle_line(json.dumps(obj).encode())


@pytest.fixture
def eligible(monkeypatch):
    """Pin the allowlist to the synthetic lock's type, so these tests do not
    depend on the frozen D14 value."""
    monkeypatch.setattr(policy, "COMMAND_ALLOWLIST", frozenset({"be489wifi"}))


SET_LOCK = {"deviceId": SYNTHETIC_DEVICE_ID, "locked": True, "allowUnlock": False, "unlockUnresolved": False, "sendBy": None}
# outcome() adds a live "sendBy" to an unlock that has none.
SET_UNLOCK = {"deviceId": SYNTHETIC_DEVICE_ID, "locked": False, "allowUnlock": True, "unlockUnresolved": False}


def test_hello():
    service, out, _ = make_service()
    assert send(service, {"id": 1, "method": "hello"}) is True
    result = out.wait(1)[0]["result"]
    assert (result["protocol"], result["backend"], result["pyschlage"], result["loginCount"]) == (
        1, "available", "0.0.0+fake", 0)
    assert result["unlockEnabled"] is False


@pytest.mark.parametrize(("flag", "expected"), [(True, True), (False, False), (1, False), ("true", False)])
def test_hello_reports_the_spawn_unlock_setting(flag, expected):
    service, out, log = make_service(unlock_enabled=flag)
    service.handle_line(b'{"id":1,"method":"hello"}')
    assert out.wait(1)[0]["result"]["unlockEnabled"] is expected


def test_list_locks_snapshots_and_sequential_fetch_seq():
    service, out, _ = make_service()
    for i in (1, 2, 3):
        send(service, {"id": i, "method": "list_locks"})
        out.wait(i)
    results = [out.by_id(i)["result"] for i in (1, 2, 3)]
    assert [r["fetchSeq"] for r in results] == [1, 2, 3]
    snap = results[0]["locks"][0]
    assert snap["deviceId"] == SYNTHETIC_DEVICE_ID and snap["fetchSeq"] == 1 and results[0]["skipped"] == 0
    # The synthetic lock reports contact like the observed one: connectivityUpdated only.
    assert snap["contactSource"] == "connectivityUpdated" and snap["lockState"] == "locked"
    assert snap["connectivityUpdatedAt"] == snap["lastContactAt"] is not None


def test_set_locked_during_slow_read_finishes_first(eligible):
    backend = FakeBackend([{"raw_lock_state": 0}], read_delay_s=2.0)
    service, out, _ = make_service(backend)
    t0 = time.monotonic()
    send(service, {"id": "read", "method": "list_locks"})
    time.sleep(0.1)
    send(service, {"id": "cmd", "method": "set_locked", "params": SET_LOCK})
    out.wait(2, timeout=6)
    cmd, read = out.by_id("cmd"), out.by_id("read")
    assert out.arrival("cmd") < out.arrival("read")
    assert out.arrival("cmd") - t0 < 1.0 and out.arrival("read") - t0 >= 2.0
    assert cmd["result"]["outcome"] == "accepted"
    # The slow read started first, so it carries the lower sequence number even
    # though it returned last: Node drops it instead of the command's newer read.
    assert read["result"]["fetchSeq"] < cmd["result"]["fetchSeq"]
    assert read["result"]["locks"][0]["lockState"] == "locked"


def test_fetch_seq_is_strictly_increasing_in_fetch_order(eligible):
    backend = FakeBackend([{}], read_delay_s=0.02)
    service, out, _ = make_service(backend)
    n = 0
    for round_ in range(15):
        send(service, {"id": f"r{round_}", "method": "list_locks"})
        send(service, {"id": f"c{round_}", "method": "set_locked", "params": SET_LOCK})
        n += 2
        out.wait(n)
    seqs = []
    for _, obj in out.lines:
        seqs.append(obj["result"]["fetchSeq"])
    assert sorted(seqs) == list(range(1, 31))  # every read numbered once, no gaps or repeats
    reads = [out.by_id(f"r{i}")["result"]["fetchSeq"] for i in range(15)]
    cmds = [out.by_id(f"c{i}")["result"]["fetchSeq"] for i in range(15)]
    assert reads == sorted(reads) and cmds == sorted(cmds)
    assert len(set(reads) | set(cmds)) == 30


def test_hanging_read_does_not_block_hello_or_commands(eligible):
    backend = FakeBackend([{"raw_lock_state": 0}], hang_read=True)
    service, out, _ = make_service(backend)
    send(service, {"id": "stuck", "method": "list_locks"})
    time.sleep(0.1)
    t0 = time.monotonic()
    send(service, {"id": "h", "method": "hello"})
    send(service, {"id": "cmd", "method": "set_locked", "params": SET_LOCK})
    out.wait(2)
    assert out.arrival("h") - t0 < 0.5
    assert out.by_id("cmd")["result"]["outcome"] == "accepted"
    assert all(obj.get("id") != "stuck" for _, obj in out.lines)


def test_busy_worker_rejects_instead_of_queueing():
    service, out, _ = make_service(FakeBackend(hang_read=True))
    send(service, {"id": 1, "method": "list_locks"})
    send(service, {"id": 2, "method": "login", "params": {"username": "u@example.invalid", "password": "x"}})
    busy = out.wait(1)[0]
    assert busy["id"] == 2 and busy["error"]["kind"] == "protocol" and busy["error"]["subkind"] == "worker_busy"


def test_worker_is_free_again_as_soon_as_its_response_is_visible():
    service, out, _ = make_service()
    for i in range(50):
        send(service, {"id": i, "method": "list_locks"})
        out.wait(i + 1)
    assert all(obj.get("ok") is True for _, obj in out.lines)


def ms_from_now(ms):
    return int(time.time() * 1000) + ms


def outcome(service, out, params, request_id="x"):
    params = {"sendBy": ms_from_now(4000), **params}
    send(service, {"id": request_id, "method": "set_locked", "params": params})
    out.wait(len(out.lines) + 1)
    return out.by_id(request_id)


@pytest.mark.parametrize("device_type", ["be489wb", "be489wb2", "be489wifi3", "be499wifi", "fe789wifi", "fe789wifi2", "be459", "be889"])
def test_refused_when_type_not_allowlisted(device_type):
    # Documented, but not in the D14 allowlist.
    service, out, _ = make_service(FakeBackend([{"raw_lock_state": 0, "device_type": device_type}]))
    r = outcome(service, out, SET_LOCK)["result"]
    assert (r["outcome"], r["reason"]) == ("refused", "not_allowlisted")


@pytest.mark.parametrize("device_type", ["be489wifi2", "be499wifi2", "be889wifi", "be459wifi"])
def test_added_types_are_accepted_with_the_real_allowlist(device_type):
    # No "eligible" fixture: this uses the shipped D14 allowlist.
    service, out, _ = make_service(FakeBackend([{"raw_lock_state": 0, "device_type": device_type}]))
    assert outcome(service, out, SET_LOCK)["result"]["outcome"] == "accepted"


def later(seconds):
    """A service clock running ``seconds`` ahead of FakeBackend's contact time."""
    return lambda: datetime.now(timezone.utc) + timedelta(seconds=seconds)


@pytest.mark.parametrize(("deep_query_minutes", "ahead_s", "expected"), [
    (1, 200, "accepted"),      # threshold 2 x 1 x 60 + 120 = 240 s
    (1, 300, "refused"),
    (60, 7000, "accepted"),    # threshold 7320 s
    (60, 7500, "refused"),
    (None, 7000, "accepted"),  # not reported: fallback 7200 s
    (None, 7300, "refused"),
])
def test_contact_threshold_is_derived_per_lock(eligible, deep_query_minutes, ahead_s, expected):
    backend = FakeBackend([{"raw_lock_state": 0, "deep_query_minutes": deep_query_minutes}])
    service, out, _ = make_service(backend, clock=later(ahead_s))
    r = outcome(service, out, SET_LOCK)["result"]
    assert r["outcome"] == expected
    if expected == "refused":
        assert r["reason"] == "contact_stale" and backend.writes == []


def test_list_locks_reports_each_locks_own_threshold():
    backend = FakeBackend([{"device_id": "00000000-0000-4000-8000-00000000a001", "deep_query_minutes": 60},
                           {"device_id": "00000000-0000-4000-8000-00000000a002", "deep_query_minutes": 15},
                           {"device_id": "00000000-0000-4000-8000-00000000a003"}])
    service, out, _ = make_service(backend)
    send(service, {"id": 1, "method": "list_locks"})
    locks = out.wait(1)[0]["result"]["locks"]
    assert [s["contactStaleAfterS"] for s in locks] == [7320, 1920, 7200]


def clock_skew(server_date):
    at = datetime(2026, 12, 13, 17, 0, 2, 600_000, tzinfo=timezone.utc)
    service, out, _ = make_service(FakeBackend(server_date=server_date), clock=lambda: at)
    send(service, {"id": 1, "method": "list_locks"})
    return out.wait(1)[0]["result"]["clockSkewS"]


def test_clock_skew_is_local_time_minus_the_http_date():
    assert clock_skew("Sun, 13 Dec 2026 17:00:00 GMT") == 3
    assert clock_skew("Sun, 13 Dec 2026 20:00:02 GMT") == -10_799


def test_clock_skew_is_null_without_a_usable_date():
    for header in (None, "", "garbage", "Sun, 99 Dec 2026 17:00:00 GMT", "2026-12-13T17:00:00Z"):
        assert clock_skew(header) is None, header


def test_both_kinds_of_bad_record_are_counted_as_skipped():
    backend = FakeBackend([{}, {"device_id": ""}], unreadable=("KeyError", "TypeError"))
    service, out, _ = make_service(backend)
    send(service, {"id": 1, "method": "list_locks"})
    result = out.wait(1)[0]["result"]
    assert [lock["deviceId"] for lock in result["locks"]] == [SYNTHETIC_DEVICE_ID]
    assert result["skipped"] == 3


def test_no_content_of_a_bad_record_reaches_output_or_log(monkeypatch):
    # The real backend, over stand-ins for the parts of pyschlage it uses.
    class Lock:
        @staticmethod
        def from_json(auth, record):
            if record != "good":
                raise ValueError(f"cannot read {record!r}")
            return make_lock()

    response = types.SimpleNamespace(headers={}, json=lambda: ["good", {"name": PLANTED_SECRET, "users": [PLANTED_EMAIL]}])
    for name, content in {
        "pyschlage": {"request": types.SimpleNamespace(get_locks=lambda: "get")},
        "pyschlage.common": {"send": lambda auth, req: response},
        "pyschlage.lock": {"Lock": Lock},
    }.items():
        module = types.ModuleType(name)
        vars(module).update(content)
        monkeypatch.setitem(sys.modules, name, module)
    backend = PyschlageBackend("0.0.0")
    backend._auth = object()
    service, out, log = make_service(backend)
    send(service, {"id": 1, "method": "list_locks"})
    result = out.wait(1)[0]["result"]
    assert (len(result["locks"]), result["skipped"]) == (1, 1)
    assert [r["excType"] for r in log.wait(1) if r["event"] == "record_unreadable"] == ["ValueError"]
    for planted in PLANTED:
        assert planted not in out.text() and planted not in log.text()


def test_refused_when_missing_from_list(eligible):
    service, out, _ = make_service()
    r = outcome(service, out, {**SET_LOCK, "deviceId": "not-there"})["result"]
    assert (r["outcome"], r["reason"]) == ("refused", "missing_from_list")


@pytest.mark.parametrize("allow_unlock", [False, True])
def test_unlock_is_refused_without_the_spawn_flag(eligible, allow_unlock):
    # Layer 3: the request bit alone never unlocks. The backend is opted in
    # here, so only the policy's spawn flag stands in the way.
    backend = FakeBackend([{"raw_lock_state": 1}], unlock_enabled=True)
    service, out, _ = make_service(backend)
    r = outcome(service, out, {**SET_UNLOCK, "allowUnlock": allow_unlock})["result"]
    assert (r["outcome"], r["reason"]) == ("refused", "unlock_not_allowed")
    assert backend.writes == [] and backend.refused_writes == []


def test_unlock_is_refused_without_the_request_bit(eligible):
    backend = FakeBackend([{"raw_lock_state": 1}], unlock_enabled=True)
    service, out, _ = make_service(backend, unlock_enabled=True)
    r = outcome(service, out, {**SET_UNLOCK, "allowUnlock": False})["result"]
    assert (r["outcome"], r["reason"]) == ("refused", "unlock_not_allowed")
    assert backend.writes == [] and backend.refused_writes == []


def test_backend_refuses_unlock_when_only_the_service_is_opted_in(eligible):
    # Layer 4 on its own: the policy passes, the backend (built without the
    # flag) still refuses before touching the lock. Nothing was sent.
    backend = FakeBackend([{"raw_lock_state": 1}], unlock_enabled=False)
    service, out, log = make_service(backend, unlock_enabled=True)
    resp = outcome(service, out, SET_UNLOCK)
    assert resp["ok"] is True
    assert (resp["result"]["outcome"], resp["result"]["reason"]) == ("refused", "unlock_not_allowed")
    assert backend.writes == [] and backend.refused_writes == [(SYNTHETIC_DEVICE_ID, False)]
    time.sleep(0.05)
    assert '"event":"command_refused_by_backend_guard"' in log.text()


def test_opted_in_unlock_is_accepted_with_exactly_one_write(eligible):
    backend = FakeBackend([{"raw_lock_state": 1}], unlock_enabled=True)
    service, out, log = make_service(backend, unlock_enabled=True)
    r = outcome(service, out, SET_UNLOCK)["result"]
    assert r["outcome"] == "accepted"
    assert set(r) == {"outcome", "preConnectivityUpdatedAt", "preSnapshot", "fetchSeq"}
    assert r["preSnapshot"]["lockState"] == "locked"  # taken before the write; the echo is ignored
    assert backend.writes == [(SYNTHETIC_DEVICE_ID, False)]
    time.sleep(0.05)
    assert '"lockState":"unknown"' not in out.text() + log.text()
    assert '"event":"command_accepted"' in log.text() and '"locked":false' in log.text()


def test_opted_in_unlock_of_an_unlocked_lock_is_already(eligible):
    backend = FakeBackend([{"raw_lock_state": 0}], unlock_enabled=True)
    service, out, _ = make_service(backend, unlock_enabled=True)
    r = outcome(service, out, SET_UNLOCK)["result"]
    assert r["outcome"] == "already" and r["snapshot"]["lockState"] == "unlocked"
    assert backend.writes == []


def test_opted_in_unlock_still_needs_fresh_contact(eligible):
    backend = FakeBackend([{"raw_lock_state": 1, "contact_age_s": 99_999}], unlock_enabled=True)
    service, out, _ = make_service(backend, unlock_enabled=True)
    r = outcome(service, out, SET_UNLOCK)["result"]
    assert (r["outcome"], r["reason"]) == ("refused", "contact_stale")
    assert backend.writes == []


def test_opted_in_service_still_locks_with_allow_unlock_false(eligible):
    backend = FakeBackend([{"raw_lock_state": 0}], unlock_enabled=True)
    service, out, _ = make_service(backend, unlock_enabled=True)
    assert outcome(service, out, SET_LOCK)["result"]["outcome"] == "accepted"
    assert backend.writes == [(SYNTHETIC_DEVICE_ID, True)]


def test_write_is_called_with_the_request_bit(eligible):
    seen = []
    backend = FakeBackend([{"raw_lock_state": 1}], unlock_enabled=True)
    real = backend.write_locked

    def spy(lock, locked, *, allow_unlock):
        seen.append((locked, allow_unlock))
        return real(lock, locked, allow_unlock=allow_unlock)

    backend.write_locked = spy
    service, out, _ = make_service(backend, unlock_enabled=True)
    outcome(service, out, SET_UNLOCK)
    assert seen == [(False, True)]


def test_already_in_target_sends_no_write(eligible):
    backend = FakeBackend([{"raw_lock_state": 1}])
    service, out, _ = make_service(backend)
    r = outcome(service, out, SET_LOCK)["result"]
    assert r["outcome"] == "already" and r["snapshot"]["lockState"] == "locked"
    assert backend.writes == []


def test_accepted_reports_pre_state_and_ignores_write_echo(eligible):
    backend = FakeBackend([{"raw_lock_state": 0}])
    service, out, log = make_service(backend)
    r = outcome(service, out, SET_LOCK)["result"]
    assert set(r) == {"outcome", "preConnectivityUpdatedAt", "preSnapshot", "fetchSeq"}
    assert r["outcome"] == "accepted"
    assert r["preSnapshot"]["lockState"] == "unlocked"  # taken before the write; echo ignored
    assert r["preConnectivityUpdatedAt"] == r["preSnapshot"]["connectivityUpdatedAt"] is not None
    assert r["preSnapshot"]["fetchSeq"] == r["fetchSeq"]
    assert backend.writes == [(SYNTHETIC_DEVICE_ID, True)]
    # The fake's echo blanks the object's state; it must reach no output at all.
    time.sleep(0.05)
    assert '"lockState":"unknown"' not in out.text() + log.text()


def test_each_command_writes_exactly_once(eligible):
    backend = FakeBackend([{"raw_lock_state": 0, "on_write": "never"}])
    service, out, _ = make_service(backend)
    for i in range(3):
        assert outcome(service, out, SET_LOCK, request_id=f"c{i}")["result"]["outcome"] == "accepted"
    assert backend.writes == [(SYNTHETIC_DEVICE_ID, True)] * 3


@pytest.mark.parametrize(("guard", "reason"), [
    ("unlock", "unlock_not_allowed"),
    ("type", "not_allowlisted"),
])
def test_backend_guard_refusal_means_nothing_was_sent(eligible, monkeypatch, guard, reason):
    # Reachable only if the policy check were bypassed: the backend's own guard
    # raises before touching the lock, so the result is a refusal, not unknown.
    from schlage_helper import backend as backend_mod
    from schlage_helper import service as service_mod

    backend = FakeBackend([{"raw_lock_state": 0}])
    error = backend_mod.UnlockDisabledError if guard == "unlock" else backend_mod.CommandsDisabledError

    def raising(lock, locked, *, allow_unlock):
        raise error("guard")

    backend.write_locked = raising
    monkeypatch.setattr(service_mod, "command_refusal", lambda *a, **k: None)
    service, out, _ = make_service(backend)
    resp = outcome(service, out, SET_LOCK)
    assert resp["ok"] is True and (resp["result"]["outcome"], resp["result"]["reason"]) == ("refused", reason)


def test_write_error_says_write_attempted(eligible):
    backend = FakeBackend([{"raw_lock_state": 0}], write_error=UnknownError("x", status_code=503))
    service, out, _ = make_service(backend)
    resp = outcome(service, out, SET_LOCK)
    assert resp["ok"] is False and resp["writeAttempted"] is True
    assert (resp["error"]["kind"], resp["error"]["httpStatus"]) == ("cloud", 503)


def test_fetch_error_says_no_write_attempted(eligible):
    backend = FakeBackend(fetch_error=UnknownError("x", status_code=401))
    service, out, _ = make_service(backend)
    resp = outcome(service, out, SET_LOCK)
    assert resp["ok"] is False and resp["writeAttempted"] is False
    assert resp["error"]["kind"] == "session_expired"


@pytest.mark.parametrize(("status", "kind"), [(401, "session_expired"), (403, "forbidden")])
def test_repeated_http_rejections_never_look_like_a_rejected_sign_in(status, kind):
    # Node signs in again at once on auth_rejected; these must back off instead.
    error = NotAuthorizedError(PLANTED_SECRET)
    error.status_code, error.error_code = status, PLANTED_SECRET
    service, out, log = make_service(FakeBackend(fetch_error=error))
    for i in (1, 2, 3):
        send(service, {"id": i, "method": "list_locks"})
        out.wait(i)
        got = out.by_id(i)["error"]
        assert (got["kind"], got["subkind"], got["httpStatus"]) == (kind, None, status)
    assert PLANTED_SECRET not in out.text() + log.text()


def test_backend_unavailable_everywhere():
    service, out, _ = make_service(UnavailableBackend(None))
    send(service, {"id": 1, "method": "login", "params": {"username": "u@example.invalid", "password": PLANTED_PASSWORD}})
    out.wait(1)
    send(service, {"id": 2, "method": "list_locks"})
    out.wait(2)
    send(service, {"id": 3, "method": "set_locked", "params": SET_LOCK})
    out.wait(3)
    for i in (1, 2, 3):
        err = out.by_id(i)["error"]
        assert err == {"kind": "backend_unavailable", "subkind": None, "httpStatus": None, "excType": None,
                       "message": MESSAGES[Kind.BACKEND_UNAVAILABLE]}
    assert out.by_id(3)["writeAttempted"] is False
    send(service, {"id": 4, "method": "hello"})
    assert out.wait(4)[3]["result"]["loginCount"] == 0


def test_login_counts_and_never_leaks_credentials():
    backend = FakeBackend(accept_login=False)
    service, out, log = make_service(backend)
    send(service, {"id": 1, "method": "login", "params": {"username": PLANTED[1], "password": PLANTED_PASSWORD}})
    out.wait(1)
    assert out.by_id(1)["error"]["kind"] == "auth_rejected"
    backend.accept_login = True
    send(service, {"id": 2, "method": "login", "params": {"username": PLANTED[1], "password": PLANTED_PASSWORD}})
    out.wait(2)
    assert out.by_id(2) == {"id": 2, "ok": True, "result": {}}
    send(service, {"id": 3, "method": "hello"})
    assert out.wait(3)[2]["result"]["loginCount"] == 2
    time.sleep(0.05)
    for planted in PLANTED:
        assert planted not in out.text() and planted not in log.text()
    assert "password" not in log.text() and "username" not in log.text()


def test_shutdown_answers_and_stops():
    service, out, _ = make_service()
    assert send(service, {"id": 9, "method": "shutdown"}) is False
    assert out.wait(1)[0] == {"id": 9, "ok": True, "result": {}}


def test_logs_are_redacted_json_lines(eligible):
    service, out, log = make_service()
    send(service, {"id": 1, "method": "list_locks"})
    out.wait(1)
    outcome(service, out, {**SET_UNLOCK, "allowUnlock": False}, request_id=2)
    time.sleep(0.05)
    records = [json.loads(line) for line in log.text().splitlines()]
    assert records and all({"level", "event"} <= set(r) for r in records)
    text = log.text()
    assert SYNTHETIC_DEVICE_ID not in text
    assert log_id(SYNTHETIC_DEVICE_ID) in text


def test_run_loop_handles_oversized_line_and_eof():
    service, out, _ = make_service()
    big = b'{"id":1,"method":"hello","pad":"' + b"x" * 70000 + b'"}\n'
    stdin = io.BytesIO(big + b'{"id":2,"method":"hello"}\n')
    assert service.run(stdin) == 0  # EOF ends the loop cleanly
    objs = out.wait(2)
    assert objs[0]["error"]["subkind"] == "line_too_long" and objs[0]["id"] is None
    assert objs[1]["id"] == 2 and objs[1]["ok"] is True


def test_shutdown_is_last_line_and_late_worker_reply_is_dropped():
    service, out, log = make_service(FakeBackend(read_delay_s=0.3))
    send(service, {"id": "slow", "method": "list_locks"})
    assert send(service, {"id": "bye", "method": "shutdown"}) is False
    time.sleep(0.6)  # the read finishes after shutdown
    assert [obj["id"] for _, obj in out.lines] == ["bye"]
    events = [json.loads(line)["event"] for line in log.text().splitlines()]
    assert "response_dropped_after_shutdown" in events


def test_fake_write_outcomes_drive_later_reads(eligible):
    """The synthetic lock behaves like the door experiment: state and contact
    stamp change together, only after the write and only when visible."""
    specs = [
        {"device_id": "00000000-0000-4000-8000-00000000a001", "raw_lock_state": 0, "confirm_delay_s": 0.3},
        {"device_id": "00000000-0000-4000-8000-00000000a002", "raw_lock_state": 0, "on_write": "query"},
        {"device_id": "00000000-0000-4000-8000-00000000a003", "raw_lock_state": 0, "on_write": "jam"},
        {"device_id": "00000000-0000-4000-8000-00000000a004", "raw_lock_state": 0, "on_write": "never"},
    ]
    backend = FakeBackend(specs)
    service, out, _ = make_service(backend)
    pre = {}
    for spec in specs:
        r = outcome(service, out, {**SET_LOCK, "deviceId": spec["device_id"]}, request_id=spec["device_id"])
        pre[spec["device_id"]] = r["result"]["preConnectivityUpdatedAt"]

    def read(request_id):
        send(service, {"id": request_id, "method": "list_locks"})
        out.wait(len(out.lines) + 1)
        return {s["deviceId"]: s for s in out.by_id(request_id)["result"]["locks"]}

    early = read("early")
    late_id, query_id, jam_id, never_id = (s["device_id"] for s in specs)
    assert early[late_id]["lockState"] == "unlocked" and early[late_id]["connectivityUpdatedAt"] == pre[late_id]
    assert early[query_id]["lockState"] == "unlocked" and early[query_id]["connectivityUpdatedAt"] > pre[query_id]
    assert early[query_id]["lastActionKind"] == "cloud_query"
    assert early[jam_id]["lockState"] == "jammed" and early[jam_id]["connectivityUpdatedAt"] > pre[jam_id]
    assert early[never_id]["lockState"] == "unlocked" and early[never_id]["connectivityUpdatedAt"] == pre[never_id]
    time.sleep(0.35)
    late = read("late")
    assert late[late_id]["lockState"] == "locked" and late[late_id]["connectivityUpdatedAt"] > pre[late_id]
    assert late[late_id]["lastActionKind"] == "remote"


# ---- GHSA-7gfh-3rwf-7hff: G1 (an unresolved unlock) and G2 (the unlock deadline)
def test_lock_is_written_when_already_locked_only_if_an_unlock_is_unresolved(eligible):
    backend = FakeBackend([{"raw_lock_state": 1}])
    service, out, _ = make_service(backend)
    assert outcome(service, out, SET_LOCK, request_id=1)["result"]["outcome"] == "already"
    assert backend.writes == []
    r = outcome(service, out, {**SET_LOCK, "unlockUnresolved": True}, request_id=2)["result"]
    assert r["outcome"] == "accepted" and r["preSnapshot"]["lockState"] == "locked"
    assert backend.writes == [(SYNTHETIC_DEVICE_ID, True)]


def test_lock_on_a_jam_is_refused_only_if_an_unlock_is_unresolved(eligible):
    backend = FakeBackend([{"raw_lock_state": 2, "on_write": "never"}])
    service, out, _ = make_service(backend)
    r = outcome(service, out, {**SET_LOCK, "unlockUnresolved": True}, request_id=1)["result"]
    assert (r["outcome"], r["reason"]) == ("refused", "jammed")
    assert backend.writes == []
    assert outcome(service, out, SET_LOCK, request_id=2)["result"]["outcome"] == "accepted"  # E6 unchanged


def test_an_unresolved_unlock_never_lets_a_lock_past_the_other_checks(eligible):
    backend = FakeBackend([{"raw_lock_state": 1, "connected": False}])
    service, out, _ = make_service(backend)
    r = outcome(service, out, {**SET_LOCK, "unlockUnresolved": True})["result"]
    assert (r["outcome"], r["reason"]) == ("refused", "disconnected")
    assert backend.writes == []


def test_unlock_unresolved_has_no_effect_on_an_unlock(eligible):
    backend = FakeBackend([{"raw_lock_state": 0}], unlock_enabled=True)
    service, out, _ = make_service(backend, unlock_enabled=True)
    assert outcome(service, out, {**SET_UNLOCK, "unlockUnresolved": True})["result"]["outcome"] == "already"
    assert backend.writes == []


def test_unlock_is_not_sent_when_the_fresh_read_used_up_its_time(eligible):
    backend = FakeBackend([{"raw_lock_state": 1}], unlock_enabled=True, command_read_delay_s=0.4)
    service, out, log = make_service(backend, unlock_enabled=True)
    r = outcome(service, out, {**SET_UNLOCK, "sendBy": ms_from_now(200)})["result"]
    assert (r["outcome"], r["reason"]) == ("refused", "unlock_expired")
    assert backend.writes == [] and backend.refused_writes == []
    time.sleep(0.05)
    assert '"reason":"unlock_expired"' in log.text()


@pytest.mark.parametrize("send_by", [None, 0, "past", "too_far"])
def test_unlock_without_a_usable_deadline_is_not_sent(eligible, send_by):
    value = {"past": ms_from_now(-1), "too_far": ms_from_now(60_000)}.get(send_by, send_by)
    backend = FakeBackend([{"raw_lock_state": 1}], unlock_enabled=True)
    service, out, _ = make_service(backend, unlock_enabled=True)
    r = outcome(service, out, {**SET_UNLOCK, "sendBy": value})["result"]
    assert (r["outcome"], r["reason"]) == ("refused", "unlock_expired")
    assert backend.writes == []


def test_the_opt_in_refusal_still_comes_before_the_deadline(eligible):
    backend = FakeBackend([{"raw_lock_state": 1}], unlock_enabled=True)
    service, out, _ = make_service(backend)
    r = outcome(service, out, {**SET_UNLOCK, "sendBy": None})["result"]
    assert r["reason"] == "unlock_not_allowed"
