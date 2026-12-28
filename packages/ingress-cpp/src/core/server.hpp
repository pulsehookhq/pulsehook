#pragma once

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <string>
#include <string_view>
#include <vector>

#include "core/buffer_budget.hpp"
#include "core/connection.hpp"
#include "core/event_loop.hpp"
#include "core/json_inspector.hpp"
#include "core/limits.hpp"
#include "core/request.hpp"
#include "core/response.hpp"
#include "core/response_queue.hpp"
#include "core/timer_heap.hpp"
#include "core/unique_fd.hpp"

namespace pulsehook::ingress {

struct ServerConfig {
  std::string host = "127.0.0.1";
  std::uint16_t port = 0;  // 0 = ephemeral, read back with bound_port()
  Backend backend = Backend::Epoll;
  unsigned ring_entries = 1024;
  Limits limits;
  std::uint8_t thread_index = 0;  // encoded into request ids
};

// A fully framed, routed and (for JSON) validated request, ready for the
// application. The body's budget reservation travels with it.
struct DispatchedRequest {
  std::uint64_t id = 0;
  ParsedRequest request;
  std::string tenant_id;
  std::string source_id;
  JsonInspection json;  // valid == false for opaque (form-encoded) bodies
  std::string remote_addr;
};

// Where dispatched requests go (the addon's ThreadSafeFunction). Returning
// false means the sink did not take the request (queue full); the server
// answers 503 and releases the body itself.
class RequestSink {
 public:
  virtual ~RequestSink() = default;
  virtual bool dispatch(DispatchedRequest& request) = 0;
};

struct StatsSnapshot {
  std::uint64_t connections_accepted = 0;
  std::uint64_t connections_rejected = 0;
  std::uint64_t connections_active = 0;
  std::uint64_t requests_total = 0;
  std::uint64_t requests_dispatched = 0;
  std::uint64_t inflight = 0;
  std::uint64_t responses_2xx = 0;
  std::uint64_t responses_4xx = 0;
  std::uint64_t responses_5xx = 0;
  std::uint64_t parse_errors_framing = 0;
  std::uint64_t parse_errors_smuggling = 0;
  std::uint64_t parse_errors_limit = 0;
  std::uint64_t parse_errors_timeout = 0;
  std::uint64_t json_invalid = 0;
  std::uint64_t unsupported_media_type = 0;
  std::uint64_t route_not_found = 0;
  std::uint64_t method_not_allowed = 0;
  std::uint64_t overloaded = 0;
  std::uint64_t app_timeouts = 0;
  std::uint64_t stale_responses = 0;
  std::uint64_t buffer_bytes_used = 0;
};

// One ingress thread: a listening socket, an event loop and the HTTP/1.1
// protocol driver for its connections. Everything runs on the thread that
// calls run(), except respond(), stop() and stats(), which are thread-safe.
class IngressServer final : public IoHandler {
 public:
  IngressServer(ServerConfig cfg, BufferBudget& budget, RequestSink& sink);
  ~IngressServer() override;
  IngressServer(const IngressServer&) = delete;
  IngressServer& operator=(const IngressServer&) = delete;

  // Binds and listens (SO_REUSEADDR + SO_REUSEPORT). Throws std::system_error.
  void bind_and_listen();
  std::uint16_t bound_port() const noexcept { return bound_port_; }
  Backend backend() const noexcept { return loop_->backend(); }

  // Runs until stop() has been called and every connection is closed.
  void run();
  bool running() const noexcept { return running_.load(std::memory_order_acquire); }

  // Thread-safe. Returns true when the id was still awaiting its answer and the response was queued; false (and
  // counted as stale) when it is unknown, was already answered, timed out, or its connection closed. A true return
  // means "accepted": the connection can still close before the loop thread writes it, which is counted as stale too.
  bool respond(std::uint64_t request_id, Response&& response);

  // Thread-safe. Stops accepting, closes idle connections, waits up to
  // grace_ms for in-flight requests, then closes everything.
  void stop(std::uint32_t grace_ms) noexcept;

  StatsSnapshot stats() const noexcept;

  // (thread << 56) | (slot << 32) | generation: opaque to JavaScript, and a
  // reused slot gets a new generation so late responses cannot hit the
  // wrong connection.
  static std::uint64_t make_request_id(std::uint8_t thread, std::uint32_t slot, std::uint32_t generation) noexcept;

