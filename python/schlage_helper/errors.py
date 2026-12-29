"""Classify exceptions into fixed, redacted error descriptions.

Nothing from an exception's text, arguments or server response crosses the
helper boundary. Classification uses only:

- the qualified names of exception classes (including base classes), so this
  module never imports pyschlage, pycognito, botocore, requests or urllib3;
- structured fields: ``status_code`` on pyschlage's ``UnknownError`` and
  ``NotAuthorizedError``, and ``response["Error"]["Code"]`` on botocore's
  ``ClientError``.

The output ``message`` is a fixed text chosen by ``kind``.
"""

from __future__ import annotations

from collections.abc import Iterator
from dataclasses import dataclass
from enum import StrEnum


class Phase(StrEnum):
    """What the helper was doing when the exception was raised."""

    LOGIN = "login"
    READ = "read"
    COMMAND = "command"


class Kind(StrEnum):
    """Error kinds. Node's policy table is keyed on these."""

    AUTH_REJECTED = "auth_rejected"
    AUTH_ACTION_REQUIRED = "auth_action_required"
    AUTH_UNSUPPORTED = "auth_unsupported"
    SESSION_EXPIRED = "session_expired"
    FORBIDDEN = "forbidden"
    NOT_FOUND = "not_found"
    CONFLICT = "conflict"
    CLOUD_CLIENT = "cloud_client"
    RATE_LIMITED = "rate_limited"
    CLOUD = "cloud"
    DNS = "dns"
    TIMEOUT = "timeout"
    NETWORK = "network"
    INTERNAL = "internal"
    PROTOCOL = "protocol"
    BACKEND_UNAVAILABLE = "backend_unavailable"


MESSAGES: dict[Kind, str] = {
    Kind.AUTH_REJECTED: "The Schlage account rejected the sign-in. Check the username and password in the Homebridge UI.",
    Kind.AUTH_ACTION_REQUIRED: "The Schlage account needs attention in the Schlage Home app (for example a password reset or confirmation) before it can be used.",
    Kind.AUTH_UNSUPPORTED: "The Schlage account asked for a sign-in step this plugin does not support, such as multi-factor authentication.",
    Kind.SESSION_EXPIRED: "The Schlage cloud session was not accepted. This is usually temporary.",
    Kind.FORBIDDEN: "The Schlage cloud refused the request. A plugin update may be needed.",
    Kind.NOT_FOUND: "The Schlage cloud does not know this lock.",
    Kind.CONFLICT: "The Schlage cloud reported a conflict for this request.",
    Kind.CLOUD_CLIENT: "The Schlage cloud rejected the request.",
    Kind.RATE_LIMITED: "The Schlage cloud is limiting requests. Waiting before retrying.",
    Kind.CLOUD: "The Schlage cloud reported a server-side problem.",
    Kind.DNS: "The Schlage cloud address could not be resolved. Check DNS and the internet connection.",
    Kind.TIMEOUT: "The Schlage cloud did not answer in time.",
    Kind.NETWORK: "The Schlage cloud could not be reached. Check the internet connection.",
    Kind.INTERNAL: "The helper hit an unexpected error.",
    Kind.PROTOCOL: "The helper received a request it could not understand.",
    Kind.BACKEND_UNAVAILABLE: "The Schlage library is not installed in the helper environment.",
}


@dataclass(frozen=True)
class ErrorInfo:
    """A redacted error description, safe to log and to send to Node."""

    kind: Kind
    subkind: str | None = None
    http_status: int | None = None
    exc_type: str | None = None

    @property
    def message(self) -> str:
        return MESSAGES[self.kind]

    def to_wire(self) -> dict[str, object]:
        return {
            "kind": self.kind.value,
            "subkind": self.subkind,
            "httpStatus": self.http_status,
            "excType": self.exc_type,
            "message": self.message,
        }


# Qualified class names (module + qualname) of the exception classes this
# module recognises. M2a re-checks every name against the installed classes.
PYSCHLAGE_NOT_AUTHORIZED = "pyschlage.exceptions.NotAuthorizedError"
PYSCHLAGE_NOT_AUTHENTICATED = "pyschlage.exceptions.NotAuthenticatedError"
PYSCHLAGE_UNKNOWN = "pyschlage.exceptions.UnknownError"
PYCOGNITO_WARRANT = "pycognito.exceptions.WarrantException"
PYCOGNITO_FORCE_CHANGE = "pycognito.exceptions.ForceChangePasswordException"
PYCOGNITO_TOKEN_VERIFICATION = "pycognito.exceptions.TokenVerificationException"
PYCOGNITO_MFA = "pycognito.exceptions.MFAChallengeException"
PYCOGNITO_MFA_SMS = "pycognito.exceptions.SMSMFAChallengeException"
PYCOGNITO_MFA_TOTP = "pycognito.exceptions.SoftwareTokenMFAChallengeException"
BOTOCORE_CLIENT_ERROR = "botocore.exceptions.ClientError"
BOTOCORE_ENDPOINT_CONNECTION = "botocore.exceptions.EndpointConnectionError"
BOTOCORE_CONNECT_TIMEOUT = "botocore.exceptions.ConnectTimeoutError"
BOTOCORE_READ_TIMEOUT = "botocore.exceptions.ReadTimeoutError"
REQUESTS_CONNECT_TIMEOUT = "requests.exceptions.ConnectTimeout"
REQUESTS_TIMEOUT = "requests.exceptions.Timeout"
REQUESTS_CONNECTION_ERROR = "requests.exceptions.ConnectionError"
URLLIB3_NAME_RESOLUTION = "urllib3.exceptions.NameResolutionError"
SOCKET_GAIERROR = "socket.gaierror"
BUILTIN_NOT_IMPLEMENTED = "builtins.NotImplementedError"
BUILTIN_TIMEOUT = "builtins.TimeoutError"
BUILTIN_CONNECTION = "builtins.ConnectionError"

