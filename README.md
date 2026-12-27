# homebridge-schlage-cloud

> **Status: early development (0.x).** The plugin shows lock state and battery level, can lock supported locks from HomeKit, and can unlock them if you turn unlock on. **Unlock is off by default.** It has been tested on one lock model.

An unofficial [Homebridge](https://homebridge.io) plugin that exposes Schlage Wi-Fi locks to Apple HomeKit through the Schlage cloud. It wraps the Python library [pyschlage](https://github.com/dknowles2/pyschlage) instead of reimplementing it.

## Not affiliated

This project is unofficial. It is not affiliated with, endorsed by, or supported by Schlage, Allegion, Home Assistant, or the maintainer of pyschlage. It talks to an undocumented cloud API that can change or stop working without notice. Schlage and related product names are trademarks of their respective owners and are used here only to describe compatibility.

## How it works

- A Homebridge dynamic platform plugin written in TypeScript. Running it as a child bridge is recommended.
- A single long-lived Python helper process that wraps pyschlage. The plugin and the helper exchange newline-delimited JSON over standard input and output.
- Lock state and battery level are read from the Schlage cloud. A lock or unlock request is sent once and confirmed only by reading the lock's state back from the cloud. Unlock is off unless you turn it on.
- The plugin contacts only these services on the internet: the Schlage cloud; Amazon Cognito (`cognito-idp.us-west-2.amazonaws.com`), which handles the Schlage sign-in; and, when it builds its Python environment, the Python Package Index, PyPI (`pypi.org` and its file host, `files.pythonhosted.org`). It contains no analytics or tracking.

## Requirements

- Homebridge 2.x, on Node.js 22.12 or later, 24 or 26.
- macOS on Apple silicon, or 64-bit Linux (x86_64 or aarch64). macOS on Intel, Windows and 32-bit ARM Linux (for example, 32-bit Raspberry Pi OS) are not supported.
- **CPython 3.11, 3.12, 3.13, 3.14 or 3.15**, including its `venv` module. See [Python](#python).
- Internet access to the Schlage cloud and Amazon Cognito (`cognito-idp.us-west-2.amazonaws.com`, which handles the Schlage sign-in and is needed on every start), and to PyPI (`pypi.org` and its file host, `files.pythonhosted.org`) on first start and after some updates. See [What the plugin downloads](#what-the-plugin-downloads).
- A Schlage Home account that signs in with an email address and password. Accounts that need multi-factor authentication are not supported.
- Use the account that **owns** the lock. A shared (guest) account sees only the lock state, without battery or connection information, so the plugin would show the lock as No Response.

## Install

1. Install a supported Python (see [Python](#python)).
2. In the Homebridge UI, open **Plugins**, search for `homebridge-schlage-cloud` and install it.
3. Open the plugin's settings and enter your Schlage account email and password. The password field is masked.
4. Run the plugin as a child bridge (recommended; see below).
5. Restart Homebridge, or the child bridge.

On the first start the plugin builds its Python environment, which downloads about 70 MB. The locks show **No Response** until that is done and the first read from the cloud succeeds. Watch the log for `Python environment ready`.

### Child bridge

A child bridge runs this plugin in its own process, separate from your main Homebridge bridge.

- **Why:** a crash, a restart or a slow cloud call in this plugin cannot affect your other accessories, and you can restart this plugin on its own.
- **How:** on the Plugins page of the Homebridge UI, open this plugin's menu, choose its bridge settings, turn on the child bridge, save, and restart. Then add the child bridge to the Home app with the code the Homebridge UI shows for it.
- **Cost:** one more Node.js process. The Python helper runs either way.

## Python

The plugin needs a system Python to build a private environment for its helper. It never installs packages into your system Python.

- **macOS:** install Python 3.14 with [Homebrew](https://brew.sh) (`brew install python@3.14`) or from [python.org](https://www.python.org/downloads/).
- **Debian, Ubuntu, Raspberry Pi OS (64-bit):** install `python3` and `python3-venv` with your package manager. Check that `python3 --version` prints 3.11 or later.
- **Docker:** untested. The image must provide a supported Python with `venv`.

If `pythonPath` is not set, the plugin tries `python3.14`, `python3.15`, `python3.13`, `python3.12`, `python3.11` and then `python3`, in that order. It looks for each name on Homebridge's `PATH` and then in `/opt/homebrew/bin` and `/usr/local/bin`, and logs the version it found.

Homebridge often runs as a service with a short `PATH`, so a Python you can run from your terminal may not be found. If the log says no supported Python was found, set **Python interpreter** (`pythonPath`) in the plugin's Advanced settings to the full path, for example `/opt/homebrew/bin/python3.14` or `/usr/bin/python3`.

### Tested by CI

What CI checks, on every relevant change:

- The helper's unit tests on Linux x86_64 with Python 3.11 through 3.15.
- A binary-only, hash-checked install of the runtime dependencies, the helper's `hello` check, and the real-library tests:
  - on Linux x86_64 with 3.11, 3.14 and 3.15;
  - on Linux ARM64 with 3.13, the version on a Raspberry Pi with Debian 13;
  - on macOS Apple silicon with 3.14 and 3.15.
- The plugin's own first start, which builds that Python environment, on Linux x86_64, Linux ARM64 and macOS Apple silicon.
- The plugin's tests on Node.js 22, 24 and 26.

These checks use no Schlage account and no lock. They show that the helper installs and starts on these versions, not that any lock works with them.

On Python 3.15, the `frozenlist` dependency (1.8.0) publishes no compiled wheel, so pip installs its pure-Python wheel instead. That wheel is hash-pinned in the lock like every other file. The compiled version only makes it faster, and the helper doesn't need that speed.

## What the plugin downloads

On first start, the plugin builds a Python environment inside the Homebridge storage directory, under `schlage-cloud/venvs/`, and installs pyschlage and its dependencies into it from PyPI. Installed, this is about 70 MB.

- Every file is pinned by its SHA-256 hash in `python/requirements.lock`, which ships with the plugin. pip refuses any file whose hash does not match.
- Only prebuilt packages (wheels) are installed; no package's build code runs. pip ignores your pip configuration and environment variables, uses no cache, and downloads only from `https://pypi.org/simple`.
- Hash pinning proves that the files are the ones the maintainers reviewed and tested. It does not make downloading software risk-free.

It downloads again when a plugin update changes the pinned packages, or when your Python minor version or the machine's architecture changes. The previous environment is kept, so going back to the previous plugin version needs no download. If PyPI cannot be reached, the plugin retries after 1, 5, 15 and then every 60 minutes.

## Configuration

Configure the plugin in the Homebridge UI. A minimal entry in `config.json` looks like this (placeholders only):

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

- Restart the plugin's bridge after changing any option.
- A number outside its range is replaced by the nearest allowed value, and the log says so.
- Homebridge stores your Schlage password in plain text in its `config.json`, as it does for every plugin. Anyone who can read the Homebridge storage directory, or who has administrator access to the Homebridge UI, can read it.

## What HomeKit shows

- **No Response** until the first successful read after each start, and whenever the plugin cannot vouch for the lock: the cloud has not been read successfully for a few minutes, the lock is offline or missing from the account, or sign-in failed.
- **Unknown** when the lock has not been in contact with the cloud recently enough, so the cloud's state may be out of date. For a lock that checks in with the cloud every hour, that is after about two hours without contact. The lock also shows Unknown when the cloud reports the state you asked for but the lock itself has not been in contact since the request.
- A wrong password stops the plugin from signing in again until Homebridge restarts. It also never tries more than 3 sign-ins per hour.
- The plugin never removes an accessory. If a lock disappears from the account, the plugin logs how to remove it in the Homebridge UI.

## Lock requests from HomeKit

- Only for lock types the plugin allows commands on, and only when the lock has reported to the cloud recently. Otherwise the Home app shows the request as refused, and nothing is sent.
- The plugin checks the lock once more just before sending, sends the request once, and never retries it.
- The Home app's target changes at once; the lock's state changes only when a later read from the cloud shows the lock locked and newly reported. If that does not happen within 30 seconds, the target goes back and the log says so. The lock may still lock later.
- If the request may have reached the lock but the plugin cannot tell (a timeout, or the helper stopped), the lock shows **Unknown** until the request has ended and a new read has succeeded.
- If the lock already reads as locked, nothing is sent. The exception is a lock request within 10 minutes of an unlock that was never confirmed: it is sent anyway, because that unlock may still take effect. If the lock reports a jam at that point, nothing is sent, the lock shows **Unknown** until the next read, and the log warns you to check the door.

## Unlock (off by default)

Unlock from HomeKit is **off** unless you turn off **Disable unlock** in the plugin settings and restart the plugin's bridge. While it is off, every unlock request is refused and nothing is sent to the lock. The log says at every start whether unlock is on or off.

### Who can unlock your door

Before you turn unlock on, know who and what can then unlock the door:

- **Everyone and everything that can control this lock in your Home:** household members, people you share your Home with, Siri, scenes and automations. Review them first. Apple decides when the Home app or Siri asks for confirmation; this plugin cannot change that.
- **Anyone with administrator access to the Homebridge UI.** They can turn unlock on, and they can read your Schlage password from the configuration.
- **Anyone with access to your Schlage account,** through the Schlage Home app, whether or not this plugin is installed.

This plugin uses an unofficial cloud API. It can fail or change without notice. Always keep a physical key or the keypad available.

### How unlock behaves

- Each unlock request is sent once and never retried. The plugin checks the lock once more just before sending.
- The lock shows Unlocked only when a later read from the cloud shows it unlocked and newly in contact. If that does not happen within 30 seconds, the Home app goes back to the lock's last known state and the log says so. **The door may still unlock later.** If it does within 10 minutes, the log says the change may be that request arriving late.
- An unlock is sent within 5 seconds of your request or not at all. If the check just before sending takes longer than that, nothing is sent and the log says so.
- An unlock request is never queued. If the plugin is busy with another request for that lock, the Home app shows the unlock as refused and nothing is sent; tap again when the lock is idle.
- If you tap Lock while an unlock is in progress, the lock request waits until the unlock has finished and is then sent. If the unlock was not confirmed, the lock request is sent even if the lock still reads as locked (see [Lock requests from HomeKit](#lock-requests-from-homekit) for the one exception, a jam).
- If the plugin cannot tell whether an unlock reached the lock (a timeout, or the helper stopped), the lock shows **Unknown** until the request has ended and a new read has succeeded, and another unlock is refused until then.

## Supported locks

Support is listed in four separate tiers:

1. **Inherited:** supported by pyschlage and Home Assistant. Not verified by this project.
2. **Capability-checked:** the plugin recognizes the device type and enables or refuses features based on what the lock reports.
3. **Personally tested:** a maintainer has tested it on real hardware.
4. **User-reported:** someone outside this project has tested it on real hardware, with this plugin or with pyschlage, and reported the result; the maintainers of this project have not tested it themselves.

| Model (device type) | Read | Lock | Unlock | Basis |
| --- | --- | --- | --- | --- |
| Encode BE489WB Wi-Fi deadbolt (`be489wifi`) | personally tested | personally tested | personally tested | a maintainer's own lock, December 2026 |
| Encode BE489WB Wi-Fi deadbolt (`be489wifi2`) | user-reported | user-reported | user-reported | one user's lock, [issue #2](https://github.com/ScrollPoet/homebridge-schlage-cloud/issues/2), December 2026; not personally tested |
| Encode Plus BE499 (`be499wifi2`) | user-reported | user-reported | user-reported | the pyschlage maintainer's end-to-end run on a real lock, [pyschlage PR 621](https://github.com/dknowles2/pyschlage/pull/621), November 2026; not tested with this plugin. Locks in native HomeKit mode are still skipped (see below) |
| Sense Pro BE889WB (`be889wifi`) | user-reported | user-reported | user-reported | owner-tested via pyschlage in Home Assistant, [pyschlage PR 466](https://github.com/dknowles2/pyschlage/pull/466), October 2026; not tested with this plugin |
| Arrive BE459 (`be459wifi`) | user-reported | user-reported | user-reported | owner-tested via pyschlage in Home Assistant, [Home Assistant issue 150961](https://github.com/home-assistant/core/issues/150961), September 2025; not tested with this plugin |
| Other Encode deadbolt and Encode Plus Wi-Fi forms, Encode Lever FE789 | inherited | not enabled | not enabled | Home Assistant lists these models as known to work |
| Other Arrive BE459 and Sense Pro BE889 forms, Selene | inherited, experimental | not enabled | not enabled | recognized by pyschlage; Home Assistant says other Wi-Fi locks may work |
| Sense BE479 through the BR400 Wi-Fi adapter | inherited, read-only | not enabled | not enabled | recognized by pyschlage |
| Any lock in Bluetooth mode | may be stale; shows Unknown without recent cloud contact | refused | refused | capability-checked: Bluetooth device types never get commands |
| Locks in native HomeKit mode (for example Encode Plus) | skipped by default; read-only if included | refused | refused | capability-checked by operating mode |
| Connect (Z-Wave) and Schlage Breeze locks | not shown | not shown | not shown | not part of the Schlage Home cloud |

Commands are enabled only for the `be489wifi`, `be489wifi2`, `be499wifi2`, `be889wifi` and `be459wifi` device types. Other types are read-only until someone tests them on a real lock. If you own another model and want to help, [open an issue](https://github.com/ScrollPoet/homebridge-schlage-cloud/issues) with the information the bug report form asks for. The evidence that helps most is the lock's model, its firmware version, the device type from the log, and whether lock and unlock work with that lock in Home Assistant or pyschlage. A report does not guarantee that the type will be enabled.

## Troubleshooting

Start with the Homebridge log. Lines from this plugin refer to each lock as `lock#` followed by 12 hexadecimal characters; one line at each start says which HomeKit name belongs to each id.

### Python and the first start

| The log says | What to do |
| --- | --- |
| `No supported Python found on Homebridge's PATH, in /opt/homebrew/bin or in /usr/local/bin.` | Install a supported Python. If one is installed somewhere else, set `pythonPath` to its full path (see [Python](#python)). Versions that were found but cannot be used are listed at the end of the line. |
| `The configured pythonPath cannot be used.` | The end of the line says why. The path must start with `/` and point at the interpreter itself, and the user Homebridge runs as must be able to execute it. |
| `This Python is built for Intel Macs, and a required package (cryptography) no longer supports them.` | On an Apple silicon Mac, install an arm64 Python and set `pythonPath` to it. On an Intel Mac, run Homebridge on 64-bit Linux instead. |
| `Python's venv/ensurepip module is missing.` | On Debian or Ubuntu, install `python3-venv`. |
| `Could not download the Python packages from PyPI (network error). Will retry.` | Check the internet connection, DNS and any proxy. The plugin retries on its own. |
| `A downloaded package did not match its pinned hash. Nothing was installed.` | Do not work around this. Open an issue. |
| `No prebuilt package (wheel) exists for this platform and Python version.` | Your platform or Python build is not supported. |
| `Not enough disk space…` or `Homebridge storage is not writable…` | Free space, or fix the storage directory's permissions. |
| `The Schlage helper failed its start-up check…` | Restart the plugin's bridge. If it happens again, turn on debug logging, restart, and open an issue with the redacted log. |

### Signing in

| The log says | What to do |
| --- | --- |
| `Schlage username or password is not set.` | Enter both in the plugin settings. |
| `Schlage rejected the sign-in: wrong email or password, or the account is temporarily locked…` | Fix them, then **restart**: after a rejected password the plugin does not try again until it restarts. |
| `Signing in to the Schlage cloud failed (internal/token_verification)…This computer's date or time may be wrong.` | Correct the date and time on the computer that runs Homebridge. The plugin tries again on its own. |
| `Sign-in limit reached (3 per hour)` | Wait. The plugin never signs in more than 3 times an hour, including across restarts. |
| `Schlage refused the sign-in until the account is fixed in the Schlage Home app…` | Open the Schlage Home app and finish what it asks (for example a password reset). |
| `…a sign-in step this plugin does not support (such as multi-factor authentication).` | Not supported. |
| `The Schlage cloud refused this client; a plugin update may be needed.` | Schlage may have changed its cloud. Check for a plugin update. The plugin waits 30 minutes between attempts. |

### Locks and requests

| You see | What it means |
| --- | --- |
| No Response | See [What HomeKit shows](#what-homekit-shows). The log line `No Response (…)` gives the reason. |
| `No Response (disconnected).…Shared (guest) accounts never see this; use the account that owns the lock.` | The plugin is probably signed in with a shared (guest) account, which gets no connection information. Enter the owner's account in the plugin settings. |
| `Signed in, but this Schlage account lists no locks.` | Check in the Schlage Home app that this account owns the lock. A lock that was added directly to Apple Home may not be in the Schlage cloud at all. |
| Unknown | The lock has not checked in with the cloud recently, or a request's outcome is not yet known. It clears on the next good read. |
| `HomeKit lock request refused: device type be499wifi is not enabled for commands in this version. Nothing was sent.` | Your line names your own lock's type. Only `be489wifi`, `be489wifi2`, `be499wifi2`, `be889wifi` and `be459wifi` locks accept commands. Reads still work. See [Supported locks](#supported-locks) for how to report the type. |
| `…refused: the lock has not been in contact with the Schlage cloud recently (last contact 3.4 h ago; limit 2.0 h).` | Wait for the lock's next check-in, or use the Schlage Home app. If this happens often, open an issue and include this line. |
| `This computer's clock is about … compared with the Schlage cloud.` | Correct the date and time on the computer that runs Homebridge. Until then, locks can show Unknown and requests can be refused. |
| `The Schlage cloud listed 1 lock(s) with incomplete data; they are skipped.` | Your other locks keep working. If it does not clear, open an issue. |
| `HomeKit asked to unlock. Unlock is off in the plugin settings (Disable unlock); nothing was sent.` | That is the default. See [Unlock (off by default)](#unlock-off-by-default). |
| `Helper unlock setting does not match the plugin setting; unlock is refused until the plugin restarts.` | Restart the plugin's bridge. If it happens again, it is a bug: please open an issue. |
| `did not confirm LOCKED within 30 s … No retry` (or `UNLOCKED`) | The request was sent once and was not confirmed in time. **Check the door.** It may still lock or unlock later. |
| `reported JAMMED` | Check the door. The bolt may be blocked. |
| `lock request not sent: the lock reports JAMMED and an earlier unlock request is unresolved` | **Check the door.** It may be unlocked. Clear the bolt, then lock it again. |
| `queued lock request not sent within 30 s` | **Check the door.** The helper was busy or not ready for too long, so the lock request was dropped. |
| `unlock request not sent: the fresh check took longer than the 5 s…` | The Schlage cloud was slow. Nothing was sent; try again. |
| `the Schlage cloud shows LOCKED, but the lock has not been in contact since…` (or `UNLOCKED`) | **Check the door.** The lock itself has not confirmed that state yet. |
| A lock in HomeKit mode is missing | Skipped by default; see `includeHomeKitModeLocks`. |
| `… is missing from the Schlage cloud's lock list` | The lock was removed from the account. The accessory is kept; remove it in the Homebridge UI if you meant to. |

### "This plugin slows down Homebridge"

You may see this line from Homebridge when you lock or unlock:

> This plugin slows down Homebridge. The write handler for the characteristic 'Lock Target State' on the accessory '…' was slow to respond!

This is expected. Homebridge prints it when a request takes more than 3 seconds to answer. The plugin waits up to 5 seconds for the Schlage cloud to accept a lock or unlock request, so that it can show you an error in the Home app if the request is refused. Homebridge's limit is 9 seconds, and the plugin always answers within 5. The message does not mean the request failed.

## Logs and privacy

The plugin never logs your password, your username, sign-in tokens, access codes, the cloud's device ids, serial numbers or raw cloud responses. Locks appear as `lock#<id>`, a one-way hash of the device id.

Some log lines do contain names you chose:

- the startup line that maps each `lock#` id to its HomeKit name;
- lines that Homebridge itself prints, such as the "slows down Homebridge" line, which name the accessory.

With **Debug logging** on, the plugin also prints the helper's own messages after redacting them. Redaction is a safety net, not a guarantee. Read any log before you share it.

## Reporting issues

- Use the bug report form. It asks for the plugin, Homebridge, Node.js and Python versions and your platform.
- Refer to locks by their `lock#` ids, not by name.
- Never post your `config.json`, your password, or a log you have not read through.
- Report security problems privately; see [SECURITY.md](SECURITY.md).

## Updating

An update may change the pinned Python packages. If it does, the plugin builds a new Python environment on its first start after the update, which needs PyPI reachable and downloads about 70 MB again. The locks show No Response until it is ready. The previous environment is kept for rolling back.

## Uninstalling

Uninstalling the plugin does not remove its data from Homebridge storage:

- Delete the `schlage-cloud` folder in the Homebridge storage directory. It holds the Python environments (about 70 MB each; at most two are kept) and a small state file with the times of recent sign-ins. It holds no password or token.
- Remove the lock accessories that remain, under the cached accessories settings of the Homebridge UI, and the child bridge from the Home app if you used one.

## Credits

- [pyschlage](https://github.com/dknowles2/pyschlage) by David Knowles ([@dknowles2](https://github.com/dknowles2)), Apache License 2.0. This plugin depends on it at runtime.
- The [Home Assistant Schlage integration](https://www.home-assistant.io/integrations/schlage/), maintained by David Knowles, Apache License 2.0. Used as a design reference; no code from it is included.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). See [CHANGELOG.md](CHANGELOG.md) for changes.
