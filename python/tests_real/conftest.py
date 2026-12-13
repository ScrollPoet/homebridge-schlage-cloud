"""Tests against the real pyschlage, pycognito, botocore, requests and urllib3.

Run in a venv that has BOTH python/requirements.lock and
python/requirements-dev.txt installed (never in the cloud-free dev venv,
where python/tests/ runs and asserts those libraries are absent):

    python -B -m pytest -p no:cacheprovider python/tests_real

The same hard network block as python/tests is installed before any test
module (and so before pyschlage) is imported. Nothing here logs in, sends a
request, or uses a credential.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

TESTS_REAL_DIR = Path(__file__).resolve().parent
PYTHON_DIR = TESTS_REAL_DIR.parent
for _path in (PYTHON_DIR, PYTHON_DIR / "tests"):
    if str(_path) not in sys.path:
        sys.path.insert(0, str(_path))

import netblock  # noqa: E402

netblock.install()

# botocore must never read a real AWS profile or ask an instance-metadata service.
os.environ["AWS_CONFIG_FILE"] = os.devnull
os.environ["AWS_SHARED_CREDENTIALS_FILE"] = os.devnull
os.environ["AWS_EC2_METADATA_DISABLED"] = "true"


def locked_pyschlage_version() -> str:
    """The pyschlage version pinned in python/requirements.lock."""
    for line in (PYTHON_DIR / "requirements.lock").read_text().splitlines():
        if line.startswith("pyschlage=="):
            return line.split("==", 1)[1].split()[0]
    raise AssertionError("pyschlage is not pinned in requirements.lock")
