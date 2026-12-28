// Node-API binding for the native ingress (ADR-002, ADR-005).
//
// Threading model: N ingress threads each own an IngressServer (SO_REUSEPORT
// listeners on one port). Framed, routed, validated requests cross to the
// Node main thread through one bounded TypedThreadSafeFunction; when its
// queue is full the server answers 503 itself, so JavaScript is never the
// place where backpressure is lost. Responses come back through
// IngressServer::respond(), which is thread-safe. Nothing in here hands a raw
// pointer to JavaScript: request ids are opaque 64-bit values, and the body
// is a Buffer whose finalizer (external mode) or the copy (copy mode) ends
// the native reservation.
#include <napi.h>

#include <atomic>
#include <cstdint>
#include <ctime>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include "core/buffer_budget.hpp"
#include "core/event_loop.hpp"
#include "core/limits.hpp"
#include "core/server.hpp"

namespace {

using namespace pulsehook::ingress;

std::uint64_t monotonic_ns() noexcept {
  timespec ts{};
  ::clock_gettime(CLOCK_MONOTONIC, &ts);
  return static_cast<std::uint64_t>(ts.tv_sec) * 1'000'000'000ull + static_cast<std::uint64_t>(ts.tv_nsec);
}

// What travels through the ThreadSafeFunction. It carries its own budget
// handle so it can be settled even if the server object is already gone.
struct Envelope {
  DispatchedRequest req;
  std::shared_ptr<BufferBudget> budget;
  bool copy_body = false;
  std::uint64_t dispatched_ns = 0;
};

struct BodyHint {
  std::shared_ptr<BufferBudget> budget;
  std::size_t reserved;
};

// External-buffer finalizer: runs on the main thread when V8 collects the
// Buffer. This is the only place external-mode bodies are freed.
void finalize_body(Napi::Env /*env*/, char* data, BodyHint* hint) {
  delete[] data;
  hint->budget->release(hint->reserved);
  delete hint;
}

void call_js(Napi::Env env, Napi::Function js_callback, std::nullptr_t* /*context*/, Envelope* item);
using RequestTsfn = Napi::TypedThreadSafeFunction<std::nullptr_t, Envelope, call_js>;

Napi::String str(Napi::Env env, const std::string& s) { return Napi::String::New(env, s); }

void call_js(Napi::Env env, Napi::Function js_callback, std::nullptr_t* /*context*/, Envelope* item) {
  const std::unique_ptr<Envelope> guard(item);
  DispatchedRequest& d = item->req;
  const std::size_t reserved = d.request.reserved_bytes;
  if (env == nullptr || js_callback == nullptr) {
    // The function is being finalized (env teardown): settle the reservation.
    item->budget->release(reserved);
    return;
  }

  Napi::HandleScope scope(env);

  // Object/array/string construction below can throw (Napi::Error on a
  // failed napi call, or std::bad_alloc from the standard containers) before
  // js_callback.Call is ever reached. None of that may become a C++
  // exception unwinding across the N-API boundary, so every step that can
  // throw is guarded and settles the buffer-budget reservation itself.
  Napi::Object o;
  try {
    o = Napi::Object::New(env);
    o.Set("id", Napi::BigInt::New(env, d.id));
    o.Set("threadIndex", Napi::Number::New(env, static_cast<double>(d.id >> 56)));
    o.Set("method", str(env, d.request.method));
    o.Set("target", str(env, d.request.target));
    o.Set("httpVersion", str(env, std::to_string(d.request.http_major) + "." + std::to_string(d.request.http_minor)));

    Napi::Array raw = Napi::Array::New(env, d.request.headers.size() * 2);
    for (std::size_t i = 0; i < d.request.headers.size(); ++i) {
      raw.Set(static_cast<std::uint32_t>(i * 2), str(env, d.request.headers[i].name));
      raw.Set(static_cast<std::uint32_t>(i * 2 + 1), str(env, d.request.headers[i].value));
    }
    o.Set("rawHeaders", raw);
    o.Set("mediaType", str(env, d.request.media_type));
    o.Set("tenantId", str(env, d.tenant_id));
    o.Set("sourceId", str(env, d.source_id));
    o.Set("remoteAddress", str(env, d.remote_addr));
    o.Set("dispatchedAtNs", Napi::BigInt::New(env, item->dispatched_ns));

    Napi::Object json = Napi::Object::New(env);
    json.Set("valid", Napi::Boolean::New(env, d.json.valid));
    if (d.json.has_id) json.Set("id", str(env, d.json.id));
    if (d.json.has_type) json.Set("type", str(env, d.json.type));
    o.Set("json", json);
  } catch (...) {
    // Nothing has touched the body yet: the whole reservation is still ours.
    item->budget->release(reserved);
    napi_fatal_exception(env, Napi::String::New(env, "ingress: failed to build request object"));
    return;
  }

  const std::size_t size = d.request.body.size;
  char* data = d.request.body.data.get();
  try {
    if (item->copy_body || size == 0 || data == nullptr) {
      Napi::Buffer<char> body = size == 0 ? Napi::Buffer<char>::New(env, 0) : Napi::Buffer<char>::Copy(env, data, size);
      o.Set("body", body);
      item->budget->release(reserved);  // native copy is freed with the envelope
    } else {
      // Zero-copy handoff: V8 owns the bytes from here; the reservation is
      // released by finalize_body when the Buffer is collected.
      auto* hint = new BodyHint{item->budget, reserved};
      char* released = d.request.body.data.release();
      try {
        o.Set("body", Napi::Buffer<char>::NewOrCopy(env, released, size, finalize_body, hint));
      } catch (...) {
        // The finalizer was never wired: reclaim the bytes ourselves before
        // the reservation is released below, instead of leaking them.
        delete[] released;
        delete hint;
        throw;
      }
    }
  } catch (...) {
    item->budget->release(reserved);
    napi_fatal_exception(env, Napi::String::New(env, "ingress: failed to build request body"));
    return;
  }
  d.request.reserved_bytes = 0;

  try {
    js_callback.Call({o});
  } catch (const Napi::Error& err) {
    // A throwing handler is a programming error in the application layer;
    // surface it as an uncaught exception rather than swallowing it.
    napi_fatal_exception(env, err.Value());
  }
}

class TsfnSink final : public RequestSink {
 public:
  TsfnSink(RequestTsfn& tsfn, std::shared_ptr<BufferBudget> budget, bool copy_body)
      : tsfn_(tsfn), budget_(std::move(budget)), copy_body_(copy_body) {}

