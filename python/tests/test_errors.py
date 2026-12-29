"""Error classification: every kind and subkind, fixed messages, no leaks.

Each scenario builds a realistic exception chain from the fake classes and
plants synthetic secrets in exception text, URLs and server messages. The
classified output must match the expected kind and must contain none of them.
"""

from __future__ import annotations

import json
import socket

import pytest
from fakes import (
    PLANTED,
    PLANTED_EMAIL,
    PLANTED_SECRET,
    SECRET_URL,
    BotoConnectTimeoutError,
    BotoReadTimeoutError,
    ClientError,
    ConnectTimeout,
    EndpointConnectionError,
    ForceChangePasswordException,
    MaxRetryError,
    MFAChallengeException,
    NameResolutionError,
    NotAuthenticatedError,
    NotAuthorizedError,
    ReadTimeout,
    RequestsConnectionError,
    SMSMFAChallengeException,
    SoftwareTokenMFAChallengeException,
    TokenVerificationException,
    UnknownError,
    WarrantException,
    cognito_client_error,
    raise_during,
    raise_from,
)

from schlage_helper.errors import MESSAGES, ErrorInfo, Kind, Phase, classify, protocol_error

S = f"{PLANTED_SECRET} {PLANTED_EMAIL}"  # planted into every exception message


def not_authorized(code):
    return raise_from(NotAuthorizedError(S), cognito_client_error(code))


def unknown_from_client(code):
    return raise_from(UnknownError(S), cognito_client_error(code))


def http(status):
    return raise_from(UnknownError(S, status_code=status), RuntimeError(S))


def rejected(status, exc=None):
    """A NotAuthorizedError with the two attributes pyschlage 2026.12.1 adds."""
    exc = exc or raise_from(NotAuthorizedError(S), RuntimeError(S))
    exc.status_code = status
    exc.error_code = S  # never read, so it must never appear in the output
    return exc


def dns_via_requests():
    reason = NameResolutionError(f"Failed to resolve host for {SECRET_URL}")
    max_retry = MaxRetryError(object(), SECRET_URL, reason=reason)
    return raise_during(RequestsConnectionError(max_retry, S), max_retry)


def gaierror_via_requests():
    return raise_during(RequestsConnectionError(S), socket.gaierror(8, S))


class _ExplodingResponseClientError(ClientError):
    @property
    def response(self):
        raise RuntimeError(S)

    @response.setter
    def response(self, value):
        pass


def cyclic():
    a, b = ValueError(S), KeyError(S)
    a.__context__, b.__context__ = b, a
    return a


L, R, C = Phase.LOGIN, Phase.READ, Phase.COMMAND

