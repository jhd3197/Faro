# Security policy

Faro holds SSH keys, passwords, cloud tokens and live sessions to your servers, so we treat security reports as top priority.

## Supported versions

Only the latest release gets security fixes. Faro updates itself in place, so the fix for a reported issue ships as the next release. Download it from [Releases](https://github.com/jhd3197/Faro/releases/latest).

| Version | Supported |
|---|---|
| Latest release | Yes |
| Older releases | No. Update to the latest |
| `test-*` prereleases | No. These are test builds for pull requests |

## Reporting a vulnerability

**Do not open a public issue, discussion or Discord post for a security problem.**

Report it privately through GitHub: open the repository's [Security tab](https://github.com/jhd3197/Faro/security) and choose **Report a vulnerability**. Only the maintainers can see the report.

Please include:

- The Faro version and your operating system
- The backend or feature involved (SFTP, FTP, S3, Agent Bridge, Remote Agent, mounts, credential storage, the updater, …)
- Steps to reproduce, or a proof of concept
- What an attacker gains, and what they need first (network position, a local account, a malicious server, …)

Never put real passwords, private keys or tokens in a report. Use test values.

## What to expect

- We acknowledge your report within **3 business days**.
- We send a first assessment within **7 days**: whether we can reproduce it and how severe we think it is.
- We keep you updated while we fix it, and agree on a disclosure date with you. We aim to ship a fix within **30 days** for high-severity issues.
- When the fix ships, we publish a GitHub security advisory and credit you, unless you prefer to stay anonymous.

## In scope

- The Faro desktop app and its installers
- `faro-cli`, `faro-agentd` and the Faro Android agent
- The Agent Bridge (local MCP/HTTP server, approvals, grant links)
- Credential storage, host-key verification and the auto-updater

Issues in third-party servers that Faro connects to, or in upstream libraries with no Faro-specific impact, should go to those projects. If you are unsure, report it to us anyway.
