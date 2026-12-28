// Real-socket tests of the protocol driver, run on every available backend.
// They exercise the same code paths the addon uses, with a test sink in
// place of the ThreadSafeFunction.
#include <doctest/doctest.h>

#include <arpa/inet.h>
#include <netinet/in.h>
#include <poll.h>
#include <sys/socket.h>
#include <unistd.h>

#include <cerrno>
#include <chrono>
#include <condition_variable>
#include <cstring>
#include <deque>
#include <functional>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <vector>

#include "core/server.hpp"

namespace {

using namespace pulsehook::ingress;
using namespace std::chrono;

constexpr int kIoTimeoutMs = 8000;  // generous: sanitizer builds are slow

std::vector<Backend> backends() {
  std::vector<Backend> out{Backend::Epoll};
  if (probe_io_uring().io_uring_available) out.push_back(Backend::IoUring);
  return out;
}

struct TestSink final : RequestSink {
  std::mutex m;
  std::condition_variable cv;
  std::deque<DispatchedRequest> q;
  bool accepting = true;

  bool dispatch(DispatchedRequest& r) override {
    const std::lock_guard<std::mutex> lock(m);
    if (!accepting) return false;
    q.push_back(std::move(r));
    cv.notify_all();
    return true;
  }
  std::optional<DispatchedRequest> wait(int timeout_ms = kIoTimeoutMs) {
    std::unique_lock<std::mutex> lock(m);
    if (!cv.wait_for(lock, milliseconds(timeout_ms), [&] { return !q.empty(); })) return std::nullopt;
    DispatchedRequest r = std::move(q.front());
    q.pop_front();
    return r;
  }
  void set_accepting(bool v) {
    const std::lock_guard<std::mutex> lock(m);
    accepting = v;
  }
};

struct Fixture {
  BufferBudget budget;
  TestSink sink;
  IngressServer server;
  std::thread thread;
  bool stopped = false;

  explicit Fixture(Backend backend, Limits limits = Limits{}, std::size_t budget_bytes = 64u << 20)
      : budget(budget_bytes), server(ServerConfig{"127.0.0.1", 0, backend, 256, limits, 3}, budget, sink) {
    server.bind_and_listen();
    thread = std::thread([this] { server.run(); });
  }
  ~Fixture() { stop(2000); }
  void stop(std::uint32_t grace_ms) {
    if (stopped) return;
    stopped = true;
    server.stop(grace_ms);
    thread.join();
  }
  std::uint16_t port() const { return server.bound_port(); }
};

struct HttpResponse {
  int status = 0;
  std::string head;  // status line + headers
  std::string body;
  std::string header(std::string_view name) const {
    // Server emits lowercase names; app-supplied ones are searched as-is.
    const std::string needle = "\r\n" + std::string(name) + ": ";
    const auto pos = head.find(needle);
    if (pos == std::string::npos) return {};
    const auto start = pos + needle.size();
    const auto end = head.find("\r\n", start);
    return head.substr(start, end == std::string::npos ? std::string::npos : end - start);
  }
};

struct Client {
  UniqueFd fd;
  std::string buf;

  explicit Client(std::uint16_t port) {
    fd.reset(::socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0));
    REQUIRE(fd);
    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(port);
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    REQUIRE(::connect(fd.get(), reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) == 0);
  }

  void send_all(std::string_view data) {
    while (!data.empty()) {
      const ssize_t n = ::send(fd.get(), data.data(), data.size(), MSG_NOSIGNAL);
      REQUIRE(n > 0);
      data.remove_prefix(static_cast<std::size_t>(n));
    }
  }