  bool dispatch(DispatchedRequest& r) override {
    auto item = std::make_unique<Envelope>();
    item->req = std::move(r);
    item->budget = budget_;
    item->copy_body = copy_body_;
    item->dispatched_ns = monotonic_ns();
    const napi_status status = tsfn_.NonBlockingCall(item.get());
    if (status != napi_ok) {
      r = std::move(item->req);  // give it back: the server answers 503 and releases the body
      return false;
    }
    item.release();  // owned by the queue; call_js frees it
    return true;
  }

 private:
  RequestTsfn& tsfn_;
  std::shared_ptr<BufferBudget> budget_;
  bool copy_body_;
};

// ---------------------------------------------------------------------------
// Option parsing

double number_or(const Napi::Object& obj, const char* key, double fallback) {
  const Napi::Value v = obj.Get(key);
  if (v.IsUndefined() || v.IsNull()) return fallback;
  if (!v.IsNumber()) throw Napi::TypeError::New(obj.Env(), std::string("option '") + key + "' must be a number");
  const double d = v.As<Napi::Number>().DoubleValue();
  if (!(d >= 0) || d > 9.0e15) throw Napi::RangeError::New(obj.Env(), std::string("option '") + key + "' out of range");
  return d;
}

std::string string_or(const Napi::Object& obj, const char* key, const std::string& fallback) {
  const Napi::Value v = obj.Get(key);
  if (v.IsUndefined() || v.IsNull()) return fallback;
  if (!v.IsString()) throw Napi::TypeError::New(obj.Env(), std::string("option '") + key + "' must be a string");
  return v.As<Napi::String>().Utf8Value();
}

struct Options {
  std::string host = "0.0.0.0";
  std::uint16_t port = 8080;
  unsigned threads = 1;
  std::string backend = "auto";
  bool copy_body = true;  // ADR-005: copy is the default body handoff
  std::size_t queue_limit = 0;
  Limits limits;
};

Options parse_options(const Napi::Object& obj) {
  Options o;
  o.host = string_or(obj, "host", o.host);
  o.port = static_cast<std::uint16_t>(number_or(obj, "port", o.port));
  o.threads = static_cast<unsigned>(number_or(obj, "threads", o.threads));
  if (o.threads == 0 || o.threads > 64) throw Napi::RangeError::New(obj.Env(), "threads must be in [1, 64]");
  o.backend = string_or(obj, "ioBackend", o.backend);
  if (o.backend != "auto" && o.backend != "io_uring" && o.backend != "epoll") {
    throw Napi::RangeError::New(obj.Env(), "ioBackend must be auto, io_uring or epoll");
  }
  const std::string body_mode = string_or(obj, "bodyMode", "copy");
  if (body_mode != "external" && body_mode != "copy") {
    throw Napi::RangeError::New(obj.Env(), "bodyMode must be external or copy");
  }
  o.copy_body = body_mode == "copy";

  Limits& l = o.limits;
  const Napi::Value lv = obj.Get("limits");
  if (!lv.IsUndefined() && !lv.IsNull()) {
    if (!lv.IsObject()) throw Napi::TypeError::New(obj.Env(), "limits must be an object");
    const Napi::Object lo = lv.As<Napi::Object>();
    l.max_request_line_bytes = static_cast<std::size_t>(number_or(lo, "maxRequestLineBytes", static_cast<double>(l.max_request_line_bytes)));
    l.max_header_bytes = static_cast<std::size_t>(number_or(lo, "maxHeaderBytes", static_cast<double>(l.max_header_bytes)));
    l.max_header_field_bytes = static_cast<std::size_t>(number_or(lo, "maxHeaderFieldBytes", static_cast<double>(l.max_header_field_bytes)));
    l.max_headers = static_cast<std::size_t>(number_or(lo, "maxHeaders", static_cast<double>(l.max_headers)));
    l.max_body_bytes = static_cast<std::size_t>(number_or(lo, "maxBodyBytes", static_cast<double>(l.max_body_bytes)));
    l.max_requests_per_connection = static_cast<std::uint32_t>(number_or(lo, "maxRequestsPerConnection", l.max_requests_per_connection));
    l.header_timeout_ms = static_cast<std::uint32_t>(number_or(lo, "headerTimeoutMs", l.header_timeout_ms));
    l.body_timeout_ms = static_cast<std::uint32_t>(number_or(lo, "bodyTimeoutMs", l.body_timeout_ms));
    l.keepalive_idle_ms = static_cast<std::uint32_t>(number_or(lo, "keepAliveIdleMs", l.keepalive_idle_ms));
    l.response_timeout_ms = static_cast<std::uint32_t>(number_or(lo, "responseTimeoutMs", l.response_timeout_ms));
    l.max_connections = static_cast<std::size_t>(number_or(lo, "maxConnections", static_cast<double>(l.max_connections)));
    l.max_inflight = static_cast<std::size_t>(number_or(lo, "maxInflight", static_cast<double>(l.max_inflight)));
    l.buffer_budget_bytes = static_cast<std::size_t>(number_or(lo, "bufferBudgetBytes", static_cast<double>(l.buffer_budget_bytes)));
  }
  if (l.max_connections == 0 || l.max_connections > (1u << 24)) {
    throw Napi::RangeError::New(obj.Env(), "limits.maxConnections must be in [1, 16777216]");
  }
  if (l.max_inflight == 0) throw Napi::RangeError::New(obj.Env(), "limits.maxInflight must be >= 1");
  if (l.buffer_budget_bytes < l.max_body_bytes) {
    throw Napi::RangeError::New(obj.Env(), "limits.bufferBudgetBytes must be >= limits.maxBodyBytes");
  }
  // limits.maxInflight is enforced per ingress thread (each thread's
  // IngressServer has its own inflight counter), but the TSFN queue below is
  // one shared instance across all threads. Sizing its default on maxInflight
  // alone starves it once threads > 1: every thread can admit up to
  // maxInflight requests, so the shared queue needs maxInflight * threads of
  // headroom to reflect the real worst case instead of a single thread's.
  const std::size_t default_queue_limit = l.max_inflight * static_cast<std::size_t>(o.threads);
  o.queue_limit = static_cast<std::size_t>(number_or(obj, "queueLimit", static_cast<double>(default_queue_limit)));
  if (o.queue_limit == 0) o.queue_limit = default_queue_limit;
  return o;
}

// ---------------------------------------------------------------------------

class ServerWrap final : public Napi::ObjectWrap<ServerWrap> {
 public:
  static Napi::Function Init(Napi::Env env) {
    return DefineClass(env, "Server",
                       {
                           InstanceMethod<&ServerWrap::Start>("start"),
                           InstanceMethod<&ServerWrap::Respond>("respond"),
                           InstanceMethod<&ServerWrap::Stats>("stats"),
                           InstanceMethod<&ServerWrap::Close>("close"),
                       });
  }

