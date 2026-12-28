#include "core/io_uring_loop.hpp"

#include <sys/eventfd.h>
#include <sys/socket.h>
#include <unistd.h>

#include <cerrno>
#include <memory>
#include <stdexcept>
#include <system_error>

namespace pulsehook::ingress {

IoUringLoop::IoUringLoop(unsigned entries) {
  io_uring_params params{};
  params.flags = IORING_SETUP_CQSIZE;
  params.cq_entries = entries * 4;  // completions can outnumber submissions in a burst
  const int rc = io_uring_queue_init_params(entries, &ring_, &params);
  if (rc < 0) throw std::system_error(-rc, std::generic_category(), "io_uring_queue_init");
  ring_ready_ = true;

  wake_fd_.reset(::eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC));
  if (!wake_fd_) {
    const int err = errno;
    io_uring_queue_exit(&ring_);
    ring_ready_ = false;
    throw std::system_error(err, std::generic_category(), "eventfd");
  }
  arm_wake();
}

IoUringLoop::~IoUringLoop() {
  if (!ring_ready_) return;
  exiting_ = true;
  handler_ = nullptr;
  drain_on_exit();
  io_uring_queue_exit(&ring_);
}

void IoUringLoop::drain_on_exit() noexcept {
  try {
    if (listen_fd_ >= 0) stop_listening();
  } catch (...) {
  }
  // Completing the armed eventfd read is simpler and more reliable than
  // cancelling it: a write makes it complete with 8 bytes.
  ::eventfd_write(wake_fd_.get(), 1);
  for (int i = 0; i < 1000 && outstanding_ > 0; ++i) {
    try {
      run_once(10);
    } catch (...) {
      break;
    }
  }
}

io_uring_sqe* IoUringLoop::get_sqe() {
  io_uring_sqe* sqe = io_uring_get_sqe(&ring_);
  if (sqe == nullptr) {
    io_uring_submit(&ring_);
    sqe = io_uring_get_sqe(&ring_);
    if (sqe == nullptr) throw std::runtime_error("io_uring submission queue full");
  }
  return sqe;
}

void IoUringLoop::submit_op(io_uring_sqe* sqe, OpKind kind, void* token, int fd) {
  auto* op = new Op{kind, token, fd};
  io_uring_sqe_set_data(sqe, op);
  ++outstanding_;
}

void IoUringLoop::arm_accept() {
  io_uring_sqe* sqe = get_sqe();
  io_uring_prep_accept(sqe, listen_fd_, nullptr, nullptr, SOCK_NONBLOCK | SOCK_CLOEXEC);
  submit_op(sqe, OpKind::Accept, nullptr, listen_fd_);
}

void IoUringLoop::arm_wake() {
  io_uring_sqe* sqe = get_sqe();
  io_uring_prep_read(sqe, wake_fd_.get(), &wake_buf_, sizeof(wake_buf_), 0);
  submit_op(sqe, OpKind::Wake, nullptr, wake_fd_.get());
}

void IoUringLoop::listen_on(int listen_fd) {
  listen_fd_ = listen_fd;
  listening_ = true;
  arm_accept();
}

void IoUringLoop::stop_listening() {
  if (listen_fd_ < 0) return;
  listening_ = false;
  io_uring_sqe* sqe = get_sqe();
  io_uring_prep_cancel_fd(sqe, listen_fd_, IORING_ASYNC_CANCEL_ALL);
  submit_op(sqe, OpKind::Cancel, nullptr, listen_fd_);
  listen_fd_ = -1;
}

void IoUringLoop::recv(void* token, int fd, char* buf, std::size_t len) {
  io_uring_sqe* sqe = get_sqe();
  io_uring_prep_recv(sqe, fd, buf, len, 0);
  submit_op(sqe, OpKind::Recv, token, fd);
}

void IoUringLoop::send(void* token, int fd, const char* buf, std::size_t len) {
  io_uring_sqe* sqe = get_sqe();
  io_uring_prep_send(sqe, fd, buf, len, MSG_NOSIGNAL);
  submit_op(sqe, OpKind::Send, token, fd);
}

unsigned IoUringLoop::cancel(void* token, int fd) {
  // Submitted after the operations it targets, so it is processed after
  // they were issued; each of them completes with -ECANCELED (or with its
  // real result if it had already finished), never silently.
  io_uring_sqe* sqe = get_sqe();
  io_uring_prep_cancel_fd(sqe, fd, IORING_ASYNC_CANCEL_ALL);
  submit_op(sqe, OpKind::Cancel, token, fd);
  return 0;
}

void IoUringLoop::wake() noexcept {
  ::eventfd_write(wake_fd_.get(), 1);
}

void IoUringLoop::complete(Op* op, int res) {
  const std::unique_ptr<Op> guard(op);
  --outstanding_;
  switch (op->kind) {
    case OpKind::Accept:
      if (res >= 0) {
        if (handler_ != nullptr && !exiting_) handler_->on_accept(res);
        else ::close(res);
      }
      if (listening_ && !exiting_ && res != -ECANCELED) arm_accept();
      break;
    case OpKind::Recv:
      if (handler_ != nullptr) handler_->on_recv(op->token, res);
      break;
    case OpKind::Send:
      if (handler_ != nullptr) handler_->on_send(op->token, res);
      break;
    case OpKind::Wake:
      if (!exiting_) arm_wake();
      if (handler_ != nullptr) handler_->on_wake();
      break;
    case OpKind::Cancel:
      break;
  }
}

void IoUringLoop::run_once(int timeout_ms) {
  io_uring_cqe* cqe = nullptr;
  int rc;
  if (timeout_ms < 0) {
    rc = io_uring_submit_and_wait(&ring_, 1);
  } else {
    __kernel_timespec ts{};
    ts.tv_sec = timeout_ms / 1000;
    ts.tv_nsec = static_cast<long long>(timeout_ms % 1000) * 1'000'000;
    rc = io_uring_submit_and_wait_timeout(&ring_, &cqe, 1, &ts, nullptr);
  }
  if (rc < 0 && rc != -ETIME && rc != -EINTR && rc != -EAGAIN && rc != -EBUSY) {
    throw std::system_error(-rc, std::generic_category(), "io_uring_submit_and_wait");
  }
  while (io_uring_peek_cqe(&ring_, &cqe) == 0) {
    auto* op = static_cast<Op*>(io_uring_cqe_get_data(cqe));
    const int res = cqe->res;
    io_uring_cqe_seen(&ring_, cqe);
    if (op != nullptr) complete(op, res);
  }
}

}  // namespace pulsehook::ingress
