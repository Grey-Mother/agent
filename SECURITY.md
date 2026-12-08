# Security policy

## Reporting a vulnerability

Please do not open a public issue for a security problem.

Report it privately through GitHub: on this repository, open the **Security** tab and choose
**Report a vulnerability**. Describe what an attacker can do, and how to reproduce it.

We aim to answer within five working days.

## What counts

This project runs models that execute shell commands and hold credentials, so its security
model has known limits. They are listed in [docs/security.md](docs/security.md) under "What this
does not protect against". A way around one of the controls on that page is a vulnerability,
for example:

- the GitHub App private key becoming readable in the agent container
- a token minted for repositories or permissions the run's validated input did not allow
- input from a model reaching a shell, a git argument or the Job YAML without validation
- an agent pod reaching a cluster service the network policy should block

## Supported versions

Fixes go into the latest release.