  explicit ServerWrap(const Napi::CallbackInfo& info) : Napi::ObjectWrap<ServerWrap>(info) {
    const Napi::Env env = info.Env();
    if (info.Length() < 2 || !info[0].IsObject() || !info[1].IsFunction()) {
      throw Napi::TypeError::New(env, "Server(options: object, onRequest: function)");
    }
    opts_ = parse_options(info[0].As<Napi::Object>());
    on_request_ = Napi::Persistent(info[1].As<Napi::Function>());
  }

  ~ServerWrap() override { Shutdown(); }

  // Called from CloseWorker (libuv pool) and from the env cleanup hook (main
  // thread); both can run during teardown, and two concurrent join() calls on
  // one std::thread are undefined behaviour, so joining is serialized.
  void JoinThreads() noexcept {
    const std::lock_guard<std::mutex> lock(join_mutex_);
    for (std::thread& t : threads_) {
      if (t.joinable()) t.join();
    }
    threads_.clear();
  }

  // Main thread, after the ingress threads are gone.
  void FinishClose() {
    if (state_ == State::Closed) return;
    state_ = State::Closed;
    servers_.clear();  // closes the listening sockets
    if (tsfn_) tsfn_.Release();
    tsfn_ = RequestTsfn();
    if (hook_registered_) {
      hook_registered_ = false;
      napi_remove_env_cleanup_hook(Env(), &ServerWrap::OnEnvCleanup, this);
    }
    if (self_ref_) {
      self_ref_ = false;
      Unref();
    }
  }

