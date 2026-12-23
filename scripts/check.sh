#!/usr/bin/env bash
# Single fast check entry point: typecheck, Node tests, Python cloud-free
# tests. Real-class tests, lock regeneration, runtime-install, and
# bootstrap checks stay in CI / opt-in commands (see CLAUDE.md).
set -euo pipefail
cd "$(dirname "$0")/.."

npm run typecheck
npm test

PY=""
if [ -x .venv/bin/python ]; then
  PY=.venv/bin/python
elif python3 -c "import pytest" 2>/dev/null; then
  PY=python3
fi
if [ -n "$PY" ]; then
  "$PY" -B -m pytest -q -p no:cacheprovider python/tests
else
  echo "check.sh: no pytest available, Python cloud-free tests skipped." >&2
  echo "Create .venv with python/requirements-dev.txt to include them." >&2
  exit 1
fi
echo "check.sh: all checks passed"
