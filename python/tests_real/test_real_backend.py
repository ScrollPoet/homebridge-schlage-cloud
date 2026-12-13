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
from schlage_helper.backend import CommandsDisabledError, PyschlageBackend, load_backend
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


def test_write_is_disabled_and_never_touches_the_lock():
    class Lock:
        touched = False

        def lock(self):
            Lock.touched = True

        def unlock(self):
            Lock.touched = True

    for locked in (True, False):
        with pytest.raises(CommandsDisabledError):
            PyschlageBackend("x").write_locked(Lock(), locked)
    assert Lock.touched is False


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


def test_service_with_real_backend_reads_and_refuses_every_command(recorder, monkeypatch):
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
    for i in (3, 4):
        assert (by_id[i]["result"]["outcome"], by_id[i]["result"]["reason"]) == ("refused", "no_contact_time")
    assert writes == []
    time.sleep(0.05)
    for planted in PLANTED:
        assert planted not in out.text and planted not in log.text
