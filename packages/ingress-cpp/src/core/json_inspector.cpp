#include "core/json_inspector.hpp"

#include <new>

namespace pulsehook::ingress {

JsonInspector::JsonInspector(std::size_t max_body_bytes) {
  // Preallocate for the largest body the parser layer can hand us; a parse
  // therefore never grows the tape. allocate() only fails on OOM.
  const auto err = parser_.allocate(max_body_bytes + BodyBuffer::kPadding);
  if (err != simdjson::SUCCESS) throw std::bad_alloc();
}

JsonInspection JsonInspector::inspect(const BodyBuffer& body) noexcept {
  JsonInspection out;
  if (!body.data) {
    out.error = "EMPTY";
    return out;
  }
  // padded_string_view: the buffer already carries kPadding readable bytes
  // past `size`, so simdjson reads it in place — no copy.
  const simdjson::padded_string_view view(body.data.get(), body.size, body.capacity);
  simdjson::dom::element doc;
  const auto err = parser_.parse(view).get(doc);
  if (err != simdjson::SUCCESS) {
    out.error = simdjson::error_message(err);
    return out;
  }
  out.valid = true;

  simdjson::dom::object obj;
  if (doc.get_object().get(obj) != simdjson::SUCCESS) return out;  // arrays/scalars: valid, no hints

  std::string_view s;
  if (obj["id"].get_string().get(s) == simdjson::SUCCESS && !s.empty() && s.size() <= kMaxHintLength) {
    out.has_id = true;
    out.id.assign(s);
  }
  if (obj["type"].get_string().get(s) == simdjson::SUCCESS && !s.empty() && s.size() <= kMaxHintLength) {
    out.has_type = true;
    out.type.assign(s);
  }
  return out;
}

BodyContract classify_media_type(std::string_view mt) noexcept {
  if (mt == "application/json") return BodyContract::Json;
  // application/*+json (e.g. application/vnd.api+json, application/cloudevents+json)
  // "application/" (12) + at least one subtype char + "+json" (5)
  if (mt.size() > 17 && mt.substr(0, 12) == "application/" && mt.substr(mt.size() - 5) == "+json") {
    return BodyContract::Json;
  }
  if (mt == "application/x-www-form-urlencoded") return BodyContract::Opaque;
  return BodyContract::Unsupported;
}

}  // namespace pulsehook::ingress
