"""The exact production launch command, run with the interpreter of a venv
that has the real runtime dependencies installed."""

from __future__ import annotations

import json
import os
import platform
import subprocess
import sys

from conftest import PYTHON_DIR, locked_pyschlage_version

PRODUCTION = [sys.executable, "-u", "-B", "-E", "-s", "-X", "utf8", "-m", "schlage_helper"]


def test_production_hello_reports_real_backend(tmp_path):
    (tmp_path / "tmp").mkdir()
    env = {
        "PATH": f"{os.path.dirname(sys.executable)}:/usr/bin:/bin",
        "HOME": str(tmp_path), "TMPDIR": str(tmp_path / "tmp"), "LANG": "C.UTF-8",
        "AWS_CONFIG_FILE": os.devnull, "AWS_SHARED_CREDENTIALS_FILE": os.devnull,
        "AWS_EC2_METADATA_DISABLED": "true",
    }
    proc = subprocess.Popen(PRODUCTION, cwd=PYTHON_DIR, env=env, stdin=subprocess.PIPE,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    replies = []
    try:
        # list_locks before any login fails inside the helper with
        # NotAuthenticatedError, before any network I/O.
        for req in ({"id": 1, "method": "hello"}, {"id": 2, "method": "list_locks"}, {"id": 3, "method": "shutdown"}):
            proc.stdin.write((json.dumps(req) + "\n").encode())
            proc.stdin.flush()
            replies.append(json.loads(proc.stdout.readline()))
        rest, err = proc.communicate(timeout=10)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(5)
    assert proc.returncode == 0 and rest == b""
    hello = replies[0]["result"]
    assert hello["protocol"] == 1
    assert hello["backend"] == "available"
    assert hello["pyschlage"] == locked_pyschlage_version()
    assert hello["python"] == platform.python_version()
    assert replies[1]["error"]["kind"] == "internal" and replies[1]["error"]["subkind"] == "not_authenticated"
    assert replies[2] == {"id": 3, "ok": True, "result": {}}
    for line in err.decode().splitlines():
        assert {"level", "event"} <= set(json.loads(line))
