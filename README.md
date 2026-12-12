# homebridge-schlage-cloud

> **Status: pre-alpha. Not usable yet.** This repository contains no working plugin code. Do not install it.

An unofficial [Homebridge](https://homebridge.io) plugin that will expose Schlage Wi-Fi locks to Apple HomeKit through the Schlage cloud. It will wrap the Python library [pyschlage](https://github.com/dknowles2/pyschlage) instead of reimplementing it.

## Not affiliated

This project is unofficial. It is not affiliated with, endorsed by, or supported by Schlage, Allegion, Home Assistant, or the maintainer of pyschlage. It talks to an undocumented cloud API that can change without notice.

## How it will work (planned)

- A Homebridge dynamic platform plugin written in TypeScript. Running it as a child bridge is recommended.
- A single long-lived Python helper process that wraps pyschlage. The plugin and the helper exchange newline-delimited JSON over standard input and output.
- Lock state and battery level are read first. Lock and unlock commands come later, and they are confirmed by reading the lock's state back from the cloud.

## Runtime download (planned)

On first start, the plugin will download hash-pinned Python packages from PyPI into the Homebridge storage directory. _Approximate download size: to be measured._

## Platforms (planned)

- macOS on Apple silicon and Linux (x86_64 and aarch64), with CPython 3.11 or later.
- Windows and 32-bit ARM Linux (for example, 32-bit Raspberry Pi OS) are not planned for the first release.

## Supported locks

_To be written._ No lock model is claimed as tested yet.

Support will be listed in three separate tiers:

1. **Inherited:** supported by pyschlage and Home Assistant. Not verified by this project.
2. **Capability-checked:** the plugin recognizes the model and enables features based on what the lock reports.
3. **Personally tested:** a maintainer has tested it on real hardware.

## Credits

- [pyschlage](https://github.com/dknowles2/pyschlage) by David Knowles ([@dknowles2](https://github.com/dknowles2)), Apache License 2.0. This plugin depends on it at runtime.
- The [Home Assistant Schlage integration](https://www.home-assistant.io/integrations/schlage/), Apache License 2.0. Used as a design reference.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
