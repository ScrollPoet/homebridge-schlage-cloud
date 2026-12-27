"""TEST-ONLY helper entry point with a synthetic backend.

Never shipped: python/tests/.npmignore excludes this directory from the npm
package. Launch it with the same interpreter flags as production:

    python -u -B -E -s -X utf8 tests/run_fake_helper.py '<scenario JSON>' [--unlock-enabled]

The scenario JSON configures FakeBackend (see fakes.py) and may set
"allowlist" to replace the frozen D14 allowlist, and "write_error" to one of
WRITE_ERRORS so the write raises after it may have reached the lock. It never carries
credentials: the synthetic login password arrives on stdin, as in production.

Everything after the scenario is handed to the production argument parser
(``__main__.parse_args``), exactly as the plugin appends ``--unlock-enabled``.
The fake backend's own unlock guard follows the same flag unless the scenario
sets "backend_unlock_enabled" (used to prove each helper layer on its own).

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
from schlage_helper.__main__ import main, parse_args  # noqa: E402

BACKEND_OPTIONS = {"specs", "accept_login", "read_delay_s", "command_read_delay_s", "lost_replies", "hang_read", "hang_write",
                   "print_on_fetch", "try_network"}

WRITE_ERRORS = {
    "cloud_503": lambda: UnknownError("synthetic", status_code=503),
    "read_timeout": lambda: raise_from(UnknownError("synthetic"), ReadTimeout("synthetic")),
}


def run() -> None:
    scenario = json.loads(sys.argv[1]) if len(sys.argv) > 1 else {}
    rest = sys.argv[2:]
    if "allowlist" in scenario:
        policy.COMMAND_ALLOWLIST = frozenset(scenario["allowlist"])
    flag = parse_args(rest)  # None: main() exits 2 below
    backend_unlock = scenario.get("backend_unlock_enabled", flag is True)
    backend = FakeBackend(**{k: v for k, v in scenario.items() if k in BACKEND_OPTIONS},
                          unlock_enabled=backend_unlock is True)
    if "write_error" in scenario:
        backend.write_error = WRITE_ERRORS[scenario["write_error"]]()
    main(backend, rest)


if __name__ == "__main__":
    run()
