#include "core/server.hpp"

#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <sys/socket.h>
#include <unistd.h>

#include <algorithm>
#include <cerrno>
#include <cstring>
#include <ctime>
#include <stdexcept>
#include <system_error>

#include "core/router.hpp"

namespace pulsehook::ingress {

namespace {

constexpr std::uint32_t kMaxSlots = 1u << 24;
constexpr int kListenBacklog = 1024;
constexpr int kMaxWaitMs = 1000;

std::uint64_t now_ms() noexcept {
  timespec ts{};
  ::clock_gettime(CLOCK_MONOTONIC, &ts);
  return static_cast<std::uint64_t>(ts.tv_sec) * 1000u + static_cast<std::uint64_t>(ts.tv_nsec) / 1'000'000u;
}

std::string describe_peer(int fd) {
  sockaddr_storage ss{};
  socklen_t len = sizeof(ss);
  if (::getpeername(fd, reinterpret_cast<sockaddr*>(&ss), &len) < 0) return {};
  char host[NI_MAXHOST];
  char port[NI_MAXSERV];
  if (::getnameinfo(reinterpret_cast<sockaddr*>(&ss), len, host, sizeof(host), port, sizeof(port),
                    NI_NUMERICHOST | NI_NUMERICSERV) != 0) {
    return {};
  }
  std::string out;
  if (ss.ss_family == AF_INET6) {
    out += '[';
    out += host;
    out += "]:";
  } else {
    out += host;
    out += ':';
  }
  out += port;
  return out;
}

inline void inc(std::atomic<std::uint64_t>& c) noexcept { c.fetch_add(1, std::memory_order_relaxed); }
inline void dec(std::atomic<std::uint64_t>& c) noexcept { c.fetch_sub(1, std::memory_order_relaxed); }
inline std::uint64_t get(const std::atomic<std::uint64_t>& c) noexcept { return c.load(std::memory_order_relaxed); }

// Error codes follow the Node API's convention (http-error-mapping.ts).
const char* limit_code(int http_status) noexcept {
  switch (http_status) {
    case 413: return "PAYLOAD_TOO_LARGE";
    case 414: return "URI_TOO_LONG";
    case 431: return "HEADERS_TOO_LARGE";
    case 503: return "OVERLOADED";
    default: return "LIMIT_EXCEEDED";
  }
}

}  // namespace

// ---------------------------------------------------------------------------

std::uint64_t IngressServer::make_request_id(std::uint8_t thread, std::uint32_t slot,
                                             std::uint32_t generation) noexcept {
  return (static_cast<std::uint64_t>(thread) << 56) | (static_cast<std::uint64_t>(slot & (kMaxSlots - 1)) << 32) |
         static_cast<std::uint64_t>(generation);
}

IngressServer::IngressServer(ServerConfig cfg, BufferBudget& budget, RequestSink& sink)
    : cfg_(std::move(cfg)),
      budget_(budget),
      sink_(sink),
      inspector_(cfg_.limits.max_body_bytes),
      loop_(make_event_loop(cfg_.backend, cfg_.ring_entries)) {
  if (cfg_.limits.max_connections == 0 || cfg_.limits.max_connections > kMaxSlots) {
    throw std::invalid_argument("max_connections must be in [1, 2^24]");
  }
  awaiting_size_ = cfg_.limits.max_connections;
  awaiting_ = std::make_unique<std::atomic<std::uint64_t>[]>(awaiting_size_);  // zero-initialised: nothing awaited
  loop_->set_handler(this);
}

IngressServer::~IngressServer() {
  loop_->set_handler(nullptr);
}

bool IngressServer::admit_thunk(void* ctx, std::size_t bytes) noexcept {
  return static_cast<IngressServer*>(ctx)->budget_.try_acquire(bytes);
}

void IngressServer::bind_and_listen() {
  addrinfo hints{};
  hints.ai_family = AF_UNSPEC;
  hints.ai_socktype = SOCK_STREAM;
  hints.ai_flags = AI_NUMERICHOST | AI_PASSIVE;
  addrinfo* res = nullptr;
  const std::string port = std::to_string(cfg_.port);
  const int gai = ::getaddrinfo(cfg_.host.c_str(), port.c_str(), &hints, &res);
  if (gai != 0) throw std::runtime_error(std::string("getaddrinfo: ") + ::gai_strerror(gai));
  const std::unique_ptr<addrinfo, void (*)(addrinfo*)> guard(res, &::freeaddrinfo);

  UniqueFd fd(::socket(res->ai_family, res->ai_socktype | SOCK_NONBLOCK | SOCK_CLOEXEC, res->ai_protocol));
  if (!fd) throw std::system_error(errno, std::generic_category(), "socket");
  int one = 1;
  ::setsockopt(fd.get(), SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
  ::setsockopt(fd.get(), SOL_SOCKET, SO_REUSEPORT, &one, sizeof(one));
  if (::bind(fd.get(), res->ai_addr, res->ai_addrlen) < 0) {
    throw std::system_error(errno, std::generic_category(), "bind " + cfg_.host + ":" + port);
  }
  if (::listen(fd.get(), kListenBacklog) < 0) throw std::system_error(errno, std::generic_category(), "listen");

  sockaddr_storage ss{};
  socklen_t len = sizeof(ss);
  if (::getsockname(fd.get(), reinterpret_cast<sockaddr*>(&ss), &len) < 0) {
    throw std::system_error(errno, std::generic_category(), "getsockname");
  }
  if (ss.ss_family == AF_INET6) {
    sockaddr_in6 sa{};
    std::memcpy(&sa, &ss, sizeof(sa));
    bound_port_ = ntohs(sa.sin6_port);
  } else {
    sockaddr_in sa{};
    std::memcpy(&sa, &ss, sizeof(sa));
    bound_port_ = ntohs(sa.sin_port);
  }

  loop_->listen_on(fd.get());
  listen_fd_ = std::move(fd);
}

void IngressServer::stop(std::uint32_t grace_ms) noexcept {
  grace_deadline_ms_.store(now_ms() + grace_ms, std::memory_order_release);
  stopping_.store(true, std::memory_order_release);
  loop_->wake();
}

bool IngressServer::respond(std::uint64_t request_id, Response&& response) {
  const auto slot = static_cast<std::size_t>((request_id >> 32) & (kMaxSlots - 1));
  std::uint64_t expected = request_id;
  if (request_id == 0 || slot >= awaiting_size_ ||
      !awaiting_[slot].compare_exchange_strong(expected, 0, std::memory_order_acq_rel, std::memory_order_relaxed)) {
    inc(counters_.stale_responses);
    return false;
  }
  responses_.push(AppResponse{request_id, std::move(response)});
  loop_->wake();
  return true;
}

void IngressServer::begin_awaiting(Connection& c, std::uint64_t id) noexcept {
  c.app_request_id = id;
  awaiting_[c.slot].store(id, std::memory_order_release);
}

void IngressServer::end_awaiting(Connection& c) noexcept {
  std::uint64_t expected = c.app_request_id;
  if (expected != 0) awaiting_[c.slot].compare_exchange_strong(expected, 0, std::memory_order_acq_rel, std::memory_order_relaxed);
  c.app_request_id = 0;
}

StatsSnapshot IngressServer::stats() const noexcept {
  StatsSnapshot s;
  s.connections_accepted = get(counters_.connections_accepted);
  s.connections_rejected = get(counters_.connections_rejected);
  s.connections_active = get(counters_.connections_active);
  s.requests_total = get(counters_.requests_total);
  s.requests_dispatched = get(counters_.requests_dispatched);
  s.inflight = get(counters_.inflight);
  s.responses_2xx = get(counters_.responses_2xx);
  s.responses_4xx = get(counters_.responses_4xx);
  s.responses_5xx = get(counters_.responses_5xx);
  s.parse_errors_framing = get(counters_.parse_errors_framing);
  s.parse_errors_smuggling = get(counters_.parse_errors_smuggling);
  s.parse_errors_limit = get(counters_.parse_errors_limit);
  s.parse_errors_timeout = get(counters_.parse_errors_timeout);
  s.json_invalid = get(counters_.json_invalid);
  s.unsupported_media_type = get(counters_.unsupported_media_type);
  s.route_not_found = get(counters_.route_not_found);
  s.method_not_allowed = get(counters_.method_not_allowed);
  s.overloaded = get(counters_.overloaded);
  s.app_timeouts = get(counters_.app_timeouts);
  s.stale_responses = get(counters_.stale_responses);
  s.buffer_bytes_used = budget_.used();
  return s;
}

// ---------------------------------------------------------------------------
// Loop

void IngressServer::run() {
  running_.store(true, std::memory_order_release);
  bool listening_stopped = false;
  bool forced = false;
  while (true) {
    drain_responses();
    const std::uint64_t now = now_ms();
    process_timers(now);

    if (stopping_.load(std::memory_order_acquire)) {
      if (!listening_stopped) {
        listening_stopped = true;
        loop_->stop_listening();
        close_idle_connections();
      }
      if (get(counters_.connections_active) == 0) break;
      const std::uint64_t grace = grace_deadline_ms_.load(std::memory_order_acquire);
      if (!forced && now >= grace) {
        forced = true;
        force_close_all();
        if (get(counters_.connections_active) == 0) break;
      }
    }

    int timeout = kMaxWaitMs;
    if (const auto next = timers_.next_deadline()) {
      timeout = *next <= now ? 0 : static_cast<int>(std::min<std::uint64_t>(*next - now, kMaxWaitMs));
    }
    if (stopping_.load(std::memory_order_acquire) && !forced) {
      const std::uint64_t grace = grace_deadline_ms_.load(std::memory_order_acquire);
      const int until_grace = grace <= now ? 0 : static_cast<int>(std::min<std::uint64_t>(grace - now, kMaxWaitMs));
      timeout = std::min(timeout, until_grace);
    }
    loop_->run_once(timeout);
  }
  running_.store(false, std::memory_order_release);
}

void IngressServer::on_wake() {
  // Responses and the stop flag are picked up at the top of the run() loop.
}

Connection* IngressServer::lookup(std::uint32_t slot, std::uint32_t generation) noexcept {
  if (slot >= slots_.size()) return nullptr;
  Connection* c = slots_[slot].get();
  if (c == nullptr || c->generation != generation) return nullptr;
  return c;
}

// ---------------------------------------------------------------------------
// Accept

void IngressServer::on_accept(int raw_fd) {
  UniqueFd fd(raw_fd);
  inc(counters_.connections_accepted);
  if (stopping_.load(std::memory_order_acquire) || get(counters_.connections_active) >= cfg_.limits.max_connections) {
    inc(counters_.connections_rejected);
    return;  // fd closes here
  }
  int one = 1;
  ::setsockopt(fd.get(), IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));

  std::uint32_t slot;
  if (!free_slots_.empty()) {
    slot = free_slots_.back();
    free_slots_.pop_back();
  } else {
    slot = static_cast<std::uint32_t>(slots_.size());
    slots_.emplace_back();
    generations_.push_back(1);
  }
  const std::uint32_t generation = generations_[slot];
  std::string remote = describe_peer(fd.get());
  auto conn = std::make_unique<Connection>(slot, generation, std::move(fd), cfg_.limits, std::move(remote));
  conn->parser.set_admission(&IngressServer::admit_thunk, this);
  Connection& c = *conn;
  slots_[slot] = std::move(conn);
  inc(counters_.connections_active);

  arm_timeout(c, cfg_.limits.header_timeout_ms, TimeoutKind::Header);
  submit_recv(c);
}

// ---------------------------------------------------------------------------
// I/O submission

void IngressServer::submit_recv(Connection& c) {
  if (c.recv_pending || c.state == ConnState::Closing) return;
  c.recv_pending = true;
  ++c.outstanding;
  loop_->recv(&c, c.fd.get(), c.rbuf.get() + c.rlen, Connection::kRecvBufferBytes - c.rlen);
}

void IngressServer::submit_send(Connection& c) {
  c.send_pending = true;
  ++c.outstanding;
  loop_->send(&c, c.fd.get(), c.out.data() + c.out_sent, c.out.size() - c.out_sent);
}

void IngressServer::queue_output(Connection& c, std::string_view bytes) {
  if (c.send_pending) {
    // `out` is referenced by the in-flight operation; never touch it now.
    c.pending_out.append(bytes);
    return;
  }
  c.out.append(bytes);
  submit_send(c);
}

// ---------------------------------------------------------------------------
// Completions

void IngressServer::on_recv(void* token, ssize_t n) {
  Connection& c = *static_cast<Connection*>(token);
  c.recv_pending = false;
  --c.outstanding;
  if (c.state == ConnState::Closing) {
    maybe_free(c);
    return;
  }
  if (n <= 0) {  // EOF, reset, or an unexpected cancellation
    begin_close(c);
    return;
  }
  if (c.state == ConnState::Sending || c.state == ConnState::AwaitingApp) {
    // Only reachable while a timeout response is being written; the
    // connection closes after it, so the bytes are irrelevant.
    return;
  }
  if (c.state == ConnState::Idle) {
    c.state = ConnState::Receiving;
    arm_timeout(c, cfg_.limits.header_timeout_ms, TimeoutKind::Header);
  }
  c.rlen += static_cast<std::size_t>(n);
  process_input(c);
}

void IngressServer::on_send(void* token, ssize_t n) {
  Connection& c = *static_cast<Connection*>(token);
  c.send_pending = false;
  --c.outstanding;
  if (c.state == ConnState::Closing) {
    maybe_free(c);
    return;
  }
  if (n <= 0) {
    begin_close(c);
    return;
  }
  c.out_sent += static_cast<std::size_t>(n);
  if (c.out_sent < c.out.size()) {
    submit_send(c);
    return;
  }
  c.out.clear();
  c.out_sent = 0;
  if (!c.pending_out.empty()) {
    c.out.swap(c.pending_out);
    submit_send(c);
    return;
  }
  if (c.state == ConnState::Sending) after_response(c);
  // else: an interim 100 Continue finished while still receiving.
}

// ---------------------------------------------------------------------------
// Protocol

void IngressServer::process_input(Connection& c) {
  if (c.rlen == 0) {
    submit_recv(c);
    return;
  }
  const FeedResult r = c.parser.feed(c.rbuf.get(), c.rlen);
  switch (r.status) {
    case FeedStatus::NeedMore: {
      c.rlen = 0;
      if (c.parser.headers_complete() && !c.body_timer_armed) {
        c.body_timer_armed = true;
        arm_timeout(c, cfg_.limits.body_timeout_ms, TimeoutKind::Body);
        if (c.parser.current().expect_continue && !c.continue_sent) {
          c.continue_sent = true;
          queue_output(c, "HTTP/1.1 100 Continue\r\n\r\n");
        }
      }
      submit_recv(c);
      return;
    }
    case FeedStatus::Error: {
      const ParseError& e = c.parser.error();
      switch (e.kind) {
        case ParseErrorKind::Framing: inc(counters_.parse_errors_framing); break;
        case ParseErrorKind::Smuggling: inc(counters_.parse_errors_smuggling); break;
        case ParseErrorKind::Limit: inc(counters_.parse_errors_limit); break;
      }
      budget_.release(c.parser.take_reservation());
      c.timeout_kind = TimeoutKind::None;
      const char* code = e.kind == ParseErrorKind::Smuggling ? "REQUEST_SMUGGLING"
                         : e.kind == ParseErrorKind::Limit  ? limit_code(e.http_status)
                                                            : "MALFORMED_REQUEST";
      send_error(c, e.http_status, code, e.reason != nullptr ? e.reason : "malformed request", true);
      return;
    }
    case FeedStatus::Complete: {
      const std::size_t leftover = c.rlen - r.consumed;
      if (leftover > 0) std::memmove(c.rbuf.get(), c.rbuf.get() + r.consumed, leftover);
      c.rlen = leftover;
      c.timeout_kind = TimeoutKind::None;
      ParsedRequest req = c.parser.take_request();
      handle_request(c, std::move(req));
      return;
    }
  }
}

void IngressServer::release_body(ParsedRequest& req) noexcept {
  budget_.release(req.reserved_bytes);
  req.reserved_bytes = 0;
}

void IngressServer::handle_request(Connection& c, ParsedRequest&& req) {
  inc(counters_.requests_total);
  ++c.requests;
  c.keep_alive = req.keep_alive && c.requests < cfg_.limits.max_requests_per_connection;
  c.is_head = req.method == "HEAD";

  const RouteMatch route = match_route(req.method, req.target);
  switch (route.kind) {
    case RouteKind::Health: {
      release_body(req);
      Response r;
      r.status = 200;
      r.headers.emplace_back("content-type", "application/json");
      r.body = std::string("{\"status\":\"ok\",\"backend\":\"") + backend_name(loop_->backend()) + "\"}";
      write_response(c, r);
      return;
    }
    case RouteKind::NotFound:
      release_body(req);
      inc(counters_.route_not_found);
      send_error(c, 404, "NOT_FOUND", "route not found", false);
      return;
    case RouteKind::MethodNotAllowed: {
      release_body(req);
      inc(counters_.method_not_allowed);
      Response r = json_error(405, "METHOD_NOT_ALLOWED", "method not allowed for this route");
      r.headers.emplace_back("allow", req.target.rfind("/healthz", 0) == 0 ? "GET, HEAD" : "POST");
      write_response(c, r);
      return;
    }
    case RouteKind::Ingest:
      break;
  }

  const BodyContract contract = classify_media_type(req.media_type);
  if (contract == BodyContract::Unsupported) {
    release_body(req);
    inc(counters_.unsupported_media_type);
    send_error(c, 415, "UNSUPPORTED_MEDIA_TYPE",
               "content-type must be application/json, application/*+json or application/x-www-form-urlencoded",
               false);
    return;
  }
  if (stopping_.load(std::memory_order_acquire)) {
    release_body(req);
    inc(counters_.overloaded);
    send_error(c, 503, "SHUTTING_DOWN", "server is shutting down", true);
    return;
  }
  if (get(counters_.inflight) >= cfg_.limits.max_inflight) {
    release_body(req);
    inc(counters_.overloaded);
    send_error(c, 503, "OVERLOADED", "too many requests in flight", false);
    return;
  }

  JsonInspection json;
  if (contract == BodyContract::Json) {
    json = inspector_.inspect(req.body);
    if (!json.valid) {
      release_body(req);
      inc(counters_.json_invalid);
      send_error(c, 400, "MALFORMED_BODY", "body is not valid JSON: " + json.error, false);
      return;
    }
  }

  DispatchedRequest d;
  d.id = make_request_id(cfg_.thread_index, c.slot, c.generation);
  d.request = std::move(req);
  d.tenant_id = route.tenant_id;
  d.source_id = route.source_id;
  d.json = std::move(json);
  d.remote_addr = c.remote;

  c.state = ConnState::AwaitingApp;
  begin_awaiting(c, d.id);  // before the hand-off: JavaScript may answer at once
  // Count the request before the hand-off too: JavaScript can read the counters (or answer) the instant dispatch
  // returns, and would otherwise see `inflight` still at zero while this thread has not yet incremented it.
  inc(counters_.inflight);
  inc(counters_.requests_dispatched);
  if (!sink_.dispatch(d)) {
    dec(counters_.inflight);
    dec(counters_.requests_dispatched);
    end_awaiting(c);
    release_body(d.request);
    inc(counters_.overloaded);
    send_error(c, 503, "OVERLOADED", "application queue is full", false);
    return;
  }
  arm_timeout(c, cfg_.limits.response_timeout_ms, TimeoutKind::App);
}

void IngressServer::write_response(Connection& c, const Response& response) {
  if (stopping_.load(std::memory_order_acquire)) c.close_after_send = true;
  c.state = ConnState::Sending;
  if (response.status >= 500) inc(counters_.responses_5xx);
  else if (response.status >= 400) inc(counters_.responses_4xx);
  else inc(counters_.responses_2xx);
  std::string buf;
  serialize_response(response, c.keep_alive && !c.close_after_send, c.is_head, buf);
  queue_output(c, buf);
}

void IngressServer::send_error(Connection& c, int status, std::string_view code, std::string_view message,
                               bool close) {
  if (close) c.close_after_send = true;
  write_response(c, json_error(status, code, message));
}

void IngressServer::after_response(Connection& c) {
  if (c.close_after_send || !c.keep_alive || stopping_.load(std::memory_order_acquire)) {
    begin_close(c);
    return;
  }
  c.is_head = false;
  c.continue_sent = false;
  c.body_timer_armed = false;
  end_awaiting(c);
  c.parser.reset();
  if (c.rlen > 0) {
    // Pipelined bytes were buffered while the response was written.
    c.state = ConnState::Receiving;
    arm_timeout(c, cfg_.limits.header_timeout_ms, TimeoutKind::Header);
    process_input(c);
  } else {
    c.state = ConnState::Idle;
    arm_timeout(c, cfg_.limits.keepalive_idle_ms, TimeoutKind::Idle);
    submit_recv(c);
  }
}

// ---------------------------------------------------------------------------
// Timers

void IngressServer::arm_timeout(Connection& c, std::uint32_t ms, TimeoutKind kind) {
  c.deadline_ms = now_ms() + ms;
  c.timeout_kind = kind;
  timers_.arm(c.deadline_ms, c.slot, c.generation);
}

void IngressServer::process_timers(std::uint64_t now) {
  timers_.pop_expired(now, [this](const TimerHeap::Entry& e) {
    Connection* c = lookup(e.slot, e.generation);
    if (c == nullptr || c->timeout_kind == TimeoutKind::None || c->deadline_ms != e.deadline_ms ||
        c->state == ConnState::Closing) {
      return;  // stale entry (re-armed or already handled)
    }
    handle_timeout(*c);
  });
}

void IngressServer::handle_timeout(Connection& c) {
  const TimeoutKind kind = c.timeout_kind;
  c.timeout_kind = TimeoutKind::None;
  switch (kind) {
    case TimeoutKind::Header:
    case TimeoutKind::Body:
      inc(counters_.parse_errors_timeout);
      budget_.release(c.parser.take_reservation());
      send_error(c, 408, "REQUEST_TIMEOUT", "request was not received in time", true);
      return;
    case TimeoutKind::Idle:
      begin_close(c);
      return;
    case TimeoutKind::App:
      if (c.state != ConnState::AwaitingApp) return;
      dec(counters_.inflight);
      inc(counters_.app_timeouts);
      end_awaiting(c);  // a late respond() is now stale, and says so
      send_error(c, 503, "UPSTREAM_TIMEOUT", "application did not respond in time", true);
      return;
    case TimeoutKind::None:
      return;
  }
}

// ---------------------------------------------------------------------------
// Responses from the application

void IngressServer::drain_responses() {
  responses_.drain(drained_);
  for (AppResponse& item : drained_) {
    const std::uint32_t slot = static_cast<std::uint32_t>((item.request_id >> 32) & (kMaxSlots - 1));
    const auto generation = static_cast<std::uint32_t>(item.request_id & 0xFFFF'FFFFu);
    Connection* c = lookup(slot, generation);
    if (c == nullptr || c->state != ConnState::AwaitingApp || c->app_request_id != item.request_id ||
        item.request_id == 0) {
      inc(counters_.stale_responses);
      continue;
    }
    dec(counters_.inflight);
    c->timeout_kind = TimeoutKind::None;
    end_awaiting(*c);
    write_response(*c, item.response);
  }
  drained_.clear();
}

// ---------------------------------------------------------------------------
// Close / shutdown

void IngressServer::begin_close(Connection& c) {
  if (c.state == ConnState::Closing) return;
  if (c.state == ConnState::AwaitingApp) {
    dec(counters_.inflight);
    end_awaiting(c);
  }
  c.state = ConnState::Closing;
  c.timeout_kind = TimeoutKind::None;
  budget_.release(c.parser.take_reservation());
  if (c.outstanding > 0) {
    const unsigned discarded = loop_->cancel(&c, c.fd.get());
    c.outstanding -= std::min(discarded, c.outstanding);
    if (discarded > 0) {
      c.recv_pending = false;
      c.send_pending = false;
    }
  }
  maybe_free(c);
}

void IngressServer::maybe_free(Connection& c) {
  if (c.state == ConnState::Closing && c.outstanding == 0) free_connection(c);
}

void IngressServer::free_connection(Connection& c) {
  const std::uint32_t slot = c.slot;
  std::uint32_t& generation = generations_[slot];
  if (++generation == 0) ++generation;  // 0 is never a valid generation
  slots_[slot].reset();  // `c` is gone from here on
  free_slots_.push_back(slot);
  dec(counters_.connections_active);
}

void IngressServer::close_idle_connections() {
  for (std::size_t i = 0; i < slots_.size(); ++i) {
    Connection* c = slots_[i].get();
    if (c == nullptr) continue;
    const bool fresh = c->state == ConnState::Receiving && !c->parser.message_started() && c->rlen == 0;
    if (c->state == ConnState::Idle || fresh) begin_close(*c);
  }
}

void IngressServer::force_close_all() {
  for (std::size_t i = 0; i < slots_.size(); ++i) {
    Connection* c = slots_[i].get();
    if (c != nullptr) begin_close(*c);
  }
}

}  // namespace pulsehook::ingress
