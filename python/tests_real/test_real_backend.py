"""PyschlageBackend against the real pyschlage package, with the network
blocked. pyschlage's Auth and Schlage are replaced by recorders wherever a
call would reach the cloud; nothing logs in or sends a request."""

from __future__ import annotations

import io
import json
import threading
import time
from datetime import datetime, timedelta, timezone

import pyschlage
import pytest
from conftest import locked_pyschlage_version
from fakes import PLANTED, PLANTED_EMAIL, PLANTED_PASSWORD, SYNTHETIC_DEVICE_ID, diagnostics, make_lock
from pyschlage._version import __version__ as pyschlage_runtime_version
from pyschlage.exceptions import NotAuthenticatedError, NotAuthorizedError

from schlage_helper import backend as backend_mod
from schlage_helper import policy
from schlage_helper.backend import CommandsDisabledError, PyschlageBackend, UnlockDisabledError, load_backend
from schlage_helper.service import Service


class Recorder:
    """Stands in for pyschlage.Auth and pyschlage.Schlage."""

    def __init__(self, locks=(), fail_auth: BaseException | None = None):
        self.calls: list[tuple] = []
        self.locks = list(locks)
        self.fail_auth = fail_auth
        rec = self

        class Auth:
            def __init__(self, username, password):
                rec.calls.append(("Auth", username == PLANTED_EMAIL, password == PLANTED_PASSWORD))

            def authenticate(self):
                rec.calls.append(("authenticate",))
                if rec.fail_auth is not None:
                    raise rec.fail_auth

        class Schlage:
            def __init__(self, auth):
                rec.calls.append(("Schlage", isinstance(auth, Auth)))

            def locks(self, *args, **kwargs):
                rec.calls.append(("locks", args, kwargs))
                return list(rec.locks)

        self.Auth, self.Schlage = Auth, Schlage


@pytest.fixture
def recorder(monkeypatch):
    rec = Recorder(locks=[make_lock(0, device_type="be489wifi")])
    monkeypatch.setattr(pyschlage, "Auth", rec.Auth)
    monkeypatch.setattr(pyschlage, "Schlage", rec.Schlage)
    return rec


def test_load_backend_is_real_and_reports_the_locked_version():
    backend = load_backend()
    assert isinstance(backend, PyschlageBackend) and backend.available is True
    assert backend.pyschlage_version == locked_pyschlage_version() == pyschlage_runtime_version


def test_load_backend_falls_back_when_import_fails(monkeypatch):
    import builtins
    real_import = builtins.__import__

    def broken(name, *args, **kwargs):
        if name == "pyschlage":
            raise ImportError("simulated broken native wheel")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", broken)
    backend = load_backend()
    assert backend.available is False and backend.pyschlage_version == locked_pyschlage_version()


def test_constructing_a_real_auth_makes_no_network_call():
    # pyschlage.Auth builds a pycognito client (and a boto3 client) but must not
    # touch the network until authenticate(); the hard block would raise here.
    auth = pyschlage.Auth(PLANTED_EMAIL, PLANTED_PASSWORD)
    assert auth.cognito.client.meta.region_name == "us-west-2"


def test_login_is_auth_then_authenticate_then_schlage(recorder):
    backend = PyschlageBackend("x")
    backend.login(PLANTED_EMAIL, PLANTED_PASSWORD)
    assert recorder.calls == [("Auth", True, True), ("authenticate",), ("Schlage", True)]


def test_fetch_before_login_raises_not_authenticated(recorder):
    with pytest.raises(NotAuthenticatedError):
        PyschlageBackend("x").fetch_locks()
    assert recorder.calls == []


def test_fetch_is_one_locks_call_without_access_codes(recorder):
    backend = PyschlageBackend("x")
    backend.login(PLANTED_EMAIL, PLANTED_PASSWORD)
    locks = backend.fetch_locks()
    assert len(locks) == 1
    assert recorder.calls[-1] == ("locks", (), {})  # include_access_codes left at its False default


def test_failed_relogin_keeps_the_previous_client(recorder):
    backend = PyschlageBackend("x")
    backend.login(PLANTED_EMAIL, PLANTED_PASSWORD)
    recorder.fail_auth = NotAuthorizedError("rejected")
    with pytest.raises(NotAuthorizedError):
        backend.login(PLANTED_EMAIL, PLANTED_PASSWORD)
    assert len(backend.fetch_locks()) == 1


