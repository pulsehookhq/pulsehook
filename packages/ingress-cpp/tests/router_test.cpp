#include <doctest/doctest.h>

#include <string>

#include "core/router.hpp"

using namespace pulsehook::ingress;

TEST_CASE("ingest route extracts tenant and source") {
  const RouteMatch m = match_route("POST", "/api/v1/webhooks/ingest/tenant_1?source=src-2");
  CHECK(m.kind == RouteKind::Ingest);
  CHECK(m.tenant_id == "tenant_1");
  CHECK(m.source_id == "src-2");
}

TEST_CASE("ingest route without source is still routed (application answers 400)") {
  const RouteMatch m = match_route("POST", "/api/v1/webhooks/ingest/t");
  CHECK(m.kind == RouteKind::Ingest);
  CHECK(m.tenant_id == "t");
  CHECK(m.source_id.empty());
}

TEST_CASE("other query parameters are ignored, duplicate/invalid source is treated as absent") {
  CHECK(match_route("POST", "/api/v1/webhooks/ingest/t?a=1&source=s&b=2").source_id == "s");
  CHECK(match_route("POST", "/api/v1/webhooks/ingest/t?source=s&source=s2").source_id.empty());
  CHECK(match_route("POST", "/api/v1/webhooks/ingest/t?source=bad%20id").source_id.empty());
  CHECK(match_route("POST", "/api/v1/webhooks/ingest/t?source=").source_id.empty());
  CHECK(match_route("POST", "/api/v1/webhooks/ingest/t?source").source_id.empty());
}

TEST_CASE("wrong method on a known route is 405") {
  CHECK(match_route("GET", "/api/v1/webhooks/ingest/t?source=s").kind == RouteKind::MethodNotAllowed);
  CHECK(match_route("POST", "/healthz").kind == RouteKind::MethodNotAllowed);
}

TEST_CASE("health route") {
  CHECK(match_route("GET", "/healthz").kind == RouteKind::Health);
  CHECK(match_route("HEAD", "/healthz").kind == RouteKind::Health);
  CHECK(match_route("GET", "/healthz?x=1").kind == RouteKind::Health);
}

TEST_CASE("everything else is 404, including traversal and near-misses") {
  for (const char* t : {"/", "/api/v1/webhooks/ingest/", "/api/v1/webhooks/ingest", "/api/v1/webhooks/ingest/t/extra",
                        "/api/v1/webhooks/ingest/../t", "/api/v1/webhooks/ingest/t%2Fx", "/api/v1/events", "/healthz/",
                        "/API/v1/webhooks/ingest/t", "//api/v1/webhooks/ingest/t"}) {
    CAPTURE(t);
    CHECK(match_route("POST", t).kind == RouteKind::NotFound);
  }
}

TEST_CASE("identifier charset and length are enforced") {
  CHECK(is_valid_id("abc-DEF_09"));
  CHECK(is_valid_id(std::string(128, 'a')));
  CHECK_FALSE(is_valid_id(std::string(129, 'a')));
  CHECK_FALSE(is_valid_id(""));
  for (const char* bad : {"a b", "a.b", "a/b", "a%2Fb", "a\tb", "\xc3\xa9", "a?b", "a#b"}) {
    CAPTURE(bad);
    CHECK_FALSE(is_valid_id(bad));
  }
  CHECK(match_route("POST", "/api/v1/webhooks/ingest/" + std::string(129, 'a')).kind == RouteKind::NotFound);
}