  // Reads into buf until done(buf) or timeout/EOF. Returns true if EOF was seen.
  bool read_until(const std::function<bool(const std::string&)>& done, int timeout_ms = kIoTimeoutMs) {
    const auto deadline = steady_clock::now() + milliseconds(timeout_ms);
    while (!done(buf)) {
      const auto remaining = duration_cast<milliseconds>(deadline - steady_clock::now()).count();
      if (remaining <= 0) return false;
      pollfd p{fd.get(), POLLIN, 0};
      const int rc = ::poll(&p, 1, static_cast<int>(remaining));
      if (rc < 0 && errno == EINTR) continue;
      if (rc <= 0) return false;
      char tmp[4096];
      const ssize_t n = ::recv(fd.get(), tmp, sizeof(tmp), 0);
      if (n < 0 && errno == EINTR) continue;
      if (n <= 0) return true;  // EOF or reset
      buf.append(tmp, static_cast<std::size_t>(n));
    }
    return false;
  }

  static bool complete(const std::string& acc, bool head_only, std::size_t* total) {
    const auto hdr_end = acc.find("\r\n\r\n");
    if (hdr_end == std::string::npos) return false;
    std::size_t content_length = 0;
    const std::string needle = "\r\ncontent-length: ";
    const auto cl = acc.find(needle);
    if (cl != std::string::npos && cl < hdr_end) content_length = std::stoul(acc.substr(cl + needle.size()));
    const std::size_t want = hdr_end + 4 + (head_only ? 0 : content_length);
    if (acc.size() < want) return false;
    *total = want;
    return true;
  }

  HttpResponse read_response(bool head_only = false, int timeout_ms = kIoTimeoutMs) {
    std::size_t total = 0;
    read_until([&](const std::string& acc) { return complete(acc, head_only, &total); }, timeout_ms);
    REQUIRE_MESSAGE(total > 0, "no complete response within timeout; got: " << buf);
    HttpResponse r;
    const auto hdr_end = buf.find("\r\n\r\n");
    r.head = buf.substr(0, hdr_end);
    r.body = buf.substr(hdr_end + 4, total - hdr_end - 4);
    r.status = std::stoi(buf.substr(9, 3));
    buf.erase(0, total);
    return r;
  }

  bool wait_eof(int timeout_ms = kIoTimeoutMs) {
    return read_until([](const std::string&) { return false; }, timeout_ms);
  }
};

std::string post_json(std::string_view tenant, std::string_view source, std::string_view body,
                      std::string_view extra_headers = "") {
  std::string req = "POST /api/v1/webhooks/ingest/" + std::string(tenant);
  if (!source.empty()) req += "?source=" + std::string(source);
  req += " HTTP/1.1\r\nHost: ingress.test\r\nContent-Type: application/json\r\nContent-Length: " +
         std::to_string(body.size()) + "\r\n" + std::string(extra_headers) + "\r\n" + std::string(body);
  return req;
}

const std::string kHealth = "GET /healthz HTTP/1.1\r\nHost: ingress.test\r\n\r\n";

Response accepted() {
  Response r;
  r.status = 202;
  r.headers.emplace_back("content-type", "application/json");
  r.headers.emplace_back("x-request-id", "req_123");
  r.body = "{\"accepted\":true}";
  return r;
}

}  // namespace

TEST_CASE("io_uring probe reports availability or a reason") {
  // Informational in CI logs: tells which backends the socket tests below ran on.
  const BackendProbe p = probe_io_uring();
  MESSAGE("io_uring available=" << p.io_uring_available << " errno=" << p.io_uring_errno
                                << " -> socket tests run on: epoll" << std::string(p.io_uring_available ? " + io_uring" : ""));
  CHECK((p.io_uring_available || p.io_uring_errno != 0));
}

TEST_CASE("request ids encode thread, slot and generation") {
  const auto id = IngressServer::make_request_id(3, 0x00ABCDEF, 0x12345678);
  CHECK(id == ((std::uint64_t{3} << 56) | (std::uint64_t{0x00ABCDEF} << 32) | 0x12345678u));
  CHECK(IngressServer::make_request_id(0, 0, 1) == 1);
  CHECK(IngressServer::make_request_id(0, 1, 1) != IngressServer::make_request_id(0, 1, 2));
}