class TouchLock:
    """Records which pyschlage write methods were called."""

    def __init__(self, device_type="be489wifi"):
        self.device_type = device_type
        self.calls: list[str] = []

    def lock(self):
        self.calls.append("lock")

    def unlock(self):
        self.calls.append("unlock")

    def _toggle(self, *_):
        self.calls.append("_toggle")

    def _put_attributes(self, *_):
        self.calls.append("_put_attributes")


def test_unlock_is_refused_and_never_touches_the_lock():
    lock = TouchLock()
    with pytest.raises(UnlockDisabledError):
        PyschlageBackend("x").write_locked(lock, False)
    assert lock.calls == []


@pytest.mark.parametrize("locked", [0, 1, None, "true"])
def test_only_a_real_true_locks(locked):
    # Anything but the bool True is treated as "not a lock request".
    lock = TouchLock()
    with pytest.raises(UnlockDisabledError):
        PyschlageBackend("x").write_locked(lock, locked)
    assert lock.calls == []


@pytest.mark.parametrize("device_type", ["be489wb", "be499wifi", "be489ble2", "be489", "", None])
def test_non_allowlisted_type_is_refused_and_never_touched(device_type):
    lock = TouchLock(device_type)
    with pytest.raises(CommandsDisabledError):
        PyschlageBackend("x").write_locked(lock, True)
    assert lock.calls == []


def test_lock_calls_lock_exactly_once():
    lock = TouchLock(" BE489WIFI ")  # matching ignores case and surrounding space, like the policy
    PyschlageBackend("x").write_locked(lock, True)
    assert lock.calls == ["lock"]


# ---- The real pyschlage write path, transport recorded, network blocked ----

def synthetic_lock_json(lock_state: int) -> dict:
    """A minimal lock document in the cloud's shape. Every value is invented."""
    return {
        "deviceId": SYNTHETIC_DEVICE_ID,
        "name": "Synthetic Front Door",
        "modelName": "BE000XX0 000",
        "devicetypeId": "be489wifi",
        "connected": True,
        "connectivityUpdated": "2026-12-12T19:59:00.000Z",
        "lastUpdated": "2026-12-12T19:59:00.000Z",
        "CAT": PLANTED[0],
        "users": [],
        "attributes": {
            "lockState": lock_state,
            "batteryLevel": 87,
            "mainFirmwareVersion": "10.00.00000000",
            "periodicDeepQueryTimeSetting": 60,
            "lockStateMetadata": {"actionType": "thumbTurn", "UUID": None, "name": None},
        },
    }


class Transport:
    """Replaces requests.request inside pyschlage.auth: records every call and
    answers with a canned reply. Nothing reaches a socket (and the network
    block would refuse it if it did)."""

    def __init__(self, reply: dict, status: int = 200):
        self.calls: list[dict] = []
        self.reply = reply
        self.status = status

    def __call__(self, method, url, **kwargs):
        import requests

        self.calls.append({"method": method, "url": url, **kwargs})
        resp = requests.Response()
        resp.status_code = self.status
        resp._content = json.dumps(self.reply).encode()
        resp.headers["Content-Type"] = "application/json"
        resp.url = url
        return resp


@pytest.fixture
def real_lock(monkeypatch):
    """A real pyschlage Lock on a real (never authenticated) Auth, with the
    HTTP transport replaced. The reply plants an echo: a JAMMED state that
    the lock never reported to a read."""
    import pyschlage.auth
    from pyschlage.lock import Lock

    transport = Transport(reply=synthetic_lock_json(lock_state=2))
    monkeypatch.setattr(pyschlage.auth.requests, "request", transport)
    auth = pyschlage.Auth(PLANTED_EMAIL, PLANTED_PASSWORD)
    lock = Lock.from_json(auth, synthetic_lock_json(lock_state=0))
    return lock, transport


def test_real_lock_sends_exactly_one_put(real_lock):
    lock, transport = real_lock
    assert lock.is_locked is False
    PyschlageBackend("x").write_locked(lock, True)
    assert len(transport.calls) == 1, transport.calls
    call = transport.calls[0]
    assert call["method"] == "put"
    assert call["url"].endswith(f"/devices/{SYNTHETIC_DEVICE_ID}")
    assert call["json"] == {"attributes": {"lockState": 1}}
    assert call["timeout"] == 60
    assert "params" not in call
    # pyschlage wrote the PUT reply back into the object: this is why the
    # service must never read it.
    assert lock.is_jammed is True


