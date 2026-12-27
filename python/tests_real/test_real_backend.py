"""PyschlageBackend against the real pyschlage package, with the network
blocked. Signing in is replaced by a recorder and the HTTP transport by canned
replies; nothing logs in or sends a request."""

from __future__ import annotations

import io
import json
import threading
import time
from datetime import datetime, timedelta, timezone

import pyschlage
import pytest
from conftest import locked_pyschlage_version
from fakes import PLANTED, PLANTED_EMAIL, PLANTED_PASSWORD, SYNTHETIC_DEVICE_ID
from pyschlage._version import __version__ as pyschlage_runtime_version
from pyschlage.exceptions import NotAuthenticatedError, NotAuthorizedError

from schlage_helper import backend as backend_mod
from schlage_helper import policy
from schlage_helper.backend import CommandsDisabledError, PyschlageBackend, UnlockDisabledError, load_backend
from schlage_helper.service import Service


def synthetic_lock_json(lock_state: int, **overrides) -> dict:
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
        **overrides,
    }


def fresh_lock_json(lock_state: int) -> dict:
    """The same, last in contact 30 s ago."""
    at = (datetime.now(timezone.utc) - timedelta(seconds=30)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    return synthetic_lock_json(lock_state, connectivityUpdated=at, lastUpdated=at)


class Transport:
    """Replaces requests.request inside pyschlage.auth: records every call and
    answers a read with ``locks`` and a write with ``reply``. Nothing reaches a
    socket (and the network block would refuse it if it did)."""

    def __init__(self, reply: dict, status: int = 200, locks=()):
        self.calls: list[dict] = []
        self.reply = reply
        self.status = status
        self.locks = list(locks)
        self.headers = {"Content-Type": "application/json"}

    def __call__(self, method, url, **kwargs):
        import requests

        self.calls.append({"method": method, "url": url, **kwargs})
        resp = requests.Response()
        resp.status_code = self.status
        resp._content = json.dumps(self.locks if method == "get" else self.reply).encode()
        resp.headers.update(self.headers)
        resp.url = url
        return resp

    @property
    def writes(self) -> list[dict]:
        return [call for call in self.calls if call["method"] != "get"]


def use_transport(monkeypatch, **kwargs) -> Transport:
    """The reply to a write plants an echo: a JAMMED state that the lock never
    reported to a read."""
    import pyschlage.auth

    transport = Transport(reply=synthetic_lock_json(lock_state=2), **kwargs)
    monkeypatch.setattr(pyschlage.auth.requests, "request", transport)
    return transport


class Recorder:
    """Records sign-ins on a real pyschlage.Auth, whose ``authenticate`` does nothing."""

    def __init__(self):
        self.calls: list[tuple] = []
        self.fail_auth: BaseException | None = None
        rec = self

        class Auth(pyschlage.Auth):
            def __init__(self, username, password):
                rec.calls.append(("Auth", username == PLANTED_EMAIL, password == PLANTED_PASSWORD))
                super().__init__(username, password)

            def authenticate(self):
                rec.calls.append(("authenticate",))
                if rec.fail_auth is not None:
                    raise rec.fail_auth

        self.Auth = Auth


@pytest.fixture
def recorder(monkeypatch):
    rec = Recorder()
    monkeypatch.setattr(pyschlage, "Auth", rec.Auth)
    return rec


@pytest.fixture
def cloud(monkeypatch, recorder):
    """A backend's whole cloud: sign-in recorded, one lock listed."""
    return use_transport(monkeypatch, locks=[synthetic_lock_json(lock_state=0)])


def signed_in(**kwargs) -> PyschlageBackend:
    backend = PyschlageBackend("x", **kwargs)
    backend.login(PLANTED_EMAIL, PLANTED_PASSWORD)
    return backend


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


def test_login_is_auth_then_authenticate(recorder):
    backend = PyschlageBackend("x")
    backend.login(PLANTED_EMAIL, PLANTED_PASSWORD)
    assert recorder.calls == [("Auth", True, True), ("authenticate",)]


def test_fetch_before_login_raises_not_authenticated(recorder):
    with pytest.raises(NotAuthenticatedError):
        PyschlageBackend("x").fetch_locks()
    assert recorder.calls == []


def test_fetch_is_one_request_without_access_codes(cloud):
    assert len(signed_in().fetch_locks().locks) == 1
    assert [(c["method"], c["url"].rsplit("/", 1)[1], c["params"]) for c in cloud.calls] == [
        ("get", "devices", {"archetype": "lock"})]


def test_failed_relogin_keeps_the_previous_session(cloud, recorder):
    backend = signed_in()
    recorder.fail_auth = NotAuthorizedError("rejected")
    with pytest.raises(NotAuthorizedError):
        backend.login(PLANTED_EMAIL, PLANTED_PASSWORD)
    assert len(backend.fetch_locks().locks) == 1


# ---- One bad record must not hide the others (finding 11) ----

BAD_ID = "00000000-0000-4000-8000-00000000bad1"


def bad_record(shape: str) -> dict:
    record = synthetic_lock_json(lock_state=0, deviceId=BAD_ID)
    if shape == "lockStateMetadata":
        record["attributes"]["lockStateMetadata"] = None
    else:
        del record[shape]
    return record


@pytest.mark.parametrize("shape", ["name", "deviceId", "devicetypeId", "attributes", "lockStateMetadata"])
def test_a_bad_record_keeps_the_good_locks(cloud, shape):
    good = "00000000-0000-4000-8000-00000000b002"
    cloud.locks = [synthetic_lock_json(1), bad_record(shape), synthetic_lock_json(0, deviceId=good)]
    # pyschlage itself loses all of them; if this stops, our own loop can go.
    backend = signed_in()
    with pytest.raises((KeyError, TypeError, AttributeError)):
        pyschlage.Schlage(backend._auth).locks()
    fetched = backend.fetch_locks()
    assert [lock.device_id for lock in fetched.locks] == [SYNTHETIC_DEVICE_ID, good]
    assert len(fetched.unreadable) == 1 and fetched.unreadable[0].isidentifier()


def test_the_date_header_arrives_through_a_real_response(cloud):
    backend = signed_in()
    assert backend.fetch_locks().server_date is None
    cloud.headers["date"] = "Sun, 13 Dec 2026 17:00:00 GMT"  # header names ignore case
    assert backend.fetch_locks().server_date == "Sun, 13 Dec 2026 17:00:00 GMT"


def test_the_read_fails_if_every_record_is_bad(cloud):
    cloud.locks = [bad_record("name"), bad_record("attributes")]
    with pytest.raises(KeyError):
        signed_in().fetch_locks()


def test_good_records_match_schlage_locks_exactly(cloud):
    cloud.locks = [synthetic_lock_json(1), synthetic_lock_json(0, deviceId=BAD_ID, devicetypeId="be499wifi2")]
    backend = signed_in()
    ours, theirs = backend.fetch_locks(), pyschlage.Schlage(backend._auth).locks()
    assert ours.unreadable == ()
    assert ours.locks == theirs and [type(lock) for lock in ours.locks] == [type(lock) for lock in theirs]
    assert [lock.get_diagnostics() for lock in ours.locks] == [lock.get_diagnostics() for lock in theirs]
    # The same request, too.
    first, second = ({k: v for k, v in c.items() if k != "auth"} for c in cloud.calls)
    assert first == second


def test_a_command_to_a_bad_lock_writes_nothing(cloud):
    cloud.locks = [synthetic_lock_json(1), bad_record("name")]
    out, log = Capture(), Capture()
    service = Service(signed_in(), out, log)
    service.handle_line(json.dumps({"id": 1, "method": "set_locked", "params": {
        "deviceId": BAD_ID, "locked": True, "allowUnlock": False, "unlockUnresolved": False, "sendBy": None}}).encode())
    result = out.wait(1)[0]["result"]
    assert (result["outcome"], result["reason"]) == ("refused", "missing_from_list")
    assert cloud.writes == []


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


@pytest.mark.parametrize(("constructed", "allow_unlock"), [
    (False, False), (False, True), (True, False),
    # Only the bool True counts, on either side.
    (1, True), ("true", True), (True, 1), (True, "true"), (True, None),
])
def test_unlock_is_refused_unless_both_opt_ins_are_true(constructed, allow_unlock):
    lock = TouchLock()
    with pytest.raises(UnlockDisabledError):
        PyschlageBackend("x", unlock_enabled=constructed).write_locked(lock, False, allow_unlock=allow_unlock)
    assert lock.calls == []


def test_default_backend_refuses_unlock():
    lock = TouchLock()
    with pytest.raises(UnlockDisabledError):
        PyschlageBackend("x").write_locked(lock, False, allow_unlock=True)
    assert lock.calls == []


def test_allow_unlock_is_keyword_only_and_required():
    lock = TouchLock()
    with pytest.raises(TypeError):
        PyschlageBackend("x", unlock_enabled=True).write_locked(lock, False)  # type: ignore[call-arg]
    with pytest.raises(TypeError):
        PyschlageBackend("x", unlock_enabled=True).write_locked(lock, False, True)  # type: ignore[misc]
    assert lock.calls == []


def test_opted_in_unlock_calls_unlock_exactly_once():
    lock = TouchLock(" BE489WIFI ")
    PyschlageBackend("x", unlock_enabled=True).write_locked(lock, False, allow_unlock=True)
    assert lock.calls == ["unlock"]


@pytest.mark.parametrize("locked", [0, 1, None, "true", "false"])
def test_a_non_bool_locked_raises_before_anything(locked):
    lock = TouchLock()
    with pytest.raises(TypeError):
        PyschlageBackend("x", unlock_enabled=True).write_locked(lock, locked, allow_unlock=True)
    assert lock.calls == []


@pytest.mark.parametrize("device_type", ["be489wb", "be489wb2", "be489wifi3", "be499wifi", "fe789wifi2", "be459", "be889", "be489ble2", "be489", "", None])
@pytest.mark.parametrize("locked", [True, False])
def test_non_allowlisted_type_is_refused_and_never_touched(device_type, locked):
    lock = TouchLock(device_type)
    with pytest.raises(CommandsDisabledError):
        PyschlageBackend("x", unlock_enabled=True).write_locked(lock, locked, allow_unlock=True)
    assert lock.calls == []


@pytest.mark.parametrize("unlock_enabled", [False, True])
def test_lock_calls_lock_exactly_once(unlock_enabled):
    lock = TouchLock(" BE489WIFI ")  # matching ignores case and surrounding space, like the policy
    PyschlageBackend("x", unlock_enabled=unlock_enabled).write_locked(lock, True, allow_unlock=False)
    assert lock.calls == ["lock"]


@pytest.mark.parametrize(("locked", "call"), [(True, "lock"), (False, "unlock")])
@pytest.mark.parametrize("device_type", ["be489wifi2", "be499wifi2", "be889wifi", "be459wifi"])
def test_added_types_are_writable(device_type, locked, call):
    lock = TouchLock(device_type)
    PyschlageBackend("x", unlock_enabled=True).write_locked(lock, locked, allow_unlock=True)
    assert lock.calls == [call]


@pytest.mark.parametrize(("flag", "expected"), [(False, False), (True, True)])
def test_load_backend_passes_the_flag(flag, expected):
    backend = load_backend(unlock_enabled=flag)
    lock = TouchLock()
    if expected:
        backend.write_locked(lock, False, allow_unlock=True)
        assert lock.calls == ["unlock"]
    else:
        with pytest.raises(UnlockDisabledError):
            backend.write_locked(lock, False, allow_unlock=True)
        assert lock.calls == []


# ---- The real pyschlage write path, transport recorded, network blocked ----

@pytest.fixture
def real_lock(monkeypatch):
    """A real pyschlage Lock on a real (never authenticated) Auth, with the
    HTTP transport replaced."""
    from pyschlage.lock import Lock

    transport = use_transport(monkeypatch)
    auth = pyschlage.Auth(PLANTED_EMAIL, PLANTED_PASSWORD)
    lock = Lock.from_json(auth, synthetic_lock_json(lock_state=0))
    return lock, transport


def test_real_lock_sends_exactly_one_put(real_lock):
    lock, transport = real_lock
    assert lock.is_locked is False
    PyschlageBackend("x").write_locked(lock, True, allow_unlock=False)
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


@pytest.mark.parametrize("device_type", sorted(policy.COMMAND_ALLOWLIST))
@pytest.mark.parametrize(("locked", "state"), [(True, 1), (False, 0)])
def test_every_allowlisted_type_takes_the_wifi_put(real_lock, device_type, locked, state):
    # The pinned pyschlage picks the write path from the device type.
    lock, transport = real_lock
    lock.device_type = device_type
    PyschlageBackend("x", unlock_enabled=True).write_locked(lock, locked, allow_unlock=True)
    assert [(c["method"], c["json"]) for c in transport.calls] == [("put", {"attributes": {"lockState": state}})]


def test_real_lock_failure_is_not_retried(real_lock):
    from pyschlage.exceptions import UnknownError

    lock, transport = real_lock
    transport.status = 503
    with pytest.raises(UnknownError):
        PyschlageBackend("x").write_locked(lock, True, allow_unlock=False)
    assert len(transport.calls) == 1


@pytest.fixture
def real_locked_lock(monkeypatch):
    """As ``real_lock``, but the lock starts locked (for unlock)."""
    from pyschlage.lock import Lock

    transport = use_transport(monkeypatch)
    auth = pyschlage.Auth(PLANTED_EMAIL, PLANTED_PASSWORD)
    lock = Lock.from_json(auth, synthetic_lock_json(lock_state=1))
    return lock, transport


@pytest.mark.parametrize(("constructed", "allow_unlock"), [(False, True), (True, False), (False, False)])
def test_real_unlock_sends_nothing_unless_opted_in(real_locked_lock, constructed, allow_unlock):
    lock, transport = real_locked_lock
    with pytest.raises(UnlockDisabledError):
        PyschlageBackend("x", unlock_enabled=constructed).write_locked(lock, False, allow_unlock=allow_unlock)
    assert transport.calls == []
    assert lock.is_locked is True


def test_real_unlock_sends_exactly_one_put(real_locked_lock):
    lock, transport = real_locked_lock
    assert lock.is_locked is True
    PyschlageBackend("x", unlock_enabled=True).write_locked(lock, False, allow_unlock=True)
    assert len(transport.calls) == 1, transport.calls
    call = transport.calls[0]
    assert call["method"] == "put"
    assert call["url"].endswith(f"/devices/{SYNTHETIC_DEVICE_ID}")
    assert call["json"] == {"attributes": {"lockState": 0}}
    assert call["timeout"] == 60
    assert "params" not in call
    assert lock.is_jammed is True  # the planted echo was written back into the object


def test_real_unlock_failure_is_not_retried(real_locked_lock):
    from pyschlage.exceptions import UnknownError

    lock, transport = real_locked_lock
    transport.status = 503
    with pytest.raises(UnknownError):
        PyschlageBackend("x", unlock_enabled=True).write_locked(lock, False, allow_unlock=True)
    assert len(transport.calls) == 1


def test_real_non_bool_locked_sends_nothing(real_locked_lock):
    lock, transport = real_locked_lock
    with pytest.raises(TypeError):
        PyschlageBackend("x", unlock_enabled=True).write_locked(lock, 0, allow_unlock=True)
    assert transport.calls == []


def test_service_discards_the_put_reply(cloud):
    out, log = Capture(), Capture()
    service = Service(load_backend(), out, log, clock=lambda: datetime(2026, 12, 12, 20, 0, tzinfo=timezone.utc))
    service.handle_line(json.dumps({"id": 1, "method": "login", "params": {
        "username": PLANTED_EMAIL, "password": PLANTED_PASSWORD}}).encode())
    out.wait(1)
    service.handle_line(json.dumps({"id": 2, "method": "set_locked", "params": {
        "deviceId": SYNTHETIC_DEVICE_ID, "locked": True, "allowUnlock": False, "unlockUnresolved": False, "sendBy": None}}).encode())
    resp = out.wait(2)[1]
    assert resp["id"] == 2 and resp["result"]["outcome"] == "accepted", resp
    assert resp["result"]["preSnapshot"]["lockState"] == "unlocked"
    assert resp["result"]["preConnectivityUpdatedAt"] == "2026-12-12T19:59:00.000000Z"
    assert [c["method"] for c in cloud.writes] == ["put"]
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


def test_service_with_real_backend_locks_and_refuses_unlock(cloud, monkeypatch):
    # The M2b owner read, synthetically: allowlisted be489wifi, connected, no
    # opMode, contact only from connectivityUpdated (no lastTalkedTime).
    assert policy.COMMAND_ALLOWLIST == frozenset(
        {"be489wifi", "be489wifi2", "be499wifi2", "be889wifi", "be459wifi"})
    cloud.locks = [fresh_lock_json(lock_state=0)]
    writes = []
    monkeypatch.setattr(backend_mod.PyschlageBackend, "write_locked",
                        lambda self, lock, locked, *, allow_unlock: writes.append(locked))
    out, log = Capture(), Capture()
    service = Service(load_backend(), out, log)
    requests = [
        {"id": 1, "method": "login", "params": {"username": PLANTED_EMAIL, "password": PLANTED_PASSWORD}},
        {"id": 2, "method": "list_locks"},
        {"id": 3, "method": "set_locked", "params": {"deviceId": SYNTHETIC_DEVICE_ID, "locked": True, "allowUnlock": False, "unlockUnresolved": False, "sendBy": None}},
        {"id": 4, "method": "set_locked", "params": {"deviceId": SYNTHETIC_DEVICE_ID, "locked": False, "allowUnlock": True,
        "unlockUnresolved": False, "sendBy": int(time.time() * 1000) + 4000}},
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


def test_opted_in_service_with_real_backend_unlocks_once(cloud):
    cloud.locks = [fresh_lock_json(lock_state=1)]
    out, log = Capture(), Capture()
    service = Service(load_backend(unlock_enabled=True), out, log, unlock_enabled=True)
    service.handle_line(json.dumps({"id": 1, "method": "login", "params": {
        "username": PLANTED_EMAIL, "password": PLANTED_PASSWORD}}).encode())
    out.wait(1)
    service.handle_line(json.dumps({"id": 2, "method": "set_locked", "params": {
        "deviceId": SYNTHETIC_DEVICE_ID, "locked": False, "allowUnlock": True,
        "unlockUnresolved": False, "sendBy": int(time.time() * 1000) + 4000}}).encode())
    resp = out.wait(2)[1]
    assert resp["result"]["outcome"] == "accepted", resp
    assert resp["result"]["preSnapshot"]["lockState"] == "locked"
    assert [(c["method"], c["json"]) for c in cloud.writes] == [("put", {"attributes": {"lockState": 0}})]
    time.sleep(0.05)
    assert "jammed" not in out.text and "jammed" not in log.text
    for planted in PLANTED:
        assert planted not in out.text and planted not in log.text


@pytest.mark.parametrize(("service_flag", "backend_flag"), [(False, True), (True, False), (False, False)])
def test_service_with_real_backend_refuses_unlock_unless_both_layers_opt_in(
        cloud, service_flag, backend_flag):
    cloud.locks = [fresh_lock_json(lock_state=1)]
    out, log = Capture(), Capture()
    service = Service(load_backend(unlock_enabled=backend_flag), out, log, unlock_enabled=service_flag)
    service.handle_line(json.dumps({"id": 1, "method": "login", "params": {
        "username": PLANTED_EMAIL, "password": PLANTED_PASSWORD}}).encode())
    out.wait(1)
    service.handle_line(json.dumps({"id": 2, "method": "set_locked", "params": {
        "deviceId": SYNTHETIC_DEVICE_ID, "locked": False, "allowUnlock": True,
        "unlockUnresolved": False, "sendBy": int(time.time() * 1000) + 4000}}).encode())
    resp = out.wait(2)[1]
    assert (resp["result"]["outcome"], resp["result"]["reason"]) == ("refused", "unlock_not_allowed")
    assert cloud.writes == []
