# Changelog

All notable changes are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

To release: move the entries under _Unreleased_ into a new `## [X.Y.Z] - YYYY-MM-DD` section, merge, then push the tag `vX.Y.Z`. The release workflow publishes the images to the GitHub Container Registry and creates the GitHub release from that section.

## [Unreleased]

## [0.1.0] - 2026-12-28

### Added

- Webhook ingress in C++ (io_uring with an epoll fallback, llhttp in strict mode, simdjson validation) running inside the API process as a Node-API addon.
- Signature verification for Stripe, GitHub, Shopify and generic HMAC-SHA256 providers, in Rust and constant time.
- Idempotent ingestion (Redis plus a database unique index), AES-256-GCM encryption at rest with key rotation, and a transactional outbox.
- At-least-once delivery with SSRF protection and IP pinning, retries with jittered backoff, per-target circuit breaking, rate limits, a dead-letter queue and replay.
- PostgreSQL and MongoDB storage behind one repository port.
- The operator console (Next.js), sign-in with an operator key or a customer API key.
- Prometheus metrics, structured logs with redaction, health and readiness endpoints, and a server-sent event stream.
- Docker images for the API, worker, dashboard and migrations, and a reference Docker Compose stack.
- A production Compose overlay, a TLS proxy example, trusted proxies (`TRUST_PROXY`), and PostgreSQL backup and restore-check scripts.
