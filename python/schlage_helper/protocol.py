"""Protocol v1: newline-delimited JSON between Node and the helper.

See docs/protocol.md. Requests arrive one per line on stdin; responses leave
one per line on the protocol stream. This module only parses and encodes; it
performs no I/O.

Parsing is strict. Unknown methods and unknown or mistyped params are
rejected, so a typo in Node cannot silently become a different command.
Request objects never include params in their repr, so a login password
cannot reach a log through an accidental ``repr()``.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any

from . import PROTOCOL_VERSION
from .errors import ErrorInfo, protocol_error

MAX_LINE_BYTES = 64 * 1024
MAX_ID_LENGTH = 64

# Method name -> {param name: accepted Python types}. All params are required.
METHOD_PARAMS: dict[str, dict[str, type | tuple[type, ...]]] = {
    "hello": {},
    "login": {"username": str, "password": str},
    "list_locks": {},
    "set_locked": {"deviceId": str, "locked": bool, "allowUnlock": bool,
                   "unlockUnresolved": bool, "sendBy": (int, type(None))},
    "shutdown": {},
}
METHODS = tuple(METHOD_PARAMS)

# Methods whose params must never be logged or echoed, even by name.
SENSITIVE_METHODS = frozenset({"login"})


class ProtocolError(Exception):
    """A request line that cannot be served. Carries no input text."""

    def __init__(self, subkind: str, request_id: str | int | None = None) -> None:
        super().__init__(subkind)
        self.subkind = subkind
        self.request_id = request_id

    @property
    def info(self) -> ErrorInfo:
        return protocol_error(self.subkind)


@dataclass(frozen=True)
class Request:
    id: str | int
    method: str
    params: dict[str, Any] = field(repr=False, default_factory=dict)

    def __repr__(self) -> str:
        return f"Request(id={self.id!r}, method={self.method!r})"

    __str__ = __repr__


def _valid_id(value: object) -> bool:
    if type(value) is int:
        return 0 <= value <= 2**53 - 1
    if type(value) is str:
        return 0 < len(value) <= MAX_ID_LENGTH and value.isprintable()
    return False


def parse_request(line: bytes | str) -> Request:
    """Parse one request line. Raises ProtocolError on any problem."""
    if isinstance(line, str):
        raw = line.encode("utf-8", errors="surrogatepass")
    else:
        raw = line
    if len(raw) > MAX_LINE_BYTES:
        raise ProtocolError("line_too_long")
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        raise ProtocolError("not_utf8") from None
    try:
        obj = json.loads(text)
    except (ValueError, RecursionError):
        raise ProtocolError("malformed_json") from None
    if not isinstance(obj, dict):
        raise ProtocolError("not_object")

    request_id = obj.get("id")
    if not _valid_id(request_id):
        raise ProtocolError("bad_id")

    method = obj.get("method")
    if not isinstance(method, str) or method not in METHOD_PARAMS:
        raise ProtocolError("unknown_method", request_id)

    if set(obj) - {"id", "method", "params"}:
        raise ProtocolError("bad_request_fields", request_id)

    params = obj.get("params", {})
    if not isinstance(params, dict):
        raise ProtocolError("bad_params", request_id)
    spec = METHOD_PARAMS[method]
    if set(params) != set(spec):
        raise ProtocolError("bad_params", request_id)
    for name, expected in spec.items():
        value = params[name]
        if type(value) not in (expected if isinstance(expected, tuple) else (expected,)):
            raise ProtocolError("bad_params", request_id)
        if expected is str and not value:
            raise ProtocolError("bad_params", request_id)

    return Request(id=request_id, method=method, params=dict(params))


def _encode(obj: dict[str, Any]) -> str:
    # ensure_ascii keeps every line pure ASCII, so no character can be read as
    # a line break by either side. allow_nan=False keeps it strict JSON.
    return json.dumps(obj, ensure_ascii=True, allow_nan=False, separators=(",", ":")) + "\n"


def encode_ok(request_id: str | int, result: dict[str, Any]) -> str:
    return _encode({"id": request_id, "ok": True, "result": result})


ERROR_EXTRA_FIELDS = frozenset({"writeAttempted"})


def encode_error(request_id: str | int | None, info: ErrorInfo, **extra: Any) -> str:
    """Encode an error response. ``extra`` may only carry documented fields
    (``writeAttempted`` on set_locked errors)."""
    if set(extra) - ERROR_EXTRA_FIELDS:
        raise ValueError("undocumented error response field")
    return _encode({"id": request_id, "ok": False, "error": info.to_wire(), **extra})


def encode_protocol_error(err: ProtocolError) -> str:
    return encode_error(err.request_id, err.info)


def hello_result(
    *,
    helper_version: str,
    python_version: str,
    backend_available: bool,
    pyschlage_version: str | None,
    login_count: int,
    unlock_enabled: bool,
) -> dict[str, Any]:
    return {
        "protocol": PROTOCOL_VERSION,
        "helperVersion": helper_version,
        "python": python_version,
        "backend": "available" if backend_available else "unavailable",
        "pyschlage": pyschlage_version,
        "loginCount": login_count,
        "unlockEnabled": unlock_enabled is True,
    }


# set_locked outcomes (see policy.RefusalReason for refusal reasons).
OUTCOME_REFUSED = "refused"
OUTCOME_ALREADY = "already"
OUTCOME_ACCEPTED = "accepted"
