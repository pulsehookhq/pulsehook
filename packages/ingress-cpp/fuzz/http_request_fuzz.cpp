// libFuzzer target for the native input path: HTTP/1.1 framing (llhttp in
// strict mode plus our smuggling rules and limits), routing, the
// Content-Type contract and JSON inspection. Built by the `fuzz` preset with
// clang, libFuzzer, ASan and UBSan; see the CI `fuzz` job.
//
// Input layout: byte 0 seeds the segmentation pattern, the rest is the byte
// stream a client would send on one connection. Every input is parsed twice,
// once in a single feed and once split into pseudo-random segments, and both
// runs must accept exactly the same messages: TCP segmentation must never
// change how a message is framed.
// Every accepted message must also satisfy the framing and limit invariants
// below; any violation aborts, which libFuzzer reports as a crash.

#include <charconv>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <string_view>
#include <vector>

#include "core/http_parser.hpp"
#include "core/json_inspector.hpp"
#include "core/router.hpp"

using namespace pulsehook::ingress;

namespace {

// Small limits, so the fuzzer reaches every limit path with short inputs.
Limits fuzz_limits() {
  Limits l;
  l.max_request_line_bytes = 256;
  l.max_header_bytes = 1024;
  l.max_header_field_bytes = 256;
  l.max_headers = 16;
  l.max_body_bytes = 4096;
  return l;
}

const Limits kLimits = fuzz_limits();

[[noreturn]] void violation(const char* what) {
  std::fprintf(stderr, "invariant violated: %s\n", what);
  std::abort();
}

void require(bool ok, const char* what) {
  if (!ok) violation(what);
}

std::string_view trim_ows(std::string_view v) {
  while (!v.empty() && (v.front() == ' ' || v.front() == '\t')) v.remove_prefix(1);
  while (!v.empty() && (v.back() == ' ' || v.back() == '\t')) v.remove_suffix(1);
  return v;
}

bool has_ctl_or_nul(std::string_view v) {
  for (const char c : v) {
    const auto u = static_cast<unsigned char>(c);
    if (u == 0 || (u < 0x20 && u != '\t') || u == 0x7f) return true;
  }
  return false;
}

bool has_upper(std::string_view v) {
  for (const char c : v) {
    if (c >= 'A' && c <= 'Z') return true;
  }
  return false;
}

// What an accepted message looks like to the rest of the ingress.
struct Accepted {
  std::string method;
  std::string target;
  unsigned http_minor = 0;
  std::vector<std::pair<std::string, std::string>> headers;
  std::string body;
  std::string media_type;
  bool keep_alive = false;
  bool expect_continue = false;

