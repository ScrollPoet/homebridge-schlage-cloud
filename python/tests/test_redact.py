from __future__ import annotations

import re

import pytest
from fakes import PLANTED_EMAIL, PLANTED_PASSWORD, PLANTED_SECRET, PLANTED_TOKEN, SYNTHETIC_DEVICE_ID

from schlage_helper.redact import Redactor, log_id

# Fixed vectors so the Node side (M3) can assert the same scheme.
VECTORS = {
    SYNTHETIC_DEVICE_ID: "lock#81098e34be87",
    "synthetic-id-2": "lock#250b944ee698",
}


@pytest.mark.parametrize("device_id", sorted(VECTORS))
def test_log_id_vectors(device_id):
    assert log_id(device_id) == VECTORS[device_id]
    assert re.fullmatch(r"lock#[0-9a-f]{12}", log_id(device_id))


def test_log_id_survives_redaction():
    r = Redactor()
    text = f"{log_id(SYNTHETIC_DEVICE_ID)} now LOCKED"
    assert r.redact(text) == text


def test_exact_secrets_are_replaced_longest_first():
    r = Redactor()
    r.add_secret(PLANTED_PASSWORD)
    r.add_secret("Planted")
    out = r.redact(f"pw={PLANTED_PASSWORD} word=Planted")
    assert PLANTED_PASSWORD not in out and "Planted" not in out
    assert out == "pw=<redacted> word=<redacted>"


def test_regex_metacharacters_in_secrets_are_literal():
    r = Redactor()
    r.add_secret("a.b*c(d)")
    assert r.redact("x a.b*c(d) axbbbcd") == "x <redacted> axbbbcd"


def test_short_or_non_string_secrets_are_ignored():
    r = Redactor()
    r.add_secret("ab")
    r.add_secret(None)
    r.add_secret(12345)
    assert r.redact("about ab") == "about ab"


PATTERNS = [
    (PLANTED_EMAIL, "<redacted:email>"),
    ("Bearer " + PLANTED_TOKEN, "Bearer <redacted:jwt>"),
    (SYNTHETIC_DEVICE_ID, "<redacted:uuid>"),
    ("mac 02:00:5e:10:00:01", "mac <redacted:mac>"),
    ("mac 02-00-5E-10-00-01", "mac <redacted:mac>"),
    ("id 0123456789abcdef01234567", "id <redacted:hex>"),
    ("cat " + "Zm9vYmFy" * 4 + "1", "cat <redacted:b64>"),
    ("url /v1/devices/" + SYNTHETIC_DEVICE_ID + "/logs", "url /v1/devices/<redacted:uuid>/logs"),
]


@pytest.mark.parametrize(("text", "expected"), PATTERNS)
def test_patterns(text, expected):
    assert Redactor().redact(text) == expected


UNTOUCHED = [
    "SERVICE_COMMUNICATION_FAILURE after 75s",
    "lockState=locked fetchSeq=42 httpStatus=503",
    "2026-12-12T20:00:00.123000Z",
    "pyschlage 2026.11.2 python 3.14.9",
    "excType=requests.exceptions.ReadTimeout",
    "lock#81098e34be87 contact age 31s",
]


@pytest.mark.parametrize("text", UNTOUCHED)
def test_ordinary_log_text_is_untouched(text):
    assert Redactor().redact(text) == text


def test_planted_secret_redacted_when_registered():
    r = Redactor()
    r.add_secret(PLANTED_SECRET)
    assert PLANTED_SECRET not in r.redact(f"error near {PLANTED_SECRET}!")
