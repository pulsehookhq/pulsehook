import type {
  ApiKey,
  AuditLogRecord,
  DeadLetterEventRecord,
  DeliveryAttemptRecord,
  DeliveryTarget,
  Environment,
  EventRecord,
  PaginatedResult,
  Project,
  Tenant,
  WebhookSource,
} from "@pulsehook/core";
import { ApiKeyStatus } from "@pulsehook/core";
import { maskSecretsInText } from "@pulsehook/security";

/**
 * Explicit allowlist mapping from domain objects to API responses. Every
 * field is named; ciphertext envelopes (payload, signing secret, target
 * headers), key hashes, token hashes and provider payloads are never
 * spread into a response by accident (spec §5, §18, §20; ADR-019).
 */

export function presentTenant(t: Tenant) {
  return { id: t.id, name: t.name, slug: t.slug, status: t.status, createdAt: t.createdAt, updatedAt: t.updatedAt };
}

/** Platform administrators also see why an organization is suspended or deleted. */
export function presentTenantForPlatform(t: Tenant) {
  return { ...presentTenant(t), statusReason: t.statusReason };
}

/** How each provider's signature is checked; informational, the verifier registry is the implementation. */
const VERIFICATION_STRATEGY: Record<string, string> = {
  github: "hmac-sha256 over the raw body (X-Hub-Signature-256)",
  stripe: "hmac-sha256 over timestamp.body (Stripe-Signature, 5-minute tolerance)",
  shopify: "hmac-sha256, base64 (X-Shopify-Hmac-Sha256)",
  generic: "hmac-sha256 over the raw body (X-PulseHook-Signature)",
};

export function presentSource(s: WebhookSource) {
  return {
    id: s.id,
    tenantId: s.tenantId,
    projectId: s.projectId,
    environmentId: s.environmentId,
    provider: s.provider,
    verificationStrategy: VERIFICATION_STRATEGY[s.provider] ?? "hmac-sha256",
    name: s.name,
    active: s.active,
    allowedEventTypes: s.allowedEventTypes,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

export function presentTarget(t: DeliveryTarget) {
  return {
    id: t.id,
    tenantId: t.tenantId,
    projectId: t.projectId,
    environmentId: t.environmentId,
    name: t.name,
    destinationUrl: t.destinationUrl,
    active: t.active,
    timeoutMs: t.timeoutMs,
    rateLimitPerSec: t.rateLimitPerSec,
    retryPolicyOverride: t.retryPolicyOverride,
    hasCustomHeaders: t.headersCiphertext !== null,
    circuitBreaker: t.circuitBreakerSnapshot,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
  };
}

export function presentEvent(e: EventRecord) {
  return {
    id: e.id,
    tenantId: e.tenantId,
    projectId: e.projectId,
    environmentId: e.environmentId,
    webhookSourceId: e.webhookSourceId,
    provider: e.provider,
    eventType: e.eventType,
    externalEventId: e.externalEventId,
    idempotencyKey: e.idempotencyKey,
    status: e.status,
    payloadHash: e.payloadHash,
    payloadMetadata: e.payloadMetadata,
    encryptionKeyId: e.payloadCiphertext.keyId,
    receivedAt: e.receivedAt,
    createdAt: e.createdAt,
    updatedAt: e.updatedAt,
  };
}

/**
 * A delivery attempt. The consumer's response body is masked for credential-shaped values on the way out: the stored
 * text is already capped and captured for failed attempts only, so this is a read-time safeguard that every route
 * presenting attempts shares.
 */
export function presentAttempt(a: DeliveryAttemptRecord) {
  return {
    id: a.id,
    eventId: a.eventId,
    targetId: a.targetId,
    attemptNumber: a.attemptNumber,
    httpStatus: a.httpStatus,
    outcome: a.outcome,
    latencyMs: a.latencyMs,
    errorCategory: a.errorCategory,
    errorCode: a.errorCode,
    responseHeaders: a.responseHeaders,
    responseBody: a.responseBody === null ? null : maskSecretsInText(a.responseBody),
    isReplay: a.isReplay,
    createdAt: a.createdAt,
  };
}

/** A delivery-log row: the same shape and masking as an attempt (kept as a named export for editions). */
export const presentDeliveryLog = presentAttempt;

export function presentDeadLetter(d: DeadLetterEventRecord) {
  return {
    id: d.id,
    tenantId: d.tenantId,
    eventId: d.eventId,
    targetId: d.targetId,
    reason: d.reason,
    attemptCount: d.attemptCount,
    lastErrorCategory: d.lastErrorCategory,
    lastAttemptId: d.lastAttemptId,
    createdAt: d.createdAt,
  };
}

export function presentEnvironment(e: Environment) {
  return {
    id: e.id,
    projectId: e.projectId,
    name: e.name,
    slug: e.slug,
    type: e.type,
    createdAt: e.createdAt,
    updatedAt: e.updatedAt,
  };
}

export function presentProject(p: Project, environments: Environment[] = []) {
  return {
    id: p.id,
    name: p.name,
    slug: p.slug,
    environments: environments.filter((e) => e.projectId === p.id).map(presentEnvironment),
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}

export function presentApiKey(k: ApiKey, now = new Date()) {
  const status: ApiKeyStatus = k.revokedAt
    ? ApiKeyStatus.Revoked
    : k.expiresAt && k.expiresAt.getTime() <= now.getTime()
      ? ApiKeyStatus.Expired
      : ApiKeyStatus.Active;

  return {
    id: k.id,
    name: k.name,
    keyPrefix: k.keyPrefix,
    scopes: k.scopes,
    projectId: k.projectId,
    status,
    lastUsedAt: k.lastUsedAt,
    expiresAt: k.expiresAt,
    revokedAt: k.revokedAt,
    createdAt: k.createdAt,
  };
}

export function presentAuditLog(a: AuditLogRecord) {
  return {
    id: a.id,
    organizationId: a.organizationId,
    actorType: a.actorType,
    actorId: a.actorId,
    actor: a.actorLabel,
    action: a.action,
    resourceType: a.resourceType,
    resourceId: a.resourceId,
    ipAddress: a.ipAddress,
    requestId: a.requestId,
    metadata: a.metadata,
    createdAt: a.createdAt,
  };
}

export function presentPage<T, R>(page: PaginatedResult<T>, mapper: (item: T) => R) {
  return { items: page.items.map(mapper), nextCursor: page.nextCursor };
}
