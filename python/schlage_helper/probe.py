"""Read-only probe of the real Schlage cloud (milestone M2b).

Run from ``python/`` with the production launch flags, in an interactive
terminal::

    python -u -B -E -s -X utf8 -m schlage_helper.probe --account owner --out <file>
    python -u -B -E -s -X utf8 -m schlage_helper.probe --account owner --out <file> \\
        --interval 30 --duration 4500
    python -u -B -E -s -X utf8 -m schlage_helper.probe --account owner --out <file> \\
        --interval 5 --duration 2400

Read interval
    Watch mode reads every 30 s or slower, the plugin's own floor (D8), for
    up to 3 hours. A faster interval, down to 5 s, is allowed only for a
    bounded watch of at most 45 minutes. It exists for the pre-M5 door
    experiment, which must time cloud changes against the 3-30 s
    confirmation schedule; a 30 s read cannot resolve that. The plugin's
    30 s floor is unchanged, and the probe is not shipped in the package.

Credentials
    The username and password are read with ``getpass`` from the terminal at
    run time. They are never taken from argv, the environment, stdin pipes or
    files, never stored, and never written anywhere. The probe refuses to run
    without a terminal.

Read-only
    The probe logs in once and calls ``Schlage.locks()`` (one ``GET devices``
    per read, access codes not requested). A guard installed before login
    refuses, before any network I/O, every Schlage API request that is not
    ``GET devices``, and every lock method that writes or reads access codes.
    The backend's ``write_locked`` is never called.

Output (redacted by construction)
    Every line is built from an allowlist: enums, numbers, booleans, timestamp
    *shapes* (digits replaced by ``9``), parsed UTC timestamps and ages, key
    names of the device JSON (never values outside the allowlist), and
    ``lock#<12 hex>`` hashed ids. No name, device id, serial, MAC, user, token
    or exception text is ever placed in a line. As a second layer, each line
    passes through the helper's Redactor with the typed username and password
    as exact secrets; any change it makes is counted in ``redactorHits``,
    which must be 0. At the end, the probe re-reads its output file and checks
    that neither credential appears in it.
"""

from __future__ import annotations

import argparse
import base64
import getpass
import json
import logging
import os
import re
import signal
import statistics
import sys
import time
import warnings
from datetime import datetime, timezone
from typing import Any

from . import __version__ as HELPER_VERSION
from .backend import PyschlageBackend, installed_version
from .errors import Phase, classify
from .mapping import build_snapshot
from .redact import Redactor, log_id

PROBE_VERSION = 3
MIN_INTERVAL = 30
MAX_DURATION = 3 * 60 * 60
# Bounded fast watch for the door experiment: reads faster than MIN_INTERVAL
# are allowed only down to FAST_MIN_INTERVAL and only for a watch of at most
# FAST_MAX_DURATION (540 reads at 5 s).
FAST_MIN_INTERVAL = 5
FAST_MAX_DURATION = 45 * 60
MAX_CONSECUTIVE_FAILURES = 3
STOP_KINDS = frozenset({"auth_rejected", "auth_action_required", "auth_unsupported",
                        "rate_limited", "forbidden"})

_SHAPE_OK = re.compile(r"^[0-9TtZz:.+\- ]{1,40}$")
_SAFE_TOKEN = re.compile(r"^[A-Za-z0-9_.\-]{1,40}$")
_KEY_OK = re.compile(r"^[A-Za-z][A-Za-z0-9_]{0,47}$")
_HEXISH = re.compile(r"[0-9A-Fa-f]{12,}")

# Snapshot fields printed as values. deviceId and name are never printed.
SNAPSHOT_VALUE_FIELDS = (
    "family", "maturity", "transportClass", "commandPolicy", "documentedType",
    "connected", "lockState", "batteryLevel", "batteryLow", "operatingMode",
    "doorState", "lastActionKind", "lastContactAt", "contactSource",
    "contactStaleAfterS",
)

