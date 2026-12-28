// libFuzzer target for JsonInspector (ADR-004): arbitrary bytes as a request
// body, in the same padded BodyBuffer the HTTP parser produces. The HTTP
// target reaches the inspector only through valid framing; this one explores
// simdjson validation and the id/type hint extraction directly.

#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>

#include "core/json_inspector.hpp"
#include "core/request.hpp"

using namespace pulsehook::ingress;

namespace {

constexpr std::size_t kMaxBody = 64 * 1024;

void require(bool ok, const char* what) {
  if (!ok) {
    std::fprintf(stderr, "invariant violated: %s\n", what);
    std::abort();
  }
}

}  // namespace

extern "C" int LLVMFuzzerTestOneInput(const std::uint8_t* data, std::size_t size) {
  if (size > kMaxBody) return 0;
  static JsonInspector inspector(kMaxBody);

  BodyBuffer body = BodyBuffer::allocate(size);
  if (size > 0) std::memcpy(body.begin(), data, size);
  body.size = size;

  const JsonInspection first = inspector.inspect(body);
  if (first.valid) {
    require(first.error.empty(), "valid document with an error name");
  } else {
    require(!first.error.empty(), "invalid document without an error name");
    require(!first.has_id && !first.has_type, "hints extracted from an invalid document");
  }
  if (first.has_id) require(!first.id.empty() && first.id.size() <= 256, "id hint out of bounds");
  if (first.has_type) require(!first.type.empty() && first.type.size() <= 256, "type hint out of bounds");

  // The inspector is reused across requests on an ingress thread; a second
  // pass over the same bytes must give the same answer.
  const JsonInspection again = inspector.inspect(body);
  require(again.valid == first.valid && again.error == first.error && again.has_id == first.has_id &&
              again.id == first.id && again.has_type == first.has_type && again.type == first.type,
          "inspector result depends on earlier input");
  return 0;
}
