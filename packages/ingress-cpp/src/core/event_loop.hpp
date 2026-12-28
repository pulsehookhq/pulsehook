#pragma once

#include <sys/types.h>

#include <cstddef>
#include <memory>

namespace pulsehook::ingress {

enum class Backend { IoUring, Epoll };

const char* backend_name(Backend b) noexcept;

struct BackendProbe {
  bool io_uring_available = false;
  int io_uring_errno = 0;  // EPERM (seccomp), ENOSYS (kernel), etc. when unavailable
};

// Creates a tiny ring and checks the features IoUringLoop needs (timed waits,
// cancel-by-fd). Docker's default seccomp profile denies io_uring_setup
// (EPERM); kernels without io_uring return ENOSYS; kernels older than 5.19
// lack cancel-by-fd (EINVAL) or extended wait args (EOPNOTSUPP).
BackendProbe probe_io_uring() noexcept;

// Receives I/O completions on the loop thread. Every recv/send submitted
// through EventLoop produces exactly one on_recv/on_send callback with the
// same token, unless cancel() reported that it discarded the operation.
// Result convention: n > 0 bytes, n == 0 EOF (recv only), n < 0 is -errno
// (including -ECANCELED after cancel()).
class IoHandler {
 public:
  virtual ~IoHandler() = default;
  virtual void on_accept(int fd) = 0;  // non-blocking, CLOEXEC client socket
  virtual void on_recv(void* token, ssize_t n) = 0;
  virtual void on_send(void* token, ssize_t n) = 0;
  virtual void on_wake() = 0;  // wake() was called from another thread
};

// Minimal proactor interface shared by the io_uring and epoll backends so
// the server's protocol logic is written once (ADR-003). One loop per
// ingress thread; only wake() may be called from other threads.
class EventLoop {
 public:
  virtual ~EventLoop() = default;
  virtual Backend backend() const noexcept = 0;
  virtual void set_handler(IoHandler* handler) noexcept = 0;

  virtual void listen_on(int listen_fd) = 0;
  virtual void stop_listening() = 0;

  // At most one recv and one send may be outstanding per token at a time.
  virtual void recv(void* token, int fd, char* buf, std::size_t len) = 0;
  virtual void send(void* token, int fd, const char* buf, std::size_t len) = 0;

  // Stops delivering completions for `token`. Returns how many pending
  // operations were discarded *without* a callback (epoll: all of them;
  // io_uring: none — they complete with -ECANCELED).
  virtual unsigned cancel(void* token, int fd) = 0;

  // Processes ready completions, waiting at most timeout_ms (-1 = forever).
  virtual void run_once(int timeout_ms) = 0;

  // Thread-safe: makes run_once return promptly and calls on_wake().
  virtual void wake() noexcept = 0;
};

// `entries` sizes the io_uring submission queue; ignored by epoll.
std::unique_ptr<EventLoop> make_event_loop(Backend backend, unsigned entries);

}  // namespace pulsehook::ingress
