#pragma once

#include <atomic>
#include <cstddef>

namespace pulsehook::ingress {

// Process-wide cap on request-body bytes held in native memory (ADR-005).
// Bodies handed to JavaScript as external Buffers are released only when V8
// garbage-collects them, so without this cap a burst of large requests could
// grow memory without bound while the collector is idle. try_acquire() is a
// lock-free CAS loop; exhaustion is reported to the caller, which answers
// 503 before reading the body.
class BufferBudget {
 public:
  explicit BufferBudget(std::size_t limit_bytes) noexcept : limit_(limit_bytes) {}
  BufferBudget(const BufferBudget&) = delete;
  BufferBudget& operator=(const BufferBudget&) = delete;

  // Reserves `bytes`; returns false (and reserves nothing) if that would
  // exceed the limit. A zero-byte request always succeeds.
  bool try_acquire(std::size_t bytes) noexcept;

  // Returns bytes previously reserved. Never underflows: releasing more than
  // is held clamps to zero, which is a bug in the caller, not a crash.
  void release(std::size_t bytes) noexcept;

  std::size_t used() const noexcept { return used_.load(std::memory_order_relaxed); }
  std::size_t limit() const noexcept { return limit_; }

 private:
  const std::size_t limit_;
  std::atomic<std::size_t> used_{0};
};

}  // namespace pulsehook::ingress
