"""TEST-ONLY helper entry point with a synthetic backend.

Never shipped: python/tests/.npmignore excludes this directory from the npm
package. Launch it with the same interpreter flags as production:

    python -u -B -E -s -X utf8 tests/run_fake_helper.py '<scenario JSON>'

The scenario JSON configures FakeBackend (see fakes.py) and may set
"allowlist" to replace the frozen D14 allowlist, and "write_error" to one of
WRITE_ERRORS so the write raises after it may have reached the lock. It never carries
credentials: the synthetic login password arrives on stdin, as in production.

The network is blocked in this process before anything else is imported.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

TESTS_DIR = Path(__file__).resolve().parent
sys.path[:0] = [str(TESTS_DIR.parent), str(TESTS_DIR)]

import netblock  # noqa: E402

netblock.install()

from fakes import FakeBackend, ReadTimeout, UnknownError, raise_from  # noqa: E402

from schlage_helper import policy  # noqa: E402
from schlage_helper.__main__ import main  # noqa: E402

BACKEND_OPTIONS = {"specs", "accept_login", "read_delay_s", "hang_read", "hang_write",
                   "print_on_fetch", "try_network"}

WRITE_ERRORS = {
    "cloud_503": lambda: UnknownError("synthetic", status_code=503),
    "read_timeout": lambda: raise_from(UnknownError("synthetic"), ReadTimeout("synthetic")),
}


def run() -> None:
    scenario = json.loads(sys.argv[1]) if len(sys.argv) > 1 else {}
    if "allowlist" in scenario:
        policy.COMMAND_ALLOWLIST = frozenset(scenario["allowlist"])
    backend = FakeBackend(**{k: v for k, v in scenario.items() if k in BACKEND_OPTIONS})
    if "write_error" in scenario:
        backend.write_error = WRITE_ERRORS[scenario["write_error"]]()
    main(backend)


if __name__ == "__main__":
    run()
