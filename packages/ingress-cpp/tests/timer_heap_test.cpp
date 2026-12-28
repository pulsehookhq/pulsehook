#include <doctest/doctest.h>

#include <vector>

#include "core/timer_heap.hpp"

using pulsehook::ingress::TimerHeap;

TEST_CASE("timer heap pops in deadline order and only what expired") {
  TimerHeap heap;
  heap.arm(300, 3, 1);
  heap.arm(100, 1, 1);
  heap.arm(200, 2, 1);
  REQUIRE(heap.size() == 3);
  REQUIRE(heap.next_deadline().has_value());
  CHECK(*heap.next_deadline() == 100);

  std::vector<std::uint32_t> popped;
  heap.pop_expired(150, [&](const TimerHeap::Entry& e) { popped.push_back(e.slot); });
  CHECK(popped == std::vector<std::uint32_t>{1});
  CHECK(heap.size() == 2);
  CHECK(*heap.next_deadline() == 200);

  heap.pop_expired(300, [&](const TimerHeap::Entry& e) { popped.push_back(e.slot); });
  CHECK(popped == std::vector<std::uint32_t>{1, 2, 3});
  CHECK(heap.size() == 0);
  CHECK_FALSE(heap.next_deadline().has_value());
}

TEST_CASE("timer heap is empty-safe") {
  TimerHeap heap;
  CHECK_FALSE(heap.next_deadline().has_value());
  int calls = 0;
  heap.pop_expired(1'000'000, [&](const TimerHeap::Entry&) { ++calls; });
  CHECK(calls == 0);
}

TEST_CASE("re-arming leaves a stale entry the caller can recognise") {
  // The server stores (deadline, generation) on the connection; an entry
  // whose deadline or generation no longer matches is ignored when popped.
  TimerHeap heap;
  heap.arm(100, 7, 1);  // original deadline
  heap.arm(500, 7, 1);  // re-armed later
  struct Conn {
    std::uint64_t deadline = 500;
    std::uint32_t generation = 1;
  } conn;

  int fired = 0;
  int stale = 0;
  heap.pop_expired(100, [&](const TimerHeap::Entry& e) {
    if (e.generation == conn.generation && e.deadline_ms == conn.deadline) ++fired;
    else ++stale;
  });
  CHECK(fired == 0);
  CHECK(stale == 1);
  CHECK(heap.size() == 1);

  // Slot reused by a new connection (generation bump): the old entry is stale.
  conn.generation = 2;
  heap.pop_expired(500, [&](const TimerHeap::Entry& e) {
    if (e.generation == conn.generation && e.deadline_ms == conn.deadline) ++fired;
    else ++stale;
  });
  CHECK(fired == 0);
  CHECK(stale == 2);
}

TEST_CASE("equal deadlines all pop together and clear() empties the heap") {
  TimerHeap heap;
  for (std::uint32_t i = 0; i < 50; ++i) heap.arm(42, i, 1);
  int count = 0;
  heap.pop_expired(42, [&](const TimerHeap::Entry&) { ++count; });
  CHECK(count == 50);
  heap.arm(1, 0, 0);
  heap.clear();
  CHECK(heap.size() == 0);
}