 private:
  enum class State { Created, Running, Closing, Closed };

  static void OnEnvCleanup(void* arg) {
    auto* self = static_cast<ServerWrap*>(arg);
    self->hook_registered_ = false;  // hooks are removed by Node after they run
    self->Shutdown();
  }

  // Emergency path (env teardown, or the wrapper being collected): stop
  // without grace, join, abort the queue. Idempotent, never throws.
  void Shutdown() noexcept {
    if (state_ == State::Created || state_ == State::Closed) {
      state_ = State::Closed;
      return;
    }
    for (auto& s : servers_) s->stop(0);
    JoinThreads();
    servers_.clear();
    if (tsfn_) tsfn_.Abort();
    tsfn_ = RequestTsfn();
    state_ = State::Closed;
  }

  Napi::Value Start(const Napi::CallbackInfo& info) {
    const Napi::Env env = info.Env();
    if (state_ != State::Created) throw Napi::Error::New(env, "ingress server already started");

    Backend backend = Backend::Epoll;
    int io_uring_errno = 0;
    if (opts_.backend != "epoll") {
      const BackendProbe probe = probe_io_uring();
      io_uring_errno = probe.io_uring_errno;
      if (probe.io_uring_available) {
        backend = Backend::IoUring;
      } else if (opts_.backend == "io_uring") {
        throw Napi::Error::New(env, std::string("io_uring is not available: ") + std::strerror(probe.io_uring_errno));
      }
    }
    backend_ = backend;

    budget_ = std::make_shared<BufferBudget>(opts_.limits.buffer_budget_bytes);
    tsfn_ = RequestTsfn::New(env, on_request_.Value(), "pulsehook-ingress", opts_.queue_limit, 1);
    sink_ = std::make_unique<TsfnSink>(tsfn_, budget_, opts_.copy_body);

    std::uint16_t port = opts_.port;
    try {
      for (unsigned i = 0; i < opts_.threads; ++i) {
        ServerConfig cfg;
        cfg.host = opts_.host;
        cfg.port = port;
        cfg.backend = backend;
        cfg.ring_entries = static_cast<unsigned>(std::min<std::size_t>(opts_.limits.max_connections * 2 + 64, 4096));
        cfg.limits = opts_.limits;
        cfg.thread_index = static_cast<std::uint8_t>(i);
        auto server = std::make_unique<IngressServer>(cfg, *budget_, *sink_);
        server->bind_and_listen();
        if (i == 0) port = server->bound_port();  // ephemeral port: siblings reuse it
        servers_.push_back(std::move(server));
      }
    } catch (const std::exception& e) {
      servers_.clear();
      tsfn_.Abort();
      tsfn_ = RequestTsfn();
      throw Napi::Error::New(env, std::string("ingress failed to listen: ") + e.what());
    }

    state_ = State::Running;
    Ref();  // keep the wrapper alive while native threads reference it
    self_ref_ = true;
    napi_add_env_cleanup_hook(env, &ServerWrap::OnEnvCleanup, this);
    hook_registered_ = true;

    for (auto& s : servers_) {
      IngressServer* raw = s.get();
      threads_.emplace_back([this, raw] {
        try {
          raw->run();
        } catch (const std::exception& e) {
          const std::lock_guard<std::mutex> lock(error_mutex_);
          last_thread_error_ = e.what();
          failed_threads_.fetch_add(1, std::memory_order_relaxed);
        }
      });
    }

    Napi::Object result = Napi::Object::New(env);
    result.Set("port", Napi::Number::New(env, port));
    result.Set("backend", Napi::String::New(env, backend_name(backend)));
    result.Set("ioUringErrno", Napi::Number::New(env, io_uring_errno));
    result.Set("threads", Napi::Number::New(env, opts_.threads));
    return result;
  }

