"""errors.classify() against the real exception classes, chained the way the
real libraries chain them. Complements python/tests/test_errors.py, which uses
look-alike fakes; if a library renames or re-parents a class, this fails."""

from __future__ import annotations

import importlib
import json
import socket

import pytest
import requests
from botocore.exceptions import ClientError, ConnectTimeoutError, EndpointConnectionError, ReadTimeoutError
from fakes import PLANTED, PLANTED_EMAIL, PLANTED_SECRET, raise_during, raise_from
from pycognito.exceptions import (
    ForceChangePasswordException,
    MFAChallengeException,
    SMSMFAChallengeException,
    SoftwareTokenMFAChallengeException,
    TokenVerificationException,
    WarrantException,
)
from pyschlage import auth as pyschlage_auth
from pyschlage.exceptions import NotAuthenticatedError, NotAuthorizedError, UnknownError
from urllib3.exceptions import MaxRetryError, NameResolutionError, NewConnectionError

from schlage_helper import errors
from schlage_helper.errors import MESSAGES, Kind, Phase, classify

L, R, C = Phase.LOGIN, Phase.READ, Phase.COMMAND
URL = f"https://cognito-idp.us-west-2.amazonaws.com/?q={PLANTED_SECRET}"

QUALIFIED_NAMES = sorted(
    value for name, value in vars(errors).items()
    if name.isupper() and isinstance(value, str) and "." in value and " " not in value
    and value.split(".")[0] in {"pyschlage", "pycognito", "botocore", "requests", "urllib3", "socket", "builtins"}
)


def test_every_qualified_name_list_is_non_trivial():
    assert len(QUALIFIED_NAMES) >= 20


@pytest.mark.parametrize("name", QUALIFIED_NAMES)
def test_qualified_name_matches_the_real_class(name):
    module, _, qualname = name.rpartition(".")
    cls = getattr(importlib.import_module(module), qualname)
    assert isinstance(cls, type) and issubclass(cls, BaseException)
    assert errors.qualified_name(cls) == name


def client_error(code: str, operation: str = "InitiateAuth") -> ClientError:
    return ClientError({"Error": {"Code": code, "Message": f"{PLANTED_SECRET} {PLANTED_EMAIL}"}}, operation)


def via_pyschlage_auth(code: str) -> BaseException:
    """Run pyschlage's own Cognito error translation on a real ClientError."""
    @pyschlage_auth._translate_auth_errors
    def call():
        raise client_error(code)
    try:
        call()
    except Exception as exc:  # noqa: BLE001
        return exc
    raise AssertionError("no exception")


def via_pyschlage_http(status: int) -> BaseException:
    """Run pyschlage's own HTTP error translation on a real requests.Response."""
    resp = requests.Response()
    resp.status_code = status
    resp.reason = PLANTED_SECRET
    resp.url = URL
    resp._content = json.dumps({"message": f"{PLANTED_SECRET} {PLANTED_EMAIL}"}).encode()

    @pyschlage_auth._translate_http_errors
    def call():
        return resp
    try:
        call()
    except Exception as exc:  # noqa: BLE001
        return exc
    raise AssertionError(f"no exception for HTTP {status}")


def rejected_with_status(status: int) -> BaseException:
    """What pyschlage 2026.12.1 raises for HTTP 401/403. Its constructor accepts
    both attributes; they are set by hand so that this case does not depend on
    the constructor's signature."""
    exc = raise_from(NotAuthorizedError(PLANTED_SECRET), requests.HTTPError(PLANTED_SECRET))
    exc.status_code = status
    exc.error_code = PLANTED_SECRET
    return exc


def requests_dns_failure() -> BaseException:
    gai = socket.gaierror(socket.EAI_NONAME, f"nodename nor servname provided {PLANTED_SECRET}")
    reason = NameResolutionError("api.allegion.yonomi.cloud", None, gai)
    return requests.exceptions.ConnectionError(MaxRetryError(None, URL, reason=reason))


def requests_connection_refused() -> BaseException:
    reason = NewConnectionError(None, f"[Errno 61] Connection refused {PLANTED_SECRET}")
    return requests.exceptions.ConnectionError(MaxRetryError(None, URL, reason=reason))


def botocore_dns_failure() -> BaseException:
    gai = socket.gaierror(socket.EAI_NONAME, "nodename nor servname provided")
    inner = NameResolutionError("cognito-idp.us-west-2.amazonaws.com", None, gai)
    return raise_during(EndpointConnectionError(endpoint_url=URL, error=inner), inner)


