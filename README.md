# homebridge-schlage-cloud

> **Status: pre-alpha.** The plugin shows lock state and battery level, can lock supported locks from HomeKit, and can unlock them if you turn unlock on. **Unlock is off by default.** It is not published and is not ready for general use.

An unofficial [Homebridge](https://homebridge.io) plugin that exposes Schlage Wi-Fi locks to Apple HomeKit through the Schlage cloud. It wraps the Python library [pyschlage](https://github.com/dknowles2/pyschlage) instead of reimplementing it.

## Not affiliated

This project is unofficial. It is not affiliated with, endorsed by, or supported by Schlage, Allegion, Home Assistant, or the maintainer of pyschlage. It talks to an undocumented cloud API that can change without notice.

## How it works

- A Homebridge dynamic platform plugin written in TypeScript. Running it as a child bridge is recommended.
- A single long-lived Python helper process that wraps pyschlage. The plugin and the helper exchange newline-delimited JSON over standard input and output.
- Lock state and battery level are read from the cloud. A lock or unlock request is sent once and confirmed only by reading the lock's state back from the cloud. Unlock is off unless you turn it on.

## Configuration

Configure the plugin in the Homebridge UI. The password field is masked. A minimal entry in `config.json` looks like this (placeholders only):

```json
{
  "platform": "SchlageCloud",
  "name": "Schlage",
  "username": "you@example.com",
  "password": "<enter in the Homebridge UI>"
}
```

| Option | Default | Notes |
| --- | --- | --- |
| `pollInterval` | 30 | Seconds between cloud reads, 30 to 120. |
| `lowBatteryThreshold` | 20 | Percent. Used only when the lock does not report its own low-battery state. |
| `disableUnlock` | true | Refuse HomeKit unlock requests. Only an explicit `false` turns unlock on; anything else keeps it off. See [Unlock (off by default)](#unlock-off-by-default). |
| `includeHomeKitModeLocks` | false | Show locks in native HomeKit mode, read-only. They are skipped by default. |
| `debugLogging` | false | Print the plugin's debug messages in the normal log, marked `[debug]`. |
| `pythonPath` | (search) | Absolute path to a CPython 3.11 to 3.15 interpreter. |

What HomeKit shows:

- **No Response** until the first successful read after each start, and whenever the plugin cannot vouch for the lock: the cloud has not been read successfully for a few minutes, the lock is offline or missing from the account, or sign-in failed.
- **Unknown** when the lock has not been in contact with the cloud recently enough, so the cloud's state may be out of date.
- A wrong password stops the plugin from signing in again until Homebridge restarts. It also never tries more than 3 sign-ins per hour.
- The plugin never removes an accessory. If a lock disappears from the account, the plugin logs how to remove it in the Homebridge UI.

Lock requests from HomeKit:

- Only for lock types the plugin allows commands on, and only when the lock has reported to the cloud recently. Otherwise the Home app shows the request as refused, and nothing is sent.
- The plugin checks the lock once more just before sending, sends the request once, and never retries it.
- The Home app's target changes at once; the lock's state changes only when a later read from the cloud shows the lock locked and newly reported. If that does not happen within 30 seconds, the target goes back and the log says so. The lock may still lock later.
- If the request may have reached the lock but the plugin cannot tell (a timeout, or the helper stopped), the lock shows **Unknown** until the next read.

## Unlock (off by default)

Unlock from HomeKit is **off** unless you turn off **Disable unlock** in the plugin settings and restart the plugin's bridge. While it is off, every unlock request is refused and nothing is sent to the lock. The log says at every start whether unlock is on or off.

Before you turn it on:

- Anyone and anything that can control this lock in your Home can then unlock your door through the Schlage cloud. That includes household members, people you share your Home with, Siri, scenes and automations. Review them first.
- This plugin uses an unofficial cloud API. It can fail or change without notice. Always keep a physical key or the keypad available.

How unlock behaves:

- Each unlock request is sent once and never retried. The plugin checks the lock once more just before sending.
- The lock shows Unlocked only when a later read from the cloud shows it unlocked and newly in contact. If that does not happen within 30 seconds, the Home app goes back to the lock's last known state and the log says so. **The door may still unlock later.** If it does within 10 minutes, the log says the change may be that request arriving late.
- An unlock request is never queued. If the plugin is busy with another request for that lock, the Home app shows the unlock as failed and nothing is sent; tap again when the lock is idle.
- If you tap Lock while an unlock is in progress, the lock request waits until the unlock has finished and is then sent.
- If the plugin cannot tell whether an unlock reached the lock (a timeout, or the helper stopped), the lock shows **Unknown** until the next read.

## Runtime download

On first start, the plugin downloads hash-pinned Python packages from PyPI into the Homebridge storage directory, about 70 MB once installed.

## Platforms (planned)

- macOS on Apple silicon and Linux (x86_64 and aarch64).
- Windows and 32-bit ARM Linux (for example, 32-bit Raspberry Pi OS) are not planned for the first release.

### Python versions

The Python helper accepts **CPython 3.11, 3.12, 3.13, 3.14 and 3.15**.

What CI checks, on every relevant change:

- The helper's unit tests on Linux x86_64 with 3.11 through 3.15.
- A binary-only, hash-checked install of the runtime dependencies, the helper's `hello` check, and the real-library tests:
  - on Linux x86_64 with 3.11, 3.14 and 3.15;
  - on macOS Apple silicon with 3.14 and 3.15.

These checks use no Schlage account and no lock. They show that the helper installs and starts on these versions, not that any lock works with them.

On Python 3.15, the `frozenlist` dependency (1.8.0) publishes no compiled wheel, so pip installs its pure-Python wheel instead. That wheel is hash-pinned in the lock like every other file. The compiled version only makes it faster, and the helper doesn't need that speed.

## Supported locks

Support is listed in three separate tiers:

1. **Inherited:** supported by pyschlage and Home Assistant. Not verified by this project.
2. **Capability-checked:** the plugin recognizes the model and enables features based on what the lock reports.
3. **Personally tested:** a maintainer has tested it on real hardware.

| Model (device type) | Read | Lock | Unlock | Basis |
| --- | --- | --- | --- | --- |
| Encode BE489WB (`be489wifi`) | personally tested | personally tested | not yet tested (at-door test pending) | a maintainer's own lock |
| Other Encode, Encode Plus and Encode Lever Wi-Fi forms | inherited | not enabled | not enabled | pyschlage, Home Assistant |

Commands are enabled only for the `be489wifi` device type. Other models are read-only until someone tests them on a real lock.

## Credits

- [pyschlage](https://github.com/dknowles2/pyschlage) by David Knowles ([@dknowles2](https://github.com/dknowles2)), Apache License 2.0. This plugin depends on it at runtime.
- The [Home Assistant Schlage integration](https://www.home-assistant.io/integrations/schlage/), Apache License 2.0. Used as a design reference.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