TEST_CASE("healthz over keep-alive, HEAD and pipelining") {
  for (const Backend b : backends()) {
    INFO("backend=", backend_name(b));
    Fixture f(b);
    CHECK(f.server.backend() == b);
    Client c(f.port());

    c.send_all(kHealth);
    auto r = c.read_response();
    CHECK(r.status == 200);
    CHECK(r.body.find("\"status\":\"ok\"") != std::string::npos);
    CHECK(r.body.find(backend_name(b)) != std::string::npos);
    CHECK(r.header("connection") == "keep-alive");
    CHECK(r.header("content-type") == "application/json");

    // Two pipelined requests are answered in order without concurrency.
    c.send_all(kHealth + kHealth);
    CHECK(c.read_response().status == 200);
    CHECK(c.read_response().status == 200);

    c.send_all("HEAD /healthz HTTP/1.1\r\nHost: x\r\n\r\n" + kHealth);
    auto h = c.read_response(/*head_only=*/true);
    CHECK(h.status == 200);
    CHECK(h.body.empty());
    CHECK(std::stoul(h.header("content-length")) > 0);
    CHECK(c.read_response().status == 200);  // the body slot really was empty

    const auto s = f.server.stats();
    CHECK(s.requests_total == 5);
    CHECK(s.responses_2xx == 5);
    CHECK(s.connections_accepted == 1);
    CHECK(s.connections_active == 1);
  }
}

TEST_CASE("ingest dispatches exact bytes, hints and budget; respond() answers") {
  for (const Backend b : backends()) {
    INFO("backend=", backend_name(b));
    Fixture f(b);
    Client c(f.port());
    const std::string body = "{\"id\":\"evt_1\",\"type\":\"charge.succeeded\",\"data\":{\"amount\":100}}";
    c.send_all(post_json("tenant_a", "stripe", body, "Stripe-Signature: t=1,v1=abc\r\nX-Custom: yes\r\n"));

    auto req = f.sink.wait();
    REQUIRE(req.has_value());
    CHECK(req->tenant_id == "tenant_a");
    CHECK(req->source_id == "stripe");
    CHECK(req->request.method == "POST");
    CHECK(req->request.media_type == "application/json");
    CHECK(req->request.body.view() == body);
    CHECK(req->request.reserved_bytes == body.size());
    CHECK(f.budget.used() == body.size());
    CHECK(req->json.valid);
    CHECK(req->json.has_id);
    CHECK(req->json.id == "evt_1");
    CHECK(req->json.type == "charge.succeeded");
    REQUIRE(req->request.header("stripe-signature") != nullptr);
    CHECK(*req->request.header("stripe-signature") == "t=1,v1=abc");
    CHECK(req->remote_addr.rfind("127.0.0.1:", 0) == 0);
    CHECK(req->id != 0);
    CHECK((req->id >> 56) == 3);  // thread index from the fixture
    CHECK(f.server.stats().inflight == 1);

    f.server.respond(req->id, accepted());
    auto r = c.read_response();
    CHECK(r.status == 202);
    CHECK(r.body == "{\"accepted\":true}");
    CHECK(r.header("x-request-id") == "req_123");
    CHECK(r.header("connection") == "keep-alive");

    // The owner of the body (the JS finalizer in production) releases it.
    f.budget.release(req->request.reserved_bytes);
    CHECK(f.budget.used() == 0);

    const auto s = f.server.stats();
    CHECK(s.requests_dispatched == 1);
    CHECK(s.inflight == 0);
    CHECK(s.responses_2xx == 1);

    // Connection is still usable.
    c.send_all(kHealth);
    CHECK(c.read_response().status == 200);
  }
}

TEST_CASE("form-encoded bodies are forwarded opaquely") {
  for (const Backend b : backends()) {
    INFO("backend=", backend_name(b));
    Fixture f(b);
    Client c(f.port());
    const std::string body = "payload=%7B%22a%22%3A1%7D";
    c.send_all("POST /api/v1/webhooks/ingest/t1?source=github HTTP/1.1\r\nHost: x\r\n"
               "Content-Type: application/x-www-form-urlencoded\r\nContent-Length: " +
               std::to_string(body.size()) + "\r\n\r\n" + body);
    auto req = f.sink.wait();
    REQUIRE(req.has_value());
    CHECK(req->request.body.view() == body);
    CHECK_FALSE(req->json.valid);
    f.server.respond(req->id, accepted());
    CHECK(c.read_response().status == 202);
    f.budget.release(req->request.reserved_bytes);
  }
}

