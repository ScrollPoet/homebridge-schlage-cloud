"""Entry point. Production launch (from the plugin's python/ directory):

    <venv>/bin/python -u -B -E -s -X utf8 -m schlage_helper [--unlock-enabled]

Arguments are parsed strictly: none, or exactly ``--unlock-enabled`` (the
user opted in to unlock, decision F1). Anything else writes one line to
stderr and exits with status 2 before reading any request, so a launch
mistake can never be read as an opt-in.

Before anything else runs, the real stdout (fd 1) is moved to a private
protocol stream and fd 1 is pointed at stderr. A stray ``print()`` or a C
library writing to fd 1 then lands in the log stream instead of corrupting
the protocol.
"""

from __future__ import annotations

import os
import sys
from typing import IO

from .backend import Backend, load_backend
from .service import Service

UNLOCK_FLAG = "--unlock-enabled"
USAGE_EXIT = 2


def parse_args(argv: list[str]) -> bool | None:
    """Return the unlock opt-in, or None if the arguments are not valid."""
    if argv == []:
        return False
    if argv == [UNLOCK_FLAG]:
        return True
    return None


def protect_stdout() -> IO[str]:
    """Return a private stream on the original stdout; repoint fd 1 to stderr."""
    sys.stdout.flush()
    protocol_fd = os.dup(1)  # non-inheritable by default
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    return os.fdopen(protocol_fd, "w", encoding="ascii", newline="\n")


def main(backend: Backend | None = None, argv: list[str] | None = None) -> None:
    unlock_enabled = parse_args(sys.argv[1:] if argv is None else argv)
    if unlock_enabled is None:
        # Arguments are never echoed: only that they were not understood.
        sys.stderr.write('{"level":"error","event":"bad_arguments"}\n')
        sys.stderr.flush()
        os._exit(USAGE_EXIT)
    protocol = protect_stdout()
    service = Service(backend or load_backend(unlock_enabled=unlock_enabled), protocol, sys.stderr,
                      unlock_enabled=unlock_enabled)
    code = service.run(sys.stdin.buffer)
    try:
        protocol.flush()
        sys.stderr.flush()
    finally:
        # Exit without waiting for workers: a hung cloud call must not keep
        # the process alive after shutdown or end of input.
        os._exit(code)


if __name__ == "__main__":
    main()