  // respond(id: bigint, status: number, headers: [name, value][], body: Buffer) -> boolean
  Napi::Value Respond(const Napi::CallbackInfo& info) {
    const Napi::Env env = info.Env();
    if (info.Length() < 4 || !info[0].IsBigInt() || !info[1].IsNumber() || !info[2].IsArray() ||
        !info[3].IsBuffer()) {
      throw Napi::TypeError::New(env, "respond(id: bigint, status: number, headers: [string, string][], body: Buffer)");
    }
    if (state_ != State::Running && state_ != State::Closing) return Napi::Boolean::New(env, false);

    bool lossless = false;
    const std::uint64_t id = info[0].As<Napi::BigInt>().Uint64Value(&lossless);
    if (!lossless) throw Napi::RangeError::New(env, "request id is not a 64-bit unsigned integer");
    const std::uint64_t thread = id >> 56;
    if (thread >= servers_.size()) return Napi::Boolean::New(env, false);

    Response r;
    const double status = info[1].As<Napi::Number>().DoubleValue();
    if (!(status >= 100 && status <= 599)) throw Napi::RangeError::New(env, "status must be in [100, 599]");
    r.status = static_cast<int>(status);

    const Napi::Array headers = info[2].As<Napi::Array>();
    for (std::uint32_t i = 0; i < headers.Length(); ++i) {
      const Napi::Value pair = headers.Get(i);
      if (!pair.IsArray()) throw Napi::TypeError::New(env, "each header must be a [name, value] pair");
      const Napi::Array p = pair.As<Napi::Array>();
      const Napi::Value name = p.Get(0u);
      const Napi::Value value = p.Get(1u);
      if (!name.IsString() || !value.IsString()) throw Napi::TypeError::New(env, "header name and value must be strings");
      r.headers.emplace_back(name.As<Napi::String>().Utf8Value(), value.As<Napi::String>().Utf8Value());
    }
    const Napi::Buffer<char> body = info[3].As<Napi::Buffer<char>>();
    r.body.assign(body.Data(), body.Length());

    // False when the request is no longer awaited (answered, timed out, or its connection closed).
    return Napi::Boolean::New(env, servers_[thread]->respond(id, std::move(r)));
  }

