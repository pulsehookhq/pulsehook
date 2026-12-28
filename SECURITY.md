# Security policy

PulseHook sits on the boundary between the internet and internal services, so security reports are taken seriously.

## Reporting a vulnerability

Please **do not** open a public issue. Report it privately through GitHub: on the repository's **Security** tab, choose **Report a vulnerability**. Include what you found, how to reproduce it, and the version or commit you tested.

You will get an acknowledgement within a few working days. Once the issue is confirmed, a fix is prepared privately and released, and the advisory is published with credit to you unless you prefer otherwise.

## Scope

In scope: the gateway in this repository, including the native ingress, signature verification, SSRF protection, encryption at rest, the management API and the dashboard.

Out of scope: denial of service through volume alone, issues that need a compromised host or operator credentials, and findings in third-party dependencies that are already public (report those upstream).

## Supported versions

Fixes are made on the latest release and `main`.
