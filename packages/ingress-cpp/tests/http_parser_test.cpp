#include <doctest/doctest.h>

#include <string>
#include <string_view>

#include "core/http_parser.hpp"

using namespace pulsehook::ingress;

namespace {

struct Outcome {
  FeedStatus status;
  std::size_t consumed;
  ParseError error;
  ParsedRequest request;
};

// Feeds the whole input in `chunk` sized pieces, mimicking arbitrary TCP
// segmentation, and returns the first terminal outcome.
Outcome run(std::string_view input, const Limits& limits = Limits{}, std::size_t chunk = 0) {
  HttpParser parser(limits);
  std::size_t offset = 0;
  const std::size_t step = chunk == 0 ? input.size() : chunk;
  while (offset < input.size()) {
    const std::size_t n = std::min(step, input.size() - offset);
    const FeedResult r = parser.feed(input.data() + offset, n);
    if (r.status == FeedStatus::Complete) {
      return {r.status, offset + r.consumed, parser.error(), parser.take_request()};
    }
    if (r.status == FeedStatus::Error) return {r.status, offset, parser.error(), ParsedRequest{}};
    offset += r.consumed;
  }
  return {FeedStatus::NeedMore, offset, parser.error(), ParsedRequest{}};
}

const std::string kPost =
    "POST /api/v1/webhooks/ingest/t1?source=s1 HTTP/1.1\r\n"
    "Host: gw.example.com\r\n"
    "Content-Type: application/json; charset=utf-8\r\n"
    "X-PulseHook-Signature: sha256=abc\r\n"
    "Content-Length: 13\r\n"
    "\r\n"
    "{\"hello\":\"w\"}";

}  // namespace

TEST_CASE("parses a complete POST with Content-Length, any segmentation") {
  for (std::size_t chunk : {std::size_t{0}, std::size_t{1}, std::size_t{7}, std::size_t{64}}) {
    CAPTURE(chunk);
    const Outcome o = run(kPost, Limits{}, chunk);
    REQUIRE(o.status == FeedStatus::Complete);
    CHECK(o.consumed == kPost.size());
    CHECK(o.request.method == "POST");
    CHECK(o.request.target == "/api/v1/webhooks/ingest/t1?source=s1");
    CHECK(o.request.http_minor == 1);
    CHECK(o.request.keep_alive);
    CHECK(o.request.media_type == "application/json");
    CHECK(o.request.body.view() == "{\"hello\":\"w\"}");
    CHECK(o.request.body.capacity >= o.request.body.size + BodyBuffer::kPadding);
    REQUIRE(o.request.header("x-pulsehook-signature") != nullptr);
    CHECK(*o.request.header("x-pulsehook-signature") == "sha256=abc");
    CHECK(o.request.headers.size() == 4);
  }
}

TEST_CASE("does not consume bytes of a pipelined second request") {
  const std::string two = kPost + "GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n";
  HttpParser parser{Limits{}};
  const FeedResult r1 = parser.feed(two.data(), two.size());
  REQUIRE(r1.status == FeedStatus::Complete);
  CHECK(r1.consumed == kPost.size());
  const ParsedRequest first = parser.take_request();
  CHECK(first.method == "POST");
  // The remainder parses as an independent message on the same parser.
  const FeedResult r2 = parser.feed(two.data() + r1.consumed, two.size() - r1.consumed);
  REQUIRE(r2.status == FeedStatus::Complete);
  const ParsedRequest second = parser.take_request();
  CHECK(second.method == "GET");
  CHECK(second.target == "/healthz");
  CHECK(second.body.empty());
}

TEST_CASE("chunked bodies are de-chunked into one contiguous buffer") {
  const std::string req =
      "POST /api/v1/webhooks/ingest/t HTTP/1.1\r\nHost: h\r\nTransfer-Encoding: chunked\r\n\r\n"
      "5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n";
  const Outcome o = run(req, Limits{}, 3);
  REQUIRE(o.status == FeedStatus::Complete);
  CHECK(o.request.body.view() == "hello world");
  CHECK(o.consumed == req.size());
}

