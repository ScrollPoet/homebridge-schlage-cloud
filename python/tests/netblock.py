"""Hard network block for tests and for the test-only fake helper process.

After ``install()``, resolving a name or opening a socket connection raises
NetworkBlockedError. Used by conftest.py (the pytest process) and by
run_fake_helper.py (child helper processes), so neither can reach a network.
"""

from __future__ import annotations

import socket


class NetworkBlockedError(RuntimeError):
    """Raised by every blocked network entry point during tests."""


def _blocked(*_args, **_kwargs):
    raise NetworkBlockedError("network access is blocked in tests")


BLOCKED_MODULE_FUNCTIONS = (
    "create_connection",
    "getaddrinfo",
    "gethostbyname",
    "gethostbyname_ex",
    "gethostbyaddr",
)
BLOCKED_SOCKET_METHODS = ("connect", "connect_ex")


def install() -> None:
    for name in BLOCKED_MODULE_FUNCTIONS:
        setattr(socket, name, _blocked)
    for name in BLOCKED_SOCKET_METHODS:
        setattr(socket.socket, name, _blocked)
    socket.NETWORK_BLOCKED_FOR_TESTS = True  # type: ignore[attr-defined]
