#pragma once

#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace pulsehook::ingress {

// What the application (or the server itself) answers. Framing headers
// (content-length, connection, transfer-encoding, server) are owned by the
// serializer and silently dropped if the application supplies them, as are
// headers with CR/LF or invalid token characters (no response splitting).
struct Response {
  int status = 200;
  std::vector<std::pair<std::string, std::string>> headers;
  std::string body;
};

const char* reason_phrase(int status) noexcept;

// Escapes a string for use inside a JSON string literal (quotes not added).
std::string json_escape(std::string_view text);

// {"error":{"code":"<CODE>","message":"<message>"}} with content-type
// application/json — the same shape as the Node API's error filter
// (apps/api/src/common/http/http-error-mapping.ts) so clients see one error
// format regardless of which layer answered.
Response json_error(int status, std::string_view code, std::string_view message);

// Appends the serialized HTTP/1.1 response to `out`. omit_body is for HEAD.
void serialize_response(const Response& response, bool keep_alive, bool omit_body, std::string& out);

}  // namespace pulsehook::ingress
