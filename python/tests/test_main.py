"""The helper's command line (decision F1): no arguments, or exactly
``--unlock-enabled``. Anything else exits 2 before a request is read."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

from schlage_helper.__main__ import UNLOCK_FLAG, USAGE_EXIT, parse_args

PYTHON_DIR = Path(__file__).resolve().parent.parent
FLAGS = ["-u", "-B", "-E", "-s", "-X", "utf8"]
ENV = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}
HELLO = b'{"id":1,"method":"hello"}\n'


@pytest.mark.parametrize(("argv", "expected"), [
    ([], False),
    ([UNLOCK_FLAG], True),
    (["--unlock-enabled=true"], None),
    (["--unlock-enabled", "--unlock-enabled"], None),
    (["--UNLOCK-ENABLED"], None),
    (["--unlock"], None),
    (["unlock-enabled"], None),
    ([""], None),
    (["--unlock-enabled", ""], None),
    (["--disable-unlock"], None),
])
def test_parse_args(argv, expected):
    assert parse_args(argv) is expected


def hello(args: list[str]) -> tuple[int, str, str]:
    proc = subprocess.run([sys.executable, *FLAGS, "-m", "schlage_helper", *args], input=HELLO,
                          capture_output=True, cwd=PYTHON_DIR, env=ENV, timeout=10)
    return proc.returncode, proc.stdout.decode("ascii"), proc.stderr.decode("utf-8")


@pytest.mark.parametrize(("args", "expected"), [([], False), ([UNLOCK_FLAG], True)])
def test_production_entry_reports_the_flag_in_hello(args, expected):
    code, out, err = hello(args)
    assert code == 0, err
    result = json.loads(out.splitlines()[0])["result"]
    assert result["unlockEnabled"] is expected
    started = next(json.loads(line) for line in err.splitlines() if '"event":"started"' in line)
    assert started["unlockEnabled"] is expected


@pytest.mark.parametrize("args", [["--unlock"], ["--unlock-enabled", "x"], ["planted-arg-q7Zx93"]])
def test_bad_arguments_exit_2_before_reading_any_request(args):
    code, out, err = hello(args)
    assert code == USAGE_EXIT
    assert out == ""  # hello was never answered
    assert '"event":"bad_arguments"' in err
    for a in args:
        assert a not in err  # arguments are never echoed
