#include "core/buffer_budget.hpp"

namespace pulsehook::ingress {

bool BufferBudget::try_acquire(std::size_t bytes) noexcept {
  std::size_t current = used_.load(std::memory_order_relaxed);
  for (;;) {
    if (bytes > limit_ - current) return false;  // written to avoid overflow of current + bytes
    if (used_.compare_exchange_weak(current, current + bytes, std::memory_order_acq_rel, std::memory_order_relaxed)) {
      return true;
    }
    // `current` was refreshed by the failed CAS; retry with the new value.
  }
}

void BufferBudget::release(std::size_t bytes) noexcept {
  std::size_t current = used_.load(std::memory_order_relaxed);
  for (;;) {
    const std::size_t next = bytes > current ? 0 : current - bytes;
    if (used_.compare_exchange_weak(current, next, std::memory_order_acq_rel, std::memory_order_relaxed)) return;
  }
}

}  // namespace pulsehook::ingress
