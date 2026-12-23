# Verify

Run the fast check suite from the repository root:

    scripts/check.sh

It runs TypeScript typecheck, Node unit/contract tests (including the
real helper against its synthetic backend), and the Python cloud-free
tests. It exits nonzero on any failure. It never contacts the Schlage
cloud and needs no credentials.

Before calling a change done, report: the exact command run, pass/fail
counts from its output, and which checks were not run (real-class tests,
lock regeneration, runtime-install, bootstrap) with the reason. CI runs
the full matrix; local `check.sh` passing is necessary, not sufficient,
for release.
