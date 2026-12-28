import { Agent, request as undiciRequest } from "undici";
import { SsrfBlockedError, HttpHeader, HttpStatusCode } from "@pulsehook/core";
import type { OutboundConnectionPool } from "./outbound-pool";
import {
  buildPinnedConnector,
  defaultDnsResolver,
  validateDestination,
  type DnsResolver,
  type SsrfPolicy,
} from "./ssrf";

export class ResponseTooLargeError extends Error {
  constructor(limitBytes: number) {
    super(`Response body exceeded the ${limitBytes}-byte limit`);
    this.name = "ResponseTooLargeError";
  }
}

/**
 * The request's whole time budget ran out. A destination that answers slowly enough (a byte every few seconds, or
 * one redirect after another) must not hold a delivery slot for longer than this.
 */
export class RequestDeadlineError extends Error {
  constructor(timeoutMs: number) {
    super(`Request did not complete within ${timeoutMs}ms`);
    this.name = "RequestDeadlineError";
  }
}

export interface OutboundRequestOptions extends SsrfPolicy {
  method: string;
  headers?: Record<string, string>;
  body?: Buffer | string;
  connectTimeoutMs: number;
  /** Per hop: the wait for the response headers, and the longest silence allowed between body chunks. */
  headersTimeoutMs: number;
  /** Hard deadline for the whole request: DNS validation, every redirect hop, the response headers and the body. */
  requestTimeoutMs: number;
  maxResponseBytes: number;
  /**
   * When true, a response body larger than maxResponseBytes is truncated
   * (and the socket discarded) instead of failing the request. Webhook
   * delivery only needs the status code, so a large 2xx body must not turn
   * a successful delivery into a failure.
   */
  truncateOversizedBody?: boolean;
  /**
   * Keep-alive connections shared across requests. Every request is still resolved and validated first; the pool
   * only decides whether the socket to the validated address is new or reused (see OutboundConnectionPool).
   * Without it, each hop opens and closes its own connection.
   */
  pool?: OutboundConnectionPool;
}

export interface OutboundResponse {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  finalUrl: string;
  redirectCount: number;
  bodyTruncated: boolean;
}

interface RequestShape {
  method: string;
  headers: Record<string, string> | undefined;
  body: Buffer | string | undefined;
}

/**
 * Headers PulseHook itself puts on a delivery, which a different origin may receive after a redirect. Everything else
 * on the request is a target's custom header (an `Authorization`, an API key, a shared token): meant for the
 * destination the tenant configured, and for no other origin.
 */
const CROSS_ORIGIN_HEADERS: ReadonlySet<string> = new Set([
  HttpHeader.ContentType,
  HttpHeader.IdempotencyKey,
  HttpHeader.UserAgent,
]);

function travelsToOtherOrigins(name: string): boolean {
  const lower = name.toLowerCase();

  return CROSS_ORIGIN_HEADERS.has(lower) || lower.startsWith("x-pulsehook-");
}

/**
 * The request to send after a redirect, as the Fetch standard defines it, with a stricter rule for headers: a 303
 * (or a 301/302 after POST) becomes a bodiless GET, and a hop to another origin carries only PulseHook's own
 * headers, never the target's credentials.
 */
function requestAfterRedirect(current: RequestShape, status: number, from: URL, to: URL): RequestShape {
  let { method, headers, body } = current;

  if (headers && to.origin !== from.origin) {
    headers = Object.fromEntries(Object.entries(headers).filter(([name]) => travelsToOtherOrigins(name)));
  }

  const becomesGet =
    status === HttpStatusCode.SeeOther
      ? method !== "GET" && method !== "HEAD"
      : (status === HttpStatusCode.MovedPermanently || status === HttpStatusCode.Found) && method === "POST";

  if (becomesGet) {
    method = "GET";
    body = undefined;
    headers = headers && Object.fromEntries(Object.entries(headers).filter(([name]) => !/^content-/i.test(name)));
  }

  return { method, headers, body };
}

/** Settles with `work`, or rejects as soon as `signal` aborts (a DNS lookup cannot be cancelled, only outrun). */
function untilAborted<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  signal.throwIfAborted();

  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);

    signal.addEventListener("abort", onAbort, { once: true });

    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * SSRF-safe outbound HTTP client (spec §11, §12). Every hop — including
 * every redirect target — goes through `validateDestination` and gets its
 * own pinned-IP dispatcher; nothing here ever lets undici perform its own
 * unvalidated DNS resolution or automatic redirect following
 * (`maxRedirections: 0` is set deliberately, redirects are handled here).
 * The whole call, every hop included, ends at `requestTimeoutMs` with a RequestDeadlineError.
 */
