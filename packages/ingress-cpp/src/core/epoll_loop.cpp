#include "core/epoll_loop.hpp"

#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <sys/socket.h>
#include <unistd.h>

#include <cerrno>
#include <system_error>

namespace pulsehook::ingress {

namespace {
constexpr int kMaxEvents = 64;
constexpr int kMaxAcceptsPerWake = 256;
}  // namespace

EpollLoop::EpollLoop() : epoll_(::epoll_create1(EPOLL_CLOEXEC)), wake_fd_(::eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC)) {
  if (!epoll_) throw std::system_error(errno, std::generic_category(), "epoll_create1");
  if (!wake_fd_) throw std::system_error(errno, std::generic_category(), "eventfd");
  epoll_event ev{};
  ev.events = EPOLLIN;
  ev.data.fd = wake_fd_.get();
  if (::epoll_ctl(epoll_.get(), EPOLL_CTL_ADD, wake_fd_.get(), &ev) < 0) {
    throw std::system_error(errno, std::generic_category(), "epoll_ctl(wake)");
  }
}

EpollLoop::~EpollLoop() = default;

void EpollLoop::listen_on(int listen_fd) {
  epoll_event ev{};
  ev.events = EPOLLIN;
  ev.data.fd = listen_fd;
  if (::epoll_ctl(epoll_.get(), EPOLL_CTL_ADD, listen_fd, &ev) < 0) {
    throw std::system_error(errno, std::generic_category(), "epoll_ctl(listen)");
  }
  listen_fd_ = listen_fd;
}

void EpollLoop::stop_listening() {
  if (listen_fd_ < 0) return;
  ::epoll_ctl(epoll_.get(), EPOLL_CTL_DEL, listen_fd_, nullptr);
  listen_fd_ = -1;
}

EpollLoop::FdState& EpollLoop::state_for(int fd, void* token) {
  FdState& st = fds_[fd];
  st.token = token;
  return st;
}

void EpollLoop::update_interest(int fd, FdState& st) {
  const unsigned mask = (st.want_recv ? EPOLLIN : 0u) | (st.want_send ? EPOLLOUT : 0u);
  if (mask == 0) {
    if (st.registered) ::epoll_ctl(epoll_.get(), EPOLL_CTL_DEL, fd, nullptr);
    fds_.erase(fd);
    return;
  }
  epoll_event ev{};
  ev.events = mask;
  ev.data.fd = fd;
  const int op = st.registered ? EPOLL_CTL_MOD : EPOLL_CTL_ADD;
  if (::epoll_ctl(epoll_.get(), op, fd, &ev) < 0) {
    throw std::system_error(errno, std::generic_category(), "epoll_ctl");
  }
  st.registered = true;
}

void EpollLoop::recv(void* token, int fd, char* buf, std::size_t len) {
  FdState& st = state_for(fd, token);
  st.want_recv = true;
  st.rbuf = buf;
  st.rlen = len;
  update_interest(fd, st);
}

void EpollLoop::send(void* token, int fd, const char* buf, std::size_t len) {
  FdState& st = state_for(fd, token);
  st.want_send = true;
  st.sbuf = buf;
  st.slen = len;
  update_interest(fd, st);
}

unsigned EpollLoop::cancel(void* /*token*/, int fd) {
  const auto it = fds_.find(fd);
  if (it == fds_.end()) return 0;
  const unsigned discarded = (it->second.want_recv ? 1u : 0u) + (it->second.want_send ? 1u : 0u);
  if (it->second.registered) ::epoll_ctl(epoll_.get(), EPOLL_CTL_DEL, fd, nullptr);
  fds_.erase(it);
  return discarded;
}

void EpollLoop::wake() noexcept {
  ::eventfd_write(wake_fd_.get(), 1);
}

void EpollLoop::drain_accept() {
  for (int i = 0; i < kMaxAcceptsPerWake && listen_fd_ >= 0; ++i) {
    const int fd = ::accept4(listen_fd_, nullptr, nullptr, SOCK_NONBLOCK | SOCK_CLOEXEC);
    if (fd < 0) {
      if (errno == EINTR || errno == ECONNABORTED) continue;
      return;  // EAGAIN, EMFILE, ENFILE...: wait for the next readiness event
    }
    if (handler_) handler_->on_accept(fd);
    else ::close(fd);
  }
}

void EpollLoop::handle_ready(int fd, unsigned events) {
  auto it = fds_.find(fd);
  if (it == fds_.end()) return;

  if (it->second.want_recv && (events & (EPOLLIN | EPOLLHUP | EPOLLERR))) {
    FdState& st = it->second;
    const ssize_t n = ::recv(fd, st.rbuf, st.rlen, 0);
    if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)) {
      // spurious readiness; keep waiting
    } else {
      void* token = st.token;
      const int err = errno;
      st.want_recv = false;
      update_interest(fd, st);  // may erase `st`
      if (handler_) handler_->on_recv(token, n < 0 ? -err : n);
      it = fds_.find(fd);  // the handler may have cancelled or resubmitted
      if (it == fds_.end()) return;
    }
  }

  if (it->second.want_send && (events & (EPOLLOUT | EPOLLHUP | EPOLLERR))) {
    FdState& st = it->second;
    const ssize_t n = ::send(fd, st.sbuf, st.slen, MSG_NOSIGNAL);
    if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)) return;
    void* token = st.token;
    const int err = errno;
    st.want_send = false;
    update_interest(fd, st);
    if (handler_) handler_->on_send(token, n < 0 ? -err : n);
  }
}

void EpollLoop::run_once(int timeout_ms) {
  epoll_event events[kMaxEvents];
  const int n = ::epoll_wait(epoll_.get(), events, kMaxEvents, timeout_ms);
  if (n < 0) {
    if (errno == EINTR) return;
    throw std::system_error(errno, std::generic_category(), "epoll_wait");
  }
  for (int i = 0; i < n; ++i) {
    const int fd = events[i].data.fd;
    if (fd == wake_fd_.get()) {
      eventfd_t value = 0;
      ::eventfd_read(wake_fd_.get(), &value);
      if (handler_) handler_->on_wake();
    } else if (fd == listen_fd_) {
      drain_accept();
    } else {
      handle_ready(fd, events[i].events);
    }
  }
}

}  // namespace pulsehook::ingress
