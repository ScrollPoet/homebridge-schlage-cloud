# Helper protocol, version 1

The Node plugin and the Python helper talk over the helper's standard streams.

| Stream | Direction | Content |
| --- | --- | --- |
| stdin | Node → helper | One JSON request per line |
| protocol stream (fd 1) | helper → Node | One JSON response per line, and nothing else |
| stderr | helper → Node | Log lines, already redacted |

**Status:** M1 implements the whole helper (`python/schlage_helper/`): parsing, encoding, snapshot mapping, device-type policy, error classification, redaction, the stdin loop, the read and command workers, and `fetchSeq`.

**Backends.** When pyschlage is installed and imports cleanly, `hello` reports `"backend": "available"` and the helper uses a thin adapter over pyschlage's synchronous API:
- `login` runs `Auth(username, password)`, then `authenticate()`.
- `list_locks` sends the one request `Schlage.locks()` sends, without access codes, and builds a `Lock` from each record on its own. A record that cannot be read is counted in `skipped`, and only the exception's class name is logged. If every record is unreadable, the request fails.

Otherwise `hello` reports `"unavailable"` and every cloud method answers `backend_unavailable`.

**Lock, and unlock behind an opt-in (milestones M5a and M5b).** The device-type allowlist holds `be489wifi` (frozen at M2b), `be489wifi2` (added from issue #2), and `be499wifi2`, `be889wifi` and `be459wifi` (added from reports outside this project; see D14 below). A lock of any of these types can be locked through `set_locked`. **Unlock is refused unless the helper was started with `--unlock-enabled`** (see Launch command) **and** the request carries `allowUnlock: true`. Without both, the pre-write check refuses it (row 5). The backend checks the same two conditions again just before it writes, and also refuses any device type off the allowlist. The plugin starts the helper with the flag only when its `disableUnlock` setting is the boolean `false`, refuses unlock in Node otherwise, and sends `allowUnlock: true` only on an unlock request with unlock on.

Tests drive the runtime with a synthetic backend. Separate tests check error classification against the real exception classes, with the network blocked.

## Framing

- UTF-8 JSON, one object per line, terminated by `\n`.
- The helper writes ASCII only (`ensure_ascii`), so no character inside a value can be mistaken for a line break.
- Requests are limited to 64 KiB per line.
- `NaN` and `Infinity` are never written.

## Requests

```json
{"id": 12, "method": "list_locks", "params": {}}
```

- **`id`:** an integer from 0 to 2^53−1, or a printable string of 1–64 characters. Each response echoes it.
- **`method`:** one of the five methods below.
- **`params`:** an object holding exactly the listed parameters, all required. It may be omitted when the method takes none. Unknown or mistyped parameters are rejected, so a typo can't turn into a different command.
- No other top-level fields are allowed.

| Method | Params | Worker | Result |
| --- | --- | --- | --- |
| `hello` | none | main | `{protocol, helperVersion, python, backend, pyschlage, loginCount, unlockEnabled}` |
| `login` | `username` (non-empty string), `password` (non-empty string) | read | `{}` on success |
| `list_locks` | none | read | `{locks: [snapshot…], skipped: n, fetchSeq, clockSkewS}` |
| `set_locked` | `deviceId` (string), `locked` (bool), `allowUnlock` (bool), `unlockUnresolved` (bool), `sendBy` (integer or `null`) | command | `{outcome, reason?, snapshot?, preConnectivityUpdatedAt?, preSnapshot?, fetchSeq}` |
| `shutdown` | none | main | `{}`, then the helper exits |

- **`hello`:** `backend` is `"available"` or `"unavailable"` (pyschlage not importable). `pyschlage` is the installed version or `null`. `loginCount` counts the password logins this helper process has made. `python` is the interpreter version. `unlockEnabled` is `true` only when the helper was started with `--unlock-enabled`; the plugin compares it with its own setting and refuses unlock until it restarts if they differ. The helper supports CPython 3.11 through 3.15. On 3.15 the `frozenlist` dependency installs as its pure-Python wheel, because no compiled 3.15 wheel is published.
- **`login`:** its params are never logged or echoed by either side, not even their names. A `Request` object's `repr` shows only `id` and `method`.
- **`list_locks`:** `skipped` counts the records that could not be read or have no device id. `clockSkewS` is the helper's clock minus the HTTP `Date` of the cloud's reply, in whole seconds (positive: this computer is ahead), or `null` if the reply had no usable date. Node uses it only to explain a wrong clock in the log. It never corrects a timestamp, and no freshness check or refusal depends on it.
- **`set_locked` params:**
  - `unlockUnresolved`: used only for a lock request. `true` means that an earlier unlock of this lock ended without confirmation, so it may still take effect after the fresh read. The helper then writes the lock request even if the read already shows `locked`, and refuses it (`jammed`) if the read shows a jam.
  - `sendBy`: used only for an unlock request. The latest time the unlock may be sent, in milliseconds since the epoch, on the clock both processes share: 5 s after the HomeKit request. The helper checks it after its fresh read, right before the write, and refuses a late unlock (`unlock_expired`). A missing deadline, or one more than 5 s ahead, counts as late. Lock requests send `null`.
- **`set_locked`:** `outcome` is one of:
  - `"refused"`, with `reason` from the refusal table below. No write was sent.
  - `"already"`: the fresh read already shows the target state, so no write was sent. The result carries that `snapshot`. Never the answer to a lock request with `unlockUnresolved: true`.
  - `"accepted"`: the write returned. The result is exactly `{outcome, preConnectivityUpdatedAt, preSnapshot, fetchSeq}`: the command clock (`connectivityUpdatedAt`) of the snapshot read just before the write, and that snapshot. `preConnectivityUpdatedAt` is never `null` (the pre-write check refuses a lock without it) and always equals `preSnapshot.connectivityUpdatedAt`.

  `fetchSeq` is the sequence number of the command worker's own fresh read. The reply from the write itself is discarded and never treated as confirmation; pyschlage writes it back into the lock object, which the helper throws away. Node confirms only from later fresh reads: a read sent after the `accepted` reply that shows the target state **and** a `connectivityUpdatedAt` later than `preConnectivityUpdatedAt`. There is no retry.

  An **error** response to `set_locked` also carries a top-level `writeAttempted` boolean. `false` means the failure came before the write (nothing was sent to the lock). `true` means the write itself raised, so the outcome is **unknown**: it may have reached the lock. The one exception is a `protocol` error (for example `bad_params` or `worker_busy`): the main thread answers it before any worker runs, so it carries no `writeAttempted` field, and nothing was written.
- There are no access-code methods in v1.

## Responses

```json
{"id": 12, "ok": true, "result": {...}}
{"id": 12, "ok": false, "error": {"kind": "timeout", "subkind": "read", "httpStatus": null, "excType": "requests.exceptions.ReadTimeout", "message": "The Schlage cloud did not answer in time."}}
```

If a request line can't be parsed far enough to read a valid `id`, the error response has `"id": null`.

Every request line gets exactly one response line until `shutdown`. The `shutdown` response is always the last protocol line. A worker request still running at that point gets no response: its reply is dropped and logged on stderr as `response_dropped_after_shutdown`. For `set_locked`, Node treats that as an unknown outcome. Responses from the two workers can arrive in any order relative to each other, so Node matches them by `id`.

## Runtime

**Threads.**
- **Main thread:** reads stdin, answers `hello` and `shutdown` itself, and hands other requests to a worker. It never waits on a worker, so a hung cloud call can't delay `hello` or `shutdown`.
- **Read worker:** `login`, `list_locks`.
- **Command worker:** `set_locked`. It does its own fresh cloud read before deciding, so a slow poll on the read worker doesn't delay a command.

**One request per worker.** Node must not send a worker new work until that worker's previous response has arrived. If it does, the helper answers at once with `protocol`/`worker_busy` and does not queue the request. A worker is free again before its response line is written.

**`fetchSeq`.** One counter shared by both workers. It increases by one each time a cloud read starts, so every read gets a distinct number, in the order the reads were sent; a slow read cannot outrank one that was sent after it. All snapshots from one read carry the same `fetchSeq` and `fetchedAt`. Node applies a snapshot only if its `fetchSeq` is higher than the last one it applied for that lock. The same rule covers a list that no longer contains the lock, and a refusal that found it missing or disconnected.

**No lock state between requests.** Lock objects from a read are turned into snapshots and dropped. The command worker writes through the object from its own fresh read, then drops it, along with anything the write reported back.

**stdout protection.** At startup, before reading any input, the helper duplicates the original stdout into a private protocol stream and points file descriptor 1 at stderr. A stray `print()` or a C library writing to fd 1 then lands in the log stream, not in the protocol. Each protocol line is flushed as it is written.

**stderr.** One JSON object per line: `{"level", "event", ...}`. Each line passes through the redaction layers below before it is written. Request ids and method names are logged; parameters never are.

**Launch command** (from the plugin's `python/` directory):

```
<venv>/bin/python -u -B -E -s -X utf8 -m schlage_helper [--unlock-enabled]
```

`--unlock-enabled` is the only argument the helper accepts. Any other argument, a repeated flag or a flag with a value makes the helper write one `bad_arguments` line to stderr (without echoing the arguments) and exit with status 2 before it reads stdin.

**Unlock write.** An accepted unlock calls pyschlage's `Lock.unlock()` once, which sends `PUT devices/<id>` with `{"attributes":{"lockState":0}}` (a lock sends `1`). Neither is retried by the helper. A failure after the write may have reached the cloud reports `writeAttempted: true` and `outcomeUnknown: true`, as for a lock.

**Exit.** The helper exits with status 0 after answering `shutdown` or at end of stdin, without waiting for workers. A worker stuck in a cloud call doesn't keep the process alive. SIGTERM ends the process with Python's default handling.

### Error object

| Field | Meaning |
| --- | --- |
| `kind` | Error kind (table below). Node's retry and halt policy is keyed on it. |
| `subkind` | Finer detail or `null` |
| `httpStatus` | Integer 100–599 when the cloud returned an HTTP status, else `null` |
| `excType` | Qualified class name of the exception, e.g. `pyschlage.exceptions.UnknownError`, or `null` |
| `message` | **Fixed text chosen by `kind`.** It never contains exception text, server text, URLs or input |

Classification reads only class names (including base classes, matched by `module.qualname` without importing the libraries) and two structured fields: `status_code` on pyschlage's `UnknownError` and `NotAuthorizedError`, and `ClientError.response["Error"]["Code"]`. A `NotAuthorizedError` can carry the HTTP status of a cloud request (pyschlage 2026.12.1 raises it for 401 and 403, where 2026.11.2 raises `UnknownError`). It is then classified by that status, like an `UnknownError`. Without a valid status it is a sign-in failure and is classified by its Cognito code. Classification follows `__cause__`, `__context__`, `.reason` and exception-valued `args`, with a bound of 16 links and protection against cycles. If classification itself fails, the result is `internal`/`classifier_failure`.

| Kind | Subkinds | Source |
| --- | --- | --- |
| `auth_rejected` | `not_authorized`, `user_not_found`, `invalid_password`, `unclassified`, `warrant` | pyschlage `NotAuthorizedError` with no HTTP status, by Cognito code; pycognito `WarrantException` |
| `auth_action_required` | `password_reset_required`, `user_not_confirmed`, `new_password_required` | Cognito code; pycognito `ForceChangePasswordException` |
| `auth_unsupported` | `mfa_sms`, `mfa_software_token`, `mfa`, `challenge_unsupported` | pycognito MFA exceptions; `NotImplementedError` during `login` only |
| `session_expired` | — | HTTP 401 |
| `forbidden` | — | HTTP 403 |
| `not_found` | — | HTTP 404 |
| `conflict` | — | HTTP 409 |
| `cloud_client` | — | Other HTTP 4xx |
| `rate_limited` | `cloud`, `auth` | HTTP 429; Cognito `TooManyRequestsException`, `LimitExceededException`, `ThrottlingException` |
| `cloud` | `http_5xx`, `unexpected_status`, `auth_service`, `unspecified` | HTTP 5xx; other Cognito codes; `UnknownError` with no status |
| `dns` | — | urllib3 `NameResolutionError` or `socket.gaierror` anywhere in the chain |
| `timeout` | `connect`, `read` | requests/botocore timeouts, `TimeoutError` |
| `network` | `connection`, `endpoint` | requests `ConnectionError`, botocore `EndpointConnectionError`, `ConnectionError` |
| `internal` | `unexpected`, `not_authenticated`, `token_verification`, `classifier_failure` | Anything else |
| `protocol` | `line_too_long`, `not_utf8`, `malformed_json`, `not_object`, `bad_id`, `unknown_method`, `bad_request_fields`, `bad_params`, `worker_busy` | Unparseable request, or a worker that is still busy |
| `backend_unavailable` | — | pyschlage not importable |

Cognito uses the same `NotAuthorizedException` code for a wrong password and for a lockout after too many attempts, so the two can't be told apart.

## Lock snapshot

Each snapshot is built from a pyschlage `Lock` object and its allowlisted `get_diagnostics()`, never from raw device JSON. It has exactly these fields, in this order:

| Field | Type / values | Source |
| --- | --- | --- |
| `deviceId` | string | `Lock.device_id` (required; a lock without one is counted in `skipped`) |
| `name` | string, ≤200 chars | `Lock.name` |
| `modelName` | string, ≤64 | `Lock.model_name` |
| `deviceType` | string, ≤64 | `Lock.device_type` (the devicetypeId) |
| `family` | `encode` `encode_plus` `encode_lever` `arrive` `sense_pro` `selene` `sense` `adapter` `unknown` | device-type policy |
| `maturity` | `standard` `experimental` `read_only` `unsupported` | device-type policy |
| `transportClass` | `wifi` `ble` `generation_form` `family_form` `sense_bridge` `adapter` `unknown` | device-type policy |
| `commandPolicy` | `eligible` `not_allowlisted` `refused` `read_only` `not_a_lock` | device-type policy |
| `documentedType` | bool | whether the devicetypeId is in pyschlage's documented list |
| `connected` | bool | `Lock.connected is True` |
| `lockState` | `locked` `unlocked` `jammed` `unknown` | `Lock.is_locked`, `Lock.is_jammed` |
| `batteryLevel` | int 0–100 or `null` | `Lock.battery_level`; anything else becomes `null`, never invented |
| `batteryLow` | `normal` `low` `critical` `unknown` | `Lock.battery_low_state` |
| `operatingMode` | `schlage` `homekit` `simultaneous` `unknown` `not_reported` | `Lock.operating_mode` |
| `doorState` | `open` `closed` `faulty` `unknown` `not_reported` | `Lock.door_state` |
| `firmwareVersion` | string ≤64 or `null` | `Lock.firmware_version` |
| `lastActionKind` | `thumbturn` `keypad` `remote` `nfc` `one_touch` `auto_lock` `cloud_query` `unknown` | `Lock.lock_state_metadata.action_type` only; never the actor's name or UUID |
| `lastContactAt` | UTC ISO 8601 ending `Z`, microseconds, or `null` | diagnostics `attributes.lastTalkedTime`, else `connectivityUpdated` |
| `contactSource` | `lastTalkedTime` `connectivityUpdated` `none` | which source produced `lastContactAt` |
| `contactStaleAfterS` | int seconds | this lock's contact-freshness threshold (see "Contact threshold") |
| `connectivityUpdatedAt` | UTC ISO 8601 ending `Z`, microseconds, or `null` | diagnostics `connectivityUpdated` only: the **command clock**. It advances when the lock reports to the cloud. Commands and their confirmation use it; `lastContactAt` is only for display and availability. `null` when absent, unparseable, or diagnostics failed. |
| `fetchedAt` | UTC ISO 8601 | when the cloud read returned (helper clock) |
| `fetchSeq` | int | the read's sequence number (see Runtime) |

**Lock state mapping.**

| pyschlage raw `lockState` | `(is_locked, is_jammed)` | `lockState` |
| --- | --- | --- |
| 1 LOCKED, 6 DEADLOCKED | `(True, False)` | `locked` |
| 0 UNLOCKED, 5 PASSAGE_MODE | `(False, False)` | `unlocked` |
| 2 JAMMED, 4 MOTOR_JAMMED | `(False, True)` | `jammed` |
| −1 INVALID, 3 UNKNOWN, missing | `(None, None)` | `unknown` |

Any other pair maps to `jammed` if `is_jammed is True`, otherwise to `unknown`.

**Action kinds.**

| pyschlage `action_type` | `lastActionKind` |
| --- | --- |
| `thumbTurn` | `thumbturn` |
| `accesscode` | `keypad` |
| `virtualKey` | `remote` |
| `AppleHomeNFC` | `nfc` |
| `1touchLocking` | `one_touch` |
| `autoRelock` | `auto_lock` |
| `deepQuery`, `periodicDeepQuery` | `cloud_query` |
| anything else, or missing | `unknown` |

`cloud_query` is the cloud polling the lock, not anyone acting on it. It overwrites the lock's last action in the cloud, so the plugin keeps the previous real action in memory while the state is unchanged, and calls the cause unknown when a query arrives with a state change.

**Timestamps.**
- Timestamps are ISO 8601. A value without a UTC offset is **assumed to be UTC**. That's an inference; the M2b probe prints `now − lastTalkedTime` to check it.
- Unparseable values, pyschlage's `<REDACTED>` placeholder, and strings over 64 characters all become `null`.

**Contact threshold.** A Wi-Fi lock checks in with the cloud on its own schedule and reports the interval as diagnostics `attributes.periodicDeepQueryTimeSetting`, read as minutes (a lock reporting 60 was seen to check in about every 59 minutes). `contactStaleAfterS` is `2 × setting × 60 + 120`: two check-in periods plus the 120 s skew allowance, so one missed check-in is tolerated. If the setting is missing, not an integer, or outside 1–1440, the threshold is 7200 s. Node uses the same value for contact freshness, and the pre-write check uses it too.

A one-hour heartbeat only shows that a lock is still in contact. It cannot confirm that a command landed.

**Fields never read:** MAC address, serial number, users, access codes, `CAT`/`SAT`, and the actor's UUID and code name. Tests plant synthetic secrets in those attributes and assert that none of them reach the snapshot.

## Device-type policy

There are 44 documented devicetypeIds. Each is classified explicitly, and the full table is in `python/tests/test_policy.py`.

| Form | Example | `transportClass` | `commandPolicy` today |
| --- | --- | --- | --- |
| `…ble`, `…ble2`, `…ble3` | `be489ble2` | `ble` | `refused` (always, even if allowlisted) |
| `be489wifi`, `be489wifi2`, `be499wifi2`, `be889wifi`, `be459wifi` | `be489wifi2` | `wifi` | `eligible` (the only allowlisted forms) |
| Other `…wifi`, `…wifi2`, `…wifi3` | `be499wifi` | `wifi` | `not_allowlisted` |
| `…wb`, `…wb2`, `…wb3` | `be489wb2` | `generation_form` | `not_allowlisted` |
| Bare family prefix | `be489` | `family_form` | `not_allowlisted` |
| `be479` (Sense via BR400) | `be479` | `sense_bridge` | `read_only` |
| `br400` (adapter) | `br400` | `adapter` | `not_a_lock` |
| Known prefix, undocumented suffix | `be459wifi2`, `be489wifi4` | per suffix, or `unknown` | `read_only` (`refused` if BLE) |
| Unknown prefix, empty or non-string | `zz999wifi` | `unknown` | `read_only` |

**Families and maturity.**
- Standard: Encode (`be489`), Encode Plus (`be499`), Encode Lever (`fe789`).
- Experimental: Arrive (`be459`), Sense Pro (`be889`) and the four Selene prefixes. Selene availability is unknown.
- Read-only: Sense (`be479`).

**D14.** `COMMAND_ALLOWLIST` is `{"be489wifi", "be489wifi2", "be499wifi2", "be889wifi", "be459wifi"}`: the only devicetypeIds with commands reported working on a real lock so far. `be489wifi` was frozen at M2b from a maintainer's own lock. `be489wifi2` was added on 2026-12-27 from a user's report (issue #2) with lock and unlock both confirmed by the cloud. Three more were added on 2026-12-27 from tests made with pyschlage, not with this plugin: `be499wifi2` ([pyschlage PR 621](https://github.com/dknowles2/pyschlage/pull/621): the pyschlage maintainer's end-to-end run on a real Encode Plus, confirmed by a refresh after the write), `be889wifi` ([pyschlage issue 465](https://github.com/dknowles2/pyschlage/issues/465) and [PR 466](https://github.com/dknowles2/pyschlage/pull/466): the owner of a BE889WB reported lock and unlock both work) and `be459wifi` ([Home Assistant core issue 150961](https://github.com/home-assistant/core/issues/150961): the reporter confirmed lock and unlock after a pyschlage fix; the owner's word only, and their one diagnostics snapshot showed `connected: false`, which row 6 below would refuse). No maintainer of this project has tested any type except `be489wifi`. Other forms are added only with evidence from a real lock: the other Wi-Fi forms, the `wb<n>` and bare-prefix forms, and the Selene family. `not_allowlisted` means documented but not in the allowlist. Bluetooth forms are refused even if allowlisted. Matching ignores case and surrounding whitespace.

### Pre-write check (`set_locked` refusal reasons)

The command worker runs these checks in this order on a snapshot from a fresh read, immediately before the write:

| Order | Reason | Refused when |
| --- | --- | --- |
| 0 | `missing_from_list` | `deviceId` is not in the fresh read |
| 1 | `ble_transport` | `commandPolicy` is `refused` |
| 2 | `not_a_lock` | `commandPolicy` is `not_a_lock` |
| 3 | `read_only_type` | `commandPolicy` is `read_only` |
| 4 | `not_allowlisted` | `commandPolicy` is anything but `eligible` (every documented form except `be489wifi`, `be489wifi2`, `be499wifi2`, `be889wifi` and `be459wifi`) |
| 5 | `unlock_not_allowed` | an unlock request, unless the helper was started with `--unlock-enabled` **and** the request has `allowUnlock: true` (both must be the boolean `true`) |
| 6 | `disconnected` | `connected` is not `true` |
| 7 | `operating_mode` | mode is not `schlage` or `not_reported` (HomeKit modes and unrecognised modes are refused) |
| 8 | `no_contact_time` | `connectivityUpdatedAt` is `null`: there is no command clock to confirm against |
| 9 | `contact_threshold_uncalibrated` | the snapshot's `contactStaleAfterS` is not a positive integer (defensive; the mapper always sets one) |
| 10 | `contact_stale` | `connectivityUpdatedAt` older than the threshold, or more than 120 s in the future (clock skew) |

Two more reasons are decided after these checks, on the same fresh read:

| Reason | Refused when |
| --- | --- |
| `jammed` | a lock request with `unlockUnresolved: true`, and the lock reports a jam. Any other lock request is still sent to a jammed lock. |
| `unlock_expired` | an unlock request whose `sendBy` has passed. This is the last check before the write. |

## Log identifiers

- **Log id:** a lock appears in logs as `lock#` followed by the first 12 hex characters of `sha256("homebridge-schlage-cloud:" + deviceId)`.
- **Test vector:** device id `00000000-0000-4000-8000-00000000a001` gives `lock#81098e34be87`. The Node implementation must reproduce it.
- **Redaction:** stderr lines are redacted in two layers:
  1. exact values the helper knows are secret;
  2. patterns: email, JWT, UUID, MAC, hex runs of 24+ characters, base64 runs of 32+ characters that contain a digit.

  `lock#` ids are short enough to pass through unchanged.