TEST_CASE("routing and content-type errors never reach the application") {
  for (const Backend b : backends()) {
    INFO("backend=", backend_name(b));
    Fixture f(b);
    Client c(f.port());

    c.send_all("GET /nope HTTP/1.1\r\nHost: x\r\n\r\n");
    auto r = c.read_response();
    CHECK(r.status == 404);
    CHECK(r.body.find("\"code\":\"NOT_FOUND\"") != std::string::npos);

    c.send_all("GET /api/v1/webhooks/ingest/t1 HTTP/1.1\r\nHost: x\r\n\r\n");
    r = c.read_response();
    CHECK(r.status == 405);
    CHECK(r.header("allow") == "POST");

    c.send_all("POST /healthz HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n");
    r = c.read_response();
    CHECK(r.status == 405);
    CHECK(r.header("allow") == "GET, HEAD");

    c.send_all("POST /api/v1/webhooks/ingest/t1 HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\n"
               "Content-Length: 2\r\n\r\nhi");
    r = c.read_response();
    CHECK(r.status == 415);
    CHECK(r.header("connection") == "keep-alive");

    c.send_all("POST /api/v1/webhooks/ingest/t1 HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\nhi");
    CHECK(c.read_response().status == 415);  // missing content-type

    c.send_all(post_json("t1", "", "{\"a\":"));
    r = c.read_response();
    CHECK(r.status == 400);
    CHECK(r.body.find("MALFORMED_BODY") != std::string::npos);

    c.send_all(post_json("t1", "", ""));
    CHECK(c.read_response().status == 400);  // empty JSON body

    CHECK_FALSE(f.sink.wait(50).has_value());
    CHECK(f.budget.used() == 0);
    const auto s = f.server.stats();
    CHECK(s.route_not_found == 1);
    CHECK(s.method_not_allowed == 2);
    CHECK(s.unsupported_media_type == 2);
    CHECK(s.json_invalid == 2);
    CHECK(s.responses_4xx == 7);

    c.send_all(kHealth);
    CHECK(c.read_response().status == 200);
  }
}

TEST_CASE("content-length above the limit is rejected before the body, then closed") {
  for (const Backend b : backends()) {
    INFO("backend=", backend_name(b));
    Limits limits;
    limits.max_body_bytes = 1024;
    Fixture f(b, limits);
    Client c(f.port());
    c.send_all("POST /api/v1/webhooks/ingest/t1 HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n"
               "Content-Length: 4096\r\n\r\n");  // no body bytes sent at all
    auto r = c.read_response();
    CHECK(r.status == 413);
    CHECK(r.header("connection") == "close");
    CHECK(c.wait_eof());
    CHECK(f.budget.used() == 0);
    CHECK(f.server.stats().parse_errors_limit == 1);
  }
}

TEST_CASE("buffer budget exhaustion answers 503 before reading the body") {
  for (const Backend b : backends()) {
    INFO("backend=", backend_name(b));
    Fixture f(b, Limits{}, /*budget_bytes=*/100);
    Client c(f.port());
    c.send_all("POST /api/v1/webhooks/ingest/t1 HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n"
               "Content-Length: 200\r\n\r\n");
    auto r = c.read_response();
    CHECK(r.status == 503);
    CHECK(c.wait_eof());
    CHECK(f.budget.used() == 0);

    // A request within budget still works.
    Client c2(f.port());
    const std::string body = "{\"ok\":true}";
    c2.send_all(post_json("t1", "", body));
    auto req = f.sink.wait();
    REQUIRE(req.has_value());
    CHECK(f.budget.used() == body.size());
    f.server.respond(req->id, accepted());
    CHECK(c2.read_response().status == 202);
    f.budget.release(req->request.reserved_bytes);
  }
}

