#include "core/event_loop.hpp"

#include <liburing.h>
#include <sys/eventfd.h>
#include <unistd.h>

#include <cerrno>
#include <stdexcept>

#include "core/epoll_loop.hpp"
#include "core/io_uring_loop.hpp"

namespace pulsehook::ingress {

const char* backend_name(Backend b) noexcept {
  switch (b) {
    case Backend::IoUring: return "io_uring";
    case Backend::Epoll: return "epoll";
  }
  return "unknown";
}

BackendProbe probe_io_uring() noexcept {
  BackendProbe p;
  io_uring ring{};
  io_uring_params params{};
  const int rc = io_uring_queue_init_params(8, &ring, &params);
  if (rc < 0) {
    p.io_uring_errno = -rc;  // EPERM (seccomp), ENOSYS (no io_uring), ...
    return p;
  }
  // IoUringLoop relies on two features that a ring alone does not prove:
  // timed waits (IORING_FEAT_EXT_ARG, 5.11) and cancel-by-fd with
  // IORING_ASYNC_CANCEL_ALL (5.19) to close connections. Test both, so an
  // older kernel falls back to epoll instead of failing at the first close.
  if ((params.features & IORING_FEAT_EXT_ARG) == 0) {
    io_uring_queue_exit(&ring);
    p.io_uring_errno = EOPNOTSUPP;
    return p;
  }
  const int efd = ::eventfd(0, EFD_CLOEXEC);
  if (efd < 0) {
    io_uring_queue_exit(&ring);
    p.io_uring_errno = errno;
    return p;
  }
  io_uring_sqe* sqe = io_uring_get_sqe(&ring);
  if (sqe == nullptr) {  // cannot happen on a fresh ring, but never dereference unchecked
    ::close(efd);
    io_uring_queue_exit(&ring);
    p.io_uring_errno = EBUSY;
    return p;
  }
  io_uring_prep_cancel_fd(sqe, efd, IORING_ASYNC_CANCEL_ALL);
  io_uring_cqe* cqe = nullptr;
  int res = io_uring_submit_and_wait(&ring, 1);
  if (res >= 0) res = io_uring_peek_cqe(&ring, &cqe);
  const int cancel_res = (res == 0 && cqe != nullptr) ? cqe->res : res;
  ::close(efd);
  io_uring_queue_exit(&ring);
  // Nothing was pending on the fd: a supporting kernel answers -ENOENT (or 0);
  // an older one rejects the flags with -EINVAL.
  if (cancel_res != -ENOENT && cancel_res < 0) {
    p.io_uring_errno = -cancel_res;
    return p;
  }
  p.io_uring_available = true;
  return p;
}

std::unique_ptr<EventLoop> make_event_loop(Backend backend, unsigned entries) {
  switch (backend) {
    case Backend::IoUring: return std::make_unique<IoUringLoop>(entries);
    case Backend::Epoll: return std::make_unique<EpollLoop>();
  }
  throw std::invalid_argument("unknown backend");
}

}  // namespace pulsehook::ingress