  bool operator==(const Accepted&) const = default;
};

struct Outcome {
  std::vector<Accepted> accepted;
  FeedStatus last = FeedStatus::NeedMore;
  // Not compared across segmentations: llhttp hands over a span (URL,
  // header name/value) only when it ends or the input buffer does, so for a
  // message with several defects (say, an over-long target that also
  // contains a NUL) segmentation decides which one is seen first: 414 in
  // small segments, 400 in one feed. Either way the message is rejected.
  int error_status = 0;
  const char* error_reason = nullptr;
};

// The segmentation-independent part: what is accepted, and whether the
// stream ends rejected, complete or waiting for more bytes.
bool same_framing(const Outcome& a, const Outcome& b) { return a.accepted == b.accepted && a.last == b.last; }

const char* status_name(FeedStatus s) {
  switch (s) {
    case FeedStatus::NeedMore: return "need-more";
    case FeedStatus::Complete: return "complete";
    case FeedStatus::Error: return "error";
  }
  return "?";
}

void describe(const char* label, const Outcome& o) {
  std::fprintf(stderr, "%s: accepted=%zu last=%s error=%d (%s)\n", label, o.accepted.size(), status_name(o.last),
               o.error_status, o.error_reason != nullptr ? o.error_reason : "-");
  for (const Accepted& a : o.accepted) {
    std::fprintf(stderr, "  %s %s body=%zu bytes headers=%zu\n", a.method.c_str(), a.target.c_str(), a.body.size(),
                 a.headers.size());
  }
}

void check_accepted(const ParsedRequest& req, JsonInspector& inspector) {
  require(!req.method.empty(), "accepted request has no method");
  require(!req.target.empty() && req.target.front() == '/', "request-target is not an absolute path");
  require(req.target.size() <= kLimits.max_request_line_bytes, "request line limit exceeded");
  require(req.http_major == 1 && req.http_minor <= 1, "unsupported HTTP version accepted");
  require(req.headers.size() <= kLimits.max_headers, "header count limit exceeded");

  std::size_t header_bytes = 0;
  unsigned content_lengths = 0;
  const std::string* transfer_encoding = nullptr;
  const std::string* content_length = nullptr;
  bool has_host = false;
  for (const Header& h : req.headers) {
    require(h.name.size() <= kLimits.max_header_field_bytes, "header name limit exceeded");
    require(h.value.size() <= kLimits.max_header_field_bytes, "header value limit exceeded");
    require(!has_upper(h.name), "header name not lowercased");
    require(!has_ctl_or_nul(h.name) && !has_ctl_or_nul(h.value), "control character in accepted header");
    header_bytes += h.name.size() + h.value.size();
    if (h.name == "content-length") {
      ++content_lengths;
      content_length = &h.value;
    } else if (h.name == "transfer-encoding") {
      require(transfer_encoding == nullptr, "repeated Transfer-Encoding accepted");
      transfer_encoding = &h.value;
    } else if (h.name == "host") {
      has_host = true;
    }
  }
  require(header_bytes <= kLimits.max_header_bytes, "header bytes limit exceeded");
  if (req.http_minor == 1) require(has_host, "HTTP/1.1 request without Host accepted");

  // Request smuggling (RFC 9112 §6.1, §6.3): exactly one framing method.
  require(content_lengths <= 1, "duplicate Content-Length accepted");
  require(!(content_lengths == 1 && transfer_encoding != nullptr), "Transfer-Encoding with Content-Length accepted");
  if (transfer_encoding != nullptr) {
    std::string te(trim_ows(*transfer_encoding));
    for (char& c : te) {
      if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
    }
    require(te == "chunked", "Transfer-Encoding other than chunked accepted");
  }
  if (content_length != nullptr) {
    const std::string_view v = trim_ows(*content_length);
    std::uint64_t declared = 0;
    const auto [end, ec] = std::from_chars(v.data(), v.data() + v.size(), declared);
    require(ec == std::errc{} && end == v.data() + v.size(), "non-numeric Content-Length accepted");
    require(req.body.size == declared, "body length differs from Content-Length");
  }

  // Body and buffer accounting (ADR-005).
  require(req.body.size <= kLimits.max_body_bytes, "body limit exceeded");
  require(req.reserved_bytes == req.body.size, "reserved bytes differ from body size");
  if (req.body.size > 0) {
    require(req.body.data != nullptr && req.body.capacity >= req.body.size + BodyBuffer::kPadding,
            "body buffer lacks simdjson padding");
  }

  require(!has_upper(req.media_type) && req.media_type.find(';') == std::string::npos,
          "media type not normalized");

  const RouteMatch route = match_route(req.method, req.target);
  if (route.kind == RouteKind::Ingest) {
    require(is_valid_id(route.tenant_id), "invalid tenant id routed");
    require(route.source_id.empty() || is_valid_id(route.source_id), "invalid source id routed");
  }

  if (classify_media_type(req.media_type) == BodyContract::Json && !req.body.empty()) {
    const JsonInspection j = inspector.inspect(req.body);
    if (!j.valid) require(!j.error.empty(), "invalid JSON without an error name");
    if (j.has_id) require(!j.id.empty() && j.id.size() <= 256, "id hint out of bounds");
    if (j.has_type) require(!j.type.empty() && j.type.size() <= 256, "type hint out of bounds");
  }
}

// Feeds `input` to a fresh parser, `segment` bytes at a time (0 = everything
// that is left), the way the connection layer does: after Complete the
// unconsumed bytes are fed again for the next message.
template <typename NextSegment>
Outcome parse(std::string_view input, NextSegment segment, JsonInspector& inspector) {
  Outcome out;
  HttpParser parser(kLimits);
  std::size_t offset = 0;
  while (offset < input.size()) {
    const std::size_t remaining = input.size() - offset;
    std::size_t n = segment();
    if (n == 0 || n > remaining) n = remaining;
    const FeedResult r = parser.feed(input.data() + offset, n);
    out.last = r.status;
    require(r.consumed <= n, "parser consumed more than it was given");
    if (r.status == FeedStatus::Error) {
      const ParseError& e = parser.error();
      require(e.reason != nullptr, "error without a reason");
      const int s = e.http_status;
      require(s == 400 || s == 405 || s == 413 || s == 414 || s == 431 || s == 503 || s == 505,
              "unexpected error status");
      out.error_status = s;
      out.error_reason = e.reason;
      require(parser.feed(input.data() + offset, n).status == FeedStatus::Error, "parser recovered after an error");
      break;
    }
    if (r.status == FeedStatus::NeedMore) require(r.consumed == n, "NeedMore without consuming the input");
    offset += r.consumed;
    if (r.status == FeedStatus::Complete) {
      ParsedRequest req = parser.take_request();
      check_accepted(req, inspector);
      Accepted a{req.method, req.target, req.http_minor, {}, std::string(req.body.view()),
                 req.media_type, req.keep_alive, req.expect_continue};
      for (const Header& h : req.headers) a.headers.emplace_back(h.name, h.value);
      out.accepted.push_back(std::move(a));
    }
  }

  // reset() must return the parser to a clean state whatever happened above.
  parser.reset();
  static constexpr std::string_view kValid = "GET /healthz HTTP/1.1\r\nHost: h\r\n\r\n";
  const FeedResult r = parser.feed(kValid.data(), kValid.size());
  require(r.status == FeedStatus::Complete && r.consumed == kValid.size(), "reset() left the parser dirty");
  return out;
}

}  // namespace

extern "C" int LLVMFuzzerTestOneInput(const std::uint8_t* data, std::size_t size) {
  if (size < 1) return 0;
  static JsonInspector inspector(kLimits.max_body_bytes);

  std::uint32_t state = 0x9E3779B9u ^ data[0];
  const std::string_view input(reinterpret_cast<const char*>(data + 1), size - 1);

  const Outcome whole = parse(input, [] { return std::size_t{0}; }, inspector);
  const Outcome segmented = parse(
      input,
      [&state] {
        // xorshift32: segments of 1..16 bytes, reproducible from byte 0.
        state ^= state << 13;
        state ^= state >> 17;
        state ^= state << 5;
        return std::size_t{1} + (state & 15u);
      },
      inspector);
  if (!same_framing(whole, segmented)) {
    describe("single feed", whole);
    describe("segmented", segmented);
    violation("segmentation changed what was accepted");
  }
  return 0;
}
