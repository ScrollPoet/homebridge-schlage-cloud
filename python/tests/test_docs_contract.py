"""The README's support claims against policy.py. A type or family that the
code and the README describe differently fails here."""

from __future__ import annotations

import re
from pathlib import Path

from schlage_helper.policy import COMMAND_ALLOWLIST, FAMILIES, Family, documented_device_types

README = (Path(__file__).resolve().parents[2] / "README.md").read_text(encoding="utf-8")
HEADER = ["Model (device type)", "Read", "Lock", "Unlock", "Basis"]
NO_COMMANDS = {"not enabled", "refused", "not shown"}


def cells(line: str) -> list[str]:
    return [cell.strip() for cell in line.strip().strip("|").split("|")]


def support_rows() -> list[dict[str, str]]:
    lines = README.splitlines()
    start = next((i for i, line in enumerate(lines) if line.startswith("|") and cells(line) == HEADER), None)
    assert start is not None, "support table not found"
    rows = []
    for line in lines[start + 2:]:
        if not line.startswith("|"):
            break
        rows.append(dict(zip(HEADER, cells(line), strict=True)))
    return rows


def types_in(text: str) -> list[str]:
    return re.findall(r"`([^`]+)`", text)


def one_match(pattern: str) -> str:
    found = re.findall(pattern, README)
    assert len(found) == 1, pattern
    return found[0]


def test_types_with_commands_equal_the_allowlist():
    enabled = [t for row in support_rows() if {row["Lock"], row["Unlock"]} - NO_COMMANDS
               for t in types_in(row["Model (device type)"])]
    assert sorted(enabled) == sorted(COMMAND_ALLOWLIST)


def test_the_commands_sentence_lists_the_allowlist():
    listed = types_in(one_match(r"Commands are enabled only for the (.+?) device types\."))
    assert sorted(listed) == sorted(COMMAND_ALLOWLIST)


def test_the_troubleshooting_row_lists_the_allowlist():
    listed = types_in(one_match(r"Only (`.+?`) locks accept commands\."))
    assert sorted(listed) == sorted(COMMAND_ALLOWLIST)


def test_every_type_in_the_table_is_documented():
    named = [t for row in support_rows() for t in types_in(row["Model (device type)"])]
    assert named and set(named) <= set(documented_device_types())


def test_every_family_has_a_row():
    models = " ".join(row["Model (device type)"] for row in support_rows())
    # Selene has four prefixes and is listed by name; the rest by model number.
    missing = [prefix for prefix, info in FAMILIES.items()
               if ("Selene" if info.family is Family.SELENE else prefix.upper()) not in models]
    assert missing == []


def test_the_parser_finds_the_whole_table():
    rows = support_rows()
    assert len(rows) >= 11
    assert all(row["Lock"] and row["Unlock"] and row["Basis"] for row in rows)
