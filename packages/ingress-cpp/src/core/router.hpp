#pragma once

#include <string>
#include <string_view>

namespace pulsehook::ingress {

enum class RouteKind {
  Ingest,            // POST /api/v1/webhooks/ingest/{tenantId}[?source=...]
  Health,            // GET /healthz
  NotFound,
  MethodNotAllowed,
};

struct RouteMatch {
  RouteKind kind = RouteKind::NotFound;
  std::string tenant_id;  // validated charset [A-Za-z0-9_-]{1,128}
  std::string source_id;  // same charset; empty when absent or invalid (the app answers 400)
};

// Identifier charset accepted in the path and `source` query parameter.
// Percent-encoding is deliberately not decoded: ids never contain such
// characters, so an encoded form is simply invalid.
bool is_valid_id(std::string_view id) noexcept;

// Exact, allocation-light matching of the two routes the ingress serves.
// Everything else is 404/405 without ever reaching JavaScript.
RouteMatch match_route(std::string_view method, std::string_view target);

}  // namespace pulsehook::ingress
