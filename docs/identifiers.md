# Identifiers

> **Status: frozen** at the end of milestone M3 (2026-12-13), before the plugin creates any HomeKit accessory. Changing any identifier below is a breaking change and needs a migration note in the release. Tests in `test/ids.test.ts`, `test/pythonEnv.test.ts` and the helper's own tests pin every test vector.

Changing an identifier has real costs:
- a new **accessory UUID** makes HomeKit treat the lock as a new accessory, so rooms, scenes and automations that used it are lost;
- a new **serial number** changes what the Home app shows;
- a new **log id** breaks the link between old and new log lines and issue reports;
- a new **storage layout** orphans the existing Python environment and login-budget state.

All hashes are SHA-256 over the UTF-8 bytes of the string shown. None of the derived values can be turned back into the device id.

## Package and platform

| Identifier | Value |
| --- | --- |
| npm package name | `homebridge-schlage-cloud` |
| Platform alias (`"platform"` in `config.json`) | `SchlageCloud` |
| Plugin type | dynamic platform, `singular: true` (one instance per Homebridge) |
| Helper protocol version | `1` (`docs/protocol.md`) |

## Per lock

The device id is the Schlage cloud's id for the lock (`deviceId` in a snapshot). It never appears in logs, the serial number or HomeKit-visible fields.

| Identifier | Scheme | Test vector for device id `00000000-0000-4000-8000-00000000a001` |
| --- | --- | --- |
| Accessory UUID | `api.hap.uuid.generate("homebridge-schlage-cloud:lock:" + deviceId)` | `22eb8eab-26a2-4c82-908b-3f553cf622ca` |
| SerialNumber | first 16 hex characters (lowercase) of `sha256("homebridge-schlage-cloud:serial:" + deviceId)` | `359603dbff79b179` |
| Log id | `lock#` + first 12 hex characters (lowercase) of `sha256("homebridge-schlage-cloud:" + deviceId)` | `lock#81098e34be87` |

- The accessory-UUID vector was produced by HAP-NodeJS's own `uuid.generate` (from `@homebridge/hap-nodejs` 2.3.1, as shipped with Homebridge 2.5.1), which Homebridge hands to plugins as `api.hap`. The plugin never computes the UUID itself.
- The Node plugin (`src/ids.ts`) and the Python helper (`python/schlage_helper/redact.py`) both compute the log id. Tests on both sides check the vector above.
- Issue reports and logs refer to a lock only by its log id. The plugin logs one line at startup that maps each log id to its HomeKit display name, so the owner can correlate them.
- The accessory's display name comes from the cloud on first discovery. After that the HomeKit name wins: the plugin never renames an existing accessory.

## Storage layout

Everything the plugin writes lives under `<storage>/schlage-cloud/`, where `<storage>` is Homebridge's storage path (`api.user.storagePath()`).

| Path | Contents |
| --- | --- |
| `venvs/<identity>/` | A Python virtual environment for the helper. Never moved or renamed after it is built. |
| `venvs/<identity>/.complete` | Written last, after the environment passed its `hello` check. |
| `current.json` | Pointer to the environment in use: `{identity, venvPath, python, pyschlage, createdAt}`. Replaced atomically (temporary file, then rename). |
| `bootstrap.lock` | Held while an environment is being built: `{pid, createdAt, token, heartbeat}`. The builder updates the file's modification time every 20 seconds. A waiting process removes the lock if the pid is dead, or after 24 checks in a row, 5 seconds apart, without an update. A lock without `heartbeat: true` (from 0.1.2 or earlier) is removed after 30 minutes instead. |
| `state.json` | Non-secret plugin state, such as login-budget timestamps. |
| `home/`, `tmp/` | `HOME` and `TMPDIR` for the helper and for pip. |

No credential, token or device id is ever written to any of these files.

**Environment identity.** `identity` is the first 16 hex characters of SHA-256 over these parts, each followed by a newline:

1. the exact bytes of `python/requirements.lock`, hashed first with SHA-256 (hex);
2. the interpreter's `major.minor` (e.g. `3.14`);
3. `platform.machine()` as the interpreter reports it (e.g. `arm64`, `x86_64`);
4. `sys.platform` (e.g. `darwin`, `linux`).

Test vector: a lock file containing exactly `pyschlage==2026.11.2` and a newline, with `3.14`, `arm64`, `darwin`, gives `1d3989c7113f431c`.

Any change to the lock file, the Python minor version, the architecture or the platform therefore builds a fresh environment, while the previous one is kept for rollback. The identity is computed in `src/helper/pythonEnv.ts` (`venvIdentity`).
