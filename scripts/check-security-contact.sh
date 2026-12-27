#!/bin/sh
# Is GitHub's private vulnerability reporting on for this repository?
# SECURITY.md sends reporters there. Uses the public API without signing in.
#
#   on                          exit 0
#   off, or no such repository  exit 1
#   GitHub gave no clear answer exit 0 with a warning (an outage or a rate
#                               limit says nothing about the setting)
set -eu
cd "$(dirname "$0")/.."

repo=$(sed -n 's#.*"git+https://github\.com/\([A-Za-z0-9_.-]*/[A-Za-z0-9_.-]*\)\.git".*#\1#p' package.json)
if [ -z "$repo" ]; then
    echo "check-security-contact: no GitHub repository in package.json" >&2
    exit 1
fi

reply=$(curl --silent --max-time 20 --write-out '\n%{http_code}' \
    --header "Accept: application/vnd.github+json" \
    "https://api.github.com/repos/$repo/private-vulnerability-reporting" || true)
status=$(printf '%s\n' "$reply" | tail -n 1)
body=$(printf '%s\n' "$reply" | sed '$d' | tr -d ' \n')

case "$status:$body" in
    200:*'"enabled":true'*)
        echo "check-security-contact: private vulnerability reporting is on for $repo" ;;
    200:*'"enabled":false'*)
        echo "check-security-contact: private vulnerability reporting is OFF for $repo; SECURITY.md points nowhere" >&2
        exit 1 ;;
    301:* | 404:*)
        echo "check-security-contact: GitHub has no repository at $repo (HTTP $status); fix package.json and SECURITY.md" >&2
        exit 1 ;;
    *)
        echo "check-security-contact: WARNING: GitHub gave no clear answer (HTTP ${status:-none}); not checked" >&2 ;;
esac
