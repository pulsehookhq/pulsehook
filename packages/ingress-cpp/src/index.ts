import {
  loadNativeBinding,
  type NativeLimits,
  type NativeRequest,
  type NativeServer,
  type NativeServerOptions,
  type NativeStartResult,
  type NativeStats,
} from "./native";

export type { NativeLimits, NativeStartResult, NativeStats } from "./native";

export { isNativeIngressAvailable, findNativeBinding } from "./native";

export type IngressIoBackend = "auto" | "io_uring" | "epoll";

export type IngressBodyMode = "external" | "copy";

export interface IngressLimits {
  maxRequestLineBytes: number;
  maxHeaderBytes: number;
  maxHeaderFieldBytes: number;
  maxHeaders: number;
  maxBodyBytes: number;
  maxRequestsPerConnection: number;
  headerTimeoutMs: number;
  bodyTimeoutMs: number;
  keepAliveIdleMs: number;
  responseTimeoutMs: number;
  maxConnections: number;
  maxInflight: number;
  bufferBudgetBytes: number;
}

/** Mirrors the C++ Limits defaults and packages/config INGRESS_* defaults. */
export const DEFAULT_INGRESS_LIMITS: Readonly<IngressLimits> = Object.freeze({
  maxRequestLineBytes: 8 * 1024,
  maxHeaderBytes: 16 * 1024,
  maxHeaderFieldBytes: 8 * 1024,
  maxHeaders: 64,
  maxBodyBytes: 1024 * 1024,
  maxRequestsPerConnection: 100,
  headerTimeoutMs: 10_000,
  bodyTimeoutMs: 30_000,
  keepAliveIdleMs: 5_000,
  responseTimeoutMs: 30_000,
  maxConnections: 2048,
  maxInflight: 1024,
  bufferBudgetBytes: 64 * 1024 * 1024,
});

export interface NativeIngressOptions {
  host?: string;
  port?: number;
  threads?: number;
  ioBackend?: IngressIoBackend;
  bodyMode?: IngressBodyMode;
  /** Bounded ThreadSafeFunction queue; defaults to limits.maxInflight. Overflow → 503 from C++. */
  queueLimit?: number;
  limits?: Partial<IngressLimits>;
}

export interface IngressRequest {
  id: bigint;
  threadIndex: number;
  method: string;
  target: string;
  path: string;
  /** Raw query string without the leading "?", or "". */
  query: string;
  httpVersion: string;
  /** Lowercased names; repeated headers joined with ", ". */
  headers: Record<string, string>;
  rawHeaders: string[];
  /** Exact bytes received (de-chunked). This is what gets signature-verified. */
  body: Buffer;
  mediaType: string;
  tenantId: string;
  sourceId: string;
  json: { valid: boolean; id?: string; type?: string };
  remoteAddress: string;
  dispatchedAtNs: bigint;
}

export interface IngressResponse {
  status: number;
  headers?: Record<string, string>;
  body?: string | Buffer;
}

export type IngressRequestHandler = (request: IngressRequest) => void;

function assertUint(name: string, value: unknown, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) {
    throw new TypeError(`ingress option ${name} must be a non-negative integer (got ${String(value)})`);
  }

  return value;
}

function normalizeOptions(options: NativeIngressOptions): NativeServerOptions {
  const limits: NativeLimits = { ...DEFAULT_INGRESS_LIMITS, ...(options.limits ?? {}) };

  for (const [key, value] of Object.entries(limits)) assertUint(`limits.${key}`, value);

  if ((limits.bufferBudgetBytes ?? 0) < (limits.maxBodyBytes ?? 0)) {
    throw new TypeError("ingress option limits.bufferBudgetBytes must be >= limits.maxBodyBytes");
  }

  const threads = assertUint("threads", options.threads ?? 1, 64);

  if (threads === 0) throw new TypeError("ingress option threads must be >= 1");

  const ioBackend = options.ioBackend ?? "auto";

  if (!["auto", "io_uring", "epoll"].includes(ioBackend)) throw new TypeError(`invalid ioBackend ${ioBackend}`);

  const bodyMode = options.bodyMode ?? "copy";

  if (!["external", "copy"].includes(bodyMode)) throw new TypeError(`invalid bodyMode ${bodyMode}`);

  return {
    host: options.host ?? "0.0.0.0",
    port: assertUint("port", options.port ?? 8080, 65535),
    threads,
    ioBackend,
    bodyMode,
    // One TSFN queue is shared across all `threads`, but maxInflight is a
    // per-thread admission limit; sizing the default on maxInflight alone
    // starves the shared queue once threads > 1.
    queueLimit: assertUint("queueLimit", options.queueLimit ?? (limits.maxInflight ?? 1024) * threads),
    limits,
  };
}

