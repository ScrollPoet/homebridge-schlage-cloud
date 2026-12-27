from __future__ import annotations

import json

import pytest
from fakes import PLANTED_PASSWORD, PLANTED_SECRET

from schlage_helper import PROTOCOL_VERSION
from schlage_helper.errors import MESSAGES, ErrorInfo, Kind
from schlage_helper.protocol import (
    MAX_LINE_BYTES,
    METHODS,
    ProtocolError,
    Request,
    encode_error,
    encode_ok,
    encode_protocol_error,
    hello_result,
    parse_request,
)


def line(obj) -> str:
    return json.dumps(obj)


VALID = [
    ({"id": 1, "method": "hello"}, {}),
    ({"id": "a1", "method": "hello", "params": {}}, {}),
    ({"id": 2, "method": "login", "params": {"username": "u@example.invalid", "password": PLANTED_PASSWORD}},
     {"username": "u@example.invalid", "password": PLANTED_PASSWORD}),
    ({"id": 3, "method": "list_locks", "params": {}}, {}),
    ({"id": 4, "method": "set_locked", "params": {"deviceId": "d1", "locked": True, "allowUnlock": False, "unlockUnresolved": False, "sendBy": None}},
     {"deviceId": "d1", "locked": True, "allowUnlock": False, "unlockUnresolved": False, "sendBy": None}),
    ({"id": 5, "method": "set_locked", "params": {"deviceId": "d1", "locked": False, "allowUnlock": True,
                                                  "unlockUnresolved": False, "sendBy": 1}},
     {"deviceId": "d1", "locked": False, "allowUnlock": True, "unlockUnresolved": False, "sendBy": 1}),
    ({"id": 0, "method": "shutdown"}, {}),
]


@pytest.mark.parametrize(("obj", "params"), VALID)
def test_valid_requests_parse(obj, params):
    req = parse_request(line(obj))
    assert req.id == obj["id"] and req.method == obj["method"] and req.params == params


def test_methods_are_exactly_the_v1_set():
    assert METHODS == ("hello", "login", "list_locks", "set_locked", "shutdown")


def test_bytes_input_parses():
    assert parse_request(b'{"id":1,"method":"hello"}').method == "hello"


BAD = [
    ("x" * (MAX_LINE_BYTES + 1), "line_too_long", None),
    (b'{"id":1,"method":"hello"\xff}', "not_utf8", None),
    ("{not json", "malformed_json", None),
    ("[" * 100000 + "]" * 100000, "line_too_long", None),
    # Deep but valid JSON must be rejected without crashing. Which subkind depends on the
    # Python version: 3.11-3.13 raise RecursionError while parsing (-> malformed_json);
    # 3.14 parses it and then rejects the top-level list (-> not_object). Both are correct.
    ("[" * 20000 + "]" * 20000, ("malformed_json", "not_object"), None),
    ("[1,2]", "not_object", None),
    ('"hello"', "not_object", None),
    (line({"method": "hello"}), "bad_id", None),
    (line({"id": True, "method": "hello"}), "bad_id", None),
    (line({"id": 1.5, "method": "hello"}), "bad_id", None),
    (line({"id": -1, "method": "hello"}), "bad_id", None),
    (line({"id": "", "method": "hello"}), "bad_id", None),
    (line({"id": "x" * 65, "method": "hello"}), "bad_id", None),
    (line({"id": "a\nb", "method": "hello"}), "bad_id", None),
    (line({"id": None, "method": "hello"}), "bad_id", None),
    (line({"id": 7, "method": "unlock_everything"}), "unknown_method", 7),
    (line({"id": 7}), "unknown_method", 7),
    (line({"id": 7, "method": "hello", "extra": 1}), "bad_request_fields", 7),
    (line({"id": 7, "method": "hello", "params": []}), "bad_params", 7),
    (line({"id": 7, "method": "hello", "params": {"x": 1}}), "bad_params", 7),
    (line({"id": 7, "method": "login", "params": {"username": "u"}}), "bad_params", 7),
    (line({"id": 7, "method": "login", "params": {"username": "", "password": "p"}}), "bad_params", 7),
    (line({"id": 7, "method": "login", "params": {"username": "u", "password": 5}}), "bad_params", 7),
    (line({"id": 7, "method": "set_locked", "params": {"deviceId": "d", "locked": "true", "allowUnlock": False, "unlockUnresolved": False, "sendBy": None}}),
     "bad_params", 7),
    (line({"id": 7, "method": "set_locked", "params": {"deviceId": "d", "locked": True, "allowUnlock": 1, "unlockUnresolved": False, "sendBy": None}}),
     "bad_params", 7),
    (line({"id": 7, "method": "set_locked", "params": {"deviceId": "d", "locked": True}}), "bad_params", 7),
    (line({"id": 7, "method": "set_locked", "params": {"deviceId": "d", "locked": True, "allowUnlock": False}}),
     "bad_params", 7),
    (line({"id": 7, "method": "set_locked", "params": {"deviceId": "d", "locked": True, "allowUnlock": False,
                                                       "unlockUnresolved": 1, "sendBy": None}}), "bad_params", 7),
    (line({"id": 7, "method": "set_locked", "params": {"deviceId": "d", "locked": False, "allowUnlock": True,
                                                       "unlockUnresolved": False, "sendBy": 1.5}}), "bad_params", 7),
    (line({"id": 7, "method": "set_locked", "params": {"deviceId": "d", "locked": False, "allowUnlock": True,
                                                       "unlockUnresolved": False, "sendBy": True}}), "bad_params", 7),
]


