# Changelog

All notable changes to this project are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html). While the version is 0.x, a minor version may contain breaking changes; they are listed under **Changed** with what you need to do.

## [Unreleased]

### Added

- Lock and unlock commands for Encode BE489WB locks that report the `be489wifi2` device type, based on a user report (issue #2). Read support is unchanged.

### Changed

- Locks whose device type is not enabled for commands: the log now names the type after each start, and again when a HomeKit request is refused. An unlock request to such a lock now gives the type as the main reason instead of only pointing to the Disable unlock setting. Which locks accept commands is unchanged.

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
