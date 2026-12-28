# @pulsehook/crypto-rust

A Rust + [napi-rs](https://napi.rs) addon holding PulseHook's HMAC and hashing (ADR-006 in `docs/architecture.md`). The surface is deliberately narrow:

| Export (from `src/index.ts`)                            | Purpose                                                                                                                              |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `verifyHmacSha256(secret, payload, signature)`          | Constant-time HMAC-SHA256 verification (`Mac::verify_slice`). **Never throws**: wrong length, empty or malformed signature → `false` |
| `verifyHmacSha256Hex(secret, payload, hex)`             | Rejects anything but exactly 64 hex characters before calling Rust (GitHub, Stripe, generic)                                         |
| `verifyHmacSha256Base64(secret, payload, b64)`          | Rejects anything but a canonical 32-byte base64 value (Shopify)                                                                      |
| `hashSha256(payload)` / `hashSha256Hex(payload)`        | SHA-256 (payload hash, idempotency fallback key)                                                                                     |
| `signHmacSha256(secret, payload)` / `signHmacSha256Hex` | For test fixtures and operator tooling; the gateway itself only verifies                                                             |

Every export is async.

## Off the event loop, and what it costs

A synchronous `#[napi] fn` runs on the JS thread and blocks it like JS would. Every function here is a `#[napi] async fn` with napi-rs's `tokio_rt` feature: the work runs on napi-rs's Tokio pool and a Promise resolves on the JS thread. A test keeps timers firing during a large hash to prove it. Buffers are **borrowed**, not copied (napi-rs takes a reference plus `napi_get_buffer_info`), so do not mutate a Buffer while a call is pending.

Measured on the benchmark machine (`docs/performance.md` §2), this is **slower per call than `node:crypto`**:

- about 50 µs of fixed cost for the Tokio hop;
- about 2.2× OpenSSL's per-byte cost, because the portable `sha2` implementation competes with OpenSSL's AVX2 assembly on a CPU without SHA-NI.

The gain is that the event loop never blocks, plus the constant-time and never-throws guarantees above.

## Constant time

Verification uses `hmac::Mac::verify_slice`, which compares in constant time via `subtle`. No `==` or `memcmp` touches a signature.

An `#[ignore]` dudect-style test times correct versus first-byte-wrong signatures and applies Welch's t-test (|t| < 10 required; measured t = −1.01):

```bash
cargo test --release -- --ignored constant_time
```

## Building and testing

```bash
pnpm --filter @pulsehook/crypto-rust build        # napi build --platform --release + TS wrapper
pnpm --filter @pulsehook/crypto-rust test:unit    # smoke test on the built binary + vitest (8)
cargo test   --manifest-path packages/crypto-rust/Cargo.toml    # RFC 4231, tamper, malformed, FIPS vectors (10)
cargo clippy --manifest-path packages/crypto-rust/Cargo.toml --all-targets -- -D warnings
```

`napi build --platform` produces a binary for **the host that runs the build** (`index.<platform>.node`, e.g. `index.linux-x64-gnu.node`) plus a `binding.js` loader. The Docker image compiles it inside its build stage, so the binary always matches the runtime OS, architecture and libc. Multi-platform prebuilds are out of scope.