TEST_CASE("Expect: 100-continue and Connection: close are reported") {
  const std::string req =
      "POST /x HTTP/1.1\r\nHost: h\r\nExpect: 100-continue\r\nConnection: close\r\nContent-Length: 2\r\n\r\nok";
  const Outcome o = run(req);
  REQUIRE(o.status == FeedStatus::Complete);
  CHECK(o.request.expect_continue);
  CHECK_FALSE(o.request.keep_alive);
}

TEST_CASE("HTTP/1.0 without Host is accepted and defaults to close") {
  const Outcome o = run("GET /healthz HTTP/1.0\r\n\r\n");
  REQUIRE(o.status == FeedStatus::Complete);
  CHECK(o.request.http_minor == 0);
  CHECK_FALSE(o.request.keep_alive);
}

TEST_CASE("request smuggling shapes are rejected with 400") {
  SUBCASE("Transfer-Encoding together with Content-Length") {
    const Outcome o = run(
        "POST /x HTTP/1.1\r\nHost: h\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n");
    REQUIRE(o.status == FeedStatus::Error);
    CHECK(o.error.kind == ParseErrorKind::Smuggling);
    CHECK(o.error.http_status == 400);
  }
  SUBCASE("duplicate Content-Length") {
    const Outcome o = run("POST /x HTTP/1.1\r\nHost: h\r\nContent-Length: 2\r\nContent-Length: 3\r\n\r\nab");
    REQUIRE(o.status == FeedStatus::Error);
    CHECK(o.error.kind == ParseErrorKind::Smuggling);
  }
  SUBCASE("Transfer-Encoding other than exactly chunked") {
    for (const char* te : {"gzip", "chunked, gzip", "gzip, chunked", "xchunked", "chunked;q=1"}) {
      CAPTURE(te);
      const Outcome o = run(std::string("POST /x HTTP/1.1\r\nHost: h\r\nTransfer-Encoding: ") + te + "\r\n\r\n0\r\n\r\n");
      REQUIRE(o.status == FeedStatus::Error);
      CHECK(o.error.http_status == 400);
    }
  }
  SUBCASE("repeated Transfer-Encoding header lines") {
    // RFC 9112 §6.1: repeated lines form one list ("gzip, chunked"), which
    // is not exactly "chunked". Found by the libFuzzer target: only the
    // last line used to be checked.
    for (const char* first : {"gzip", "chunked", "identity", "gziBPOST /x HTTP/1.1"}) {
      CAPTURE(first);
      const Outcome o = run(std::string("POST /x HTTP/1.1\r\nHost: h\r\nTransfer-Encoding: ") + first +
                            "\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n");
      REQUIRE(o.status == FeedStatus::Error);
      CHECK(o.error.kind == ParseErrorKind::Smuggling);
      CHECK(o.error.http_status == 400);
    }
  }
  SUBCASE("obsolete line folding") {
    const Outcome o = run("POST /x HTTP/1.1\r\nHost: h\r\nX-A: 1\r\n  folded\r\nContent-Length: 0\r\n\r\n");
    CHECK(o.status == FeedStatus::Error);
  }
  SUBCASE("bare LF line endings") {
    const Outcome o = run("POST /x HTTP/1.1\nHost: h\nContent-Length: 0\n\n");
    CHECK(o.status == FeedStatus::Error);
  }
  SUBCASE("NUL and control characters in header values") {
    static constexpr char kNul[] = "POST /x HTTP/1.1\r\nHost: h\r\nX-A: a\0b\r\nContent-Length: 0\r\n\r\n";
    const Outcome o = run(std::string(kNul, sizeof(kNul) - 1));
    CHECK(o.status == FeedStatus::Error);
    const Outcome o2 = run("POST /x HTTP/1.1\r\nHost: h\r\nX-A: a\x01b\r\nContent-Length: 0\r\n\r\n");
    CHECK(o2.status == FeedStatus::Error);
  }
  SUBCASE("missing Host on HTTP/1.1") {
    const Outcome o = run("POST /x HTTP/1.1\r\nContent-Length: 0\r\n\r\n");
    REQUIRE(o.status == FeedStatus::Error);
    CHECK(o.error.http_status == 400);
  }
  SUBCASE("unsupported version and upgrade") {
    CHECK(run("GET /healthz HTTP/2.0\r\nHost: h\r\n\r\n").status == FeedStatus::Error);
    CHECK(run("GET /healthz HTTP/1.1\r\nHost: h\r\nConnection: Upgrade\r\nUpgrade: h2c\r\n\r\n").status ==
          FeedStatus::Error);
  }
  SUBCASE("garbage before the request line") {
    CHECK(run("\x16\x03\x01\x02\x00 TLS hello\r\n\r\n").status == FeedStatus::Error);
  }
  SUBCASE("unsupported method") {
    const Outcome o = run("PROPFIND /x HTTP/1.1\r\nHost: h\r\n\r\n");
    REQUIRE(o.status == FeedStatus::Error);
    CHECK(o.error.http_status == 405);
  }
}

