#pragma once

#include <cstddef>
#include <unordered_map>

#include "core/event_loop.hpp"
#include "core/unique_fd.hpp"

namespace pulsehook::ingress {

// Readiness-based backend (fallback when io_uring is unavailable, e.g.
// under Docker's default seccomp profile). Level-triggered epoll; each
// submitted recv/send is performed when the socket becomes ready and then
// reported through IoHandler exactly like an io_uring completion.
class EpollLoop final : public EventLoop {
 public:
  EpollLoop();
  ~EpollLoop() override;

  Backend backend() const noexcept override { return Backend::Epoll; }
  void set_handler(IoHandler* handler) noexcept override { handler_ = handler; }
  void listen_on(int listen_fd) override;
  void stop_listening() override;
  void recv(void* token, int fd, char* buf, std::size_t len) override;
  void send(void* token, int fd, const char* buf, std::size_t len) override;
  unsigned cancel(void* token, int fd) override;
  void run_once(int timeout_ms) override;
  void wake() noexcept override;

 private:
  struct FdState {
    void* token = nullptr;
    bool registered = false;
    bool want_recv = false;
    char* rbuf = nullptr;
    std::size_t rlen = 0;
    bool want_send = false;
    const char* sbuf = nullptr;
    std::size_t slen = 0;
  };

  FdState& state_for(int fd, void* token);
  void update_interest(int fd, FdState& st);
  void handle_ready(int fd, unsigned events);
  void drain_accept();

  UniqueFd epoll_;
  UniqueFd wake_fd_;
  int listen_fd_ = -1;
  IoHandler* handler_ = nullptr;
  std::unordered_map<int, FdState> fds_;
};

}  // namespace pulsehook::ingress