@pytest.mark.parametrize(("raw", "subkind", "request_id"), BAD)
def test_bad_requests_are_rejected(raw, subkind, request_id):
    with pytest.raises(ProtocolError) as caught:
        parse_request(raw)
    accepted = subkind if isinstance(subkind, tuple) else (subkind,)
    assert caught.value.subkind in accepted
    assert caught.value.request_id == request_id
    wire = json.loads(encode_protocol_error(caught.value))
    assert wire == {
        "id": request_id,
        "ok": False,
        "error": {
            "kind": "protocol",
            "subkind": caught.value.subkind,
            "httpStatus": None,
            "excType": None,
            "message": MESSAGES[Kind.PROTOCOL],
        },
    }


def test_recursion_error_is_malformed_json(monkeypatch):
    from schlage_helper import protocol

    def deep(_text):
        raise RecursionError("maximum recursion depth exceeded")

    monkeypatch.setattr(protocol.json, "loads", deep)
    with pytest.raises(ProtocolError) as caught:
        parse_request('{"id":1,"method":"hello"}')
    assert caught.value.subkind == "malformed_json"


def test_protocol_error_never_echoes_input():
    bad = line({"id": 9, "method": "login", "params": {"username": PLANTED_SECRET, "password": PLANTED_PASSWORD, "x": 1}})
    with pytest.raises(ProtocolError) as caught:
        parse_request(bad)
    out = encode_protocol_error(caught.value) + repr(caught.value) + str(caught.value)
    assert PLANTED_SECRET not in out and PLANTED_PASSWORD not in out


def test_request_repr_hides_params():
    req = parse_request(line({"id": 2, "method": "login",
                              "params": {"username": PLANTED_SECRET, "password": PLANTED_PASSWORD}}))
    for text in (repr(req), str(req), f"{req}", f"{req!r}"):
        assert PLANTED_PASSWORD not in text and PLANTED_SECRET not in text
        assert "password" not in text and "username" not in text
    assert isinstance(req, Request)


def test_encode_ok_is_one_ascii_line():
    out = encode_ok(5, {"name": "Café door\nnext", "n": 1})
    assert out.endswith("\n") and out.count("\n") == 1
    assert out.isascii()
    assert json.loads(out) == {"id": 5, "ok": True, "result": {"name": "Café door\nnext", "n": 1}}


def test_encode_rejects_nan():
    with pytest.raises(ValueError):
        encode_ok(1, {"x": float("nan")})


def test_encode_error_shape():
    out = json.loads(encode_error("r1", ErrorInfo(Kind.TIMEOUT, "read", None, "requests.exceptions.ReadTimeout")))
    assert out == {"id": "r1", "ok": False, "error": {
        "kind": "timeout", "subkind": "read", "httpStatus": None,
        "excType": "requests.exceptions.ReadTimeout", "message": MESSAGES[Kind.TIMEOUT]}}


def test_hello_result_shape():
    result = hello_result(helper_version="0.0.0", python_version="3.14.9",
                          backend_available=False, pyschlage_version=None, login_count=0,
                          unlock_enabled=False)
    assert result == {"protocol": PROTOCOL_VERSION, "helperVersion": "0.0.0", "python": "3.14.9",
                      "backend": "unavailable", "pyschlage": None, "loginCount": 0,
                      "unlockEnabled": False}


@pytest.mark.parametrize(("value", "expected"), [(True, True), (False, False), (1, False), ("true", False)])
def test_hello_unlock_enabled_is_strictly_boolean(value, expected):
    result = hello_result(helper_version="0.0.0", python_version="3.14.9", backend_available=True,
                          pyschlage_version="x", login_count=0, unlock_enabled=value)
    assert result["unlockEnabled"] is expected
    assert PROTOCOL_VERSION == 1