export async function ssrfSafeRequest(
  initialUrl: string,
  options: OutboundRequestOptions,
  resolver: DnsResolver = defaultDnsResolver,
): Promise<OutboundResponse> {
  const deadline = AbortSignal.timeout(options.requestTimeoutMs);

  try {
    return await requestWithin(deadline, initialUrl, options, resolver);
  } catch (err) {
    if (deadline.aborted && !(err instanceof SsrfBlockedError))
      throw new RequestDeadlineError(options.requestTimeoutMs);

    throw err;
  }
}

async function requestWithin(
  deadline: AbortSignal,
  initialUrl: string,
  options: OutboundRequestOptions,
  resolver: DnsResolver,
): Promise<OutboundResponse> {
  let currentUrl = initialUrl;
  let redirectCount = 0;
  let outgoing: RequestShape = { method: options.method, headers: options.headers, body: options.body };

  for (;;) {
    let validated: Awaited<ReturnType<typeof validateDestination>>;

    try {
      validated = await untilAborted(deadline, validateDestination(currentUrl, options, resolver));
    } catch (err) {
      // Tag blocks on redirect hops explicitly so callers/metrics can tell a
      // redirect-based SSRF attempt from a bad configured destination.
      if (redirectCount > 0 && err instanceof SsrfBlockedError) {
        throw new SsrfBlockedError(`Redirect target blocked: ${err.message}`, { stage: "redirect", redirectCount });
      }

      throw err;
    }

    // Chosen only after validation, for the exact address that was validated.
    // Every address in the set passed validation, so the connector may fall back between them (Happy Eyeballs).
    const addresses = validated.resolvedAddresses.map((a) => a.address);
    const pooled = options.pool?.acquire(validated.url, addresses, options.connectTimeoutMs);

    const dispatcher =
      pooled ??
      new Agent({
        connect: buildPinnedConnector(addresses, options.connectTimeoutMs),
        keepAliveTimeout: 1,
        keepAliveMaxTimeout: 1,
        pipelining: 0,
      });

    try {
      const response = await undiciRequest(validated.url, {
        method: outgoing.method as never,
        headers: outgoing.headers,
        body: outgoing.body,
        dispatcher,
        maxRedirections: 0,
        signal: deadline,
        headersTimeout: options.headersTimeoutMs,
        bodyTimeout: options.headersTimeoutMs,
      });

      const location = response.headers.location;

      const isRedirect =
        response.statusCode >= HttpStatusCode.MultipleChoices &&
        response.statusCode < HttpStatusCode.BadRequest &&
        typeof location === "string";

      if (isRedirect) {
        await response.body.dump();
        redirectCount += 1;

        if (redirectCount > options.maxRedirects) {
          throw new SsrfBlockedError(`Exceeded maximum redirects (${options.maxRedirects})`);
        }

        // Resolve relative Location headers against the CURRENT validated
        // URL, then loop: the next iteration re-validates this new URL from
        // scratch (spec §11.3 — every redirect target undergoes full SSRF validation).
        const next = new URL(location, validated.url);

        outgoing = requestAfterRedirect(outgoing, response.statusCode, validated.url, next);
        currentUrl = next.toString();
        continue;
      }

      const { body, truncated } = await readCapped(
        response.body,
        options.maxResponseBytes,
        options.truncateOversizedBody ?? false,
      );

      return {
        statusCode: response.statusCode,
        headers: response.headers,
        body,
        finalUrl: validated.url.toString(),
        redirectCount,
        bodyTruncated: truncated,
      };
    } finally {
      // A pooled agent outlives the request (the pool closes it when idle or evicted).
      if (!pooled) await dispatcher.close();
    }
  }
}

async function readCapped(
  body: AsyncIterable<Uint8Array> & { destroy?: () => void },
  maxBytes: number,
  truncate: boolean,
): Promise<{ body: Buffer; truncated: boolean }> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of body) {
    if (total + chunk.length > maxBytes) {
      if (!truncate) throw new ResponseTooLargeError(maxBytes);

      chunks.push(Buffer.from(chunk).subarray(0, maxBytes - total));
      body.destroy?.();

      return { body: Buffer.concat(chunks), truncated: true };
    }

    total += chunk.length;
    chunks.push(Buffer.from(chunk));
  }

  return { body: Buffer.concat(chunks), truncated: false };
}
