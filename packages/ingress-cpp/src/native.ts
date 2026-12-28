import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * Shape of the objects the C++ addon produces and consumes. This file is
 * the entire boundary: no C++ type or pointer is visible from TypeScript,
 * request ids are opaque 64-bit BigInts, and everything else is plain data.
 */

export interface NativeRequest {
  id: bigint;
  threadIndex: number;
  method: string;
  target: string;
  httpVersion: string;
  /** name, value, name, value... — names lowercased by the parser. */
  rawHeaders: string[];
  body: Buffer;
  mediaType: string;
  tenantId: string;
  sourceId: string;
  json: { valid: boolean; id?: string; type?: string };
  remoteAddress: string;
  /** CLOCK_MONOTONIC when the ingress thread handed the request over; compare with process.hrtime.bigint(). */
  dispatchedAtNs: bigint;
}

export interface NativeLimits {
  maxRequestLineBytes?: number;
  maxHeaderBytes?: number;
  maxHeaderFieldBytes?: number;
  maxHeaders?: number;
  maxBodyBytes?: number;
  maxRequestsPerConnection?: number;
  headerTimeoutMs?: number;
  bodyTimeoutMs?: number;
  keepAliveIdleMs?: number;
  responseTimeoutMs?: number;
  maxConnections?: number;
  maxInflight?: number;
  bufferBudgetBytes?: number;
}

export interface NativeServerOptions {
  host?: string;
  port?: number;
  threads?: number;
  ioBackend?: "auto" | "io_uring" | "epoll";
  bodyMode?: "external" | "copy";
  queueLimit?: number;
  limits?: NativeLimits;
}

export interface NativeStartResult {
  port: number;
  backend: "io_uring" | "epoll";
  ioUringErrno: number;
  threads: number;
}

export interface NativeStats {
  connectionsAccepted: number;
  connectionsRejected: number;
  connectionsActive: number;
  requestsTotal: number;
  requestsDispatched: number;
  inflight: number;
  responses2xx: number;
  responses4xx: number;
  responses5xx: number;
  parseErrorsFraming: number;
  parseErrorsSmuggling: number;
  parseErrorsLimit: number;
  parseErrorsTimeout: number;
  jsonInvalid: number;
  unsupportedMediaType: number;
  routeNotFound: number;
  methodNotAllowed: number;
  overloaded: number;
  appTimeouts: number;
  staleResponses: number;
  bufferBytesUsed: number;
  bufferBytesLimit: number;
  backend: "io_uring" | "epoll" | "none";
  bodyMode: "external" | "copy";
  threads: number;
  queueLimit: number;
  failedThreads: number;
  lastThreadError: string;
  state: "created" | "running" | "closing" | "closed";
}

export interface NativeServer {
  start(): NativeStartResult;
  respond(id: bigint, status: number, headers: Array<[string, string]>, body: Buffer): boolean;
  stats(): NativeStats;
  close(graceMs: number): Promise<void>;
}

export interface NativeBinding {
  Server: new (options: NativeServerOptions, onRequest: (request: NativeRequest) => void) => NativeServer;
  probeIoUring(): { available: boolean; errno: number; message: string };
  napiVersion: number;
}

const CANDIDATES = [
  join(__dirname, "..", "build", "addon", "Release", "pulsehook_ingress.node"),
  join(__dirname, "..", "build", "addon", "pulsehook_ingress.node"),
  join(__dirname, "..", "build", "addon", "Debug", "pulsehook_ingress.node"),
];

let cached: NativeBinding | undefined;

/** Path of the built addon, or undefined when it has not been compiled on this machine. */
export function findNativeBinding(): string | undefined {
  return CANDIDATES.find((candidate) => existsSync(candidate));
}

export function isNativeIngressAvailable(): boolean {
  if (process.platform !== "linux") return false;

  return findNativeBinding() !== undefined;
}

/**
 * Loads the cmake-js output. It is required lazily so the package can be
 * imported (and typechecked) on platforms without the addon, where the API
 * runs with INGRESS_MODE=node.
 */
export function loadNativeBinding(): NativeBinding {
  if (cached) return cached;

  const path = findNativeBinding();

  if (!path) {
    throw new Error(
      "@pulsehook/ingress-cpp: native addon not found. Build it with " +
        "`pnpm --filter @pulsehook/ingress-cpp build:native` (Linux only), or set INGRESS_MODE=node.",
    );
  }

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  cached = require(path) as NativeBinding;

  return cached;
}
