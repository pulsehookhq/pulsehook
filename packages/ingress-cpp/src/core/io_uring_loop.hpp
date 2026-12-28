#pragma once

#include <liburing.h>

#include <cstddef>
#include <cstdint>

#include "core/event_loop.hpp"
#include "core/unique_fd.hpp"

namespace pulsehook::ingress {

// Completion-based backend on liburing (ADR-003). Every submitted
// operation carries a heap-allocated Op as its user_data; the CQE returns
// it, so completions are matched without any lookup table. accept is
// single-shot and re-armed after each completion (multishot accept would
// need IORING_CQE_F_MORE bookkeeping and gains nothing at webhook rates).
// The wake channel is an eventfd read that is re-armed after each wake.
class IoUringLoop final : public EventLoop {
 public:
  explicit IoUringLoop(unsigned entries);
  ~IoUringLoop() override;

  Backend backend() const noexcept override { return Backend::IoUring; }
  void set_handler(IoHandler* handler) noexcept override { handler_ = handler; }
  void listen_on(int listen_fd) override;
  void stop_listening() override;
  void recv(void* token, int fd, char* buf, std::size_t len) override;
  void send(void* token, int fd, const char* buf, std::size_t len) override;
  unsigned cancel(void* token, int fd) override;
  void run_once(int timeout_ms) override;
  void wake() noexcept override;

  // Operations submitted and not yet completed (accept and wake included).
  std::size_t outstanding() const noexcept { return outstanding_; }

 private:
  enum class OpKind : std::uint8_t { Accept, Recv, Send, Wake, Cancel };
  struct Op {
    OpKind kind;
    void* token;
    int fd;
  };

  io_uring_sqe* get_sqe();
  void submit_op(io_uring_sqe* sqe, OpKind kind, void* token, int fd);
  void arm_accept();
  void arm_wake();
  void complete(Op* op, int res);
  void drain_on_exit() noexcept;

  io_uring ring_{};
  bool ring_ready_ = false;
  UniqueFd wake_fd_;
  std::uint64_t wake_buf_ = 0;
  int listen_fd_ = -1;
  bool listening_ = false;
  bool exiting_ = false;
  std::size_t outstanding_ = 0;
  IoHandler* handler_ = nullptr;
};

}  // namespace pulsehook::ingress