TEST_CASE("limits are enforced with the right status codes") {
  Limits limits;
  limits.max_request_line_bytes = 64;
  limits.max_header_bytes = 200;
  limits.max_header_field_bytes = 100;
  limits.max_headers = 3;
  limits.max_body_bytes = 16;

  SUBCASE("request line too long -> 414") {
    const Outcome o = run("GET /" + std::string(100, 'a') + " HTTP/1.1\r\nHost: h\r\n\r\n", limits);
    REQUIRE(o.status == FeedStatus::Error);
    CHECK(o.error.http_status == 414);
    CHECK(o.error.kind == ParseErrorKind::Limit);
  }
  SUBCASE("too many headers -> 431") {
    const Outcome o = run("GET /h HTTP/1.1\r\nHost: h\r\nA: 1\r\nB: 2\r\nC: 3\r\n\r\n", limits);
    REQUIRE(o.status == FeedStatus::Error);
    CHECK(o.error.http_status == 431);
  }
  SUBCASE("single header value too long -> 431") {
    const Outcome o = run("GET /h HTTP/1.1\r\nHost: h\r\nA: " + std::string(150, 'v') + "\r\n\r\n", limits);
    REQUIRE(o.status == FeedStatus::Error);
    CHECK(o.error.http_status == 431);
  }
  SUBCASE("header section too large -> 431") {
    std::string req = "GET /h HTTP/1.1\r\nHost: h\r\n";
    req += "A: " + std::string(90, 'a') + "\r\nB: " + std::string(90, 'b') + "\r\nC: " + std::string(90, 'c') + "\r\n\r\n";
    const Outcome o = run(req, limits);
    REQUIRE(o.status == FeedStatus::Error);
    CHECK(o.error.http_status == 431);
  }
  SUBCASE("Content-Length above the body limit -> 413 before any body byte") {
    const std::string headers = "POST /x HTTP/1.1\r\nHost: h\r\nContent-Length: 17\r\n\r\n";
    HttpParser parser(limits);
    const FeedResult r = parser.feed(headers.data(), headers.size());
    REQUIRE(r.status == FeedStatus::Error);
    CHECK(parser.error().http_status == 413);
    CHECK(parser.error().kind == ParseErrorKind::Limit);
  }
  SUBCASE("Content-Length exactly at the limit is accepted") {
    const Outcome o = run("POST /x HTTP/1.1\r\nHost: h\r\nContent-Length: 16\r\n\r\n0123456789abcdef", limits);
    REQUIRE(o.status == FeedStatus::Complete);
    CHECK(o.request.body.size == 16);
  }
  SUBCASE("chunked total above the limit -> 413 at the offending chunk header") {
    const Outcome o = run(
        "POST /x HTTP/1.1\r\nHost: h\r\nTransfer-Encoding: chunked\r\n\r\n"
        "a\r\n0123456789\r\na\r\n0123456789\r\n0\r\n\r\n",
        limits);
    REQUIRE(o.status == FeedStatus::Error);
    CHECK(o.error.http_status == 413);
  }
}

