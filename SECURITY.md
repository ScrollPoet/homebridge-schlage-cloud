# Security policy

This plugin can lock and, if you turn it on, unlock a door. Please report security problems privately.

## Reporting a vulnerability

- Use GitHub's private vulnerability reporting: open the repository's **Security and quality** tab and choose **Report a vulnerability**.
- Do not open a public issue for a security problem.
- Describe what you found, how to reproduce it, and which plugin version you used.
- **Never include** your Schlage password, your `config.json`, sign-in tokens, access codes, or a log you have not read through. Refer to locks by their `lock#` ids. If a secret is needed to reproduce the problem, say so and we will find another way.

This is a hobby project maintained in spare time. Reports are answered on a best-effort basis; there is no guaranteed response time. The aim is to acknowledge a report within 7 days and to give a first verdict within 14 days. You will be told when a fix is released. [docs/security-response.md](docs/security-response.md) describes how reports are handled.

## What counts

Examples of problems we want to hear about privately:

- an unlock request reaching the lock while **Disable unlock** is on, or any way around the unlock opt-in;
- a request being sent more than once, or reported as confirmed without a fresh read from the cloud;
- a credential, token, access code, device id or raw cloud response appearing in a log;
- the plugin writing outside the Homebridge storage directory, or contacting any host other than the Schlage cloud, Amazon Cognito (`cognito-idp.us-west-2.amazonaws.com`, which handles the Schlage sign-in) and PyPI (`pypi.org` and its file host, `files.pythonhosted.org`);
- a way to make the plugin install a Python package that does not match its pinned hash.

Problems in the Schlage cloud, the Schlage Home app or the locks themselves are out of scope here; report them to Schlage (Allegion). Report security problems in pyschlage privately to that project, through [its own private reporting form](https://github.com/dknowles2/pyschlage/security/advisories/new), not as a public issue.

## Supported versions

Only the latest released version gets security fixes while the project is at 0.x.
