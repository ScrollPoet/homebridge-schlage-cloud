"""Entry point. Production launch (from the plugin's python/ directory):

    <venv>/bin/python -u -B -E -s -X utf8 -m schlage_helper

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


def protect_stdout() -> IO[str]:
    """Return a private stream on the original stdout; repoint fd 1 to stderr."""
    sys.stdout.flush()
    protocol_fd = os.dup(1)  # non-inheritable by default
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    return os.fdopen(protocol_fd, "w", encoding="ascii", newline="\n")


def main(backend: Backend | None = None, *, contact_stale_after_s: float | None = None) -> None:
    protocol = protect_stdout()
    service = Service(backend or load_backend(), protocol, sys.stderr,
                      contact_stale_after_s=contact_stale_after_s)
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
