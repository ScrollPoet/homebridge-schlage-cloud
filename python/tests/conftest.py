"""Test configuration: import path and a hard network block.

The block is installed when pytest loads this file, before any test module is
imported, and stays for the whole session. Child helper processes started by
the tests install the same block themselves (see run_fake_helper.py).
"""

from __future__ import annotations

import sys
from pathlib import Path

TESTS_DIR = Path(__file__).resolve().parent
PYTHON_DIR = TESTS_DIR.parent
for _path in (PYTHON_DIR, TESTS_DIR):
    if str(_path) not in sys.path:
        sys.path.insert(0, str(_path))

import netblock  # noqa: E402

NetworkBlockedError = netblock.NetworkBlockedError
netblock.install()
