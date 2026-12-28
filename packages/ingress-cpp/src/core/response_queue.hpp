#pragma once

#include <cstdint>
#include <mutex>
#include <utility>
#include <vector>

#include "core/response.hpp"

namespace pulsehook::ingress {

struct AppResponse {
  std::uint64_t request_id;
  Response response;
};

// JS -> loop-thread handoff. respond() is called from the Node main thread
// (or any thread); the loop drains the queue after each wake. A mutex is
// fine here: it is taken once per response, never per byte, and the loop
// thread holds it only for a vector swap.
class ResponseQueue {
 public:
  void push(AppResponse&& item) {
    const std::lock_guard<std::mutex> lock(mutex_);
    items_.push_back(std::move(item));
  }

  // Moves every queued response into `out` (which is cleared first).
  void drain(std::vector<AppResponse>& out) {
    out.clear();
    const std::lock_guard<std::mutex> lock(mutex_);
    out.swap(items_);
  }

 private:
  std::mutex mutex_;
  std::vector<AppResponse> items_;
};

}  // namespace pulsehook::ingress