SCENARIOS = [
    # Cognito errors through pyschlage's real _translate_auth_errors.
    ("auth-not-authorized", lambda: via_pyschlage_auth("NotAuthorizedException"), L,
     Kind.AUTH_REJECTED, "not_authorized", None, "pyschlage.exceptions.NotAuthorizedError"),
    ("auth-user-not-found", lambda: via_pyschlage_auth("UserNotFoundException"), L,
     Kind.AUTH_REJECTED, "user_not_found", None, "pyschlage.exceptions.NotAuthorizedError"),
    ("auth-invalid-password", lambda: via_pyschlage_auth("InvalidPasswordException"), L,
     Kind.AUTH_REJECTED, "invalid_password", None, "pyschlage.exceptions.NotAuthorizedError"),
    ("auth-reset-required", lambda: via_pyschlage_auth("PasswordResetRequiredException"), L,
     Kind.AUTH_ACTION_REQUIRED, "password_reset_required", None, "pyschlage.exceptions.NotAuthorizedError"),
    ("auth-not-confirmed", lambda: via_pyschlage_auth("UserNotConfirmedException"), L,
     Kind.AUTH_ACTION_REQUIRED, "user_not_confirmed", None, "pyschlage.exceptions.NotAuthorizedError"),
    ("auth-not-authorized-on-read", lambda: via_pyschlage_auth("NotAuthorizedException"), R,
     Kind.AUTH_REJECTED, "not_authorized", None, "pyschlage.exceptions.NotAuthorizedError"),
    ("auth-throttle-too-many", lambda: via_pyschlage_auth("TooManyRequestsException"), L,
     Kind.RATE_LIMITED, "auth", None, "pyschlage.exceptions.UnknownError"),
    ("auth-throttle-limit", lambda: via_pyschlage_auth("LimitExceededException"), R,
     Kind.RATE_LIMITED, "auth", None, "pyschlage.exceptions.UnknownError"),
    ("auth-throttle-throttling", lambda: via_pyschlage_auth("ThrottlingException"), R,
     Kind.RATE_LIMITED, "auth", None, "pyschlage.exceptions.UnknownError"),
    ("auth-other-code", lambda: via_pyschlage_auth("InternalErrorException"), L,
     Kind.CLOUD, "auth_service", None, "pyschlage.exceptions.UnknownError"),
    ("raw-client-error", lambda: client_error("ResourceNotFoundException"), L,
     Kind.CLOUD, "auth_service", None, "botocore.exceptions.ClientError"),
    # HTTP errors through pyschlage's real _translate_http_errors.
    ("http-400", lambda: via_pyschlage_http(400), R, Kind.CLOUD_CLIENT, None, 400, "pyschlage.exceptions.UnknownError"),
    ("http-401", lambda: via_pyschlage_http(401), R, Kind.SESSION_EXPIRED, None, 401, "pyschlage.exceptions.NotAuthorizedError"),
    ("http-403", lambda: via_pyschlage_http(403), R, Kind.FORBIDDEN, None, 403, "pyschlage.exceptions.NotAuthorizedError"),
    ("http-404", lambda: via_pyschlage_http(404), C, Kind.NOT_FOUND, None, 404, "pyschlage.exceptions.UnknownError"),
    ("http-409", lambda: via_pyschlage_http(409), C, Kind.CONFLICT, None, 409, "pyschlage.exceptions.UnknownError"),
    ("http-418", lambda: via_pyschlage_http(418), R, Kind.CLOUD_CLIENT, None, 418, "pyschlage.exceptions.UnknownError"),
    ("http-429", lambda: via_pyschlage_http(429), R, Kind.RATE_LIMITED, "cloud", 429, "pyschlage.exceptions.UnknownError"),
    ("http-500", lambda: via_pyschlage_http(500), R, Kind.CLOUD, "http_5xx", 500, "pyschlage.exceptions.UnknownError"),
    ("http-503", lambda: via_pyschlage_http(503), C, Kind.CLOUD, "http_5xx", 503, "pyschlage.exceptions.UnknownError"),
    ("not-authorized-http-401", lambda: rejected_with_status(401), R,
     Kind.SESSION_EXPIRED, None, 401, "pyschlage.exceptions.NotAuthorizedError"),
    ("not-authorized-http-403", lambda: rejected_with_status(403), R,
     Kind.FORBIDDEN, None, 403, "pyschlage.exceptions.NotAuthorizedError"),
    ("not-authorized-no-status", lambda: NotAuthorizedError(PLANTED_SECRET), R,
     Kind.AUTH_REJECTED, "unclassified", None, "pyschlage.exceptions.NotAuthorizedError"),
    ("unknown-no-status", lambda: UnknownError(PLANTED_SECRET), C,
     Kind.CLOUD, "unspecified", None, "pyschlage.exceptions.UnknownError"),
    # pycognito exceptions arrive unwrapped (pyschlage only translates ClientError).
    ("force-change-password", lambda: ForceChangePasswordException(PLANTED_SECRET), L,
     Kind.AUTH_ACTION_REQUIRED, "new_password_required", None, "pycognito.exceptions.ForceChangePasswordException"),
    ("mfa-sms", lambda: SMSMFAChallengeException(PLANTED_SECRET, {"Session": PLANTED_SECRET}), L,
     Kind.AUTH_UNSUPPORTED, "mfa_sms", None, "pycognito.exceptions.SMSMFAChallengeException"),
    ("mfa-totp", lambda: SoftwareTokenMFAChallengeException(PLANTED_SECRET, {"Session": PLANTED_SECRET}), L,
     Kind.AUTH_UNSUPPORTED, "mfa_software_token", None, "pycognito.exceptions.SoftwareTokenMFAChallengeException"),
    ("mfa-generic", lambda: MFAChallengeException(PLANTED_SECRET, {}), L,
     Kind.AUTH_UNSUPPORTED, "mfa", None, "pycognito.exceptions.MFAChallengeException"),
    ("token-verification", lambda: TokenVerificationException(PLANTED_SECRET), R,
     Kind.INTERNAL, "token_verification", None, "pycognito.exceptions.TokenVerificationException"),
    ("warrant-generic", lambda: WarrantException(PLANTED_SECRET), L,
     Kind.AUTH_REJECTED, "warrant", None, "pycognito.exceptions.WarrantException"),
    ("challenge-not-implemented", lambda: NotImplementedError(PLANTED_SECRET), L,
     Kind.AUTH_UNSUPPORTED, "challenge_unsupported", None, "builtins.NotImplementedError"),
    ("not-authenticated", lambda: NotAuthenticatedError(PLANTED_SECRET), R,
     Kind.INTERNAL, "not_authenticated", None, "pyschlage.exceptions.NotAuthenticatedError"),
    # Network failures, built the way requests and botocore build them.
    ("requests-dns", requests_dns_failure, R, Kind.DNS, None, None, "requests.exceptions.ConnectionError"),
    ("requests-refused", requests_connection_refused, R,
     Kind.NETWORK, "connection", None, "requests.exceptions.ConnectionError"),
    ("requests-connect-timeout", lambda: requests.exceptions.ConnectTimeout(PLANTED_SECRET), R,
     Kind.TIMEOUT, "connect", None, "requests.exceptions.ConnectTimeout"),
    ("requests-read-timeout", lambda: requests.exceptions.ReadTimeout(PLANTED_SECRET), C,
     Kind.TIMEOUT, "read", None, "requests.exceptions.ReadTimeout"),
    ("botocore-dns", botocore_dns_failure, L, Kind.DNS, None, None, "botocore.exceptions.EndpointConnectionError"),
    ("botocore-endpoint", lambda: EndpointConnectionError(endpoint_url=URL), L,
     Kind.NETWORK, "endpoint", None, "botocore.exceptions.EndpointConnectionError"),
    ("botocore-connect-timeout", lambda: ConnectTimeoutError(endpoint_url=URL), L,
     Kind.TIMEOUT, "connect", None, "botocore.exceptions.ConnectTimeoutError"),
    ("botocore-read-timeout", lambda: ReadTimeoutError(endpoint_url=URL), L,
     Kind.TIMEOUT, "read", None, "botocore.exceptions.ReadTimeoutError"),
    ("chained-not-authorized-wrapper", lambda: raise_from(NotAuthorizedError(PLANTED_SECRET),
                                                          client_error("UserNotFoundException")), L,
     Kind.AUTH_REJECTED, "user_not_found", None, "pyschlage.exceptions.NotAuthorizedError"),
]


@pytest.mark.parametrize(("label", "make", "phase", "kind", "subkind", "status", "exc_type"),
                         SCENARIOS, ids=[s[0] for s in SCENARIOS])
def test_real_exception_classification(label, make, phase, kind, subkind, status, exc_type):
    info = classify(make(), phase)
    assert (info.kind, info.subkind, info.http_status, info.exc_type) == (kind, subkind, status, exc_type)
    wire = json.dumps(info.to_wire())
    assert info.to_wire()["message"] == MESSAGES[kind]
    for planted in PLANTED:
        assert planted not in wire
    assert "amazonaws" not in wire and "yonomi" not in wire