TEST_CASE("request smuggling and framing errors get 400 and a closed connection") {
  for (const Backend b : backends()) {
    INFO("backend=", backend_name(b));
    Fixture f(b);
    {
      Client c(f.port());
      c.send_all("POST /api/v1/webhooks/ingest/t1 HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n"
                 "Content-Length: 2\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n");
      auto r = c.read_response();
      CHECK(r.status == 400);
      CHECK(r.body.find("REQUEST_SMUGGLING") != std::string::npos);
      CHECK(c.wait_eof());
    }
    {
      Client c(f.port());
      c.send_all("GARBAGE\r\n\r\n");
      CHECK(c.read_response().status == 400);
      CHECK(c.wait_eof());
    }
    {
      Client c(f.port());
      c.send_all("GET /healthz HTTP/1.1\r\n\r\n");  // no Host
      CHECK(c.read_response().status == 400);
      CHECK(c.wait_eof());
    }
    const auto s = f.server.stats();
    CHECK(s.parse_errors_smuggling == 1);
    CHECK(s.parse_errors_framing == 2);
    CHECK_FALSE(f.sink.wait(50).has_value());
  }
}

TEST_CASE("chunked bodies are de-chunked and accounted") {
  for (const Backend b : backends()) {
    INFO("backend=", backend_name(b));
    Fixture f(b);
    Client c(f.port());
    c.send_all("POST /api/v1/webhooks/ingest/t1 HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n"
               "Transfer-Encoding: chunked\r\n\r\n");
    c.send_all("7\r\n{\"id\":\"\r\n");
    c.send_all("5\r\nabc\"}\r\n0\r\n\r\n");
    auto req = f.sink.wait();
    REQUIRE(req.has_value());
    CHECK(req->request.body.view() == "{\"id\":\"abc\"}");
    CHECK(req->request.reserved_bytes == 12);
    CHECK(req->json.id == "abc");
    f.server.respond(req->id, accepted());
    CHECK(c.read_response().status == 202);
    f.budget.release(req->request.reserved_bytes);
  }
}

TEST_CASE("Expect: 100-continue gets an interim response before the body") {
  for (const Backend b : backends()) {
    INFO("backend=", backend_name(b));
    Fixture f(b);
    Client c(f.port());
    const std::string body = "{\"x\":1}";
    c.send_all("POST /api/v1/webhooks/ingest/t1 HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n"
               "Expect: 100-continue\r\nContent-Length: " +
               std::to_string(body.size()) + "\r\n\r\n");
    c.read_until([](const std::string& acc) { return acc.find("\r\n\r\n") != std::string::npos; });
    CHECK(c.buf == "HTTP/1.1 100 Continue\r\n\r\n");
    c.buf.clear();
    c.send_all(body);
    auto req = f.sink.wait();
    REQUIRE(req.has_value());
    CHECK(req->request.body.view() == body);
    f.server.respond(req->id, accepted());
    CHECK(c.read_response().status == 202);
    f.budget.release(req->request.reserved_bytes);
  }
}

TEST_CASE("slow headers time out with 408") {
  for (const Backend b : backends()) {
    INFO("backend=", backend_name(b));
    Limits limits;
    limits.header_timeout_ms = 200;
    Fixture f(b, limits);
    Client c(f.port());
    c.send_all("POST /api/v1/webhooks/ingest/t1 HTTP/1.1\r\nHost: x\r\n");  // never finishes
    const auto t0 = steady_clock::now();
    auto r = c.read_response();
    const auto elapsed = duration_cast<milliseconds>(steady_clock::now() - t0).count();
    CHECK(r.status == 408);
    CHECK(elapsed >= 150);
    CHECK(elapsed < 5000);
    CHECK(c.wait_eof());
    CHECK(f.server.stats().parse_errors_timeout == 1);
  }
}

TEST_CASE("keep-alive idle connections are closed after the idle timeout") {
  for (const Backend b : backends()) {
    INFO("backend=", backend_name(b));
    Limits limits;
    limits.keepalive_idle_ms = 150;
    Fixture f(b, limits);
    Client c(f.port());
    c.send_all(kHealth);
    CHECK(c.read_response().status == 200);
    CHECK(c.wait_eof());
    // The connection is gone on the server side too (poll a few times).
    for (int i = 0; i < 50 && f.server.stats().connections_active != 0; ++i) std::this_thread::sleep_for(20ms);
    CHECK(f.server.stats().connections_active == 0);
  }
}

