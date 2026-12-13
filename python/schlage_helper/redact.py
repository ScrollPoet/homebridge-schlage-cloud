"""Redaction for anything the helper writes to its log stream.

Two layers:

1. Exact values the helper knows are secret (the configured username and
   password, device ids it has seen) are replaced wherever they appear.
2. Patterns catch secrets it was never told about: emails, JWTs, UUIDs, MAC
   addresses and long hex or base64 runs.

Locks are referred to in logs as ``lock#<12 hex>``. Those ids are short
enough to pass through the pattern layer untouched.
"""

from __future__ import annotations

import hashlib
import re

LOG_ID_PREFIX = "homebridge-schlage-cloud:"
LOG_ID_HEX = 12
MIN_EXACT_SECRET = 3

_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("jwt", re.compile(r"eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*")),
    ("email", re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+")),
    ("uuid", re.compile(
        r"\b[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\b")),
    ("mac", re.compile(r"\b[0-9A-Fa-f]{2}(?:[:-][0-9A-Fa-f]{2}){5}\b")),
    ("hex", re.compile(r"\b[0-9A-Fa-f]{24,}\b")),
    ("b64", re.compile(r"(?<![A-Za-z0-9+/_=-])(?=[A-Za-z0-9+/_=-]*\d)[A-Za-z0-9+/_-]{32,}={0,2}")),
)


def log_id(device_id: str) -> str:
    """Stable, non-reversible lock id for logs: ``lock#`` + 12 hex (48 bits)."""
    digest = hashlib.sha256((LOG_ID_PREFIX + device_id).encode("utf-8")).hexdigest()
    return "lock#" + digest[:LOG_ID_HEX]


class Redactor:
    def __init__(self) -> None:
        self._secrets: set[str] = set()

    def add_secret(self, value: object) -> None:
        """Remember a value to replace exactly. Very short values are ignored
        (they would shred ordinary words) and are left to the pattern layer."""
        if isinstance(value, str) and len(value) >= MIN_EXACT_SECRET:
            self._secrets.add(value)

    def redact(self, text: str) -> str:
        for secret in sorted(self._secrets, key=len, reverse=True):
            text = text.replace(secret, "<redacted>")
        for label, pattern in _PATTERNS:
            text = pattern.sub(f"<redacted:{label}>", text)
        return text
