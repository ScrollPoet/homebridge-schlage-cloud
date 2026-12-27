# Security response

How the maintainer handles a security report or a security alert. Reporters: start with [SECURITY.md](../SECURITY.md). This page is public so that you can see what to expect.

## 1. Triage

Ask one question first: **could this unlock a door, or leak a credential?**

| Class | Examples | Handling |
| --- | --- | --- |
| Urgent | Unlock while it is disabled; a leaked password or token; an unpinned package installed | Next thing worked on; own release |
| Normal | Device id in a log; a write outside storage; denial of service | Fix privately; own release if users are exposed |
| Not a vulnerability | Ordinary bug; Schlage cloud or lock issue | Explain, close, and point to the right place |

- Reproduce with synthetic data and the fake backend, never with a real account.
- Treat the report as untrusted: read a proof of concept before running it.
- Report text does not go into public issues, commits or logs.
- If a report contains a real secret, ask the reporter to change it.

## 2. Response targets

These are aims, not promises. One person maintains this project in spare time.

| Step | Aim |
| --- | --- |
| Acknowledge | Within 7 days |
| First verdict: valid, not valid, or need more | Within 14 days |
| Urgent fix | As soon as it is ready; an update to the reporter every 14 days |
| Normal fix | Next release |

If a target will be missed, say so to the reporter.

## 3. Fix flow

1. Accept the report as a draft advisory and start its temporary private fork.
2. Clone the fork into its own folder. Never push the branch to the public repository.
3. Write a failing test first, then the smallest fix. Leave out unrelated changes.
4. **Run the checks locally.** GitHub runs no CI in a temporary private fork. Run `scripts/check.sh`, the real-class tests, and the bootstrap check if that code changed (see [CLAUDE.md](../CLAUDE.md) for the commands).
5. Ask the reporter to confirm the fix, if they are willing.
6. Prepare the version, changelog and advisory text before merging.
7. Merge from the advisory page. **The fix is public from this moment.**
8. Wait for CI on `main`, then publish to npm the same day.
9. Publish the advisory with affected versions, fixed version, workaround and credit. Request a CVE for an urgent issue; don't wait for it.
10. Deprecate affected npm versions if the issue is urgent.

The maintainer does the merge, the npm publish and the advisory publish. Automated agents may prepare them.

## 4. Disclosure

- Publish the advisory on release day, because the merged diff already shows the problem.
- Default limit: 90 days from the report, or another date agreed with the reporter.
- If the problem is already public or being exploited, publish the workaround at once: turn unlock off, or stop the plugin.
- If there is no fix by the limit, publish the advisory with the workaround anyway.

## 5. When a fix is its own patch release

The test is whether **installed users are exposed**:

- **Yes:** release a patch containing only that fix. Don't wait for, or bundle, other work.
- **No** (tests, CI, development tools, the unshipped probe): fix it on `main` with no release.

## 6. Dependency and code-scanning alerts

Dependabot alerts, CodeQL alerts and private reports share the triage question and the release rule above. The fix path differs.

| | Plugin code | Python runtime lock (pyschlage and its dependencies) | npm packages |
| --- | --- | --- | --- |
| Reaches users? | Yes | **Yes**; the pinned lock ships in the package | No; there are no runtime npm dependencies |
| Already public? | Usually not | Usually yes | Usually yes |
| Private fork? | Yes | Only if our use of it is a new finding | No |
| Fix | Code change | Update the pin, regenerate the lock | Update `package-lock.json` |
| Own release? | Yes | **Yes, if the vulnerable code is reachable.** Users cannot update it themselves | No |

- **Reachability:** write one or two sentences in the alert on whether the plugin uses the affected code. If unsure, treat it as reachable. If it is not reachable, dismiss it with that reason and update in the next release.
- **pyschlage itself:** report it privately to [that project](https://github.com/dknowles2/pyschlage/security/advisories/new). If no fix comes, consider a workaround here, such as refusing the affected action.
- **Transitive Python package:** add a lower bound with the advisory id to `python/requirements.in`, move its `exclude-newer` date, and run `scripts/lock-python.sh`. Moving the date can update other packages too, so review the whole diff.
- **Dependabot pull requests:** don't merge one that edits a Python lock directly. The lock-check job fails unless the lock is regenerated from its `.in` file.
- **Exception for npm:** a *malicious* build tool (TypeScript or its dependencies) could alter the shipped `dist/`. Treat that as an urgent plugin vulnerability.

### Recorded verdicts

| Date | Alert | Verdict |
| --- | --- | --- |
| 2026-12-27 | CodeQL, clear-text logging of sensitive information, `Emitter.emit` in `python/schlage_helper/probe.py` | **False positive; no code change.** The flagged line prints `safe`, the text after the redactor has removed the typed username and password. The records are also built from an allowlist that holds neither. `probe.py` is a maintainer's tool and is not in the npm package, so no user runs it. |

## 7. Keeping SECURITY.md true

- **Offline:** `test/security.contract.test.ts` checks that SECURITY.md and the issue form point to this repository's private reporting, and that the files SECURITY.md links to exist.
- **Live:** `scripts/check-security-contact.sh` asks GitHub's public API whether private reporting is enabled. It fails if it is off, and only warns if GitHub cannot be reached. It runs in CI on pushes to `main` and before each release.
- **By hand:** an API answer does not prove that a person can submit a report. After any change to the repository's name, owner or security settings, open the form from an account that is not a maintainer, and don't submit it.
