#!/bin/sh
# Build a runtime venv exactly the way the plugin will on a user's machine,
# then launch the helper with the production command and check `hello`.
#
#   scripts/check-runtime-install.sh <base-python> <work-dir> [--real-tests]
#
# - venv: <base-python> -I -m venv (bundled pip; nothing upgraded)
# - install: isolated, no cache, no deps, hashes required, wheels only, PyPI only
# - environment: built from scratch; HOME and TMPDIR inside <work-dir>;
#   PIP_CONFIG_FILE=/dev/null so pip reads no config file at all
#   (--isolated alone still reads PIP_CONFIG_FILE, global and site config)
# - checks: pip check; hello reports protocol 1, backend "available", the
#   pyschlage version pinned in python/requirements.lock and this Python's
#   version; pip wrote nothing into HOME or TMPDIR; no bytecode in python/
# - --real-tests: then add python/requirements-dev.txt to the same venv and
#   run python/tests_real (real exception classes, network blocked)
#
# Never logs in, never sends a request to the Schlage cloud.
set -eu

if [ $# -lt 2 ]; then
    echo "usage: $0 <base-python> <work-dir> [--real-tests]" >&2
    exit 2
fi
BASE_PY=$1
WORK=$2
REAL_TESTS=${3:-}
REPO=$(cd "$(dirname "$0")/.." && pwd)
VENV="$WORK/venv-runtime"
SANDBOX="$WORK/sandbox-home"

rm -rf "$VENV" "$SANDBOX"
mkdir -p "$SANDBOX/tmp"

in_sandbox() {
    env -i PATH="$VENV/bin:/usr/bin:/bin" HOME="$SANDBOX" TMPDIR="$SANDBOX/tmp" LANG=C.UTF-8 \
        AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null AWS_EC2_METADATA_DISABLED=true \
        PIP_CONFIG_FILE=/dev/null \
        "$@"
}

pip_install() {
    in_sandbox "$VENV/bin/python" -I -m pip --isolated --no-input --disable-pip-version-check --no-cache-dir \
        install --no-deps --require-hashes --only-binary=:all: \
        --index-url https://pypi.org/simple -r "$1"
}

echo "== venv"
in_sandbox "$BASE_PY" -I -m venv "$VENV"
"$VENV/bin/python" --version

echo "== install runtime lock"
pip_install "$REPO/python/requirements.lock"
in_sandbox "$VENV/bin/python" -I -m pip --isolated --disable-pip-version-check check

echo "== sandbox HOME/TMPDIR untouched by pip"
leftovers=$(find "$SANDBOX" -mindepth 1 ! -path "$SANDBOX/tmp")
tmp_left=$(find "$SANDBOX/tmp" -mindepth 1)
if [ -n "$leftovers$tmp_left" ]; then
    echo "pip wrote into the sandbox:" >&2
    echo "$leftovers$tmp_left" >&2
    exit 1
fi
echo "ok"

echo "== hello with the production launch command"
expected_pyschlage=$(sed -n 's/^pyschlage==\([^ ]*\).*/\1/p' "$REPO/python/requirements.lock")
expected_python=$("$VENV/bin/python" -I -c 'import platform; print(platform.python_version())')
reply=$(cd "$REPO/python" && printf '%s\n' '{"id":1,"method":"hello"}' '{"id":2,"method":"shutdown"}' \
    | in_sandbox "$VENV/bin/python" -u -B -E -s -X utf8 -m schlage_helper)
echo "$reply"
printf '%s\n' "$reply" | "$VENV/bin/python" -I -c '
import json, sys
lines = [json.loads(line) for line in sys.stdin]
hello, bye = lines
r = hello["result"]
want = {"protocol": 1, "backend": "available", "pyschlage": sys.argv[1], "python": sys.argv[2], "loginCount": 0}
got = {k: r[k] for k in want}
assert got == want, f"hello mismatch: got {got}, want {want}"
assert bye == {"id": 2, "ok": True, "result": {}}, bye
print("hello ok:", got)
' "$expected_pyschlage" "$expected_python"

if [ -n "$(find "$REPO/python" -name __pycache__ -o -name '*.pyc')" ]; then
    echo "bytecode was written under python/" >&2
    exit 1
fi

if [ "$REAL_TESTS" = "--real-tests" ]; then
    echo "== real-class tests (network blocked)"
    pip_install "$REPO/python/requirements-dev.txt"
    (cd "$REPO" && "$VENV/bin/python" -B -m pytest -q -p no:cacheprovider python/tests_real)
fi
