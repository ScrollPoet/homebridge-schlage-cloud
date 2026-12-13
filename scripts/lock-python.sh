#!/bin/sh
# Regenerate the hash-pinned Python locks from their .in files.
#
#   python/requirements.in      -> python/requirements.lock      (runtime, shipped)
#   python/requirements-dev.in  -> python/requirements-dev.txt   (tests and CI only)
#
# Each .in file records its own "# exclude-newer: <UTC timestamp>" line, so
# running this again later gives byte-identical output. CI runs it and fails
# on any diff. uv must be the version pinned in requirements-dev.in.
set -eu

cd "$(dirname "$0")/.."
UV="${UV:-uv}"

pinned_uv=$(sed -n 's/^uv==\([^ ]*\).*/\1/p' python/requirements-dev.in)
actual_uv=$("$UV" --version | awk '{print $2}')
if [ "$actual_uv" != "$pinned_uv" ]; then
    echo "lock-python: uv $actual_uv found, but requirements-dev.in pins uv $pinned_uv" >&2
    exit 1
fi

# Only the flags below may influence resolution: no uv config files, no
# extra indexes from the environment, no interpreter downloads.
unset UV_INDEX UV_INDEX_URL UV_DEFAULT_INDEX UV_EXTRA_INDEX_URL UV_FIND_LINKS \
      UV_CONSTRAINT UV_OVERRIDE UV_BUILD_CONSTRAINT UV_EXCLUDE_NEWER UV_PRERELEASE \
      UV_RESOLUTION UV_INDEX_STRATEGY UV_CONFIG_FILE
export UV_CACHE_DIR="${UV_CACHE_DIR:-$PWD/.cache/uv}"

lock() {
    in_file=$1
    out_file=$2
    stamp=$(sed -n 's/^# exclude-newer: \([0-9TZ:-]*\)$/\1/p' "$in_file")
    if [ -z "$stamp" ]; then
        echo "lock-python: no '# exclude-newer:' line in $in_file" >&2
        exit 1
    fi
    "$UV" pip compile "$in_file" \
        --no-config --no-python-downloads --quiet \
        --universal --python-version 3.11 \
        --generate-hashes \
        --index-url https://pypi.org/simple \
        --exclude-newer "$stamp" \
        --custom-compile-command "scripts/lock-python.sh" \
        --output-file "$out_file"
}

lock python/requirements.in python/requirements.lock
lock python/requirements-dev.in python/requirements-dev.txt
