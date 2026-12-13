"""In-process runtime tests: workers, ordering, outcomes, logging."""

from __future__ import annotations

import io
import json
import threading
import time

import pytest
from fakes import PLANTED, PLANTED_PASSWORD, SYNTHETIC_DEVICE_ID, FakeBackend, UnknownError

from schlage_helper import policy
from schlage_helper.backend import UnavailableBackend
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
    """Allowlist the synthetic lock's type so set_locked can reach the write."""
    monkeypatch.setattr(policy, "COMMAND_ALLOWLIST", frozenset({"be489wifi"}))


SET_LOCK = {"deviceId": SYNTHETIC_DEVICE_ID, "locked": True, "allowUnlock": False}
SET_UNLOCK = {"deviceId": SYNTHETIC_DEVICE_ID, "locked": False, "allowUnlock": True}


def test_hello():
    service, out, _ = make_service()
    assert send(service, {"id": 1, "method": "hello"}) is True
    result = out.wait(1)[0]["result"]
    assert (result["protocol"], result["backend"], result["pyschlage"], result["loginCount"]) == (
        1, "available", "0.0.0+fake", 0)


def test_list_locks_snapshots_and_sequential_fetch_seq():
    service, out, _ = make_service()
    for i in (1, 2, 3):
        send(service, {"id": i, "method": "list_locks"})
        out.wait(i)
    results = [out.by_id(i)["result"] for i in (1, 2, 3)]
    assert [r["fetchSeq"] for r in results] == [1, 2, 3]
    snap = results[0]["locks"][0]
    assert snap["deviceId"] == SYNTHETIC_DEVICE_ID and snap["fetchSeq"] == 1 and results[0]["skipped"] == 0
    assert snap["contactSource"] == "lastTalkedTime" and snap["lockState"] == "locked"


def test_set_locked_during_slow_read_finishes_first(eligible):
    backend = FakeBackend([{"raw_lock_state": 0}], read_delay_s=2.0)
    service, out, _ = make_service(backend, contact_stale_after_s=300)
    t0 = time.monotonic()
    send(service, {"id": "read", "method": "list_locks"})
    time.sleep(0.1)
    send(service, {"id": "cmd", "method": "set_locked", "params": SET_LOCK})
    out.wait(2, timeout=6)
    cmd, read = out.by_id("cmd"), out.by_id("read")
    assert out.arrival("cmd") < out.arrival("read")
    assert out.arrival("cmd") - t0 < 1.0 and out.arrival("read") - t0 >= 2.0
    assert cmd["result"]["outcome"] == "accepted"
    # The slow read returned later, so it carries the higher sequence number:
    # Node can tell its data is newer than the command's pre-read.
    assert read["result"]["fetchSeq"] > cmd["result"]["fetchSeq"]
    assert read["result"]["locks"][0]["lockState"] == "locked"


def test_fetch_seq_is_strictly_increasing_in_fetch_order(eligible):
    backend = FakeBackend([{}], read_delay_s=0.02)
    service, out, _ = make_service(backend, contact_stale_after_s=300)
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
    service, out, _ = make_service(backend, contact_stale_after_s=300)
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


def outcome(service, out, params, request_id="x"):
    send(service, {"id": request_id, "method": "set_locked", "params": params})
    out.wait(len(out.lines) + 1)
    return out.by_id(request_id)


def test_refused_while_allowlist_is_empty():
    service, out, _ = make_service(FakeBackend([{"raw_lock_state": 0}]), contact_stale_after_s=300)
    r = outcome(service, out, SET_LOCK)["result"]
    assert (r["outcome"], r["reason"]) == ("refused", "not_allowlisted")


def test_refused_when_threshold_uncalibrated(eligible):
    service, out, _ = make_service(FakeBackend([{"raw_lock_state": 0}]))
    r = outcome(service, out, SET_LOCK)["result"]
    assert (r["outcome"], r["reason"]) == ("refused", "contact_threshold_uncalibrated")


def test_refused_when_missing_from_list(eligible):
    service, out, _ = make_service(contact_stale_after_s=300)
    r = outcome(service, out, {**SET_LOCK, "deviceId": "not-there"})["result"]
    assert (r["outcome"], r["reason"]) == ("refused", "missing_from_list")


def test_unlock_refused_without_allow_unlock(eligible):
    service, out, _ = make_service(contact_stale_after_s=300)
    r = outcome(service, out, {**SET_UNLOCK, "allowUnlock": False})["result"]
    assert (r["outcome"], r["reason"]) == ("refused", "unlock_not_allowed")


def test_already_in_target_sends_no_write(eligible):
    backend = FakeBackend([{"raw_lock_state": 1}])
    service, out, _ = make_service(backend, contact_stale_after_s=300)
    r = outcome(service, out, SET_LOCK)["result"]
    assert r["outcome"] == "already" and r["snapshot"]["lockState"] == "locked"
    assert backend.writes == []


def test_accepted_reports_pre_state_and_ignores_write_echo(eligible):
    backend = FakeBackend([{"raw_lock_state": 1}])
    service, out, _ = make_service(backend, contact_stale_after_s=300)
    r = outcome(service, out, SET_UNLOCK)["result"]
    assert r["outcome"] == "accepted"
    assert r["preSnapshot"]["lockState"] == "locked"  # taken before the write; echo ignored
    assert r["preLastTalkedTime"] == r["preSnapshot"]["lastContactAt"] is not None
    assert backend.writes == [(SYNTHETIC_DEVICE_ID, False)]


def test_write_error_says_write_attempted(eligible):
    backend = FakeBackend([{"raw_lock_state": 0}], write_error=UnknownError("x", status_code=503))
    service, out, _ = make_service(backend, contact_stale_after_s=300)
    resp = outcome(service, out, SET_LOCK)
    assert resp["ok"] is False and resp["writeAttempted"] is True
    assert (resp["error"]["kind"], resp["error"]["httpStatus"]) == ("cloud", 503)


def test_fetch_error_says_no_write_attempted(eligible):
    backend = FakeBackend(fetch_error=UnknownError("x", status_code=401))
    service, out, _ = make_service(backend, contact_stale_after_s=300)
    resp = outcome(service, out, SET_LOCK)
    assert resp["ok"] is False and resp["writeAttempted"] is False
    assert resp["error"]["kind"] == "session_expired"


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
    service, out, log = make_service(contact_stale_after_s=300)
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
