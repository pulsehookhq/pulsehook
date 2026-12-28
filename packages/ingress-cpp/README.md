# @pulsehook/ingress-cpp

PulseHook's native webhook ingress: a C++20 HTTP/1.1 server that runs **inside the API process** as a Node-API addon, owns the webhook listening socket, and hands fully validated requests to NestJS. Design and trade-offs are in ADR-002 through ADR-005 in `docs/architecture.md`. Measured performance is in `docs/performance.md`.

```text
socket ─▶ io_uring / epoll ─▶ llhttp (strict) + limits ─▶ route ─▶ content-type ─▶ simdjson ─▶ ThreadSafeFunction ─▶ JS
   ▲                                                                                                                 │
   └──────────── send ◀── serialize ◀── eventfd wake ◀── response queue ◀──────────── server.respond(id, …) ◀────────┘
```

## Layout

| Path                        | What                                                                                                                                         |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/core/http_parser.*`    | llhttp wrapper: every lenient flag off, smuggling rules, limits enforced during parsing, body admission against the buffer budget            |
| `src/core/router.*`         | `POST /api/v1/webhooks/ingest/{tenant}?source=…` and `GET /healthz` (also `HEAD`); everything else 404/405                                   |
| `src/core/json_inspector.*` | simdjson DOM validation of complete bodies, `id`/`type` hints, content-type contract                                                         |
| `src/core/buffer_budget.*`  | Lock-free, process-wide cap on native body memory                                                                                            |
| `src/core/event_loop.*`     | `EventLoop` interface and the io_uring capability probe                                                                                      |
| `src/core/io_uring_loop.*`  | liburing backend (accept, recv, send, cancel-by-fd, eventfd wake)                                                                            |
| `src/core/epoll_loop.*`     | epoll fallback with identical completion semantics                                                                                           |
| `src/core/server.*`         | The protocol driver: connections, keep-alive, timeouts, admission control, graceful and forced shutdown                                      |
| `src/core/response.*`       | Response serialization with header filtering (no response splitting)                                                                         |
| `src/addon/addon.cpp`       | node-addon-api binding: `Server`, bounded ThreadSafeFunction, body handoff (copy or external), `respond`, `stats`, `close`, env cleanup hook |
| `src/index.ts`, `native.ts` | Typed TypeScript wrapper (`NativeIngressServer`)                                                                                             |
| `tests/`                    | doctest suites; `server_test.cpp` drives real sockets on both backends                                                                       |
| `bench/parse_bench.cpp`     | Native microbenchmarks                                                                                                                       |

## Dependencies

All C++ dependencies are pinned by URL and SHA-256 in `cmake/Dependencies.cmake`:

- llhttp 9.4.3 (static);
- simdjson 3.13.0 (static);
- liburing 2.14 (static, built with ExternalProject);
- doctest 2.5.3 (tests only).

node-addon-api comes from npm, as a build-time dependency.

## Building

Requirements: Linux, a C++20 compiler, CMake ≥ 3.24 and Ninja. Without root, `scripts/bootstrap-native-toolchain.sh` installs CMake and Ninja into `.tools/`.

```bash
pnpm --filter @pulsehook/ingress-cpp build            # cmake-js (addon) + tsc
pnpm --filter @pulsehook/ingress-cpp test:unit        # addon over raw TCP (vitest)

cd packages/ingress-cpp
cmake --preset asan-ubsan && cmake --build --preset asan-ubsan && ctest --preset asan-ubsan
cmake --preset tsan       && cmake --build --preset tsan       && ctest --preset tsan
cmake --preset bench      && cmake --build --preset bench      && ./build/bench/ingress_bench
```

Our sources build with `-Wall -Wextra -Wpedantic -Wshadow -Wnull-dereference -Wformat=2 -Werror`. The addon links its vendored libraries with `-Bsymbolic --exclude-libs,ALL`, because Node exports its own (different) llhttp symbols.

## Use

```ts
import { NativeIngressServer } from "@pulsehook/ingress-cpp";

const server = new NativeIngressServer({ host: "0.0.0.0", port: 8080, ioBackend: "auto" }, (req) => {
  // req.body is the exact received bytes; req.json.valid/id/type come from simdjson.
  server.respond(req.id, { status: 202, headers: { "content-type": "application/json" }, body: "{}" });
});
const { port, backend } = server.start(); // backend: "io_uring" | "epoll"
// …
await server.close(30_000); // stop accepting, drain in-flight, force-close, join threads
```

Every dispatched request must be answered with `respond()`. Otherwise C++ answers `503` after `limits.responseTimeoutMs`, and a late `respond()` is ignored as stale. Request ids are opaque `bigint`s.

On non-Linux platforms, or where the addon is not built, the API runs with `INGRESS_MODE=node` instead.