export function toIngressRequest(raw: NativeRequest): IngressRequest {
  // No prototype: a client-chosen name such as `constructor` or `__proto__` is an ordinary header, never an inherited member.
  const headers: Record<string, string> = Object.create(null) as Record<string, string>;

  for (let i = 0; i + 1 < raw.rawHeaders.length; i += 2) {
    const name = raw.rawHeaders[i] as string;
    const value = raw.rawHeaders[i + 1] as string;

    headers[name] = name in headers ? `${headers[name]}, ${value}` : value;
  }

  const q = raw.target.indexOf("?");

  return {
    id: raw.id,
    threadIndex: raw.threadIndex,
    method: raw.method,
    target: raw.target,
    path: q === -1 ? raw.target : raw.target.slice(0, q),
    query: q === -1 ? "" : raw.target.slice(q + 1),
    httpVersion: raw.httpVersion,
    headers,
    rawHeaders: raw.rawHeaders,
    body: raw.body,
    mediaType: raw.mediaType,
    tenantId: raw.tenantId,
    sourceId: raw.sourceId,
    json: raw.json,
    remoteAddress: raw.remoteAddress,
    dispatchedAtNs: raw.dispatchedAtNs,
  };
}

/**
 * The native HTTP/1.1 ingress (ADR-002). One instance owns a listening
 * socket and `threads` event-loop threads; every accepted request that
 * passes framing, routing, limits and JSON validation reaches `onRequest`
 * on the Node main thread exactly once, and must be answered with
 * respond() (the C++ side answers 503 by itself after responseTimeoutMs).
 */
export class NativeIngressServer {
  private readonly native: NativeServer;
  private startResult: NativeStartResult | undefined;
  private closing: Promise<void> | undefined;

  constructor(options: NativeIngressOptions, onRequest: IngressRequestHandler) {
    const binding = loadNativeBinding();

    this.native = new binding.Server(normalizeOptions(options), (raw) => onRequest(toIngressRequest(raw)));
  }

  start(): NativeStartResult {
    if (this.startResult) throw new Error("ingress server already started");

    this.startResult = this.native.start();

    return this.startResult;
  }

  get port(): number {
    if (!this.startResult) throw new Error("ingress server not started");

    return this.startResult.port;
  }

  get backend(): "io_uring" | "epoll" {
    if (!this.startResult) throw new Error("ingress server not started");

    return this.startResult.backend;
  }

  /**
   * Returns false when the request is no longer awaited: unknown id, already answered, timed out, or its connection
   * closed. True means accepted; the connection can still close before the answer is written, which the
   * `staleResponses` counter records.
   */
  respond(id: bigint, response: IngressResponse): boolean {
    const headers: Array<[string, string]> = Object.entries(response.headers ?? {});

    const body =
      response.body === undefined
        ? Buffer.alloc(0)
        : Buffer.isBuffer(response.body)
          ? response.body
          : Buffer.from(response.body, "utf8");

    return this.native.respond(id, response.status, headers, body);
  }

  stats(): NativeStats {
    return this.native.stats();
  }

  /** Stops accepting, drains in-flight requests for up to graceMs, joins the threads. Idempotent. */
  close(graceMs = 5000): Promise<void> {
    if (!this.closing) this.closing = this.native.close(graceMs);

    return this.closing;
  }
}

export function probeIoUring(): { available: boolean; errno: number; message: string } {
  return loadNativeBinding().probeIoUring();
}