TEST_CASE("an unanswered request times out with 503 and a late response is ignored") {
  for (const Backend b : backends()) {
    INFO("backend=", backend_name(b));
    Limits limits;
    limits.response_timeout_ms = 200;
    Fixture f(b, limits);
    Client c(f.port());
    c.send_all(post_json("t1", "", "{}"));
    auto req = f.sink.wait();
    REQUIRE(req.has_value());
    auto r = c.read_response();
    CHECK(r.status == 503);
    CHECK(r.body.find("UPSTREAM_TIMEOUT") != std::string::npos);
    CHECK(c.wait_eof());
    CHECK(f.server.stats().inflight == 0);
    CHECK(f.server.stats().app_timeouts == 1);

    // The request is no longer awaited: the caller is told so at once, not only through the counter.
    CHECK_FALSE(f.server.respond(req->id, accepted()));
    CHECK(f.server.stats().stale_responses == 1);
    f.budget.release(req->request.reserved_bytes);
  }
}

TEST_CASE("respond() says whether the answer was still wanted") {
  for (const Backend b : backends()) {
    INFO("backend=", backend_name(b));
    Fixture f(b);
    Client c(f.port());
    c.send_all(post_json("t1", "", "{}"));
    auto req = f.sink.wait();
    REQUIRE(req.has_value());

    // Ids that were never issued: zero, a slot beyond the table, a slot nobody holds.
    CHECK_FALSE(f.server.respond(0, accepted()));
    CHECK_FALSE(f.server.respond(IngressServer::make_request_id(3, 0xFFFFF, 1), accepted()));
    CHECK_FALSE(f.server.respond(IngressServer::make_request_id(3, 2000, 1), accepted()));
    CHECK(f.server.stats().stale_responses == 3);

    // The live request is accepted exactly once; a repeat is refused.
    CHECK(f.server.respond(req->id, accepted()));
    CHECK_FALSE(f.server.respond(req->id, accepted()));
    CHECK(c.read_response().status == 202);
    CHECK(f.server.stats().stale_responses == 4);
    // And once it is answered, the same id stays dead.
    CHECK_FALSE(f.server.respond(req->id, accepted()));
    f.budget.release(req->request.reserved_bytes);
  }
}

TEST_CASE("respond() is refused once the connection was force-closed with the request still awaited") {
  for (const Backend b : backends()) {
    INFO("backend=", backend_name(b));
    Fixture f(b);
    Client c(f.port());
    c.send_all(post_json("t1", "", "{}"));
    auto req = f.sink.wait();
    REQUIRE(req.has_value());
    f.server.stop(0);  // no grace: the connection is closed even though its request is unanswered
    for (int i = 0; i < 100 && f.server.stats().connections_active != 0; ++i) std::this_thread::sleep_for(20ms);
    REQUIRE(f.server.stats().connections_active == 0);
    CHECK_FALSE(f.server.respond(req->id, accepted()));
    f.budget.release(req->request.reserved_bytes);
  }
}

TEST_CASE("a reused slot does not accept the previous request's late answer") {
  for (const Backend b : backends()) {
    INFO("backend=", backend_name(b));
    Limits limits;
    limits.response_timeout_ms = 150;
    Fixture f(b, limits);
    std::uint64_t first_id = 0;
    std::size_t reserved = 0;
    {
      Client c(f.port());
      c.send_all(post_json("t1", "", "{}"));
      auto req = f.sink.wait();
      REQUIRE(req.has_value());
      first_id = req->id;
      reserved = req->request.reserved_bytes;
      CHECK(c.read_response().status == 503);  // the application timeout; the connection then closes
      CHECK(c.wait_eof());
    }
    for (int i = 0; i < 100 && f.server.stats().connections_active != 0; ++i) std::this_thread::sleep_for(20ms);
    Client second(f.port());  // takes the freed slot with a new generation
    second.send_all(post_json("t1", "", "{}"));
    auto next = f.sink.wait();
    REQUIRE(next.has_value());
    CHECK(next->id != first_id);
    CHECK_FALSE(f.server.respond(first_id, accepted()));  // the old id must not answer the new request
    CHECK(f.server.respond(next->id, accepted()));
    CHECK(second.read_response().status == 202);
    f.budget.release(reserved);
    f.budget.release(next->request.reserved_bytes);
  }
}