# Cognito error codes, read from ClientError.response["Error"]["Code"].
COGNITO_AUTH_SUBKINDS: dict[str, tuple[Kind, str]] = {
    "NotAuthorizedException": (Kind.AUTH_REJECTED, "not_authorized"),
    "UserNotFoundException": (Kind.AUTH_REJECTED, "user_not_found"),
    "InvalidPasswordException": (Kind.AUTH_REJECTED, "invalid_password"),
    "PasswordResetRequiredException": (Kind.AUTH_ACTION_REQUIRED, "password_reset_required"),
    "UserNotConfirmedException": (Kind.AUTH_ACTION_REQUIRED, "user_not_confirmed"),
}
COGNITO_THROTTLE_CODES = frozenset(
    {"TooManyRequestsException", "LimitExceededException", "ThrottlingException"}
)

_MAX_CHAIN = 16


def qualified_name(cls: type) -> str:
    return f"{cls.__module__}.{cls.__qualname__}"


def is_a(exc: BaseException, name: str) -> bool:
    """True if ``exc`` is an instance of the class with that qualified name."""
    return any(qualified_name(c) == name for c in type(exc).__mro__)


def iter_chain(exc: BaseException) -> Iterator[BaseException]:
    """Yield ``exc`` and the exceptions linked to it, breadth first.

    Follows ``__cause__``, ``__context__``, a ``reason`` attribute (urllib3's
    MaxRetryError keeps the DNS failure there) and exception-valued
    ``args`` (requests wraps MaxRetryError that way). Bounded and cycle-safe.
    """
    seen: set[int] = set()
    queue: list[BaseException] = [exc]
    while queue and len(seen) < _MAX_CHAIN:
        current = queue.pop(0)
        if id(current) in seen:
            continue
        seen.add(id(current))
        yield current
        linked: list[object] = [current.__cause__, current.__context__]
        linked.append(getattr(current, "reason", None))
        args = getattr(current, "args", ())
        if isinstance(args, tuple):
            linked.extend(args)
        queue.extend(x for x in linked if isinstance(x, BaseException))


def _find(exc: BaseException, name: str) -> BaseException | None:
    return next((e for e in iter_chain(exc) if is_a(e, name)), None)


def _client_error_code(exc: BaseException) -> str | None:
    """The Cognito error code from the first ClientError in the chain."""
    client_error = _find(exc, BOTOCORE_CLIENT_ERROR)
    if client_error is None:
        return None
    response = getattr(client_error, "response", None)
    if not isinstance(response, dict):
        return None
    error = response.get("Error")
    if not isinstance(error, dict):
        return None
    code = error.get("Code")
    return code if isinstance(code, str) else None


def _http_status(exc: BaseException) -> int | None:
    status = getattr(exc, "status_code", None)
    if type(status) is int and 100 <= status <= 599:
        return status
    return None


def _from_http_status(status: int, exc_type: str) -> ErrorInfo:
    if status == 401:
        kind, sub = Kind.SESSION_EXPIRED, None
    elif status == 403:
        kind, sub = Kind.FORBIDDEN, None
    elif status == 404:
        kind, sub = Kind.NOT_FOUND, None
    elif status == 409:
        kind, sub = Kind.CONFLICT, None
    elif status == 429:
        kind, sub = Kind.RATE_LIMITED, "cloud"
    elif 400 <= status <= 499:
        kind, sub = Kind.CLOUD_CLIENT, None
    elif 500 <= status <= 599:
        kind, sub = Kind.CLOUD, "http_5xx"
    else:
        kind, sub = Kind.CLOUD, "unexpected_status"
    return ErrorInfo(kind, sub, status, exc_type)


def _from_client_error_code(code: str | None, exc_type: str) -> ErrorInfo:
    if code in COGNITO_THROTTLE_CODES:
        return ErrorInfo(Kind.RATE_LIMITED, "auth", None, exc_type)
    return ErrorInfo(Kind.CLOUD, "auth_service", None, exc_type)


