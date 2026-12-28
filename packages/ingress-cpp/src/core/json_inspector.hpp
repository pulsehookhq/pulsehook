#pragma once

#include <simdjson.h>

#include <cstddef>
#include <string>

#include "core/request.hpp"

namespace pulsehook::ingress {

struct JsonInspection {
  bool valid = false;
  std::string error;  // simdjson error name when !valid
  // Top-level string hints for idempotency-key derivation, when the document
  // is an object that carries them (Stripe-style {"id": ..., "type": ...}).
  bool has_id = false;
  std::string id;
  bool has_type = false;
  std::string type;
};

// JSON validation and hint extraction with simdjson (ADR-004). Runs only on
// a complete, HTTP-framed body whose Content-Type is JSON — never on raw
// socket bytes. The DOM parser validates the entire document (the On-Demand
// API is lazy and would not). One instance per ingress thread; its tape is
// preallocated for the maximum body size so parsing never allocates.
class JsonInspector {
 public:
  explicit JsonInspector(std::size_t max_body_bytes);
  JsonInspector(const JsonInspector&) = delete;
  JsonInspector& operator=(const JsonInspector&) = delete;

  JsonInspection inspect(const BodyBuffer& body) noexcept;

 private:
  static constexpr std::size_t kMaxHintLength = 256;
  simdjson::dom::parser parser_;
};

// Content-Type contract (brief §8): JSON media types are validated/inspected,
// form-encoded bodies are forwarded opaquely, everything else is rejected
// with 415 before reaching the application.
enum class BodyContract { Json, Opaque, Unsupported };
BodyContract classify_media_type(std::string_view lowercase_media_type) noexcept;

}  // namespace pulsehook::ingress