  Napi::Value Stats(const Napi::CallbackInfo& info) {
    const Napi::Env env = info.Env();
    StatsSnapshot total;
    for (const auto& s : servers_) {
      const StatsSnapshot one = s->stats();
      total.connections_accepted += one.connections_accepted;
      total.connections_rejected += one.connections_rejected;
      total.connections_active += one.connections_active;
      total.requests_total += one.requests_total;
      total.requests_dispatched += one.requests_dispatched;
      total.inflight += one.inflight;
      total.responses_2xx += one.responses_2xx;
      total.responses_4xx += one.responses_4xx;
      total.responses_5xx += one.responses_5xx;
      total.parse_errors_framing += one.parse_errors_framing;
      total.parse_errors_smuggling += one.parse_errors_smuggling;
      total.parse_errors_limit += one.parse_errors_limit;
      total.parse_errors_timeout += one.parse_errors_timeout;
      total.json_invalid += one.json_invalid;
      total.unsupported_media_type += one.unsupported_media_type;
      total.route_not_found += one.route_not_found;
      total.method_not_allowed += one.method_not_allowed;
      total.overloaded += one.overloaded;
      total.app_timeouts += one.app_timeouts;
      total.stale_responses += one.stale_responses;
    }
    const auto num = [&](std::uint64_t v) { return Napi::Number::New(env, static_cast<double>(v)); };
    Napi::Object o = Napi::Object::New(env);
    o.Set("connectionsAccepted", num(total.connections_accepted));
    o.Set("connectionsRejected", num(total.connections_rejected));
    o.Set("connectionsActive", num(total.connections_active));
    o.Set("requestsTotal", num(total.requests_total));
    o.Set("requestsDispatched", num(total.requests_dispatched));
    o.Set("inflight", num(total.inflight));
    o.Set("responses2xx", num(total.responses_2xx));
    o.Set("responses4xx", num(total.responses_4xx));
    o.Set("responses5xx", num(total.responses_5xx));
    o.Set("parseErrorsFraming", num(total.parse_errors_framing));
    o.Set("parseErrorsSmuggling", num(total.parse_errors_smuggling));
    o.Set("parseErrorsLimit", num(total.parse_errors_limit));
    o.Set("parseErrorsTimeout", num(total.parse_errors_timeout));
    o.Set("jsonInvalid", num(total.json_invalid));
    o.Set("unsupportedMediaType", num(total.unsupported_media_type));
    o.Set("routeNotFound", num(total.route_not_found));
    o.Set("methodNotAllowed", num(total.method_not_allowed));
    o.Set("overloaded", num(total.overloaded));
    o.Set("appTimeouts", num(total.app_timeouts));
    o.Set("staleResponses", num(total.stale_responses));
    o.Set("bufferBytesUsed", num(budget_ ? budget_->used() : 0));
    o.Set("bufferBytesLimit", num(opts_.limits.buffer_budget_bytes));
    o.Set("backend", Napi::String::New(env, state_ == State::Created ? "none" : backend_name(backend_)));
    o.Set("bodyMode", Napi::String::New(env, opts_.copy_body ? "copy" : "external"));
    o.Set("threads", num(servers_.size()));
    o.Set("queueLimit", num(opts_.queue_limit));
    o.Set("failedThreads", num(failed_threads_.load(std::memory_order_relaxed)));
    {
      const std::lock_guard<std::mutex> lock(error_mutex_);
      o.Set("lastThreadError", Napi::String::New(env, last_thread_error_));
    }
    const char* state = state_ == State::Created   ? "created"
                        : state_ == State::Running ? "running"
                        : state_ == State::Closing ? "closing"
                                                   : "closed";
    o.Set("state", Napi::String::New(env, state));
    return o;
  }

