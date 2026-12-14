# Security policy

This plugin can lock and, if you turn it on, unlock a door. Please report security problems privately.

## Reporting a vulnerability

- Use GitHub's private vulnerability reporting: open the repository's **Security** tab and choose **Report a vulnerability**.
- Do not open a public issue for a security problem.
- Describe what you found, how to reproduce it, and which plugin version you used.
- **Never include** your Schlage password, your `config.json`, sign-in tokens, access codes, or a log you have not read through. Refer to locks by their `lock#` ids. If a secret is needed to reproduce the problem, say so and we will find another way.

This is a hobby project maintained in spare time. Reports are answered on a best-effort basis; there is no guaranteed response time. You will be told when a fix is released.

## What counts

Examples of problems we want to hear about privately:

- an unlock request reaching the lock while **Disable unlock** is on, or any way around the unlock opt-in;
- a request being sent more than once, or reported as confirmed without a fresh read from the cloud;
- a credential, token, access code, device id or raw cloud response appearing in a log;
- the plugin writing outside the Homebridge storage directory, or contacting any host other than the Schlage cloud and PyPI;
- a way to make the plugin install a Python package that does not match its pinned hash.

Problems in the Schlage cloud, the Schlage Home app or the locks themselves are out of scope here; report them to Schlage (Allegion). Problems in pyschlage belong in the [pyschlage repository](https://github.com/dknowles2/pyschlage).

## Supported versions

Only the latest released version gets security fixes while the project is at 0.x.
