"""The hard network block is active here too, and the real libraries are present."""

from __future__ import annotations

import importlib
import socket

import pytest
from netblock import NetworkBlockedError


def test_network_is_blocked():
    assert getattr(socket, "NETWORK_BLOCKED_FOR_TESTS", False) is True
    with pytest.raises(NetworkBlockedError):
        socket.create_connection(("cognito-idp.us-west-2.amazonaws.com", 443), timeout=1)
    with pytest.raises(NetworkBlockedError):
        socket.getaddrinfo("api.allegion.yonomi.cloud", 443)


@pytest.mark.parametrize("module", ["pyschlage", "pycognito", "botocore", "boto3", "requests", "urllib3"])
def test_real_cloud_libraries_are_installed(module):
    importlib.import_module(module)