  class CloseWorker final : public Napi::AsyncWorker {
   public:
    CloseWorker(Napi::Env env, ServerWrap& wrap, Napi::Promise::Deferred deferred)
        : Napi::AsyncWorker(env, "pulsehook-ingress-close"), wrap_(wrap), deferred_(std::move(deferred)) {}
    void Execute() override { wrap_.JoinThreads(); }
    void OnOK() override {
      wrap_.FinishClose();
      deferred_.Resolve(Env().Undefined());
    }
    void OnError(const Napi::Error& e) override {
      wrap_.FinishClose();
      deferred_.Reject(e.Value());
    }

   private:
    ServerWrap& wrap_;
    Napi::Promise::Deferred deferred_;
  };

  // close(graceMs: number) -> Promise<void>
  Napi::Value Close(const Napi::CallbackInfo& info) {
    const Napi::Env env = info.Env();
    auto deferred = Napi::Promise::Deferred::New(env);
    const double grace = info.Length() > 0 && info[0].IsNumber() ? info[0].As<Napi::Number>().DoubleValue() : 5000;
    if (state_ == State::Created || state_ == State::Closed) {
      state_ = State::Closed;
      deferred.Resolve(env.Undefined());
      return deferred.Promise();
    }
    if (state_ == State::Closing) {
      deferred.Reject(Napi::Error::New(env, "close() already in progress").Value());
      return deferred.Promise();
    }
    state_ = State::Closing;
    const auto grace_ms = static_cast<std::uint32_t>(grace >= 0 && grace < 3.6e6 ? grace : 5000);
    for (auto& s : servers_) s->stop(grace_ms);
    auto* worker = new CloseWorker(env, *this, deferred);
    worker->Queue();
    return deferred.Promise();
  }

  Options opts_;
  Napi::FunctionReference on_request_;
  std::shared_ptr<BufferBudget> budget_;
  RequestTsfn tsfn_;
  std::unique_ptr<TsfnSink> sink_;
  std::vector<std::unique_ptr<IngressServer>> servers_;
  std::vector<std::thread> threads_;
  Backend backend_ = Backend::Epoll;
  State state_ = State::Created;
  bool self_ref_ = false;
  bool hook_registered_ = false;
  std::mutex join_mutex_;
  std::mutex error_mutex_;
  std::string last_thread_error_;
  std::atomic<unsigned> failed_threads_{0};
};

Napi::Value ProbeIoUring(const Napi::CallbackInfo& info) {
  const Napi::Env env = info.Env();
  const BackendProbe probe = probe_io_uring();
  Napi::Object o = Napi::Object::New(env);
  o.Set("available", Napi::Boolean::New(env, probe.io_uring_available));
  o.Set("errno", Napi::Number::New(env, probe.io_uring_errno));
  o.Set("message", Napi::String::New(env, probe.io_uring_available ? "" : std::strerror(probe.io_uring_errno)));
  return o;
}

Napi::Object Init(Napi::Env env, Napi::Object exports) {
  exports.Set("Server", ServerWrap::Init(env));
  exports.Set("probeIoUring", Napi::Function::New(env, ProbeIoUring));
  exports.Set("napiVersion", Napi::Number::New(env, NAPI_VERSION));
  return exports;
}

}  // namespace

NODE_API_MODULE(pulsehook_ingress, Init)
