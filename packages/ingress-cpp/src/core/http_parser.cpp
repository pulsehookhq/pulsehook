#include "core/http_parser.hpp"

#include <algorithm>
#include <cctype>
#include <cstring>
#include <string_view>

namespace pulsehook::ingress {

namespace {

// Only these methods are accepted; llhttp knows dozens more (WebDAV etc.)
// that this endpoint never serves. Rejecting early keeps the router simple.
bool method_allowed(llhttp_method_t m) noexcept {
  return m == HTTP_GET || m == HTTP_POST || m == HTTP_HEAD || m == HTTP_PUT || m == HTTP_DELETE ||
         m == HTTP_PATCH || m == HTTP_OPTIONS;
}

std::string lowercase_ascii(std::string_view in) {
  std::string out(in);
  for (char& c : out) {
    if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
  }
  return out;
}

std::string_view trim_ows(std::string_view v) noexcept {
  while (!v.empty() && (v.front() == ' ' || v.front() == '\t')) v.remove_prefix(1);
  while (!v.empty() && (v.back() == ' ' || v.back() == '\t')) v.remove_suffix(1);
  return v;
}

bool iequals(std::string_view a, std::string_view b) noexcept {
  if (a.size() != b.size()) return false;
  for (std::size_t i = 0; i < a.size(); ++i) {
    if (std::tolower(static_cast<unsigned char>(a[i])) != std::tolower(static_cast<unsigned char>(b[i]))) return false;
  }
  return true;
}

// Header field-content may not contain CTLs (RFC 9110 §5.5); llhttp is
// lenient about some of them unless told otherwise, so we check too.
bool has_ctl_or_nul(std::string_view v) noexcept {
  return std::any_of(v.begin(), v.end(), [](char c) {
    const auto u = static_cast<unsigned char>(c);
    return u == 0 || (u < 0x20 && u != '\t') || u == 0x7f;
  });
}

}  // namespace

HttpParser::HttpParser(const Limits& limits) : limits_(limits) {
  llhttp_settings_init(&settings_);
  settings_.on_message_begin = &HttpParser::on_message_begin;
  settings_.on_url = &HttpParser::on_url;
  settings_.on_url_complete = &HttpParser::on_url_complete;
  settings_.on_header_field = &HttpParser::on_header_field;
  settings_.on_header_field_complete = &HttpParser::on_header_field_complete;
  settings_.on_header_value = &HttpParser::on_header_value;
  settings_.on_header_value_complete = &HttpParser::on_header_value_complete;
  settings_.on_headers_complete = &HttpParser::on_headers_complete;
  settings_.on_chunk_header = &HttpParser::on_chunk_header;
  settings_.on_body = &HttpParser::on_body;
  settings_.on_message_complete = &HttpParser::on_message_complete;
  reset();
}

void HttpParser::reset() noexcept {
  llhttp_init(&parser_, HTTP_REQUEST, &settings_);
  parser_.data = this;
  // Every lenient mode off, explicitly: strict CRLF, no bare LF, no
  // obs-fold, Content-Length + Transfer-Encoding conflicts are errors,
  // no data after a `Connection: close` message.
  llhttp_set_lenient_headers(&parser_, 0);
  llhttp_set_lenient_chunked_length(&parser_, 0);
  llhttp_set_lenient_keep_alive(&parser_, 0);
  llhttp_set_lenient_transfer_encoding(&parser_, 0);
  llhttp_set_lenient_version(&parser_, 0);
  llhttp_set_lenient_data_after_close(&parser_, 0);
  llhttp_set_lenient_optional_lf_after_cr(&parser_, 0);
  llhttp_set_lenient_optional_crlf_after_chunk(&parser_, 0);
  llhttp_set_lenient_optional_cr_before_lf(&parser_, 0);
  llhttp_set_lenient_spaces_after_chunk_size(&parser_, 0);
  error_ = ParseError{};
  reserved_ = 0;
  begin_message();
}

void HttpParser::begin_message() noexcept {
  current_ = ParsedRequest{};
  field_.clear();
  value_.clear();
  line_bytes_ = 0;
  header_bytes_ = 0;
  content_length_headers_ = 0;
  transfer_encoding_headers_ = 0;
  transfer_encoding_.clear();
  has_host_ = false;
  started_ = false;
  headers_complete_ = false;
  complete_ = false;
}

int HttpParser::fail(ParseErrorKind kind, int http_status, const char* reason) noexcept {
  if (error_.reason == nullptr) {
    error_.kind = kind;
    error_.http_status = http_status;
    error_.reason = reason;
    error_.llhttp_code = HPE_USER;
  }
  return HPE_USER;
}

FeedResult HttpParser::feed(const char* data, std::size_t len) noexcept {
  if (error_.reason != nullptr) return {FeedStatus::Error, 0};

  const llhttp_errno_t rc = llhttp_execute(&parser_, data, len);
  if (rc == HPE_OK) return {FeedStatus::NeedMore, len};

  if (rc == HPE_PAUSED && complete_) {
    const char* pos = llhttp_get_error_pos(&parser_);
    const auto consumed = static_cast<std::size_t>(pos - data);
    llhttp_resume(&parser_);
    return {FeedStatus::Complete, consumed};
  }

  if (error_.reason == nullptr) {
    error_.llhttp_code = rc;
    switch (rc) {
      case HPE_UNEXPECTED_CONTENT_LENGTH:
      case HPE_INVALID_CONTENT_LENGTH:
      case HPE_INVALID_TRANSFER_ENCODING:
      case HPE_INVALID_CHUNK_SIZE:
        error_.kind = ParseErrorKind::Smuggling;
        error_.http_status = 400;
        error_.reason = "ambiguous message framing";
        break;
      case HPE_PAUSED_UPGRADE:
        error_.kind = ParseErrorKind::Framing;
        error_.http_status = 400;
        error_.reason = "protocol upgrade not supported";
        break;
      default:
        error_.kind = ParseErrorKind::Framing;
        error_.http_status = 400;
        error_.reason = llhttp_errno_name(rc);
        break;
    }
  }
  return {FeedStatus::Error, 0};
}

ParsedRequest HttpParser::take_request() {
  ParsedRequest out = std::move(current_);
  out.reserved_bytes = take_reservation();
  begin_message();
  return out;
}

bool HttpParser::reserve(std::size_t bytes) noexcept {
  if (admission_ != nullptr && !admission_(admission_ctx_, bytes)) return false;
  reserved_ += bytes;
  return true;
}

bool HttpParser::append_body(const char* at, std::size_t len) noexcept {
  BodyBuffer& body = current_.body;
  if (len > limits_.max_body_bytes - body.size) return false;
  const std::size_t needed = body.size + len;
  if (!body.data || needed + BodyBuffer::kPadding > body.capacity) {
    // Chunked bodies arrive without a known total: grow geometrically,
    // never beyond the configured maximum.
    std::size_t new_size = body.data ? (body.capacity - BodyBuffer::kPadding) * 2 : 4096;
    new_size = std::max(new_size, needed);
    new_size = std::min(new_size, limits_.max_body_bytes);
    BodyBuffer grown = BodyBuffer::allocate(new_size);
    if (body.size > 0) std::memcpy(grown.data.get(), body.data.get(), body.size);
    grown.size = body.size;
    body = std::move(grown);
  }
  std::memcpy(body.data.get() + body.size, at, len);
  body.size = needed;
  // simdjson reads up to kPadding bytes past `size`. For a chunked body that
  // grew geometrically those bytes are not the zeroed padding at the end of
  // the allocation, so keep the bytes right after the data defined.
  const std::size_t tail = std::min(BodyBuffer::kPadding, body.capacity - body.size);
  std::memset(body.data.get() + body.size, 0, tail);
  return true;
}

// ---- llhttp callbacks -------------------------------------------------------

int HttpParser::on_message_begin(llhttp_t* p) noexcept {
  HttpParser& s = self(p);
  s.started_ = true;
  return 0;
}

int HttpParser::on_url(llhttp_t* p, const char* at, std::size_t len) noexcept {
  HttpParser& s = self(p);
  s.line_bytes_ += len;
  if (s.line_bytes_ > s.limits_.max_request_line_bytes) {
    return s.fail(ParseErrorKind::Limit, 414, "request line too long");
  }
  s.current_.target.append(at, len);
  return 0;
}

int HttpParser::on_url_complete(llhttp_t* p) noexcept {
  HttpParser& s = self(p);
  const auto method = static_cast<llhttp_method_t>(p->method);
  if (!method_allowed(method)) return s.fail(ParseErrorKind::Framing, 405, "method not supported");
  s.current_.method = llhttp_method_name(method);
  if (s.current_.target.empty() || s.current_.target.front() != '/') {
    return s.fail(ParseErrorKind::Framing, 400, "request-target must be an absolute path");
  }
  return 0;
}

int HttpParser::on_header_field(llhttp_t* p, const char* at, std::size_t len) noexcept {
  HttpParser& s = self(p);
  s.header_bytes_ += len;
  if (s.header_bytes_ > s.limits_.max_header_bytes) return s.fail(ParseErrorKind::Limit, 431, "headers too large");
  if (s.field_.size() + len > s.limits_.max_header_field_bytes) {
    return s.fail(ParseErrorKind::Limit, 431, "header name too long");
  }
  s.field_.append(at, len);
  return 0;
}

int HttpParser::on_header_field_complete(llhttp_t* p) noexcept {
  HttpParser& s = self(p);
  if (s.current_.headers.size() >= s.limits_.max_headers) {
    return s.fail(ParseErrorKind::Limit, 431, "too many headers");
  }
  s.field_ = lowercase_ascii(s.field_);
  return 0;
}

int HttpParser::on_header_value(llhttp_t* p, const char* at, std::size_t len) noexcept {
  HttpParser& s = self(p);
  s.header_bytes_ += len;
  if (s.header_bytes_ > s.limits_.max_header_bytes) return s.fail(ParseErrorKind::Limit, 431, "headers too large");
  if (s.value_.size() + len > s.limits_.max_header_field_bytes) {
    return s.fail(ParseErrorKind::Limit, 431, "header value too long");
  }
  s.value_.append(at, len);
  return 0;
}

void HttpParser::note_header(const std::string& name, const std::string& value) noexcept {
  if (name == "content-length") {
    ++content_length_headers_;
  } else if (name == "transfer-encoding") {
    ++transfer_encoding_headers_;
    transfer_encoding_ = lowercase_ascii(trim_ows(value));
  } else if (name == "host") {
    has_host_ = true;
  } else if (name == "content-type") {
    std::string_view v = trim_ows(value);
    const auto semi = v.find(';');
    if (semi != std::string_view::npos) v = trim_ows(v.substr(0, semi));
    current_.media_type = lowercase_ascii(v);
  } else if (name == "expect") {
    if (iequals(trim_ows(value), "100-continue")) current_.expect_continue = true;
  }
}

int HttpParser::on_header_value_complete(llhttp_t* p) noexcept {
  HttpParser& s = self(p);
  if (has_ctl_or_nul(s.field_) || has_ctl_or_nul(s.value_)) {
    return s.fail(ParseErrorKind::Framing, 400, "control character in header");
  }
  s.note_header(s.field_, s.value_);
  s.current_.headers.push_back(Header{std::move(s.field_), std::move(s.value_)});
  s.field_.clear();
  s.value_.clear();
  return 0;
}

int HttpParser::on_headers_complete(llhttp_t* p) noexcept {
  HttpParser& s = self(p);
  s.current_.http_major = p->http_major;
  s.current_.http_minor = p->http_minor;
  if (p->http_major != 1 || p->http_minor > 1) {
    return s.fail(ParseErrorKind::Framing, 505, "unsupported HTTP version");
  }
  if (p->http_minor == 1 && !s.has_host_) return s.fail(ParseErrorKind::Framing, 400, "missing Host header");

  // Request-smuggling rules (RFC 9112 §6.1/§6.3): a message may carry
  // Transfer-Encoding or Content-Length, never both; each at most once;
  // Transfer-Encoding must be exactly "chunked". Repeated Transfer-Encoding
  // lines combine into one list ("gzip, chunked"), which is never exactly
  // "chunked", so a repeat is rejected rather than judged by its last line.
  if (s.transfer_encoding_headers_ > 0 && s.content_length_headers_ > 0) {
    return s.fail(ParseErrorKind::Smuggling, 400, "Transfer-Encoding with Content-Length");
  }
  if (s.content_length_headers_ > 1) return s.fail(ParseErrorKind::Smuggling, 400, "duplicate Content-Length");
  if (s.transfer_encoding_headers_ > 1) return s.fail(ParseErrorKind::Smuggling, 400, "duplicate Transfer-Encoding");
  if (s.transfer_encoding_headers_ > 0 && s.transfer_encoding_ != "chunked") {
    return s.fail(ParseErrorKind::Smuggling, 400, "unsupported Transfer-Encoding");
  }
  if (p->flags & F_UPGRADE) return s.fail(ParseErrorKind::Framing, 400, "protocol upgrade not supported");

  if (p->flags & F_CONTENT_LENGTH) {
    const std::uint64_t declared = p->content_length;
    if (declared > s.limits_.max_body_bytes) return s.fail(ParseErrorKind::Limit, 413, "body too large");
    if (declared > 0) {
      if (!s.reserve(static_cast<std::size_t>(declared))) {
        return s.fail(ParseErrorKind::Limit, 503, "body buffer budget exhausted");
      }
      s.current_.body = BodyBuffer::allocate(static_cast<std::size_t>(declared));
    }
  }
  s.headers_complete_ = true;
  return 0;
}

int HttpParser::on_chunk_header(llhttp_t* p) noexcept {
  HttpParser& s = self(p);
  const std::uint64_t chunk = p->content_length;
  if (chunk > s.limits_.max_body_bytes - s.current_.body.size) {
    return s.fail(ParseErrorKind::Limit, 413, "body too large");
  }
  if (chunk > 0 && !s.reserve(static_cast<std::size_t>(chunk))) {
    return s.fail(ParseErrorKind::Limit, 503, "body buffer budget exhausted");
  }
  return 0;
}

int HttpParser::on_body(llhttp_t* p, const char* at, std::size_t len) noexcept {
  HttpParser& s = self(p);
  if (!s.append_body(at, len)) return s.fail(ParseErrorKind::Limit, 413, "body too large");
  return 0;
}

int HttpParser::on_message_complete(llhttp_t* p) noexcept {
  HttpParser& s = self(p);
  s.current_.keep_alive = llhttp_should_keep_alive(p) != 0;
  s.complete_ = true;
  // Stop here so bytes of a pipelined next request are not consumed until
  // the current response has been written.
  return HPE_PAUSED;
}

}  // namespace pulsehook::ingress