# (id, exception factory, phase, expected kind, subkind, httpStatus, excType)
SCENARIOS = [
    ("cognito-not-authorized", lambda: not_authorized("NotAuthorizedException"), L,
     Kind.AUTH_REJECTED, "not_authorized", None, "pyschlage.exceptions.NotAuthorizedError"),
    ("cognito-not-authorized-on-read", lambda: not_authorized("NotAuthorizedException"), R,
     Kind.AUTH_REJECTED, "not_authorized", None, "pyschlage.exceptions.NotAuthorizedError"),
    ("cognito-user-not-found", lambda: not_authorized("UserNotFoundException"), L,
     Kind.AUTH_REJECTED, "user_not_found", None, "pyschlage.exceptions.NotAuthorizedError"),
    ("cognito-invalid-password", lambda: not_authorized("InvalidPasswordException"), L,
     Kind.AUTH_REJECTED, "invalid_password", None, "pyschlage.exceptions.NotAuthorizedError"),
    ("cognito-reset-required", lambda: not_authorized("PasswordResetRequiredException"), L,
     Kind.AUTH_ACTION_REQUIRED, "password_reset_required", None, "pyschlage.exceptions.NotAuthorizedError"),
    ("cognito-not-confirmed", lambda: not_authorized("UserNotConfirmedException"), L,
     Kind.AUTH_ACTION_REQUIRED, "user_not_confirmed", None, "pyschlage.exceptions.NotAuthorizedError"),
    ("not-authorized-no-cause", lambda: NotAuthorizedError(S), L,
     Kind.AUTH_REJECTED, "unclassified", None, "pyschlage.exceptions.NotAuthorizedError"),
    ("not-authorized-http-401", lambda: rejected(401), R, Kind.SESSION_EXPIRED, None, 401, "pyschlage.exceptions.NotAuthorizedError"),
    ("not-authorized-http-403", lambda: rejected(403), R, Kind.FORBIDDEN, None, 403, "pyschlage.exceptions.NotAuthorizedError"),
    ("not-authorized-http-429", lambda: rejected(429), R, Kind.RATE_LIMITED, "cloud", 429, "pyschlage.exceptions.NotAuthorizedError"),
    ("not-authorized-status-none", lambda: rejected(None), R,
     Kind.AUTH_REJECTED, "unclassified", None, "pyschlage.exceptions.NotAuthorizedError"),
    ("not-authorized-status-is-text", lambda: rejected("401"), R,
     Kind.AUTH_REJECTED, "unclassified", None, "pyschlage.exceptions.NotAuthorizedError"),
    ("not-authorized-status-out-of-range", lambda: rejected(999), R,
     Kind.AUTH_REJECTED, "unclassified", None, "pyschlage.exceptions.NotAuthorizedError"),
    ("cognito-code-with-status-none", lambda: rejected(None, not_authorized("UserNotFoundException")), L,
     Kind.AUTH_REJECTED, "user_not_found", None, "pyschlage.exceptions.NotAuthorizedError"),
    ("force-change-password", lambda: ForceChangePasswordException(S), L,
     Kind.AUTH_ACTION_REQUIRED, "new_password_required", None, "pycognito.exceptions.ForceChangePasswordException"),
    ("mfa-sms", lambda: SMSMFAChallengeException(S), L,
     Kind.AUTH_UNSUPPORTED, "mfa_sms", None, "pycognito.exceptions.SMSMFAChallengeException"),
    ("mfa-totp", lambda: SoftwareTokenMFAChallengeException(S), L,
     Kind.AUTH_UNSUPPORTED, "mfa_software_token", None, "pycognito.exceptions.SoftwareTokenMFAChallengeException"),
    ("mfa-generic", lambda: MFAChallengeException(S), L,
     Kind.AUTH_UNSUPPORTED, "mfa", None, "pycognito.exceptions.MFAChallengeException"),
    ("challenge-not-implemented-login", lambda: NotImplementedError(S), L,
     Kind.AUTH_UNSUPPORTED, "challenge_unsupported", None, "builtins.NotImplementedError"),
    ("not-implemented-on-read", lambda: NotImplementedError(S), R,
     Kind.INTERNAL, "unexpected", None, "builtins.NotImplementedError"),
    ("token-verification", lambda: TokenVerificationException(S), R,
     Kind.INTERNAL, "token_verification", None, "pycognito.exceptions.TokenVerificationException"),
    ("warrant-generic", lambda: WarrantException(S), L,
     Kind.AUTH_REJECTED, "warrant", None, "pycognito.exceptions.WarrantException"),
    ("cognito-throttle-too-many", lambda: unknown_from_client("TooManyRequestsException"), L,
     Kind.RATE_LIMITED, "auth", None, "pyschlage.exceptions.UnknownError"),
    ("cognito-throttle-limit", lambda: unknown_from_client("LimitExceededException"), R,
     Kind.RATE_LIMITED, "auth", None, "pyschlage.exceptions.UnknownError"),
    ("cognito-throttle-throttling", lambda: unknown_from_client("ThrottlingException"), R,
     Kind.RATE_LIMITED, "auth", None, "pyschlage.exceptions.UnknownError"),
    ("cognito-other-code", lambda: unknown_from_client("InternalErrorException"), L,
     Kind.CLOUD, "auth_service", None, "pyschlage.exceptions.UnknownError"),
    ("raw-client-error-throttle", lambda: cognito_client_error("TooManyRequestsException"), L,
     Kind.RATE_LIMITED, "auth", None, "botocore.exceptions.ClientError"),
    ("raw-client-error-other", lambda: cognito_client_error("ResourceNotFoundException"), L,
     Kind.CLOUD, "auth_service", None, "botocore.exceptions.ClientError"),
    ("http-400", lambda: http(400), R, Kind.CLOUD_CLIENT, None, 400, "pyschlage.exceptions.UnknownError"),
    ("http-401", lambda: http(401), R, Kind.SESSION_EXPIRED, None, 401, "pyschlage.exceptions.UnknownError"),
    ("http-403", lambda: http(403), R, Kind.FORBIDDEN, None, 403, "pyschlage.exceptions.UnknownError"),
    ("http-404", lambda: http(404), C, Kind.NOT_FOUND, None, 404, "pyschlage.exceptions.UnknownError"),
    ("http-409", lambda: http(409), C, Kind.CONFLICT, None, 409, "pyschlage.exceptions.UnknownError"),
    ("http-418", lambda: http(418), R, Kind.CLOUD_CLIENT, None, 418, "pyschlage.exceptions.UnknownError"),
    ("http-429", lambda: http(429), R, Kind.RATE_LIMITED, "cloud", 429, "pyschlage.exceptions.UnknownError"),
    ("http-500", lambda: http(500), R, Kind.CLOUD, "http_5xx", 500, "pyschlage.exceptions.UnknownError"),
    ("http-503", lambda: http(503), C, Kind.CLOUD, "http_5xx", 503, "pyschlage.exceptions.UnknownError"),
    ("http-302", lambda: http(302), R, Kind.CLOUD, "unexpected_status", 302, "pyschlage.exceptions.UnknownError"),
    ("status-is-bool", lambda: UnknownError(S, status_code=True), R,
     Kind.CLOUD, "unspecified", None, "pyschlage.exceptions.UnknownError"),
    ("status-out-of-range", lambda: UnknownError(S, status_code=999), R,
     Kind.CLOUD, "unspecified", None, "pyschlage.exceptions.UnknownError"),
    ("unknown-no-status", lambda: UnknownError(S), C,
     Kind.CLOUD, "unspecified", None, "pyschlage.exceptions.UnknownError"),
    ("dns-urllib3", dns_via_requests, R, Kind.DNS, None, None, "requests.exceptions.ConnectionError"),
    ("dns-gaierror", gaierror_via_requests, R, Kind.DNS, None, None, "requests.exceptions.ConnectionError"),
    ("requests-connect-timeout", lambda: ConnectTimeout(S), R,
     Kind.TIMEOUT, "connect", None, "requests.exceptions.ConnectTimeout"),
    ("requests-read-timeout", lambda: ReadTimeout(S), C,
     Kind.TIMEOUT, "read", None, "requests.exceptions.ReadTimeout"),
    ("builtin-timeout", lambda: TimeoutError(S), R, Kind.TIMEOUT, "read", None, "builtins.TimeoutError"),
    ("requests-connection", lambda: RequestsConnectionError(S), R,
     Kind.NETWORK, "connection", None, "requests.exceptions.ConnectionError"),
    ("builtin-connection-refused", lambda: ConnectionRefusedError(S), R,
     Kind.NETWORK, "connection", None, "builtins.ConnectionRefusedError"),
    ("botocore-endpoint", lambda: EndpointConnectionError(S), L,
     Kind.NETWORK, "endpoint", None, "botocore.exceptions.EndpointConnectionError"),
    ("botocore-connect-timeout", lambda: BotoConnectTimeoutError(S), L,
     Kind.TIMEOUT, "connect", None, "botocore.exceptions.ConnectTimeoutError"),
    ("botocore-read-timeout", lambda: BotoReadTimeoutError(S), L,
     Kind.TIMEOUT, "read", None, "botocore.exceptions.ReadTimeoutError"),
    ("not-authenticated", lambda: NotAuthenticatedError(S), R,
     Kind.INTERNAL, "not_authenticated", None, "pyschlage.exceptions.NotAuthenticatedError"),
    ("backend-missing", lambda: ModuleNotFoundError(S), L,
     Kind.BACKEND_UNAVAILABLE, None, None, "builtins.ModuleNotFoundError"),
    ("unexpected", lambda: ValueError(S), R, Kind.INTERNAL, "unexpected", None, "builtins.ValueError"),
    ("cyclic-chain", cyclic, R, Kind.INTERNAL, "unexpected", None, "builtins.ValueError"),
    ("classifier-failure",
     lambda: raise_from(NotAuthorizedError(S), _ExplodingResponseClientError({}, "op")), L,
     Kind.INTERNAL, "classifier_failure", None, None),
]