def test_real_lock_failure_is_not_retried(real_lock):
    from pyschlage.exceptions import UnknownError

    lock, transport = real_lock
    transport.status = 503
    with pytest.raises(UnknownError):
        PyschlageBackend("x").write_locked(lock, True)
    assert len(transport.calls) == 1


def test_real_unlock_sends_nothing(real_lock):
    lock, transport = real_lock
    with pytest.raises(UnlockDisabledError):
        PyschlageBackend("x").write_locked(lock, False)
    assert transport.calls == []


def test_service_discards_the_put_reply(real_lock, recorder, monkeypatch):
    lock, transport = real_lock
    recorder.locks = [lock]
    out, log = Capture(), Capture()
    service = Service(load_backend(), out, log, clock=lambda: datetime(2026, 12, 12, 20, 0, tzinfo=timezone.utc))
    service.handle_line(json.dumps({"id": 1, "method": "login", "params": {
        "username": PLANTED_EMAIL, "password": PLANTED_PASSWORD}}).encode())
    out.wait(1)
    service.handle_line(json.dumps({"id": 2, "method": "set_locked", "params": {
        "deviceId": SYNTHETIC_DEVICE_ID, "locked": True, "allowUnlock": False}}).encode())
    resp = out.wait(2)[1]
    assert resp["id"] == 2 and resp["result"]["outcome"] == "accepted", resp
    assert resp["result"]["preSnapshot"]["lockState"] == "unlocked"
    assert resp["result"]["preConnectivityUpdatedAt"] == "2026-12-12T19:59:00.000000Z"
    assert [c["method"] for c in transport.calls] == ["put"]
    time.sleep(0.05)
    assert "jammed" not in out.text and "jammed" not in log.text
    for planted in PLANTED:
        assert planted not in out.text and planted not in log.text


class Capture(io.TextIOBase):
    def __init__(self):
        self.lines: list[dict] = []
        self.text = ""
        self._cv = threading.Condition()

    def write(self, text):
        with self._cv:
            self.text += text
            self.lines += [json.loads(part) for part in text.splitlines()]
            self._cv.notify_all()
        return len(text)

    def wait(self, n, timeout=5.0):
        with self._cv:
            assert self._cv.wait_for(lambda: len(self.lines) >= n, timeout), self.lines
            return list(self.lines)


def test_service_with_real_backend_locks_and_refuses_unlock(recorder, monkeypatch):
    # The M2b owner read, synthetically: allowlisted be489wifi, connected, no
    # opMode, contact only from connectivityUpdated (no lastTalkedTime).
    assert policy.COMMAND_ALLOWLIST == frozenset({"be489wifi"})
    fresh = (datetime.now(timezone.utc) - timedelta(seconds=30)).isoformat()
    recorder.locks = [make_lock(0, device_type="be489wifi", operating_mode=None,
                                diagnostics=diagnostics(None, fresh, deep_query_minutes=60))]
    writes = []
    monkeypatch.setattr(backend_mod.PyschlageBackend, "write_locked",
                        lambda self, lock, locked: writes.append(locked))
    out, log = Capture(), Capture()
    service = Service(load_backend(), out, log)
    requests = [
        {"id": 1, "method": "login", "params": {"username": PLANTED_EMAIL, "password": PLANTED_PASSWORD}},
        {"id": 2, "method": "list_locks"},
        {"id": 3, "method": "set_locked", "params": {"deviceId": SYNTHETIC_DEVICE_ID, "locked": True, "allowUnlock": False}},
        {"id": 4, "method": "set_locked", "params": {"deviceId": SYNTHETIC_DEVICE_ID, "locked": False, "allowUnlock": True}},
    ]
    for i, req in enumerate(requests, start=1):
        service.handle_line(json.dumps(req).encode())
        out.wait(i)
    by_id = {line["id"]: line for line in out.lines}
    assert by_id[1] == {"id": 1, "ok": True, "result": {}}
    snap = by_id[2]["result"]["locks"][0]
    assert (snap["commandPolicy"], snap["contactSource"], snap["contactStaleAfterS"]) == (
        "eligible", "connectivityUpdated", 7320)
    assert by_id[3]["result"]["outcome"] == "accepted"
    assert (by_id[4]["result"]["outcome"], by_id[4]["result"]["reason"]) == ("refused", "unlock_not_allowed")
    assert writes == [True]
    time.sleep(0.05)
    for planted in PLANTED:
        assert planted not in out.text and planted not in log.text