# pyschlage Lock attributes reported as set/none only (Q6). Values never read.
LOCK_ATTRS_PRESENCE = (
    "name", "model_name", "device_type", "connected", "battery_level", "battery_voltage",
    "is_locked", "is_jammed", "lock_state_metadata", "beeper_enabled",
    "lock_and_leave_enabled", "auto_lock_time", "firmware_version", "ble_firmware_version",
    "wifi_firmware_version", "keypad_firmware_version", "mac_address", "serial_number",
    "manufacturer_name", "access_code_length", "max_user_codes", "battery_low_state",
    "door_state", "alarm_mode", "alarm_sensitivity", "operating_mode", "supported_features",
    "users", "access_codes",
)

# Diagnostics attributes printed as values when they are small scalars.
DIAG_SCALAR_ATTRS = (
    "periodicDeepQueryTimeSetting", "psPollEnabled", "batterySaverState", "wifiRssi",
    "mode", "opMode", "lockState", "batteryLevel", "batteryLowState", "doorState",
    "autoLockTime", "profileVersion",
)

DIAG_TIMESTAMPS = (
    ("attributes", "lastTalkedTime"),
    ("connectivityUpdated",),
    ("lastUpdated",),
    ("created",),
)


class ProbeGuardError(RuntimeError):
    """The probe refused a request that is not a read of the lock list."""


# --------------------------------------------------------------------------
# Small value helpers (all return only safe, allowlisted shapes)


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def ts_shape(value: object) -> str | None:
    """The format of a timestamp string with every digit replaced by 9."""
    if value is None:
        return None
    if not isinstance(value, str):
        return f"<{type(value).__name__}>"
    if not _SHAPE_OK.match(value):
        return "<unexpected-shape>"
    return re.sub(r"[0-9]", "9", value)


def parse_ts(value: object) -> tuple[datetime | None, bool]:
    """Parse ISO 8601. Returns (datetime or None, was_naive)."""
    if not isinstance(value, str) or not _SHAPE_OK.match(value):
        return None, False
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None, False
    return parsed, parsed.tzinfo is None


def ts_report(value: object, now: datetime) -> dict[str, Any]:
    """Shape, UTC value and age of one raw timestamp."""
    out: dict[str, Any] = {"shape": ts_shape(value)}
    parsed, naive = parse_ts(value)
    if parsed is None:
        out["parsed"] = False
        return out
    out["parsed"] = True
    out["naive"] = naive
    as_utc = parsed.replace(tzinfo=timezone.utc) if naive else parsed
    out["utc"] = iso(as_utc)
    out["ageS"] = round((now - as_utc).total_seconds(), 1)
    if naive:
        local = parsed.astimezone()  # naive -> machine local time
        out["ageIfMachineLocalS"] = round((now - local).total_seconds(), 1)
    return out


def safe_token(value: object) -> object:
    if value is None or isinstance(value, bool) or (isinstance(value, int) and abs(value) < 10**6):
        return value
    if isinstance(value, float):
        return round(value, 3)
    if isinstance(value, str):
        if _SAFE_TOKEN.match(value) and not _HEXISH.search(value):
            return value
        return "<unexpected-shape>"
    return f"<{type(value).__name__}>"


