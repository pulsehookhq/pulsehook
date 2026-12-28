import { ValidationError, HttpHeader } from "@pulsehook/core";

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
const MAX_HEADERS = 20;
const MAX_HEADER_VALUE = 2048;

/** Headers the delivery client owns; letting a target override them would enable request smuggling or spoof PulseHook's own signature. */
const RESERVED_HEADERS = new Set([
  "host",
  HttpHeader.ContentLength,
  "transfer-encoding",
  "connection",
  "keep-alive",
  "upgrade",
  "te",
  "trailer",
  "proxy-authorization",
  "proxy-connection",
  "expect",
]);

/**
 * Early, syntactic validation of a destination at configuration time so
 * operators get immediate feedback. This is NOT the SSRF boundary: DNS can
 * change after creation, so the worker re-validates (DNS + IP policy +
 * pinning) on every delivery. We deliberately do not resolve DNS here.
 */
export function validateDestinationUrl(raw: string, allowInsecureHttp: boolean): string {
  let url: URL;

  try {
    url = new URL(raw);
  } catch {
    throw new ValidationError("destinationUrl is not a valid absolute URL");
  }

  if (url.protocol !== "https:" && !(url.protocol === "http:" && allowInsecureHttp)) {
    throw new ValidationError(`destinationUrl protocol must be https${allowInsecureHttp ? " or http" : ""}`);
  }

  if (url.username || url.password) {
    throw new ValidationError("destinationUrl must not embed credentials; use encrypted custom headers instead");
  }

  if (!url.hostname) {
    throw new ValidationError("destinationUrl must include a hostname");
  }

  url.hash = "";

  return url.toString();
}

export function validateCustomHeaders(headers: Record<string, unknown>): Record<string, string> {
  const entries = Object.entries(headers);

  if (entries.length > MAX_HEADERS) {
    throw new ValidationError(`At most ${MAX_HEADERS} custom headers are allowed`);
  }

  const out: Record<string, string> = {};

  for (const [name, value] of entries) {
    if (!HEADER_NAME.test(name)) throw new ValidationError(`Invalid header name "${name}"`);

    const lower = name.toLowerCase();

    if (RESERVED_HEADERS.has(lower) || lower.startsWith("x-pulsehook-")) {
      throw new ValidationError(`Header "${name}" is reserved and cannot be set on a target`);
    }

    if (typeof value !== "string" || value.length > MAX_HEADER_VALUE) {
      throw new ValidationError(`Header "${name}" must be a string of at most ${MAX_HEADER_VALUE} characters`);
    }

    // CR/LF/NUL would allow header injection into the outbound request.
    if (/[\r\n\0]/.test(value)) throw new ValidationError(`Header "${name}" contains forbidden control characters`);

    out[lower] = value;
  }

  return out;
}
