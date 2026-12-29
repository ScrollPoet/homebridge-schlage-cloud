# Changelog

All notable changes to this project are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html). While the version is 0.x, a minor version may contain breaking changes; they are listed under **Changed** with what you need to do.

## [Unreleased]

## [0.1.4] - 2026-12-29

### Changed

- The plugin now uses pyschlage 2026.12.1 instead of 2026.11.2. It does not expose any of the library's new features in this release, and the supported-lock list does not change.

### Fixed

- With pyschlage 2026.12.1, an expired session or a refused request (HTTP 401 or 403 from the Schlage cloud) would have been read as a rejected sign-in. The plugin would then have signed in again at once, which could use up the hourly sign-in limit and leave locks showing No Response. It now goes by the HTTP status, as before. Versions 0.1.0 to 0.1.3 do not have this problem, because they use pyschlage 2026.11.2.

## [0.1.3] - 2026-12-27

### Added

- A warning when this computer's clock is more than 2 minutes off, since a wrong clock makes locks look out of contact. A failed sign-in that a wrong clock can cause now says so too. Nothing is corrected automatically, and no safety check changes.
- For the project: a [security response runbook](docs/security-response.md) that says how reports are handled and how soon, and a [release checklist](docs/releasing.md).
- For the project: CI now also runs the plugin's real first start on Linux x86_64, Linux ARM64 and macOS Apple silicon, checks the README's log quotes and supported-lock table against the code, and checks that version numbers agree and that private vulnerability reporting is on. Dependabot proposes updates for npm packages and GitHub Actions.

### Changed

- When a request is refused because the lock has not been in contact recently, the log now gives the time since the last contact and the limit.

### Fixed

- The log now says when the Schlage account lists no locks, and why a lock shows No Response from the first read on. For a lock seen through a shared (guest) account, it says to use the owner's account.
- On a Mac, a Python built for Intel is now skipped, so an Apple silicon Python found later is used. If there is no other, the plugin says so at once instead of failing during the download: a required package no longer supports Intel Macs.
- When no supported Python is found, the log says where the plugin looked. When `pythonPath` cannot be used, it says why.
- If Homebridge is killed while it builds the Python environment, for example with its container, the next start recovers in about 2 minutes instead of up to 30.
- One lock with incomplete data in the Schlage cloud no longer hides all the others. It is skipped with a warning, and regular polling and discovery do not report it as missing. A HomeKit request to it sends nothing to the lock, but does log it as missing and show No Response.

## [0.1.2] - 2026-12-27

### Security

- Fixes GHSA-7gfh-3rwf-7hff (medium severity): with unlock turned on, a request to lock the door could go unsent after a delayed unlock and leave the door unlocked, and HomeKit could for a time show a lock state that was out of date. Versions 0.1.0 and 0.1.1 are affected. Unlock is off by default, and an unlock was never sent while it was off. Reported by [JamesFromFL](https://github.com/JamesFromFL).

### Changed

- A lock request made while an earlier unlock is unconfirmed is now sent even if the lock still reads as locked. If the lock reports a jam at that point, nothing is sent, the lock shows Unknown and the log says to check the door.
- An unlock is now sent within 5 seconds of the request or not at all, including the time the check just before sending takes.
- The lock shows Unknown, not the requested state, until the lock itself has been in contact after a request; and it stays Unknown while a request with an unknown outcome is still running.

### Fixed

- An older reply from the Schlage cloud can no longer replace a newer one.
- When the check before a request finds the lock offline or missing, HomeKit shows No Response at once instead of at the next poll.
- HomeKit now gets an update when a lock becomes unavailable and when it returns to the same state.
- The log warning about an unlock that arrives late is no longer missed in some cases.

## [0.1.1] - 2026-12-27

### Added

- Lock and unlock commands for Encode BE489WB locks that report the `be489wifi2` device type, based on a user report (issue #2). Read support is unchanged.
- Lock and unlock commands for three more device types, based on tests that others made with pyschlage on real locks. The maintainers of this project have not tested them, and read support is unchanged:
  - `be499wifi2` (Encode Plus): the pyschlage maintainer's end-to-end run (pyschlage PR 621). Locks in native HomeKit mode are still skipped.
  - `be889wifi` (Sense Pro): owner-tested (pyschlage issue 465 and PR 466).
  - `be459wifi` (Arrive): owner-tested (Home Assistant core issue 150961).

### Changed

- Locks whose device type is not enabled for commands: the log now names the type after each start, and again when a HomeKit request is refused. An unlock request to such a lock now gives the type as the main reason instead of only pointing to the Disable unlock setting. This message change does not affect which locks accept commands.

### Fixed

- Package metadata: the author now includes a URL, so the Homebridge UI shows the author line instead of a blank "@".

## [0.1.0] - 2026-12-14

First release.

### Added

- Homebridge dynamic platform `SchlageCloud` that exposes Schlage Wi-Fi locks on the owner's Schlage Home account as HomeKit locks with battery level.
- A Python helper that wraps pyschlage, in a private environment built in Homebridge storage from hash-pinned, binary-only packages downloaded from PyPI (about 70 MB).
- Lock state, battery level and low battery, read from the Schlage cloud every 30 to 120 seconds. Locks show No Response when the plugin cannot vouch for them, and Unknown when the lock has not been in contact with the cloud recently.
- Lock from HomeKit for the `be489wifi` device type. Each request is sent once, never retried, and shown as locked only when a later fresh read from the cloud confirms it.
- Unlock from HomeKit for the same device type, **off by default**. Only `disableUnlock: false` turns it on.
- Sign-in protection: a rejected password stops sign-in until restart, and at most 3 password sign-ins per hour, counted across restarts.
- Redacted logging: locks appear as `lock#<id>`; credentials, tokens, device ids and raw cloud responses are never logged.
- Unexpected internal errors in sign-in, polling and helper start-up are logged and recovered from instead of stopping the Homebridge bridge.

### Tested

- Encode BE489WB (`be489wifi`): read, lock and unlock tested on a maintainer's own lock in December 2026. Other models are inherited from pyschlage and Home Assistant and are read-only.
