"""The helper runtime: stdin loop, two workers, ordered snapshots.

Threads:

- main: reads stdin, answers ``hello`` and ``shutdown`` itself, and hands
  ``login``/``list_locks`` to the read worker and ``set_locked`` to the
  command worker. It never waits on a worker, so a hung cloud call cannot
  block ``hello`` or ``shutdown``.
- read worker and command worker: one request at a time each. Node must not
  send a worker new work before its previous response; if it does, the
  helper answers ``protocol``/``worker_busy`` instead of queueing.

Every cloud read takes the next ``fetchSeq`` at the moment it starts. Snapshots
carry that number so Node can drop a read that started before the last one it
applied, even if that read returned later (D11).

No pyschlage Lock object outlives the request that fetched it. The command
worker validates a lock on its own fresh read, writes, and discards the
object and the whole fresh list, including anything the write reported back.
The ``accepted`` result carries only the pre-write snapshot.

Unlock (M5b) needs two things here: the process was started with
``--unlock-enabled`` (``unlock_enabled``, reported in ``hello``) and the
request says ``allowUnlock: true``. The policy checks both; the backend
checks its own copy of the spawn flag and the request bit again. An unlock is
also refused if its ``sendBy`` has passed when the write would start (G2).

A lock request with ``unlockUnresolved: true`` (G1) is written even if the
fresh read already shows locked, because an earlier unlock may still land. It
is refused if the fresh read shows a jam.
"""

from __future__ import annotations

import json
import queue
import sys
import threading
import time
from collections.abc import Callable
from datetime import datetime, timezone
from typing import IO, Any

from . import __version__
from .backend import Backend, CommandsDisabledError, FetchResult, UnlockDisabledError
from .errors import ErrorInfo, Kind, Phase, classify, protocol_error
from .mapping import build_snapshot, build_snapshots, server_skew
from .policy import RefusalReason, command_refusal, unlock_expired
from .protocol import (
    MAX_LINE_BYTES,
    OUTCOME_ACCEPTED,
    OUTCOME_ALREADY,
    OUTCOME_REFUSED,
    ProtocolError,
    Request,
    encode_error,
    encode_ok,
    encode_protocol_error,
    hello_result,
    parse_request,
)
from .redact import Redactor, log_id

READ_METHODS = frozenset({"login", "list_locks"})
COMMAND_METHODS = frozenset({"set_locked"})
REFUSED_MISSING = "missing_from_list"


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")


class LineWriter:
    """Thread-safe writer: each call writes whole lines and flushes.

    ``write_last`` writes a final line and closes the writer: any later
    ``write`` is dropped and returns False. This makes the ``shutdown``
    response the last protocol line, even while workers are still running.
    """

    def __init__(self, stream: IO[str]) -> None:
        self._stream = stream
        self._mu = threading.Lock()
        self._closed = False

    def write(self, text: str) -> bool:
        with self._mu:
            if self._closed:
                return False
            self._stream.write(text)
            self._stream.flush()
            return True

    def write_last(self, text: str) -> None:
        with self._mu:
            self._closed = True
            self._stream.write(text)
            self._stream.flush()


