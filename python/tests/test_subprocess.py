"""End-to-end tests of real helper processes.

Two entry points, both launched with the production interpreter flags
(-u -B -E -s -X utf8) from the python/ directory, with a minimal environment:

- PRODUCTION: ``-m schlage_helper``, exactly as the plugin will launch it.
  pyschlage is not installed, so the backend reports unavailable.
- FAKE: ``tests/run_fake_helper.py`` with a synthetic backend. It blocks the
  network in its own process.
"""

from __future__ import annotations

import json
import signal
import subprocess
import sys
import time
from pathlib import Path

import pytest
from fakes import PLANTED, PLANTED_PASSWORD, SYNTHETIC_DEVICE_ID

PYTHON_DIR = Path(__file__).resolve().parent.parent
FLAGS = ["-u", "-B", "-E", "-s", "-X", "utf8"]
PRODUCTION = [sys.executable, *FLAGS, "-m", "schlage_helper"]
ENV = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}
LOGIN = {"id": "login", "method": "login",
         "params": {"username": PLANTED[1], "password": PLANTED_PASSWORD}}


def fake_cmd(*args: str, **scenario) -> list[str]:
    return [sys.executable, *FLAGS, "tests/run_fake_helper.py", json.dumps(scenario), *args]


def run(cmd, requests, timeout=10):
    """Converse like Node: send one request, wait for its response, repeat.

    Every request line gets exactly one response line. After the last
    response, stdin is closed (by communicate) and the process must exit 0.
    """
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, cwd=PYTHON_DIR, env=ENV)
    out_lines = []
    try:
        for r in requests:
            proc.stdin.write(((r if isinstance(r, str) else json.dumps(r)) + "\n").encode())
            proc.stdin.flush()
            line = proc.stdout.readline()
            assert line, "helper closed stdout early"
            out_lines.append(line)
        # communicate() closes stdin itself (the helper then sees EOF and
        # exits). Don't close it first: on Python 3.11/3.12 communicate()
        # flushes stdin unconditionally and raises "flush of closed file".
        rest, err = proc.communicate(timeout=timeout)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(5)
    out = (b"".join(out_lines) + rest).decode("ascii")
    return proc.returncode, out, err.decode("utf-8")


def parse_all(stdout: str) -> list[dict]:
    lines = stdout.splitlines()
    assert stdout.endswith("\n") or stdout == ""
    return [json.loads(line) for line in lines]  # raises if any line is not JSON


class Live:
    """An interactive helper process for timing-sensitive tests."""

    def __init__(self, cmd):
        self.proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.PIPE, cwd=PYTHON_DIR, env=ENV)

    def send(self, obj):
        self.proc.stdin.write(((obj if isinstance(obj, str) else json.dumps(obj)) + "\n").encode())
        self.proc.stdin.flush()

    def read(self) -> dict:
        line = self.proc.stdout.readline()
        assert line, "helper closed stdout"
        return json.loads(line)

    def close(self):
        if self.proc.poll() is None:
            self.proc.kill()
        self.proc.wait(5)
        for stream in (self.proc.stdin, self.proc.stdout, self.proc.stderr):
            stream.close()


@pytest.fixture
def live():
    started = []

    def start(cmd):
        h = Live(cmd)
        started.append(h)
        return h

    yield start
    for h in started:
        h.close()


# ---------------- production launch command ----------------

def test_production_hello_reports_protocol_1_backend_unavailable():
    code, out, err = run(PRODUCTION, [{"id": 1, "method": "hello"}])
    assert code == 0
    [hello] = parse_all(out)
    r = hello["result"]
    assert (hello["id"], r["protocol"], r["backend"], r["pyschlage"], r["loginCount"]) == (
        1, 1, "unavailable", None, 0)
    assert r["python"].startswith("3.")
    assert r["unlockEnabled"] is False


def test_production_malformed_line_gets_protocol_error_and_keeps_running(live):
    h = live(PRODUCTION)
    h.send("{this is not json")
    err = h.read()
    assert (err["id"], err["ok"], err["error"]["kind"], err["error"]["subkind"]) == (
        None, False, "protocol", "malformed_json")
    assert h.proc.poll() is None  # still running
    h.send({"id": 2, "method": "hello"})
    assert h.read()["result"]["protocol"] == 1
    h.send({"id": 3, "method": "shutdown"})
    assert h.read() == {"id": 3, "ok": True, "result": {}}
    assert h.proc.wait(3) == 0


