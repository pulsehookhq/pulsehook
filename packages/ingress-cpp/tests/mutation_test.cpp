#include <doctest/doctest.h>

#include <algorithm>
#include <cstdint>
#include <random>
#include <string>

#include "core/http_parser.hpp"
#include "core/json_inspector.hpp"
#include "core/router.hpp"

using namespace pulsehook::ingress;

// Seeded, deterministic mutation fuzzing of the whole native input path:
// random byte flips / inserts / deletes / truncations of a valid request,
// fed in random-sized chunks. The invariants are that nothing crashes
// (ASan/UBSan presets turn memory errors into failures), every outcome is
// one of the three defined statuses, and any *accepted* request still
// satisfies the configured limits. libFuzzer needs clang, which is not
// available here; this is the deterministic, always-on substitute.

namespace {

const std::string kBase =
    "POST /api/v1/webhooks/ingest/tenant-1?source=src-1 HTTP/1.1\r\n"
    "Host: gw.example.com\r\n"
    "Content-Type: application/json\r\n"
    "X-PulseHook-Signature: sha256=0123456789abcdef\r\n"
    "Transfer-Encoding: chunked\r\n"
    "\r\n"
    "1c\r\n{\"id\":\"evt_1\",\"type\":\"t.x\"}\r\n0\r\n\r\n";

std::string mutate(std::string s, std::mt19937& rng) {
  std::uniform_int_distribution<int> ops(1, 4);
  const int count = ops(rng);
  for (int i = 0; i < count; ++i) {
    if (s.empty()) break;
    std::uniform_int_distribution<std::size_t> pos(0, s.size() - 1);
    std::uniform_int_distribution<int> byte(0, 255);
    switch (ops(rng)) {
      case 1:
        s[pos(rng)] = static_cast<char>(byte(rng));
        break;
      case 2:
        s.insert(s.begin() + static_cast<std::ptrdiff_t>(pos(rng)), static_cast<char>(byte(rng)));
        break;
      case 3:
        s.erase(pos(rng), 1);
        break;
      default:
        s.resize(pos(rng));
        break;
    }
  }
  return s;
}

}  // namespace

TEST_CASE("mutated requests never crash the parser, router or JSON inspector") {
  Limits limits;
  limits.max_body_bytes = 256;
  limits.max_header_bytes = 512;
  limits.max_headers = 16;
  JsonInspector inspector(limits.max_body_bytes);

  std::size_t completed = 0, errored = 0, need_more = 0;
  for (std::uint32_t seed = 1; seed <= 3000; ++seed) {
    std::mt19937 rng(seed);
    const std::string input = mutate(kBase, rng);
    HttpParser parser(limits);
    std::uniform_int_distribution<std::size_t> chunk(1, 32);

    std::size_t offset = 0;
    FeedStatus last = FeedStatus::NeedMore;
    while (offset < input.size()) {
      const std::size_t n = std::min(chunk(rng), input.size() - offset);
      const FeedResult r = parser.feed(input.data() + offset, n);
      last = r.status;
      if (r.status == FeedStatus::Error) break;
      offset += r.consumed;
      if (r.status == FeedStatus::Complete) {
        ParsedRequest req = parser.take_request();
        CHECK(req.body.size <= limits.max_body_bytes);
        CHECK(req.headers.size() <= limits.max_headers);
        CHECK_FALSE(req.method.empty());
        const RouteMatch route = match_route(req.method, req.target);
        (void)route;
        if (classify_media_type(req.media_type) == BodyContract::Json && !req.body.empty()) {
          const JsonInspection j = inspector.inspect(req.body);
          if (j.has_id) CHECK(j.id.size() <= 256);
        }
        // Keep going: a second message may follow in the mutated bytes.
      }
    }
    switch (last) {
      case FeedStatus::Complete: ++completed; break;
      case FeedStatus::Error: ++errored; break;
      case FeedStatus::NeedMore: ++need_more; break;
    }
    if (last == FeedStatus::Error) CHECK(parser.error().reason != nullptr);
  }
  // Sanity: the corpus must exercise all three outcomes, otherwise the
  // mutation strategy is too weak to mean anything.
  CHECK(completed > 0);
  CHECK(errored > 0);
  CHECK(need_more > 0);
  MESSAGE("mutation outcomes: complete=" << completed << " error=" << errored << " need_more=" << need_more);
}