TEST_CASE("a parser in error state stays in error state until reset") {
  HttpParser parser{Limits{}};
  const std::string bad = "NOPE\r\n\r\n";
  CHECK(parser.feed(bad.data(), bad.size()).status == FeedStatus::Error);
  CHECK(parser.feed(kPost.data(), kPost.size()).status == FeedStatus::Error);
  parser.reset();
  CHECK(parser.feed(kPost.data(), kPost.size()).status == FeedStatus::Complete);
}

TEST_CASE("headers_complete reflects progress for header-timeout accounting") {
  HttpParser parser{Limits{}};
  const std::string head = "POST /x HTTP/1.1\r\nHost: h\r\nContent-Length: 4\r\n\r\n";
  CHECK_FALSE(parser.message_started());
  CHECK(parser.feed(head.data(), 5).status == FeedStatus::NeedMore);
  CHECK(parser.message_started());
  CHECK_FALSE(parser.headers_complete());
  CHECK(parser.feed(head.data() + 5, head.size() - 5).status == FeedStatus::NeedMore);
  CHECK(parser.headers_complete());
  CHECK(parser.feed("body", 4).status == FeedStatus::Complete);
}

TEST_CASE("body admission is consulted before the body is buffered") {
  struct Ctx {
    std::size_t budget;
    std::size_t asked = 0;
  } ctx{10};
  HttpParser parser{Limits{}};
  parser.set_admission(
      [](void* c, std::size_t n) noexcept {
        auto* x = static_cast<Ctx*>(c);
        x->asked += n;
        return n <= x->budget;
      },
      &ctx);

  SUBCASE("Content-Length over budget -> 503 with no body bytes consumed") {
    const std::string head = "POST /x HTTP/1.1\r\nHost: h\r\nContent-Length: 11\r\n\r\n";
    const FeedResult r = parser.feed(head.data(), head.size());
    REQUIRE(r.status == FeedStatus::Error);
    CHECK(parser.error().http_status == 503);
    CHECK(ctx.asked == 11);
    CHECK(parser.reserved_bytes() == 0);
  }
  SUBCASE("within budget -> reservation travels with the request") {
    const std::string req = "POST /x HTTP/1.1\r\nHost: h\r\nContent-Length: 4\r\n\r\nbody";
    const FeedResult r = parser.feed(req.data(), req.size());
    REQUIRE(r.status == FeedStatus::Complete);
    CHECK(parser.reserved_bytes() == 4);
    const ParsedRequest pr = parser.take_request();
    CHECK(pr.reserved_bytes == 4);
    CHECK(parser.reserved_bytes() == 0);
  }
  SUBCASE("chunked: each chunk is admitted, the total is what is reserved") {
    const std::string req = "POST /x HTTP/1.1\r\nHost: h\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n7\r\ndefghij\r\n0\r\n\r\n";
    const FeedResult r = parser.feed(req.data(), req.size());
    REQUIRE(r.status == FeedStatus::Complete);
    CHECK(parser.take_request().reserved_bytes == 10);
  }
  SUBCASE("chunked over budget -> 503 at the offending chunk") {
    const std::string req = "POST /x HTTP/1.1\r\nHost: h\r\nTransfer-Encoding: chunked\r\n\r\n8\r\nabcdefgh\r\nb\r\n";
    const FeedResult r = parser.feed(req.data(), req.size());
    REQUIRE(r.status == FeedStatus::Error);
    CHECK(parser.error().http_status == 503);
  }
}
