#pragma once

#include <llhttp.h>

#include <cstddef>
#include <string>

#include "core/limits.hpp"
#include "core/request.hpp"

namespace pulsehook::ingress {

enum class ParseErrorKind {
  Framing,    // malformed HTTP/1.1 syntax
  Smuggling,  // conflicting/ambiguous framing (TE+CL, duplicate CL, bad TE)
  Limit,      // a configured bound was exceeded
};

struct ParseError {
  ParseErrorKind kind = ParseErrorKind::Framing;
  int http_status = 400;              // what the connection answers before closing
  const char* reason = nullptr;       // static string, safe to log
  llhttp_errno_t llhttp_code = HPE_OK;
};

enum class FeedStatus { NeedMore, Complete, Error };

struct FeedResult {
  FeedStatus status;
  std::size_t consumed;  // bytes of the input consumed; on Complete, bytes after this belong to the next request
};

// Strict HTTP/1.1 request parser: an llhttp wrapper with no lenient flags,
// hard limits enforced *during* parsing (a Content-Length above the body
// limit is rejected before any body byte is read), and explicit
// request-smuggling rules on top of llhttp's own (brief §7).
//
// One instance per connection. After `Complete`, call take_request() and
// keep feeding bytes for the next message; the parser never consumes past
// the end of the current message, so pipelined data waits until the
// current response has been written (no pipelined concurrency).
// After `Error` the parser is unusable until reset(); the connection layer
// answers with error().http_status and closes.
class HttpParser {
 public:
  explicit HttpParser(const Limits& limits);
  HttpParser(const HttpParser&) = delete;
  HttpParser& operator=(const HttpParser&) = delete;

  FeedResult feed(const char* data, std::size_t len) noexcept;
  ParsedRequest take_request();
  void reset() noexcept;

  // Body admission (ADR-005): called with the declared Content-Length at
  // headers-complete, or with each chunk size, *before* those bytes are
  // buffered. Returning false makes the parser fail with 503 so the body is
  // never read into memory. Reserved bytes accumulate in reserved_bytes()
  // and are handed to the ParsedRequest by take_request().
  using AdmissionFn = bool (*)(void* ctx, std::size_t bytes) noexcept;
  void set_admission(AdmissionFn fn, void* ctx) noexcept {
    admission_ = fn;
    admission_ctx_ = ctx;
  }
  std::size_t reserved_bytes() const noexcept { return reserved_; }
  // Zeroes the running reservation (the caller has released or transferred it).
  std::size_t take_reservation() noexcept {
    const std::size_t r = reserved_;
    reserved_ = 0;
    return r;
  }
  const ParsedRequest& current() const noexcept { return current_; }

  const ParseError& error() const noexcept { return error_; }
  bool message_started() const noexcept { return started_; }
  bool headers_complete() const noexcept { return headers_complete_; }

 private:
  static HttpParser& self(llhttp_t* p) noexcept { return *static_cast<HttpParser*>(p->data); }
  static int on_message_begin(llhttp_t* p) noexcept;
  static int on_url(llhttp_t* p, const char* at, std::size_t len) noexcept;
  static int on_url_complete(llhttp_t* p) noexcept;
  static int on_header_field(llhttp_t* p, const char* at, std::size_t len) noexcept;
  static int on_header_field_complete(llhttp_t* p) noexcept;
  static int on_header_value(llhttp_t* p, const char* at, std::size_t len) noexcept;
  static int on_header_value_complete(llhttp_t* p) noexcept;
  static int on_headers_complete(llhttp_t* p) noexcept;
  static int on_chunk_header(llhttp_t* p) noexcept;
  static int on_body(llhttp_t* p, const char* at, std::size_t len) noexcept;
  static int on_message_complete(llhttp_t* p) noexcept;

  int fail(ParseErrorKind kind, int http_status, const char* reason) noexcept;
  bool append_body(const char* at, std::size_t len) noexcept;
  bool reserve(std::size_t bytes) noexcept;
  void begin_message() noexcept;
  void note_header(const std::string& name, const std::string& value) noexcept;

  Limits limits_;
  llhttp_settings_t settings_{};
  llhttp_t parser_{};
  ParseError error_{};

  ParsedRequest current_;
  std::string field_;
  std::string value_;
  std::size_t line_bytes_ = 0;
  std::size_t header_bytes_ = 0;
  unsigned content_length_headers_ = 0;
  unsigned transfer_encoding_headers_ = 0;
  std::string transfer_encoding_;
  bool has_host_ = false;
  bool started_ = false;
  bool headers_complete_ = false;
  bool complete_ = false;
  AdmissionFn admission_ = nullptr;
  void* admission_ctx_ = nullptr;
  std::size_t reserved_ = 0;
};

}  // namespace pulsehook::ingress