def test_production_stdout_is_only_json_and_credentials_never_appear():
    requests = [
        {"id": 1, "method": "hello"},
        "garbage",
        LOGIN,
        {"id": 2, "method": "list_locks"},
        {"id": 3, "method": "set_locked",
         "params": {"deviceId": SYNTHETIC_DEVICE_ID, "locked": True, "allowUnlock": False, "unlockUnresolved": False, "sendBy": None}},
        {"id": 4, "method": "shutdown"},
    ]
    code, out, err = run(PRODUCTION, requests)
    assert code == 0
    objs = parse_all(out)
    assert [o["id"] for o in objs] == [1, None, "login", 2, 3, 4]
    assert [o.get("error", {}).get("kind") for o in objs[2:5]] == ["backend_unavailable"] * 3
    for planted in PLANTED:
        assert planted not in out and planted not in err
    for line in err.splitlines():
        record = json.loads(line)
        assert {"level", "event"} <= set(record)


# ---------------- fake entry script ----------------

def test_fake_snapshots_and_login_password_absent():
    specs = [{"device_id": SYNTHETIC_DEVICE_ID, "device_type": "be489wifi", "raw_lock_state": 1},
             {"device_id": "00000000-0000-4000-8000-00000000a002", "device_type": "be489ble2",
              "raw_lock_state": 0}]
    code, out, err = run(fake_cmd(specs=specs), [LOGIN, {"id": 2, "method": "list_locks"},
                                                 {"id": 3, "method": "hello"}])
    assert code == 0
    login, listed, hello = parse_all(out)
    assert login == {"id": "login", "ok": True, "result": {}}
    locks = listed["result"]["locks"]
    assert [(s["deviceType"], s["lockState"], s["transportClass"], s["commandPolicy"]) for s in locks] == [
        ("be489wifi", "locked", "wifi", "eligible"), ("be489ble2", "unlocked", "ble", "refused")]
    assert listed["result"]["fetchSeq"] == 1 and hello["result"]["loginCount"] == 1
    for planted in PLANTED:
        assert planted not in out and planted not in err
    assert PLANTED_PASSWORD not in out + err


def test_fake_backend_prints_go_to_stderr_not_stdout():
    code, out, err = run(fake_cmd(print_on_fetch=True), [{"id": 1, "method": "list_locks"}])
    assert code == 0
    assert "BACKEND-PRINT-MARKER" in err and "BACKEND-FD1-MARKER" in err
    assert "MARKER" not in out
    assert [o["id"] for o in parse_all(out)] == [1]


def test_fake_child_process_has_network_blocked():
    code, out, _ = run(fake_cmd(try_network=True), [{"id": 1, "method": "list_locks"}])
    [resp] = parse_all(out)
    assert code == 0 and resp["ok"] is False
    assert (resp["error"]["kind"], resp["error"]["excType"]) == ("internal", "netblock.NetworkBlockedError")


def test_fake_set_locked_during_slow_read_finishes_first(live):
    h = live(fake_cmd(specs=[{"raw_lock_state": 0}], read_delay_s=2.0,
                      allowlist=["be489wifi"]))
    h.send({"id": "read", "method": "list_locks"})
    time.sleep(0.2)
    t0 = time.monotonic()
    h.send({"id": "cmd", "method": "set_locked",
            "params": {"deviceId": SYNTHETIC_DEVICE_ID, "locked": True, "allowUnlock": False, "unlockUnresolved": False, "sendBy": None}})
    first, second = h.read(), h.read()
    assert first["id"] == "cmd" and first["result"]["outcome"] == "accepted"
    assert second["id"] == "read" and time.monotonic() - t0 >= 1.5
    # Numbered when a read starts: the slow read began first, so it is the older one.
    assert second["result"]["fetchSeq"] < first["result"]["fetchSeq"]


def test_fake_hanging_read_does_not_block_hello(live):
    h = live(fake_cmd(hang_read=True))
    h.send({"id": "stuck", "method": "list_locks"})
    time.sleep(0.2)
    t0 = time.monotonic()
    h.send({"id": "h", "method": "hello"})
    resp = h.read()
    assert resp["id"] == "h" and time.monotonic() - t0 < 1.0


def test_fake_shutdown_within_3s_with_hung_worker(live):
    h = live(fake_cmd(hang_read=True, hang_write=True, allowlist=["be489wifi"],
                      specs=[{"raw_lock_state": 0}]))
    h.send({"id": "stuck-read", "method": "list_locks"})
    h.send({"id": "stuck-write", "method": "set_locked",
            "params": {"deviceId": SYNTHETIC_DEVICE_ID, "locked": True, "allowUnlock": False, "unlockUnresolved": False, "sendBy": None}})
    time.sleep(0.3)
    t0 = time.monotonic()
    h.send({"id": "bye", "method": "shutdown"})
    assert h.read() == {"id": "bye", "ok": True, "result": {}}
    assert h.proc.wait(3) == 0
    assert time.monotonic() - t0 < 3.0