class Service:
    def __init__(
        self,
        backend: Backend,
        out: IO[str],
        log: IO[str],
        *,
        clock: Callable[[], datetime] = utc_now,
        unlock_enabled: bool = False,
    ) -> None:
        self._backend = backend
        # Only the bool True opts in (the --unlock-enabled spawn flag).
        self._unlock_enabled = unlock_enabled is True
        self._out = LineWriter(out)
        self._log_out = LineWriter(log)
        self._redactor = Redactor()
        self._clock = clock
        self._seq = 0
        self._seq_mu = threading.Lock()
        self._login_count = 0
        self._busy = {"read": False, "command": False}
        self._busy_mu = threading.Lock()
        self._queues: dict[str, queue.Queue[Request]] = {"read": queue.Queue(), "command": queue.Queue()}
        for name in ("read", "command"):
            threading.Thread(target=self._worker, args=(name,), name=f"{name}-worker", daemon=True).start()

    # ---- logging -------------------------------------------------------
    def log(self, level: str, event: str, **fields: Any) -> None:
        record = {"level": level, "event": event, **fields}
        line = json.dumps(record, ensure_ascii=True, separators=(",", ":"), default=str)
        self._log_out.write(self._redactor.redact(line) + "\n")

    # ---- main thread ---------------------------------------------------
    def run(self, stdin: IO[bytes]) -> int:
        self.log("info", "started", protocol=1, helper=__version__,
                 backend="available" if self._backend.available else "unavailable",
                 unlockEnabled=self._unlock_enabled)
        while True:
            line = stdin.readline(MAX_LINE_BYTES + 1)
            if not line:
                self.log("info", "stdin_closed")
                return 0
            if not line.endswith(b"\n") and len(line) > MAX_LINE_BYTES:
                while True:  # discard the rest of the oversized line
                    rest = stdin.readline(MAX_LINE_BYTES + 1)
                    if not rest or rest.endswith(b"\n"):
                        break
                self._protocol_error(ProtocolError("line_too_long"))
                continue
            line = line.rstrip(b"\r\n")
            if not line.strip():
                continue
            if not self.handle_line(line):
                return 0

    def handle_line(self, raw: bytes) -> bool:
        """Handle one request line. Returns False when the helper should exit."""
        try:
            req = parse_request(raw)
        except ProtocolError as err:
            self._protocol_error(err)
            return True

        if req.method == "hello":
            self._out.write(encode_ok(req.id, hello_result(
                helper_version=__version__,
                python_version=".".join(str(p) for p in sys.version_info[:3]),
                backend_available=self._backend.available,
                pyschlage_version=self._backend.pyschlage_version,
                login_count=self._login_count,
                unlock_enabled=self._unlock_enabled,
            )))
            return True
        if req.method == "shutdown":
            self._out.write_last(encode_ok(req.id, {}))
            self.log("info", "shutdown")
            return False

        worker = "read" if req.method in READ_METHODS else "command"
        with self._busy_mu:
            busy = self._busy[worker]
            if not busy:
                self._busy[worker] = True
        if busy:
            self._protocol_error(ProtocolError("worker_busy", req.id))
            return True
        self._queues[worker].put(req)
        return True

    def _protocol_error(self, err: ProtocolError) -> None:
        # Only the main thread calls this, and it stops reading after shutdown,
        # so this write can't be dropped.
        self._out.write(encode_protocol_error(err))
        self.log("warn", "protocol_error", subkind=err.subkind)

    # ---- workers -------------------------------------------------------
    def _worker(self, name: str) -> None:
        q = self._queues[name]
        while True:
            req = q.get()
            started = time.monotonic()
            try:
                line = self._execute(req)
            except Exception as exc:  # noqa: BLE001 - a worker must never die
                line = encode_error(req.id, classify(exc, Phase.READ))
            with self._busy_mu:
                self._busy[name] = False
            written = self._out.write(line)
            self.log("debug" if written else "warn",
                     "request_done" if written else "response_dropped_after_shutdown",
                     method=req.method, id=req.id, ms=round((time.monotonic() - started) * 1000))

    def _execute(self, req: Request) -> str:
        if req.method == "login":
            return self._login(req)
        if req.method == "list_locks":
            return self._list_locks(req)
        return self._set_locked(req)

    def _fail(self, req: Request, info: ErrorInfo, **extra: Any) -> str:
        self.log("warn", "request_failed", method=req.method, id=req.id,
                 kind=info.kind.value, subkind=info.subkind, httpStatus=info.http_status)
        return encode_error(req.id, info, **extra)

    def _unavailable(self, req: Request, **extra: Any) -> str | None:
        if self._backend.available:
            return None
        return self._fail(req, ErrorInfo(Kind.BACKEND_UNAVAILABLE), **extra)

    def _fetch(self) -> tuple[FetchResult, int, datetime]:
        # Numbered at the start: a slow read must not outrank one sent after it.
        with self._seq_mu:
            self._seq += 1
            seq = self._seq
        fetched = self._backend.fetch_locks()
        fetched_at = self._clock()
        for lock in fetched.locks:
            self._redactor.add_secret(getattr(lock, "device_id", None))
        for exc_type in fetched.unreadable:
            self.log("debug", "record_unreadable", excType=exc_type)
        return fetched, seq, fetched_at

    def _login(self, req: Request) -> str:
        username, password = req.params["username"], req.params["password"]
        self._redactor.add_secret(username)
        self._redactor.add_secret(password)
        if (unavailable := self._unavailable(req)) is not None:
            return unavailable
        self._login_count += 1
        try:
            self._backend.login(username, password)
        except Exception as exc:  # noqa: BLE001
            return self._fail(req, classify(exc, Phase.LOGIN))
        self.log("info", "login_ok", loginCount=self._login_count)
        return encode_ok(req.id, {})

    def _list_locks(self, req: Request) -> str:
        if (unavailable := self._unavailable(req)) is not None:
            return unavailable
        try:
            fetched, seq, fetched_at = self._fetch()
        except Exception as exc:  # noqa: BLE001
            return self._fail(req, classify(exc, Phase.READ))
        snapshots, skipped = build_snapshots(fetched.locks, fetched_at=iso(fetched_at), fetch_seq=seq)
        skipped += len(fetched.unreadable)
        skew = server_skew(fetched.server_date, fetched_at)
        return encode_ok(req.id, {"locks": snapshots, "skipped": skipped, "fetchSeq": seq,
                                  "clockSkewS": None if skew is None else round(skew)})

    def _set_locked(self, req: Request) -> str:
        device_id = req.params["deviceId"]
        locked = req.params["locked"]
        allow_unlock = req.params["allowUnlock"]
        # G1: an earlier unlock may still land, so "already locked" proves nothing.
        unresolved = locked and req.params["unlockUnresolved"]
        if (unavailable := self._unavailable(req, writeAttempted=False)) is not None:
            return unavailable
        try:
            fetched, seq, fetched_at = self._fetch()
            locks = fetched.locks
            target = next((lock for lock in locks if getattr(lock, "device_id", None) == device_id), None)
            if target is None:
                return encode_ok(req.id, {"outcome": OUTCOME_REFUSED, "reason": REFUSED_MISSING, "fetchSeq": seq})
            snapshot = build_snapshot(target, fetched_at=iso(fetched_at), fetch_seq=seq)
            reason = command_refusal(snapshot, locked=locked, allow_unlock=allow_unlock,
                                     unlock_enabled=self._unlock_enabled, now=self._clock())
        except Exception as exc:  # noqa: BLE001 - nothing was written
            return self._fail(req, classify(exc, Phase.COMMAND), writeAttempted=False)

        lid = log_id(device_id)
        if reason is None and unresolved and snapshot["lockState"] == "jammed":
            reason = RefusalReason.JAMMED
        if reason is not None:
            self.log("info", "command_refused", lock=lid, locked=locked, reason=reason.value)
            return encode_ok(req.id, {"outcome": OUTCOME_REFUSED, "reason": reason.value, "fetchSeq": seq})
        if snapshot["lockState"] == ("locked" if locked else "unlocked") and not unresolved:
            return encode_ok(req.id, {"outcome": OUTCOME_ALREADY, "snapshot": snapshot, "fetchSeq": seq})
        # G2: last, so the time the fresh read took counts.
        if not locked and unlock_expired(req.params["sendBy"], self._clock()):
            self.log("warn", "command_refused", lock=lid, locked=locked, reason=RefusalReason.UNLOCK_EXPIRED.value)
            return encode_ok(req.id, {"outcome": OUTCOME_REFUSED, "reason": RefusalReason.UNLOCK_EXPIRED.value,
                                      "fetchSeq": seq})

        try:
            self._backend.write_locked(target, locked, allow_unlock=allow_unlock)
        except (UnlockDisabledError, CommandsDisabledError) as exc:
            # The backend's own guard, raised before it touches the lock: nothing
            # was sent. Unreachable while the policy check above holds.
            guard = (RefusalReason.UNLOCK_NOT_ALLOWED if isinstance(exc, UnlockDisabledError)
                     else RefusalReason.NOT_ALLOWLISTED)
            self.log("warn", "command_refused_by_backend_guard", lock=lid, locked=locked, reason=guard.value)
            return encode_ok(req.id, {"outcome": OUTCOME_REFUSED, "reason": guard.value, "fetchSeq": seq})
        except Exception as exc:  # noqa: BLE001 - outcome unknown: the write may have landed
            return self._fail(req, classify(exc, Phase.COMMAND), writeAttempted=True)
        finally:
            # The write may have written its reply into the object: drop every
            # reference to it and to the fresh list, unread.
            locks.clear()
            del target
        self.log("info", "command_accepted", lock=lid, locked=locked)
        return encode_ok(req.id, {
            "outcome": OUTCOME_ACCEPTED,
            "preConnectivityUpdatedAt": snapshot["connectivityUpdatedAt"],
            "preSnapshot": snapshot,
            "fetchSeq": seq,
        })
