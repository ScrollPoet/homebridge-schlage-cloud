# Releasing

Go through this list for every release, in order. Stop at the first step that fails.

1. **Changelog.** `CHANGELOG.md` has a dated section that names the version being released, and `[Unreleased]` is empty.
2. **Versions agree.** `package.json`, `package-lock.json` (both places) and `__version__` in `python/schlage_helper/__init__.py` match that section. `test/release.contract.test.ts` checks all of them except the lock file; `npm install --package-lock-only --ignore-scripts` updates that one.
3. **Checks.** `scripts/check.sh` passes, and CI is green on the exact commit being released. `main` has no branch protection, so a red run blocks nothing by itself: look at it.
4. **Security contact.** `scripts/check-security-contact.sh` passes.
5. **Python packages.** If `python/requirements.lock` changed since the last release, check on PyPI that every package still has a wheel for each supported platform, and whether the Intel Mac rule in `src/helper/pythonEnv.ts` is still right.
6. **Approval.** The maintainer approves the release. Only then tag the commit, publish to npm, and compare the checksum npm reports with that of the package you built.

A security fix gets a release of its own; see [security-response.md](security-response.md).
