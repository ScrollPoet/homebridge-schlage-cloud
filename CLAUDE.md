# CLAUDE.md

Guidance for Claude Code and other contributors working in this repository.

## Project

An unofficial Homebridge plugin that exposes Schlage Wi-Fi locks to Apple HomeKit through the Schlage cloud. It wraps the Python library pyschlage. Status: pre-alpha. Only repository scaffolding exists so far.

## Architecture (planned)

- **Node (TypeScript):** a Homebridge dynamic platform. It owns all policy: polling, backoff, freshness, the command state machine, and the HomeKit mapping.
- **Python helper:** one long-lived process that wraps pyschlage's synchronous API. It speaks newline-delimited JSON on stdin and stdout and writes logs to stderr. It keeps no lock state between requests.
- Wrap pyschlage. Do not port it to TypeScript.

## Commands

Python helper (run from the repository root):

- **Cloud-free unit tests.** Run these in a venv that has only `python/requirements-dev.txt` installed. They assert that pyschlage, requests and boto3 are absent.
  `python -B -m pytest -q -p no:cacheprovider python/tests`
- **Real-class tests.** Run these in a venv that has both `python/requirements.lock` and `python/requirements-dev.txt` installed. The network is blocked.
  `python -B -m pytest -q -p no:cacheprovider python/tests_real`
- **Regenerate the hash-pinned locks** from `python/requirements.in` and `python/requirements-dev.in`. This needs the uv version pinned in `requirements-dev.in`, and CI fails if the output differs.
  `scripts/lock-python.sh`
- **Build a runtime venv the way the plugin will, then check `hello`.** Use a scratch directory outside the repository.
  `scripts/check-runtime-install.sh <python> <work-dir> [--real-tests]`

Install from a lock only with hashes required: `pip --isolated install --no-cache-dir --no-deps --require-hashes --only-binary=:all: --index-url https://pypi.org/simple -r <lock>`, with `PIP_CONFIG_FILE=/dev/null`.

Node build, lint, and test commands will be added together with the Node code.

## Rules

- Never commit credentials, tokens, access codes, or real device identifiers. Test fixtures must be synthetic.
- Tests and CI must never contact the Schlage cloud or use a real account.
- Automated agents must never send lock or unlock commands to a real lock.
- Logs must redact usernames, passwords, tokens, access codes, device identifiers, and raw cloud responses.
- Never report a lock state as confirmed unless a fresh read from the cloud shows it.
- Keep the support matrix honest: inherited, capability-checked, and personally tested support are different claims.
- Secret scanning: install gitleaks, then enable the repository's pre-commit hook with `git config core.hooksPath scripts/git-hooks`. The hook blocks commits if gitleaks is missing or finds a secret.
- Machine-specific notes belong in `CLAUDE.local.md`. That file is gitignored and must not be committed.