TEST_CASE("in-flight limit and sink saturation answer 503 without closing") {
  for (const Backend b : backends()) {
    INFO("backend=", backend_name(b));
    Limits limits;
    limits.max_inflight = 1;
    Fixture f(b, limits);
    Client c1(f.port());
    Client c2(f.port());
    c1.send_all(post_json("t1", "", "{\"n\":1}"));
    auto first = f.sink.wait();
    REQUIRE(first.has_value());

    c2.send_all(post_json("t1", "", "{\"n\":2}"));
    auto r = c2.read_response();
    CHECK(r.status == 503);
    CHECK(r.body.find("OVERLOADED") != std::string::npos);
    CHECK(r.header("connection") == "keep-alive");
    CHECK_FALSE(f.sink.wait(50).has_value());

    f.server.respond(first->id, accepted());
    CHECK(c1.read_response().status == 202);
    f.budget.release(first->request.reserved_bytes);

    f.sink.set_accepting(false);
    c2.send_all(post_json("t1", "", "{\"n\":3}"));
    CHECK(c2.read_response().status == 503);
    f.sink.set_accepting(true);

    c2.send_all(post_json("t1", "", "{\"n\":4}"));
    auto fourth = f.sink.wait();
    REQUIRE(fourth.has_value());
    CHECK(fourth->request.body.view() == "{\"n\":4}");
    f.server.respond(fourth->id, accepted());
    CHECK(c2.read_response().status == 202);
    f.budget.release(fourth->request.reserved_bytes);
    CHECK(f.server.stats().overloaded == 2);
    CHECK(f.budget.used() == 0);
  }
}

TEST_CASE("max connections and requests-per-connection limits") {
  for (const Backend b : backends()) {
    INFO("backend=", backend_name(b));
    Limits limits;
    limits.max_connections = 2;
    limits.max_requests_per_connection = 2;
    Fixture f(b, limits);
    Client c1(f.port());
    Client c2(f.port());
    c1.send_all(kHealth);
    CHECK(c1.read_response().status == 200);
    c2.send_all(kHealth);
    CHECK(c2.read_response().status == 200);

    Client c3(f.port());  // accepted by the kernel, closed by the server
    CHECK(c3.wait_eof());
    CHECK(f.server.stats().connections_rejected == 1);

    c1.send_all(kHealth);
    auto r = c1.read_response();
    CHECK(r.status == 200);
    CHECK(r.header("connection") == "close");
    CHECK(c1.wait_eof());
  }
}

TEST_CASE("graceful stop waits for in-flight requests and closes idle ones") {
  for (const Backend b : backends()) {
    INFO("backend=", backend_name(b));
    Fixture f(b);
    Client idle(f.port());
    idle.send_all(kHealth);
    CHECK(idle.read_response().status == 200);

    Client busy(f.port());
    busy.send_all(post_json("t1", "", "{}"));
    auto req = f.sink.wait();
    REQUIRE(req.has_value());

    const auto t0 = steady_clock::now();
    f.server.stop(5000);
    CHECK(idle.wait_eof());  // idle keep-alive connection closed immediately

    // New requests are refused during the grace period (in-flight one still served).
    f.server.respond(req->id, accepted());
    auto r = busy.read_response();
    CHECK(r.status == 202);
    CHECK(r.header("connection") == "close");
    CHECK(busy.wait_eof());
    f.thread.join();
    f.stopped = true;
    const auto elapsed = duration_cast<milliseconds>(steady_clock::now() - t0).count();
    CHECK(elapsed < 5000);
    CHECK_FALSE(f.server.running());
    CHECK(f.server.stats().connections_active == 0);
    f.budget.release(req->request.reserved_bytes);
  }
}

