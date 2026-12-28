#pragma once

#include <cstddef>
#include <cstdint>

namespace pulsehook::ingress {

// Every bound the ingress enforces, in one place. Defaults mirror
// packages/config (INGRESS_* / MAX_PAYLOAD_BYTES); the addon overrides them
// from the validated AppConfig at construction time.
struct Limits {
  std::size_t max_request_line_bytes = 8 * 1024;    // method + target + version
  std::size_t max_header_bytes = 16 * 1024;         // sum of all field + value bytes
  std::size_t max_header_field_bytes = 8 * 1024;    // any single name or value
  std::size_t max_headers = 64;
  std::size_t max_body_bytes = 1024 * 1024;         // Content-Length or de-chunked total
  std::uint32_t max_requests_per_connection = 100;
  std::uint32_t header_timeout_ms = 10'000;         // slowloris guard: first byte -> headers complete
  std::uint32_t body_timeout_ms = 30'000;           // headers complete -> body complete
  std::uint32_t keepalive_idle_ms = 5'000;          // idle between requests
  std::uint32_t response_timeout_ms = 30'000;       // handed to JS -> respond() called
  std::size_t max_connections = 2048;
  std::size_t max_inflight = 1024;                  // requests handed to JS and not yet answered
  std::size_t buffer_budget_bytes = 64ull * 1024 * 1024;
};

}  // namespace pulsehook::ingress
