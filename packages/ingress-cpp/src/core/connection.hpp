#pragma once

#include <cstddef>
#include <cstdint>
#include <memory>
#include <string>
#include <utility>

#include "core/http_parser.hpp"
#include "core/limits.hpp"
#include "core/unique_fd.hpp"

namespace pulsehook::ingress {

enum class ConnState : std::uint8_t {
  Receiving,   // reading a request (header or body)
  Idle,        // keep-alive, between requests
  AwaitingApp, // request handed to JS, waiting for respond()
  Sending,     // writing a response
  Closing,     // cancelled; freed when no operation is outstanding
};

enum class TimeoutKind : std::uint8_t { None, Header, Body, Idle, App };

// Per-connection state, owned by exactly one ingress thread and referenced
// only through its slot; never shared with JavaScript (request ids are
// opaque, see IngressServer::make_request_id).
struct Connection {
  static constexpr std::size_t kRecvBufferBytes = 16 * 1024;

  Connection(std::uint32_t slot_in, std::uint32_t generation_in, UniqueFd fd_in, const Limits& limits,
             std::string remote_in)
      : slot(slot_in),
        generation(generation_in),
        fd(std::move(fd_in)),
        parser(limits),
        rbuf(std::make_unique<char[]>(kRecvBufferBytes)),
        remote(std::move(remote_in)) {}

  Connection(const Connection&) = delete;
  Connection& operator=(const Connection&) = delete;

  const std::uint32_t slot;
  const std::uint32_t generation;
  UniqueFd fd;
  HttpParser parser;

  std::unique_ptr<char[]> rbuf;
  std::size_t rlen = 0;  // bytes in rbuf not yet consumed by the parser

  std::string out;              // response bytes being written
  std::size_t out_sent = 0;
  std::string pending_out;      // queued while a send is in flight (never mutate `out` then)

  ConnState state = ConnState::Receiving;
  unsigned outstanding = 0;     // recv/send operations awaiting completion
  bool recv_pending = false;
  bool send_pending = false;
  bool close_after_send = false;
  bool keep_alive = false;
  bool is_head = false;
  bool continue_sent = false;
  bool body_timer_armed = false;
  std::uint32_t requests = 0;

  std::uint64_t deadline_ms = 0;
  TimeoutKind timeout_kind = TimeoutKind::None;
  std::uint64_t app_request_id = 0;
  std::string remote;
};

}  // namespace pulsehook::ingress
