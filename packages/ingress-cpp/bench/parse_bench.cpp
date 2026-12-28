// Native microbenchmarks for docs/performance.md: llhttp framing of
// representative webhook requests and simdjson validate+extract, measured
// per operation with CLOCK_MONOTONIC and reported as p50/p95/p99/p99.9 with
// sample counts. No Node, no sockets: this isolates the parsing layers.
//
//   cmake --preset bench && cmake --build --preset bench && ./build/bench/ingress_bench [--json]
#include <algorithm>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

#include "core/http_parser.hpp"
#include "core/json_inspector.hpp"
#include "core/limits.hpp"
#include "core/router.hpp"

using namespace pulsehook::ingress;

namespace {

std::string make_json_body(std::size_t target_bytes) {
  std::string body = "{\"id\":\"evt_1NirD82eZvKYlo2CIvbtLWuY\",\"object\":\"event\",\"type\":\"charge.succeeded\","
                     "\"created\":1700000000,\"livemode\":false,\"data\":{\"object\":{\"id\":\"ch_3\",\"amount\":2000,"
                     "\"currency\":\"usd\",\"metadata\":{\"order_id\":\"6735\"},\"items\":[";
  bool first = true;
  while (body.size() + 96 < target_bytes) {
    if (!first) body += ',';
    first = false;
    body += "{\"sku\":\"SKU-0001\",\"qty\":3,\"price\":12.5,\"desc\":\"Widget \\\"deluxe\\\" \\u00e9dition\",\"tags\":[\"a\",\"b\"]}";
  }
  body += "]}}}";
  return body;
}

std::string make_request(const std::string& body) {
  return "POST /api/v1/webhooks/ingest/tenant_7f3a?source=stripe_prod HTTP/1.1\r\n"
         "Host: hooks.example.com\r\n"
         "User-Agent: Stripe/1.0 (+https://stripe.com/docs/webhooks)\r\n"
         "Content-Type: application/json; charset=utf-8\r\n"
         "Accept: */*; q=0.5, application/xml\r\n"
         "Cache-Control: no-cache\r\n"
         "Stripe-Signature: t=1700000000,v1=5257a869e7ecebeda32affa62cdca3fa51cad7e77a0e56ff536d0ce8e108d8bd,"
         "v0=6ffbb59b2300aae63f272406069a9788598b792a944a07aba816edb039989a39\r\n"
         "X-Request-Id: 3f0c1a2b-1c9d-4b6e-9d7a-9b2e4f1a7c55\r\n"
         "Content-Length: " +
         std::to_string(body.size()) + "\r\n\r\n" + body;
}

struct Stats {
  std::size_t samples;
  double p50, p95, p99, p999, mean, max;
};

Stats summarize(std::vector<double>& ns) {
  std::sort(ns.begin(), ns.end());
  auto pct = [&](double p) { return ns[std::min(ns.size() - 1, static_cast<std::size_t>(p * static_cast<double>(ns.size())))]; };
  double sum = 0;
  for (const double v : ns) sum += v;
  return Stats{ns.size(), pct(0.50), pct(0.95), pct(0.99), pct(0.999), sum / static_cast<double>(ns.size()), ns.back()};
}

double now_ns() {
  return static_cast<double>(
      std::chrono::duration_cast<std::chrono::nanoseconds>(std::chrono::steady_clock::now().time_since_epoch()).count());
}

bool g_json = false;

void report(const char* name, std::size_t bytes, Stats s) {
  const double mb_s = (static_cast<double>(bytes) / (s.p50 / 1e9)) / (1024.0 * 1024.0);
  if (g_json) {
    std::printf("{\"name\":\"%s\",\"bytes\":%zu,\"samples\":%zu,\"p50_ns\":%.0f,\"p95_ns\":%.0f,\"p99_ns\":%.0f,"
                "\"p999_ns\":%.0f,\"mean_ns\":%.0f,\"max_ns\":%.0f,\"mib_per_s_at_p50\":%.1f}\n",
                name, bytes, s.samples, s.p50, s.p95, s.p99, s.p999, s.mean, s.max, mb_s);
  } else {
    std::printf("%-44s %8zu B  n=%-7zu p50 %9.0f ns  p95 %9.0f  p99 %9.0f  p99.9 %9.0f  (%.0f MiB/s @p50)\n", name, bytes,
                s.samples, s.p50, s.p95, s.p99, s.p999, mb_s);
  }
}

// Whole request in one feed: what a small webhook looks like after the
// kernel hands over a full segment.
void bench_parse_whole(const std::string& request, std::size_t iterations, const char* name) {
  Limits limits;
  limits.max_body_bytes = 4 * 1024 * 1024;
  HttpParser parser(limits);
  std::vector<double> ns;
  ns.reserve(iterations);
  std::size_t checksum = 0;
  for (std::size_t i = 0; i < iterations; ++i) {
    const double t0 = now_ns();
    const FeedResult r = parser.feed(request.data(), request.size());
    if (r.status != FeedStatus::Complete) {
      std::fprintf(stderr, "unexpected parse status\n");
      std::exit(1);
    }
    ParsedRequest req = parser.take_request();
    checksum += req.body.size + req.headers.size();
    ns.push_back(now_ns() - t0);
  }
  if (checksum == 0) std::exit(2);
  report(name, request.size(), summarize(ns));
}

// Segmented: 1460-byte chunks (typical MSS) to include per-call overhead.
void bench_parse_segmented(const std::string& request, std::size_t iterations, const char* name) {
  Limits limits;
  limits.max_body_bytes = 4 * 1024 * 1024;
  HttpParser parser(limits);
  constexpr std::size_t kSegment = 1460;
  std::vector<double> ns;
  ns.reserve(iterations);
  for (std::size_t i = 0; i < iterations; ++i) {
    const double t0 = now_ns();
    std::size_t off = 0;
    FeedResult r{FeedStatus::NeedMore, 0};
    while (off < request.size()) {
      const std::size_t len = std::min(kSegment, request.size() - off);
      r = parser.feed(request.data() + off, len);
      off += len;
      if (r.status == FeedStatus::Error) std::exit(3);
    }
    if (r.status != FeedStatus::Complete) std::exit(4);
    ParsedRequest req = parser.take_request();
    ns.push_back(now_ns() - t0);
    if (req.body.size != request.size() - request.find("\r\n\r\n") - 4) std::exit(5);
  }
  report(name, request.size(), summarize(ns));
}

void bench_json(const std::string& body, std::size_t iterations, const char* name) {
  JsonInspector inspector(4 * 1024 * 1024);
  BodyBuffer buf = BodyBuffer::allocate(body.size());
  std::memcpy(buf.begin(), body.data(), body.size());
  buf.size = body.size();
  std::vector<double> ns;
  ns.reserve(iterations);
  for (std::size_t i = 0; i < iterations; ++i) {
    const double t0 = now_ns();
    const JsonInspection j = inspector.inspect(buf);
    ns.push_back(now_ns() - t0);
    if (!j.valid || !j.has_id) std::exit(6);
  }
  report(name, body.size(), summarize(ns));
}

void bench_route(std::size_t iterations) {
  std::vector<double> ns;
  ns.reserve(iterations);
  std::size_t ok = 0;
  for (std::size_t i = 0; i < iterations; ++i) {
    const double t0 = now_ns();
    const RouteMatch m = match_route("POST", "/api/v1/webhooks/ingest/tenant_7f3a?source=stripe_prod");
    ns.push_back(now_ns() - t0);
    if (m.kind == RouteKind::Ingest) ++ok;
  }
  if (ok != iterations) std::exit(7);
  report("router: match ingest route", 58, summarize(ns));
}

}  // namespace

int main(int argc, char** argv) {
  for (int i = 1; i < argc; ++i) {
    if (std::strcmp(argv[i], "--json") == 0) g_json = true;
  }
  struct Case {
    const char* label;
    std::size_t bytes;
    std::size_t iterations;
  };
  const Case cases[] = {{"1KiB", 1024, 200'000}, {"16KiB", 16 * 1024, 30'000}, {"256KiB", 256 * 1024, 2'000}};

  if (!g_json) std::printf("PulseHook native ingress microbenchmarks (single thread, %s)\n\n", __VERSION__);
  bench_route(1'000'000);
  for (const Case& c : cases) {
    const std::string body = make_json_body(c.bytes);
    const std::string request = make_request(body);
    std::string name;
    name = std::string("llhttp: full request, one feed (") + c.label + ")";
    bench_parse_whole(request, c.iterations, name.c_str());
    name = std::string("llhttp: full request, 1460 B segments (") + c.label + ")";
    bench_parse_segmented(request, c.iterations, name.c_str());
    name = std::string("simdjson: validate + id/type hints (") + c.label + ")";
    bench_json(body, c.iterations, name.c_str());
  }
  return 0;
}