def tz_offset(value: object, now: datetime) -> object:
    """The lock's timezone as a current UTC offset, never as a zone name."""
    if value is None:
        return None
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return {"numeric": value}
    if isinstance(value, str):
        try:
            from zoneinfo import ZoneInfo

            offset = now.astimezone(ZoneInfo(value)).utcoffset()
        except Exception:  # noqa: BLE001 - unknown zone format
            return {"type": "str", "resolvable": False}
        if offset is None:
            return {"type": "str", "resolvable": False}
        minutes = int(offset.total_seconds() // 60)
        sign = "+" if minutes >= 0 else "-"
        return {"type": "iana", "utcOffsetNow": f"{sign}{abs(minutes)//60:02d}:{abs(minutes)%60:02d}"}
    return {"type": type(value).__name__}


def key_name(key: object) -> str:
    if isinstance(key, str) and _KEY_OK.match(key) and not _HEXISH.search(key):
        return key
    return "<odd-key>"


def field_presence(obj: object, prefix: str = "", depth: int = 0) -> dict[str, str]:
    """Flatten a diagnostics dict to {key path: status}. Values never leave.

    Status: "value:<type>", "null", "redacted" (pyschlage replaced it because
    it is outside its diagnostics allowlist), "list[n]" or "dict".
    """
    out: dict[str, str] = {}
    if not isinstance(obj, dict):
        return out
    for raw_key, value in obj.items():
        path = f"{prefix}{key_name(raw_key)}"
        if isinstance(value, dict):
            if depth >= 3:
                out[path] = "dict"
            else:
                nested = field_presence(value, path + ".", depth + 1)
                out.update(nested if nested else {path: "dict(empty)"})
        elif value is None:
            out[path] = "null"
        elif value == "<REDACTED>" or value == ["<REDACTED>"]:
            out[path] = "redacted"
        elif isinstance(value, list):
            out[path] = f"list[{len(value)}]"
        else:
            out[path] = f"value:{type(value).__name__}"
    return out


def dig(obj: object, *path: str) -> object:
    for part in path:
        if not isinstance(obj, dict):
            return None
        obj = obj.get(part)
    return obj


# --------------------------------------------------------------------------
# Instrumentation and read-only guard (probe process only)


class Counters:
    def __init__(self) -> None:
        self.password_logins = 0
        self.password_login_failures = 0
        self.token_renewals = 0
        self.api_get_devices = 0
        self.refused = 0
        self.server_date: str | None = None


def install_guard(counters: Counters) -> None:
    """Patch pycognito and pyschlage in this process only.

    - Count password (SRP) logins and refresh-token renewals.
    - Allow only ``GET devices`` through ``Auth.request``; refuse anything
      else before any network I/O.
    - Make every writing or access-code method on Lock raise.
    """
    import pycognito
    import pyschlage.auth
    import pyschlage.lock

    original_authenticate = pycognito.Cognito.authenticate
    original_renew = pycognito.Cognito.renew_access_token
    original_request = pyschlage.auth.Auth.request

    def counted_authenticate(self, *args, **kwargs):  # type: ignore[no-untyped-def]
        counters.password_logins += 1
        try:
            return original_authenticate(self, *args, **kwargs)
        except BaseException:
            counters.password_login_failures += 1
            raise

    def counted_renew(self, *args, **kwargs):  # type: ignore[no-untyped-def]
        counters.token_renewals += 1
        return original_renew(self, *args, **kwargs)

    def guarded_request(self, method, path, *args, **kwargs):  # type: ignore[no-untyped-def]
        if str(method).lower() != "get" or str(path).strip("/") != "devices":
            counters.refused += 1
            raise ProbeGuardError("probe is read-only")
        counters.api_get_devices += 1
        response = original_request(self, method, path, *args, **kwargs)
        date = getattr(response, "headers", {}).get("Date")
        counters.server_date = date if isinstance(date, str) and len(date) <= 40 else None
        return response

    def refuse(*_args, **_kwargs):  # type: ignore[no-untyped-def]
        counters.refused += 1
        raise ProbeGuardError("probe is read-only")

    pycognito.Cognito.authenticate = counted_authenticate  # type: ignore[method-assign]
    pycognito.Cognito.renew_access_token = counted_renew  # type: ignore[method-assign]
    pyschlage.auth.Auth.request = guarded_request  # type: ignore[method-assign]
    for name in ("lock", "unlock", "_toggle", "_put_attributes", "refresh",
                 "refresh_access_codes", "add_access_code", "send_command",
                 "set_beeper", "set_lock_and_leave", "set_auto_lock_time",
                 "logs", "keypad_disabled", "last_changed_by", "get_access_codes",
                 "_get_notifications"):
        if callable(getattr(pyschlage.lock.Lock, name, None)):
            setattr(pyschlage.lock.Lock, name, refuse)


def token_lifetime(backend: PyschlageBackend) -> dict[str, Any]:
    """exp - iat of the access token, in seconds. The token itself never leaves."""
    try:
        token = backend._api._auth.cognito.access_token  # type: ignore[union-attr]
        payload = token.split(".")[1]
        claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
        exp, iat = int(claims["exp"]), int(claims["iat"])
        return {"accessTokenLifetimeS": exp - iat, "accessTokenExpiresInS": round(exp - time.time())}
    except Exception:  # noqa: BLE001
        return {"accessTokenLifetimeS": None}


# --------------------------------------------------------------------------
# Output


class Emitter:
    def __init__(self, out_path: str, secrets: list[str]) -> None:
        self.redactor = Redactor()
        for secret in secrets:
            self.redactor.add_secret(secret)
        self.redactor_hits = 0
        fd = os.open(out_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        self.file = os.fdopen(fd, "w", encoding="utf-8")
        self.path = out_path

    def emit(self, record: dict[str, Any]) -> None:
        line = json.dumps(record, separators=(",", ":"), sort_keys=False)
        safe = self.redactor.redact(line)
        if safe != line:
            self.redactor_hits += 1
        self.file.write(safe + "\n")
        self.file.flush()
        print(safe, flush=True)

    def close(self) -> None:
        self.file.close()


def credential_self_check(path: str, secrets: list[str]) -> str:
    with open(path, encoding="utf-8") as fh:
        text = fh.read().lower()
    for secret in secrets:
        if secret and secret.lower() in text:
            return "FAIL"
    return "pass"


# --------------------------------------------------------------------------
# Probe


class Tracker:
    """Tracks when each lock's timestamps change across reads."""

    def __init__(self) -> None:
        self.last: dict[tuple[str, str], str] = {}
        self.changes: dict[tuple[str, str], list[datetime]] = {}
        self.ages: dict[tuple[str, str], list[float]] = {}

    def observe(self, ref: str, label: str, report: dict[str, Any]) -> bool | None:
        """Record one parsed timestamp. Returns None on the first read of this
        lock/field, else whether the value changed since the previous read."""
        utc = report.get("utc")
        if utc is None:
            return None
        key = (ref, label)
        self.ages.setdefault(key, []).append(report["ageS"])
        previous = self.last.get(key)
        self.last[key] = utc
        if previous is None or previous != utc:
            self.changes.setdefault(key, []).append(
                datetime.fromisoformat(utc.replace("Z", "+00:00")))
        return None if previous is None else previous != utc

    def summary(self) -> dict[str, Any]:
        out: dict[str, Any] = {}
        for (ref, label), ages in self.ages.items():
            values = self.changes.get((ref, label), [])
            gaps = [round((b - a).total_seconds(), 1) for a, b in zip(values, values[1:])]
            entry: dict[str, Any] = {
                "reads": len(ages),
                "distinctValues": len(values),
                "ageS": {"min": min(ages), "median": round(statistics.median(ages), 1), "max": max(ages)},
                "gapsBetweenDistinctValuesS": gaps,
            }
            if gaps:
                entry["gapS"] = {"min": min(gaps), "median": round(statistics.median(gaps), 1),
                                 "max": max(gaps)}
            out.setdefault(ref, {})[label] = entry
        return out


def lock_record(lock: object, fetched: datetime, seq: int, tracker: Tracker) -> dict[str, Any]:
    snapshot = build_snapshot(lock, fetched_at=iso(fetched), fetch_seq=seq)
    ref = log_id(snapshot["deviceId"])
    diag_getter = getattr(lock, "get_diagnostics", None)
    try:
        diag = diag_getter() if callable(diag_getter) else {}
    except Exception:  # noqa: BLE001
        diag = {}
    if not isinstance(diag, dict):
        diag = {}

    record: dict[str, Any] = {"lock": ref, "deviceType": safe_token(snapshot["deviceType"]),
                              "modelName": safe_token(snapshot["modelName"]),
                              "firmwareVersion": safe_token(snapshot["firmwareVersion"]),
                              "nameSet": bool(snapshot["name"])}
    for field in SNAPSHOT_VALUE_FIELDS:
        record[field] = snapshot[field]
    record["role"] = safe_token(diag.get("role"))
    record["actionType"] = safe_token(dig(diag, "attributes", "lockStateMetadata", "actionType"))
    record["diagDevicetypeId"] = safe_token(diag.get("devicetypeId"))
    record["diagConnected"] = diag.get("connected") if isinstance(diag.get("connected"), bool) else safe_token(diag.get("connected"))
    attrs = diag.get("attributes") if isinstance(diag.get("attributes"), dict) else {}
    record["attrs"] = {name: safe_token(attrs.get(name)) for name in DIAG_SCALAR_ATTRS if name in attrs}
    record["lockTimezone"] = tz_offset(attrs.get("timezone"), fetched) if "timezone" in attrs else "absent"
    record["accountTimezone"] = tz_offset(diag.get("timezone"), fetched) if "timezone" in diag else "absent"

    stamps: dict[str, Any] = {}
    for path in DIAG_TIMESTAMPS:
        label = ".".join(path)
        report = ts_report(dig(diag, *path), fetched)
        if label == "created":  # install date: shape only
            report = {"shape": report["shape"], "parsed": report["parsed"]}
        else:
            changed = tracker.observe(ref, label, report)
            if changed is not None:
                report["changedSincePrevRead"] = changed
        stamps[label] = report
    record["timestamps"] = stamps
    return record


def presence_record(lock: object) -> dict[str, Any]:
    attrs: dict[str, str] = {}
    for name in LOCK_ATTRS_PRESENCE:
        if not hasattr(lock, name):
            attrs[name] = "absent"
            continue
        value = getattr(lock, name)
        if value is None:
            attrs[name] = "none"
        elif isinstance(value, (list, dict, tuple)):
            attrs[name] = f"set:{type(value).__name__}[{len(value)}]"
        else:
            attrs[name] = "set"
    diag_getter = getattr(lock, "get_diagnostics", None)
    try:
        diag = diag_getter() if callable(diag_getter) else {}
    except Exception:  # noqa: BLE001
        diag = {}
    return {"lockAttributes": attrs, "deviceJsonKeys": field_presence(diag)}


def server_skew(date_header: str | None, fetched: datetime) -> float | None:
    """Local clock minus the server's HTTP Date (1 s resolution)."""
    if not date_header:
        return None
    try:
        from email.utils import parsedate_to_datetime

        server = parsedate_to_datetime(date_header)
    except Exception:  # noqa: BLE001
        return None
    if server is None or server.tzinfo is None:
        return None
    return round((fetched - server).total_seconds(), 1)


def read_once(backend: PyschlageBackend, seq: int, tracker: Tracker, first: bool,
              counters: Counters | None = None) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    started = time.monotonic()
    if counters is not None:
        counters.server_date = None
    locks = backend.fetch_locks()
    fetched = utc_now()
    duration = round(time.monotonic() - started, 3)
    records = [lock_record(lock, fetched, seq, tracker) for lock in locks]
    extras = []
    if first:
        for lock, rec in zip(locks, records):
            extras.append({"type": "fields", "lock": rec["lock"], **presence_record(lock)})
    skew = server_skew(counters.server_date if counters is not None else None, fetched)
    return {"type": "read", "seq": seq, "at": iso(fetched), "durationS": duration,
            "localMinusServerDateS": skew, "lockCount": len(locks), "locks": records}, extras


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(prog="schlage_helper.probe", description=__doc__.split("\n")[0])
    parser.add_argument("--account", required=True, choices=("owner", "guest"),
                        help="label only; the account is whatever you type at the prompt")
    parser.add_argument("--out", required=True, help="output file (JSON lines, mode 0600)")
    parser.add_argument("--interval", type=int, default=MIN_INTERVAL,
                        help=f"seconds between reads in watch mode (minimum {MIN_INTERVAL}; "
                             f"down to {FAST_MIN_INTERVAL} for a watch of at most "
                             f"{FAST_MAX_DURATION} s)")
    parser.add_argument("--duration", type=int, default=0,
                        help="watch for this many seconds; 0 = one read")
    args = parser.parse_args(argv)
    if args.interval < FAST_MIN_INTERVAL:
        parser.error(f"--interval must be at least {FAST_MIN_INTERVAL}")
    if not 0 <= args.duration <= MAX_DURATION:
        parser.error(f"--duration must be 0..{MAX_DURATION}")
    if args.interval < MIN_INTERVAL and not 0 < args.duration <= FAST_MAX_DURATION:
        parser.error(f"--interval below {MIN_INTERVAL} needs --duration 1..{FAST_MAX_DURATION}")
    return args


def is_fast(args: argparse.Namespace) -> bool:
    return args.interval < MIN_INTERVAL


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    logging.disable(logging.CRITICAL)
    warnings.simplefilter("ignore")

    if not (sys.stdin.isatty() and os.path.exists("/dev/tty")):
        print("probe: needs an interactive terminal for the credential prompt", file=sys.stderr)
        return 2
    version = installed_version("pyschlage")
    if version is None:
        print("probe: pyschlage is not installed in this interpreter", file=sys.stderr)
        return 2

    username = getpass.getpass(f"Schlage {args.account} username (input hidden): ").strip()
    password = getpass.getpass(f"Schlage {args.account} password (input hidden): ")
    if not username or not password:
        print("probe: empty username or password; nothing sent", file=sys.stderr)
        return 2
    secrets = [username, password]
    # The self-check also looks for the address's local part on its own.
    local_part = username.split("@", 1)[0]
    check_values = secrets + ([local_part] if len(local_part) >= 6 else [])

    counters = Counters()
    install_guard(counters)
    emitter = Emitter(args.out, secrets)
    tracker = Tracker()
    stop = {"flag": False}

    def on_signal(_signum, _frame):  # type: ignore[no-untyped-def]
        stop["flag"] = True

    signal.signal(signal.SIGINT, on_signal)
    signal.signal(signal.SIGTERM, on_signal)

    run_start = utc_now()
    emitter.emit({"type": "start", "probeVersion": PROBE_VERSION, "helperVersion": HELPER_VERSION,
                  "account": args.account, "at": iso(run_start),
                  "python": ".".join(map(str, sys.version_info[:3])), "pyschlage": version,
                  "mode": "watch" if args.duration else "single", "intervalS": args.interval,
                  "fastWatch": is_fast(args),
                  "durationS": args.duration, "machineUtcOffsetNow": tz_offset_local(run_start)})

    backend = PyschlageBackend(version)
    reads_ok = reads_failed = 0
    error_kinds: dict[str, int] = {}
    stop_reason = "completed"
    try:
        started = time.monotonic()
        try:
            backend.login(username, password)
            del password
            emitter.emit({"type": "login", "ok": True, "durationS": round(time.monotonic() - started, 3),
                          "passwordLogins": counters.password_logins, **token_lifetime(backend)})
        except Exception as exc:  # noqa: BLE001
            info = classify(exc, Phase.LOGIN)
            emitter.emit({"type": "login", "ok": False, "kind": info.kind.value, "subkind": info.subkind,
                          "httpStatus": info.http_status, "excType": info.exc_type,
                          "passwordLogins": counters.password_logins})
            stop_reason = "login_failed"
            return finish(emitter, args, counters, tracker, check_values, reads_ok, reads_failed,
                          error_kinds, stop_reason, 1)

        seq = 0
        consecutive_failures = 0
        deadline = started + args.duration
        next_at = time.monotonic()
        while not stop["flag"]:
            seq += 1
            try:
                record, extras = read_once(backend, seq, tracker, first=(reads_ok == 0),
                                           counters=counters)
                record["passwordLogins"] = counters.password_logins
                record["tokenRenewals"] = counters.token_renewals
                emitter.emit(record)
                for extra in extras:
                    emitter.emit(extra)
                reads_ok += 1
                consecutive_failures = 0
            except Exception as exc:  # noqa: BLE001
                info = classify(exc, Phase.READ)
                kind = "guard_refused" if isinstance(exc, ProbeGuardError) else info.kind.value
                error_kinds[kind] = error_kinds.get(kind, 0) + 1
                emitter.emit({"type": "read", "seq": seq, "at": iso(utc_now()), "ok": False,
                              "kind": kind, "subkind": info.subkind, "httpStatus": info.http_status,
                              "excType": info.exc_type, "passwordLogins": counters.password_logins,
                              "tokenRenewals": counters.token_renewals})
                reads_failed += 1
                consecutive_failures += 1
                if kind in STOP_KINDS or kind == "guard_refused":
                    stop_reason = f"stopped_on_{kind}"
                    break
                if consecutive_failures >= MAX_CONSECUTIVE_FAILURES:
                    stop_reason = "stopped_after_consecutive_failures"
                    break
            if args.duration == 0:
                break
            next_at += args.interval
            if next_at > deadline:
                break
            while not stop["flag"] and time.monotonic() < next_at:
                time.sleep(min(1.0, next_at - time.monotonic()))
        if stop["flag"]:
            stop_reason = "interrupted"
    except Exception as exc:  # noqa: BLE001 - never print a traceback
        info = classify(exc, Phase.READ)
        error_kinds["probe_internal"] = error_kinds.get("probe_internal", 0) + 1
        emitter.emit({"type": "error", "kind": info.kind.value, "subkind": info.subkind,
                      "excType": info.exc_type})
        stop_reason = "probe_internal_error"
    return finish(emitter, args, counters, tracker, check_values, reads_ok, reads_failed, error_kinds,
                  stop_reason, 0 if stop_reason in ("completed", "interrupted") else 1)


def tz_offset_local(now: datetime) -> str:
    offset = now.astimezone().utcoffset()
    minutes = int(offset.total_seconds() // 60) if offset is not None else 0
    sign = "+" if minutes >= 0 else "-"
    return f"{sign}{abs(minutes)//60:02d}:{abs(minutes)%60:02d}"


def finish(emitter: Emitter, args: argparse.Namespace, counters: Counters, tracker: Tracker,
           secrets: list[str], reads_ok: int, reads_failed: int, error_kinds: dict[str, int],
           stop_reason: str, code: int) -> int:
    emitter.emit({"type": "summary", "account": args.account, "at": iso(utc_now()),
                  "stopReason": stop_reason, "readsOk": reads_ok, "readsFailed": reads_failed,
                  "errorKinds": error_kinds, "passwordLogins": counters.password_logins,
                  "passwordLoginFailures": counters.password_login_failures,
                  "tokenRenewals": counters.token_renewals,
                  "apiGetDevices": counters.api_get_devices, "guardRefusals": counters.refused,
                  "timestampCadence": tracker.summary(), "redactorHits": emitter.redactor_hits})
    emitter.close()
    check = credential_self_check(emitter.path, secrets)
    print(json.dumps({"type": "selfcheck", "credentialsAbsentFromOutput": check}), flush=True)
    secrets.clear()
    return code if check == "pass" else 3


if __name__ == "__main__":
    raise SystemExit(main())
