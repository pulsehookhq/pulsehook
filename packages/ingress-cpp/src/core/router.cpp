#include "core/router.hpp"

namespace pulsehook::ingress {

namespace {

constexpr std::string_view kIngestPrefix = "/api/v1/webhooks/ingest/";
constexpr std::string_view kHealthPath = "/healthz";
constexpr std::size_t kMaxIdLength = 128;

bool is_id_char(char c) noexcept {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-';
}

// Returns the value of `source` from a query string, or empty if it is
// absent, repeated, or not a valid id. Other parameters are ignored.
std::string source_from_query(std::string_view query) {
  std::string found;
  bool seen = false;
  while (!query.empty()) {
    const auto amp = query.find('&');
    const std::string_view pair = query.substr(0, amp);
    query = amp == std::string_view::npos ? std::string_view{} : query.substr(amp + 1);
    const auto eq = pair.find('=');
    const std::string_view key = pair.substr(0, eq);
    const std::string_view value = eq == std::string_view::npos ? std::string_view{} : pair.substr(eq + 1);
    if (key == "source") {
      if (seen) return {};  // ambiguous
      seen = true;
      if (!is_valid_id(value)) return {};
      found.assign(value);
    }
  }
  return found;
}

}  // namespace

bool is_valid_id(std::string_view id) noexcept {
  if (id.empty() || id.size() > kMaxIdLength) return false;
  for (const char c : id) {
    if (!is_id_char(c)) return false;
  }
  return true;
}

RouteMatch match_route(std::string_view method, std::string_view target) {
  RouteMatch m;
  const auto q = target.find('?');
  const std::string_view path = target.substr(0, q);
  const std::string_view query = q == std::string_view::npos ? std::string_view{} : target.substr(q + 1);

  if (path == kHealthPath) {
    m.kind = (method == "GET" || method == "HEAD") ? RouteKind::Health : RouteKind::MethodNotAllowed;
    return m;
  }

  if (path.size() > kIngestPrefix.size() && path.substr(0, kIngestPrefix.size()) == kIngestPrefix) {
    const std::string_view tenant = path.substr(kIngestPrefix.size());
    if (!is_valid_id(tenant)) return m;  // NotFound: trailing segments, empty, or bad chars
    if (method != "POST") {
      m.kind = RouteKind::MethodNotAllowed;
      return m;
    }
    m.kind = RouteKind::Ingest;
    m.tenant_id.assign(tenant);
    m.source_id = source_from_query(query);
    return m;
  }

  return m;
}

}  // namespace pulsehook::ingress