def test_fake_sigterm_with_hung_worker(live):
    h = live(fake_cmd(hang_read=True))
    h.send({"id": "stuck", "method": "list_locks"})
    h.send({"id": "h", "method": "hello"})
    assert h.read()["id"] == "h"
    t0 = time.monotonic()
    h.proc.send_signal(signal.SIGTERM)
    assert h.proc.wait(3) == -signal.SIGTERM
    assert time.monotonic() - t0 < 3.0


def test_fake_stdin_eof_with_hung_worker_exits(live):
    h = live(fake_cmd(hang_read=True))
    h.send({"id": "stuck", "method": "list_locks"})
    time.sleep(0.2)
    t0 = time.monotonic()
    h.proc.stdin.close()
    assert h.proc.wait(3) == 0
    assert time.monotonic() - t0 < 3.0


@pytest.mark.parametrize("attempt", range(5))
def test_production_shutdown_reply_is_last_when_input_arrives_at_once(attempt):
    """All input written in one go (no waiting between requests), as in the
    bug found while running check 7: the shutdown reply must be the last line."""
    stdin = "".join(json.dumps(r) + "\n" for r in [
        {"id": 1, "method": "hello"}, LOGIN, {"id": 2, "method": "list_locks"}, {"id": 9, "method": "shutdown"}])
    proc = subprocess.run(PRODUCTION, input=stdin.encode(), capture_output=True, cwd=PYTHON_DIR,
                          env=ENV, timeout=10)
    assert proc.returncode == 0
    objs = parse_all(proc.stdout.decode("ascii"))
    assert objs[-1] == {"id": 9, "ok": True, "result": {}}
    assert objs[0]["id"] == 1
    assert {o["id"] for o in objs[1:-1]} <= {"login", 2}


def test_fake_slow_read_then_shutdown_drops_late_reply():
    stdin = "".join(json.dumps(r) + "\n" for r in [
        {"id": "slow", "method": "list_locks"}, {"id": "bye", "method": "shutdown"}])
    proc = subprocess.run(fake_cmd(read_delay_s=1.0), input=stdin.encode(), capture_output=True,
                          cwd=PYTHON_DIR, env=ENV, timeout=10)
    assert proc.returncode == 0
    assert [o["id"] for o in parse_all(proc.stdout.decode("ascii"))] == ["bye"]


# ---------------- unlock through the spawn flag (M5b, F1) ----------------

def unlock_request() -> dict:
    return {"id": "u", "method": "set_locked",
            "params": {"deviceId": SYNTHETIC_DEVICE_ID, "locked": False, "allowUnlock": True,
                       "unlockUnresolved": False, "sendBy": int(time.time() * 1000) + 4000}}


def accepted_lines(err: str) -> list[dict]:
    return [json.loads(line) for line in err.splitlines() if '"event":"command_accepted"' in line]


@pytest.mark.parametrize(("args", "scenario", "outcome", "event"), [
    # Off (no flag): layer 3 refuses whatever the request says.
    ((), {}, "refused", "command_refused"),
    # Off, with the fake backend's guard forced open: still layer 3.
    ((), {"backend_unlock_enabled": True}, "refused", "command_refused"),
    # On, but the backend built without it: layer 4 refuses on its own.
    (("--unlock-enabled",), {"backend_unlock_enabled": False}, "refused", "command_refused_by_backend_guard"),
    # On: accepted, one write.
    (("--unlock-enabled",), {}, "accepted", "command_accepted"),
])
def test_fake_unlock_needs_the_spawn_flag(args, scenario, outcome, event):
    cmd = fake_cmd(*args, specs=[{"raw_lock_state": 1}], allowlist=["be489wifi"], **scenario)
    code, out, err = run(cmd, [{"id": 1, "method": "hello"}, LOGIN, unlock_request()])
    assert code == 0, err
    hello, _, resp = parse_all(out)
    assert hello["result"]["unlockEnabled"] is ("--unlock-enabled" in args)
    assert resp["result"]["outcome"] == outcome
    if outcome == "refused":
        assert resp["result"]["reason"] == "unlock_not_allowed"
    assert f'"event":"{event}"' in err
    assert len(accepted_lines(err)) == (1 if outcome == "accepted" else 0)


def test_fake_bad_arguments_exit_2():
    code, out, err = run(fake_cmd("--unlock"), [])
    assert code == 2 and out == "" and '"event":"bad_arguments"' in err
