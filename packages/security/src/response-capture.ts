import { HttpHeader } from "@pulsehook/core";

export const MAX_RESPONSE_BODY_CHARS = 4000;

export const REDACTED = "[REDACTED]";

const MAX_HEADER_COUNT = 64;
const MAX_HEADER_VALUE_CHARS = 512;

const SENSITIVE_HEADERS = new Set([
  HttpHeader.Authorization,
  "proxy-authorization",
  "proxy-authenticate",
  "www-authenticate",
  "cookie",
  "set-cookie",
  "set-cookie2",
  HttpHeader.XApiKey,
  "x-auth-token",
  "x-csrf-token",
  "x-xsrf-token",
]);

const SENSITIVE_NAME_PATTERN = /(token|secret|signature|password|passwd|credential|api-?key|session|auth)/i;

export function isSensitiveHeader(name: string): boolean {
  const lower = name.toLowerCase();

  return SENSITIVE_HEADERS.has(lower) || SENSITIVE_NAME_PATTERN.test(lower);
}

/**
 * Header map safe to persist and show to tenants: sensitive names get their
 * values replaced, values are length-capped and the header count is bounded.
 */
export function sanitizeResponseHeaders(
  headers: Record<string, string | string[] | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  let count = 0;

  for (const [rawName, value] of Object.entries(headers)) {
    if (value === undefined) continue;

    if (count >= MAX_HEADER_COUNT) break;

    const name = rawName.toLowerCase();

    if (isSensitiveHeader(name)) {
      out[name] = REDACTED;
    } else {
      const joined = Array.isArray(value) ? value.join(", ") : value;

      out[name] = joined.length > MAX_HEADER_VALUE_CHARS ? joined.slice(0, MAX_HEADER_VALUE_CHARS) : joined;
    }

    count += 1;
  }

  return out;
}

// Values that look like credentials wherever they appear in a body: `Bearer xyz`, JSON Web Tokens, prefixed API
// secrets, and `"password": "..."`-style pairs (JSON or key=value).
const BEARER_PATTERN = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g;
const PREFIXED_SECRET_PATTERN = /\b(?:ph[a-z]{1,2}|sk|pk|rk|whsec|ghp|gho|xox[abp])_[A-Za-z0-9_-]{12,}/g;

const KEYED_PAIR_PATTERN =
  /(["']?[A-Za-z0-9_.-]*(?:token|secret|signature|password|passwd|credential|api[-_]?key|session|authorization)[A-Za-z0-9_.-]*["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&}\]]+)/gi;

/**
 * Best-effort read-time masking for a stored consumer response body. The body is consumer-controlled text, so it is
 * redacted by pattern only (credential-shaped values and secret-named fields), never guaranteed clean: a second line
 * of defence behind the 4000-character cap and failed-attempts-only capture, not a substitute for them.
 */
export function maskSecretsInText(text: string): string {
  return text
    .replace(KEYED_PAIR_PATTERN, (_m, key: string) => `${key}"${REDACTED}"`)
    .replace(BEARER_PATTERN, (_m, scheme: string) => `${scheme} ${REDACTED}`)
    .replace(JWT_PATTERN, REDACTED)
    .replace(PREFIXED_SECRET_PATTERN, REDACTED);
}

/** UTF-8 decode and cap at `maxChars` characters. NUL bytes are stripped because PostgreSQL text rejects them. */
export function truncateResponseBody(body: Buffer, maxChars: number = MAX_RESPONSE_BODY_CHARS): string {
  const text = body
    .subarray(0, maxChars * 4)
    .toString("utf8")
    .split("\0")
    .join("");

  return text.length > maxChars ? text.slice(0, maxChars) : text;
}
