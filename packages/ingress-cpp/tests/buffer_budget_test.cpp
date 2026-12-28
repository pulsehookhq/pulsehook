#include <doctest/doctest.h>

#include <atomic>
#include <thread>
#include <vector>

#include "core/buffer_budget.hpp"

using pulsehook::ingress::BufferBudget;

TEST_CASE("BufferBudget acquires up to the limit and releases") {
  BufferBudget budget(100);
  CHECK(budget.try_acquire(60));
  CHECK(budget.used() == 60);
  CHECK_FALSE(budget.try_acquire(41));  // would exceed
  CHECK(budget.used() == 60);           // a failed acquire reserves nothing
  CHECK(budget.try_acquire(40));        // exactly at the limit is allowed
  CHECK(budget.used() == 100);
  budget.release(100);
  CHECK(budget.used() == 0);
}

TEST_CASE("BufferBudget zero-byte requests always succeed and release never underflows") {
  BufferBudget budget(0);
  CHECK(budget.try_acquire(0));
  CHECK_FALSE(budget.try_acquire(1));
  budget.release(5);  // caller bug, must clamp rather than wrap around
  CHECK(budget.used() == 0);
  CHECK_FALSE(budget.try_acquire(1));
}

TEST_CASE("BufferBudget never exceeds its limit under concurrent acquire/release") {
  constexpr std::size_t kLimit = 1000;
  BufferBudget budget(kLimit);
  std::atomic<std::size_t> max_seen{0};
  std::atomic<bool> violated{false};
  std::vector<std::thread> threads;
  for (int t = 0; t < 8; ++t) {
    threads.emplace_back([&] {
      for (int i = 0; i < 20'000; ++i) {
        const std::size_t n = static_cast<std::size_t>(i % 37) + 1;
        if (budget.try_acquire(n)) {
          const std::size_t used = budget.used();
          if (used > kLimit) violated = true;
          std::size_t seen = max_seen.load();
          while (used > seen && !max_seen.compare_exchange_weak(seen, used)) {
          }
          budget.release(n);
        }
      }
    });
  }
  for (auto& th : threads) th.join();
  CHECK_FALSE(violated.load());
  CHECK(max_seen.load() <= kLimit);
  CHECK(budget.used() == 0);
}