def _network(exc: BaseException, exc_type: str) -> ErrorInfo | None:
    if _find(exc, URLLIB3_NAME_RESOLUTION) or _find(exc, SOCKET_GAIERROR):
        return ErrorInfo(Kind.DNS, None, None, exc_type)
    if _find(exc, REQUESTS_CONNECT_TIMEOUT) or _find(exc, BOTOCORE_CONNECT_TIMEOUT):
        return ErrorInfo(Kind.TIMEOUT, "connect", None, exc_type)
    if (
        _find(exc, REQUESTS_TIMEOUT)
        or _find(exc, BOTOCORE_READ_TIMEOUT)
        or _find(exc, BUILTIN_TIMEOUT)
    ):
        return ErrorInfo(Kind.TIMEOUT, "read", None, exc_type)
    if _find(exc, BOTOCORE_ENDPOINT_CONNECTION):
        return ErrorInfo(Kind.NETWORK, "endpoint", None, exc_type)
    if _find(exc, REQUESTS_CONNECTION_ERROR) or _find(exc, BUILTIN_CONNECTION):
        return ErrorInfo(Kind.NETWORK, "connection", None, exc_type)
    return None


def classify(exc: BaseException, phase: Phase) -> ErrorInfo:
    """Classify an exception. Never raises and never reads exception text."""
    try:
        return _classify(exc, phase)
    except Exception:  # noqa: BLE001 - classification must not fail
        return ErrorInfo(Kind.INTERNAL, "classifier_failure", None, None)


def _classify(exc: BaseException, phase: Phase) -> ErrorInfo:
    exc_type = qualified_name(type(exc))

    # pycognito challenge exceptions arrive unwrapped. Most specific first.
    if is_a(exc, PYCOGNITO_MFA_SMS):
        return ErrorInfo(Kind.AUTH_UNSUPPORTED, "mfa_sms", None, exc_type)
    if is_a(exc, PYCOGNITO_MFA_TOTP):
        return ErrorInfo(Kind.AUTH_UNSUPPORTED, "mfa_software_token", None, exc_type)
    if is_a(exc, PYCOGNITO_MFA):
        return ErrorInfo(Kind.AUTH_UNSUPPORTED, "mfa", None, exc_type)
    if is_a(exc, PYCOGNITO_FORCE_CHANGE):
        return ErrorInfo(Kind.AUTH_ACTION_REQUIRED, "new_password_required", None, exc_type)
    if is_a(exc, PYCOGNITO_TOKEN_VERIFICATION):
        return ErrorInfo(Kind.INTERNAL, "token_verification", None, exc_type)
    if is_a(exc, PYCOGNITO_WARRANT):
        return ErrorInfo(Kind.AUTH_REJECTED, "warrant", None, exc_type)
    if phase is Phase.LOGIN and is_a(exc, BUILTIN_NOT_IMPLEMENTED):
        return ErrorInfo(Kind.AUTH_UNSUPPORTED, "challenge_unsupported", None, exc_type)

    if is_a(exc, PYSCHLAGE_NOT_AUTHORIZED):
        # pyschlage 2026.12.1 raises this for HTTP 401/403 too (2026.11.2 raises
        # UnknownError). A status means a cloud request failed, not a sign-in.
        status = _http_status(exc)
        if status is not None:
            return _from_http_status(status, exc_type)
        code = _client_error_code(exc)
        if code in COGNITO_AUTH_SUBKINDS:
            kind, sub = COGNITO_AUTH_SUBKINDS[code]
            return ErrorInfo(kind, sub, None, exc_type)
        return ErrorInfo(Kind.AUTH_REJECTED, "unclassified", None, exc_type)

    if is_a(exc, PYSCHLAGE_UNKNOWN):
        status = _http_status(exc)
        if status is not None:
            return _from_http_status(status, exc_type)
        if _find(exc, BOTOCORE_CLIENT_ERROR) is not None:
            return _from_client_error_code(_client_error_code(exc), exc_type)
        network = _network(exc, exc_type)
        if network is not None:
            return network
        return ErrorInfo(Kind.CLOUD, "unspecified", None, exc_type)

    if is_a(exc, PYSCHLAGE_NOT_AUTHENTICATED):
        return ErrorInfo(Kind.INTERNAL, "not_authenticated", None, exc_type)

    network = _network(exc, exc_type)
    if network is not None:
        return network

    if is_a(exc, BOTOCORE_CLIENT_ERROR):
        return _from_client_error_code(_client_error_code(exc), exc_type)

    if isinstance(exc, ModuleNotFoundError):
        return ErrorInfo(Kind.BACKEND_UNAVAILABLE, None, None, exc_type)

    return ErrorInfo(Kind.INTERNAL, "unexpected", None, exc_type)


def protocol_error(subkind: str) -> ErrorInfo:
    return ErrorInfo(Kind.PROTOCOL, subkind, None, None)
