#include <doctest/doctest.h>

#include <cstring>
#include <string>
#include <string_view>

#include "core/json_inspector.hpp"

using namespace pulsehook::ingress;

namespace {

BodyBuffer body_of(std::string_view s) {
  BodyBuffer b = BodyBuffer::allocate(s.size());
  std::memcpy(b.data.get(), s.data(), s.size());
  b.size = s.size();
  return b;
}

}  // namespace

TEST_CASE("valid object with id/type hints") {
  JsonInspector inspector(1 << 20);
  const auto r = inspector.inspect(body_of(R"({"id":"evt_123","type":"payment.succeeded","data":{"x":[1,2,3]}})"));
  CHECK(r.valid);
  CHECK(r.has_id);
  CHECK(r.id == "evt_123");
  CHECK(r.has_type);
  CHECK(r.type == "payment.succeeded");
}

TEST_CASE("valid documents without hints: arrays, scalars, non-string ids") {
  JsonInspector inspector(1 << 20);
  for (const char* doc : {"[1,2,3]", "\"str\"", "42", "null", R"({"id":123,"type":null})", R"({"other":true})"}) {
    CAPTURE(doc);
    const auto r = inspector.inspect(body_of(doc));
    CHECK(r.valid);
    CHECK_FALSE(r.has_id);
    CHECK_FALSE(r.has_type);
  }
}

TEST_CASE("malformed JSON is rejected with an error name, never a crash") {
  JsonInspector inspector(1 << 20);
  for (const char* doc : {"", "{", "{\"a\":}", "[1,2", "{\"a\":\"b\"} trailing", "\xff\xfe", "{\"a\":\"\xc3\x28\"}", "nul\0l"}) {
    CAPTURE(doc);
    const auto r = inspector.inspect(body_of(std::string_view(doc, std::strlen(doc) == 0 ? 0 : std::strlen(doc))));
    CHECK_FALSE(r.valid);
    CHECK_FALSE(r.error.empty());
  }
  const auto empty = inspector.inspect(BodyBuffer{});
  CHECK_FALSE(empty.valid);
}

TEST_CASE("overlong hints are ignored, empty hints are ignored") {
  JsonInspector inspector(1 << 20);
  const std::string longid(300, 'x');
  const auto r = inspector.inspect(body_of("{\"id\":\"" + longid + "\",\"type\":\"\"}"));
  CHECK(r.valid);
  CHECK_FALSE(r.has_id);
  CHECK_FALSE(r.has_type);
}

TEST_CASE("the inspector can be reused across documents of varying size") {
  JsonInspector inspector(64 * 1024);
  std::string big = "[";
  for (int i = 0; i < 5000; ++i) big += (i ? ",{\"i\":" : "{\"i\":") + std::to_string(i) + "}";
  big += "]";
  CHECK(inspector.inspect(body_of(big)).valid);
  CHECK(inspector.inspect(body_of("{}")).valid);
  CHECK(inspector.inspect(body_of(big)).valid);
}

TEST_CASE("content-type contract") {
  CHECK(classify_media_type("application/json") == BodyContract::Json);
  CHECK(classify_media_type("application/vnd.api+json") == BodyContract::Json);
  CHECK(classify_media_type("application/cloudevents+json") == BodyContract::Json);
  CHECK(classify_media_type("application/x-www-form-urlencoded") == BodyContract::Opaque);
  for (const char* mt : {"", "text/plain", "application/xml", "application/octet-stream", "text/json", "application/jsonx",
                         "multipart/form-data", "application/+json"}) {
    CAPTURE(mt);
    CHECK(classify_media_type(mt) == BodyContract::Unsupported);
  }
}
