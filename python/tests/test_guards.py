"""The test environment itself: network block and import isolation."""

from __future__ import annotations

import importlib
import socket
import sys

import pytest
from netblock import NetworkBlockedError

CLOUD_MODULES = ("pyschlage", "requests", "boto3", "botocore", "pycognito", "urllib3")
HELPER_MODULES = (
    "schlage_helper",
    "schlage_helper.errors",
    "schlage_helper.protocol",
    "schlage_helper.policy",
    "schlage_helper.mapping",
    "schlage_helper.redact",
    "schlage_helper.backend",
    "schlage_helper.service",
    "schlage_helper.__main__",
)


def test_network_guard_is_installed():
    assert getattr(socket, "NETWORK_BLOCKED_FOR_TESTS", False) is True


def test_create_connection_is_blocked():
    with pytest.raises(NetworkBlockedError):
        socket.create_connection(("pypi.org", 443), timeout=1)


def test_dns_lookup_is_blocked():
    with pytest.raises(NetworkBlockedError):
        socket.getaddrinfo("api.allegion.yonomi.cloud", 443)
    with pytest.raises(NetworkBlockedError):
        socket.gethostbyname("example.com")


def test_raw_socket_connect_is_blocked():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        with pytest.raises(NetworkBlockedError):
            sock.connect(("127.0.0.1", 9))
        with pytest.raises(NetworkBlockedError):
            sock.connect_ex(("127.0.0.1", 9))


@pytest.mark.parametrize("name", CLOUD_MODULES)
def test_cloud_libraries_are_not_installed(name):
    with pytest.raises(ModuleNotFoundError):
        importlib.import_module(name)


def test_helper_modules_import_no_cloud_library():
    for name in HELPER_MODULES:
        importlib.import_module(name)
    loaded = [m for m in CLOUD_MODULES if m in sys.modules]
    assert loaded == []
