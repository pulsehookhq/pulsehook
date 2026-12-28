#pragma once

#include <algorithm>
#include <cstdint>
#include <optional>
#include <vector>

namespace pulsehook::ingress {

// Min-heap of connection deadlines with lazy invalidation: re-arming a
// connection pushes a new entry; stale entries are recognised by the
// caller (generation or deadline mismatch) and ignored when they pop.
// Both event loops use it to compute their wait timeout, so timeout
// semantics are identical across io_uring and epoll.
class TimerHeap {
 public:
  struct Entry {
    std::uint64_t deadline_ms;
    std::uint32_t slot;
    std::uint32_t generation;
    bool operator>(const Entry& o) const noexcept { return deadline_ms > o.deadline_ms; }
  };

  void arm(std::uint64_t deadline_ms, std::uint32_t slot, std::uint32_t generation) {
    heap_.push_back(Entry{deadline_ms, slot, generation});
    std::push_heap(heap_.begin(), heap_.end(), std::greater<Entry>{});
  }

  std::optional<std::uint64_t> next_deadline() const noexcept {
    if (heap_.empty()) return std::nullopt;
    return heap_.front().deadline_ms;
  }

  // Pops every entry with deadline <= now, in deadline order.
  template <class Fn>
  void pop_expired(std::uint64_t now_ms, Fn&& fn) {
    while (!heap_.empty() && heap_.front().deadline_ms <= now_ms) {
      std::pop_heap(heap_.begin(), heap_.end(), std::greater<Entry>{});
      const Entry e = heap_.back();
      heap_.pop_back();
      fn(e);
    }
  }

  std::size_t size() const noexcept { return heap_.size(); }
  void clear() noexcept { heap_.clear(); }

 private:
  std::vector<Entry> heap_;
};

}  // namespace pulsehook::ingress
