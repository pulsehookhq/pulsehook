#pragma once

#include <cstddef>
#include <cstring>
#include <memory>
#include <string>
#include <string_view>
#include <vector>

namespace pulsehook::ingress {

struct Header {
  std::string name;   // lowercased
  std::string value;  // as received, surrounding whitespace trimmed by llhttp
};

// Owning, contiguous request body with trailing padding so simdjson can read
// it without copying (it requires SIMDJSON_PADDING readable bytes past the
// end). Ownership is transferred exactly once: to the JS external Buffer's
// finalizer in the addon, or dropped when the request is rejected.
struct BodyBuffer {
  static constexpr std::size_t kPadding = 64;

  std::unique_ptr<char[]> data;
  std::size_t size = 0;      // bytes of body
  std::size_t capacity = 0;  // size + kPadding, all readable

  static BodyBuffer allocate(std::size_t bytes) {
    BodyBuffer b;
    b.capacity = bytes + kPadding;
    // Body bytes are always written before they are read, so only the
    // padding needs defined contents; zeroing the whole buffer would be a
    // second full pass over every large body.
    b.data = std::make_unique_for_overwrite<char[]>(b.capacity);
    std::memset(b.data.get() + bytes, 0, kPadding);
    b.size = 0;
    return b;
  }

  bool empty() const noexcept { return size == 0; }
  char* begin() noexcept { return data.get(); }
  const char* begin() const noexcept { return data.get(); }
  std::string_view view() const noexcept { return {data.get(), size}; }
};

struct ParsedRequest {
  std::string method;  // canonical llhttp method name, e.g. "POST"
  std::string target;  // raw request-target: path + optional ?query
  unsigned http_major = 1;
  unsigned http_minor = 1;
  std::vector<Header> headers;
  BodyBuffer body;
  std::string media_type;       // lowercase Content-Type without parameters; empty if absent
  bool keep_alive = false;      // per llhttp_should_keep_alive
  bool expect_continue = false; // "Expect: 100-continue" was present
  // Bytes reserved from the BufferBudget for this body while it was being
  // read. Whoever ends up owning the body (JS finalizer, or the server when
  // it answers inline) must release exactly this amount.
  std::size_t reserved_bytes = 0;

  // First header with this (lowercase) name, or nullptr.
  const std::string* header(std::string_view lowercase_name) const noexcept {
    for (const auto& h : headers) {
      if (h.name == lowercase_name) return &h.value;
    }
    return nullptr;
  }
};

}  // namespace pulsehook::ingress