  // IoHandler (loop thread only)
  void on_accept(int fd) override;
  void on_recv(void* token, ssize_t n) override;
  void on_send(void* token, ssize_t n) override;
  void on_wake() override;

 private:
  struct Counters {
    std::atomic<std::uint64_t> connections_accepted{0};
    std::atomic<std::uint64_t> connections_rejected{0};
    std::atomic<std::uint64_t> connections_active{0};
    std::atomic<std::uint64_t> requests_total{0};
    std::atomic<std::uint64_t> requests_dispatched{0};
    std::atomic<std::uint64_t> inflight{0};
    std::atomic<std::uint64_t> responses_2xx{0};
    std::atomic<std::uint64_t> responses_4xx{0};
    std::atomic<std::uint64_t> responses_5xx{0};
    std::atomic<std::uint64_t> parse_errors_framing{0};
    std::atomic<std::uint64_t> parse_errors_smuggling{0};
    std::atomic<std::uint64_t> parse_errors_limit{0};
    std::atomic<std::uint64_t> parse_errors_timeout{0};
    std::atomic<std::uint64_t> json_invalid{0};
    std::atomic<std::uint64_t> unsupported_media_type{0};
    std::atomic<std::uint64_t> route_not_found{0};
    std::atomic<std::uint64_t> method_not_allowed{0};
    std::atomic<std::uint64_t> overloaded{0};
    std::atomic<std::uint64_t> app_timeouts{0};
    std::atomic<std::uint64_t> stale_responses{0};
  };

  static bool admit_thunk(void* ctx, std::size_t bytes) noexcept;

  Connection* lookup(std::uint32_t slot, std::uint32_t generation) noexcept;
  void submit_recv(Connection& c);
  void submit_send(Connection& c);
  void queue_output(Connection& c, std::string_view bytes);
  void process_input(Connection& c);
  void handle_request(Connection& c, ParsedRequest&& req);
  void write_response(Connection& c, const Response& response);
  void send_error(Connection& c, int status, std::string_view code, std::string_view message, bool close);
  void after_response(Connection& c);
  void arm_timeout(Connection& c, std::uint32_t ms, TimeoutKind kind);
  void process_timers(std::uint64_t now);
  void handle_timeout(Connection& c);
  void drain_responses();
  void begin_close(Connection& c);
  void maybe_free(Connection& c);
  void free_connection(Connection& c);
  void close_idle_connections();
  void force_close_all();
  void release_body(ParsedRequest& req) noexcept;

  // The loop thread owns every Connection, so another thread cannot read one to learn whether a request is still
  // awaited. Instead each slot has an atomic holding the id of the request currently awaiting the application (0 =
  // none): the loop thread publishes it before the request is handed to JavaScript and clears it when the request
  // ends (answered, timed out, connection closed), and respond() claims it with a compare-and-swap. No lock, no
  // allocation, and a late or repeated respond() loses the swap.
  void begin_awaiting(Connection& c, std::uint64_t id) noexcept;
  void end_awaiting(Connection& c) noexcept;

  ServerConfig cfg_;
  BufferBudget& budget_;
  RequestSink& sink_;
  JsonInspector inspector_;

  std::vector<std::unique_ptr<Connection>> slots_;
  std::vector<std::uint32_t> generations_;
  // One entry per possible slot (max_connections); fixed at construction so other threads may index it.
  std::unique_ptr<std::atomic<std::uint64_t>[]> awaiting_;
  std::size_t awaiting_size_ = 0;
  std::vector<std::uint32_t> free_slots_;
  TimerHeap timers_;
  ResponseQueue responses_;
  std::vector<AppResponse> drained_;

  UniqueFd listen_fd_;
  std::uint16_t bound_port_ = 0;

  std::atomic<bool> running_{false};
  std::atomic<bool> stopping_{false};
  std::atomic<std::uint64_t> grace_deadline_ms_{0};
  Counters counters_;

  // Declared last so it is destroyed first: pending operations are drained
  // while the connection buffers they reference still exist.
  std::unique_ptr<EventLoop> loop_;
};

}  // namespace pulsehook::ingress
