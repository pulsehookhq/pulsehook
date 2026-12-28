# Contributing to PulseHook

Thanks for considering a contribution. Bug reports, fixes, tests and documentation are all welcome.

## Before you start

- For anything larger than a small fix, open an issue first so the approach can be agreed before you spend time on it.
- Security problems are not reported through issues; see [SECURITY.md](SECURITY.md).

## Development

The setup, build and test commands are in the [README](README.md) (sections 2, 10 to 12). In short:

```bash
pnpm install
pnpm build
pnpm lint && pnpm typecheck && pnpm format:check
pnpm test:unit
pnpm test:integration   # needs a Docker daemon (Testcontainers)
```

A change is ready for review when:

- it builds, lints and type-checks, and the unit and integration suites pass;
- behaviour changes come with tests, and security-relevant ones (ingress limits, signature checks, SSRF, encryption, logging) with tests that prove the protection;
- it follows the surrounding code's style; the linters enforce most of it.

## Developer Certificate of Origin

Every commit must be signed off, certifying that you wrote the change or otherwise have the right to submit it under the project's licence, as described in the [Developer Certificate of Origin 1.1](https://developercertificate.org/). Sign off with:

```bash
git commit -s
```

which adds a line like `Signed-off-by: Your Name <you@example.com>` to the commit message. Pull requests with unsigned commits cannot be merged.

## Licence

By contributing, you agree that your contributions are licensed under the [Apache License, Version 2.0](LICENSE).
