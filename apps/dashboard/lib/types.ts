import type { CircuitBreakerState, TenantStatus } from "./constants";

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface Tenant {
  id: string;
  name: string;
  slug: string | null;
  status: TenantStatus;
  statusReason?: string | null;
  createdAt: string;
}

export type Me =
  | { kind: "operator"; name: string; role: string; organizations: "*" | string[] }
  | { kind: "api_key"; organizationId: string; projectId: string | null; scopes: string[] };

export interface Source {
  id: string;
  tenantId: string;
  projectId?: string | null;
  environmentId?: string | null;
  verificationStrategy?: string;
  provider: string;
  name: string;
  active: boolean;
  allowedEventTypes: string[] | null;
  createdAt: string;
}

export interface Target {
  id: string;
  tenantId: string;
  projectId?: string | null;
  environmentId?: string | null;
  rateLimitPerSec?: number | null;
  name: string;
  destinationUrl: string;
  active: boolean;
  timeoutMs: number;
  hasCustomHeaders: boolean;
  circuitBreaker: { state: CircuitBreakerState; updatedAt: string } | null;
  createdAt: string;
}

export interface EventSummary {
  id: string;
  tenantId: string;
  environmentId?: string | null;
  webhookSourceId: string;
  provider: string;
  eventType: string;
  externalEventId: string | null;
  idempotencyKey: string;
  status: string;
  payloadHash: string;
  payloadMetadata: { contentType: string | null; sizeBytes: number; headerNames: string[] };
  encryptionKeyId: string;
  receivedAt: string;
  createdAt: string;
}

export interface Attempt {
  id: string;
  targetId: string;
  attemptNumber: number;
  httpStatus: number | null;
  outcome: string;
  latencyMs: number;
  errorCategory: string | null;
  isReplay: boolean;
  createdAt: string;
}

export interface DeadLetter {
  id: string;
  eventId: string;
  targetId: string;
  reason: string;
  attemptCount: number;
  lastErrorCategory: string | null;
  createdAt: string;
}

export interface IngressStatus {
  mode: "native" | "node";
  backend: "io_uring" | "epoll" | "node";
  port: number | null;
  threads: number;
  state: string;
  inflight: number;
  bufferBytesUsed: number;
  bufferBytesLimit: number;
  connectionsActive: number;
  requestsTotal: number;
  requestsDispatched: number;
  overloaded: number;
  appTimeouts: number;
  parseErrors: {
    framing: number;
    smuggling: number;
    limit: number;
    timeout: number;
    json: number;
    contentType: number;
    route: number;
  };
}

export interface SystemStatus {
  checks: { database: boolean; redis: boolean };
  queue: Record<string, number> | null;
  database: { driver: string };
  elasticsearch: { enabled: boolean };
  ingress?: IngressStatus;
}