@pytest.mark.parametrize(
    ("factory", "phase", "kind", "subkind", "status", "exc_type"),
    [s[1:] for s in SCENARIOS],
    ids=[s[0] for s in SCENARIOS],
)
def test_classification(factory, phase, kind, subkind, status, exc_type):
    info = classify(factory(), phase)
    assert (info.kind, info.subkind, info.http_status, info.exc_type) == (kind, subkind, status, exc_type)
    wire = info.to_wire()
    assert wire["message"] == MESSAGES[kind]
    out = json.dumps(wire) + repr(info)
    for planted in PLANTED:
        assert planted not in out, f"planted value leaked: {planted!r}"


def test_every_kind_is_reachable_and_has_a_fixed_message():
    produced = {s[3] for s in SCENARIOS} | {protocol_error("x").kind}
    assert produced == set(Kind)
    for kind in Kind:
        msg = MESSAGES[kind]
        assert msg and msg.isascii() and "{" not in msg and "%" not in msg


def test_wire_shape():
    assert set(ErrorInfo(Kind.CLOUD).to_wire()) == {"kind", "subkind", "httpStatus", "excType", "message"}


def test_fake_exceptions_keep_planted_text_so_the_leak_test_is_real():
    # Guard against a vacuous test: the raw exceptions really do carry the secrets.
    raw = str(not_authorized("NotAuthorizedException")) + str(dns_via_requests().args[0])
    assert PLANTED_SECRET in raw