TEST_CASE("stop force-closes in-flight connections when the grace period ends") {
  for (const Backend b : backends()) {
    INFO("backend=", backend_name(b));
    Fixture f(b);
    Client busy(f.port());
    busy.send_all(post_json("t1", "", "{}"));
    auto req = f.sink.wait();
    REQUIRE(req.has_value());
    const auto t0 = steady_clock::now();
    f.server.stop(200);
    CHECK(busy.wait_eof());
    f.thread.join();
    f.stopped = true;
    const auto elapsed = duration_cast<milliseconds>(steady_clock::now() - t0).count();
    CHECK(elapsed >= 150);
    CHECK(elapsed < 5000);
    CHECK(f.server.stats().inflight == 0);
    f.budget.release(req->request.reserved_bytes);
  }
}

TEST_CASE("50 concurrent connections are served and answered") {
  for (const Backend b : backends()) {
    INFO("backend=", backend_name(b));
    Fixture f(b);
    constexpr int kClients = 50;
    std::vector<std::unique_ptr<Client>> clients;
    for (int i = 0; i < kClients; ++i) {
      clients.push_back(std::make_unique<Client>(f.port()));
      clients.back()->send_all(post_json("t1", "s", "{\"i\":" + std::to_string(i) + "}"));
    }
    std::vector<DispatchedRequest> reqs;
    for (int i = 0; i < kClients; ++i) {
      auto r = f.sink.wait();
      REQUIRE(r.has_value());
      reqs.push_back(std::move(*r));
    }
    CHECK(f.server.stats().inflight == kClients);
    for (auto& r : reqs) f.server.respond(r.id, accepted());
    for (auto& c : clients) CHECK(c->read_response().status == 202);
    for (auto& r : reqs) f.budget.release(r.request.reserved_bytes);
    const auto s = f.server.stats();
    CHECK(s.connections_accepted == kClients);
    CHECK(s.requests_dispatched == kClients);
    CHECK(s.inflight == 0);
    CHECK(f.budget.used() == 0);
  }
}

TEST_CASE("large bodies arrive in many segments and are delivered intact") {
  for (const Backend b : backends()) {
    INFO("backend=", backend_name(b));
    Fixture f(b);
    Client c(f.port());
    std::string body = "{\"blob\":\"";
    body.append(300 * 1024, 'x');
    body += "\"}";
    c.send_all(post_json("t1", "", body));
    auto req = f.sink.wait();
    REQUIRE(req.has_value());
    CHECK(req->request.body.size == body.size());
    CHECK(req->request.body.view() == body);
    CHECK(req->json.valid);
    f.server.respond(req->id, accepted());
    CHECK(c.read_response().status == 202);
    f.budget.release(req->request.reserved_bytes);
  }
}

TEST_CASE("application response framing headers cannot be overridden or split") {
  for (const Backend b : backends()) {
    INFO("backend=", backend_name(b));
    Fixture f(b);
    Client c(f.port());
    c.send_all(post_json("t1", "", "{}"));
    auto req = f.sink.wait();
    REQUIRE(req.has_value());
    Response r;
    r.status = 200;
    r.headers.emplace_back("Content-Length", "9999");
    r.headers.emplace_back("x-evil", "a\r\nx-injected: 1");
    r.headers.emplace_back("bad name", "v");
    r.headers.emplace_back("x-ok", "fine");
    r.body = "ok";
    f.server.respond(req->id, std::move(r));
    auto resp = c.read_response();
    CHECK(resp.status == 200);
    CHECK(resp.body == "ok");
    CHECK(resp.header("content-length") == "2");
    CHECK(resp.header("x-ok") == "fine");
    CHECK(resp.head.find("x-evil") == std::string::npos);
    CHECK(resp.head.find("x-injected") == std::string::npos);
    CHECK(resp.head.find("bad name") == std::string::npos);
    f.budget.release(req->request.reserved_bytes);
  }
}
