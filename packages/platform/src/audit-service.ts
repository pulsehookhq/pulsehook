import {
  AuditActorType,
  type AuditActor,
  type AuditEntry,
  type AuditSink,
  type ControlPlaneRepository,
} from "@pulsehook/core";
import type { Logger, PulseHookMetrics } from "@pulsehook/observability";

export const SYSTEM_ACTOR: AuditActor = { type: AuditActorType.System, id: null, label: "system" };

const FORBIDDEN_KEY =
  /(secret|password|token|signature|authorization|api_?key|keyhash|rawbody|payload|plaintext|cookie|headers?$|ciphertext)/i;

const MAX_STRING = 500;
const MAX_DEPTH = 3;
const MAX_ARRAY = 50;

/**
 * Audit metadata may only carry identifiers, names and changed-field lists
 * (ADR-019). This drops any key that names a secret, truncates long strings
 * and bounds depth, as defense in depth behind callers that already pass
 * safe fields only.
 */
export function sanitizeAuditMetadata(
  value: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!value) return null;

  const walk = (v: unknown, depth: number): unknown => {
    if (v === null || typeof v === "boolean" || typeof v === "number") return v;

    if (typeof v === "string") return v.length > MAX_STRING ? `${v.slice(0, MAX_STRING)}…` : v;

    if (v instanceof Date) return v.toISOString();

    if (depth >= MAX_DEPTH) return "[truncated]";

    if (Array.isArray(v)) return v.slice(0, MAX_ARRAY).map((x) => walk(x, depth + 1));

    if (typeof v === "object") {
      const out: Record<string, unknown> = {};

      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        if (FORBIDDEN_KEY.test(k) || x === undefined) continue;

        out[k] = walk(x, depth + 1);
      }

      return out;
    }

    return undefined;
  };

  return walk(value, 0) as Record<string, unknown>;
}

/**
 * Durable audit trail. Every entry is written as a structured log line
 * first (so it survives a database outage), then as an `audit_logs` row.
 * A failed row write is logged and counted, never raised: the action it
 * describes already happened.
 */
export class AuditService implements AuditSink {
  constructor(
    private readonly repo: ControlPlaneRepository,
    private readonly logger: Logger,
    private readonly metrics: PulseHookMetrics | null = null,
  ) {}

  async record(entry: AuditEntry): Promise<void> {
    const metadata = sanitizeAuditMetadata(entry.metadata ?? null);

    this.logger.info(
      {
        audit: true,
        action: entry.action,
        organizationId: entry.organizationId,
        actorType: entry.actor.type,
        actorId: entry.actor.id,
        principal: entry.actor.type === AuditActorType.Operator ? entry.actor.label : undefined,
        resourceType: entry.resourceType,
        resourceId: entry.resourceId ?? null,
        requestId: entry.requestId ?? undefined,
      },
      `audit: ${entry.action}`,
    );

    this.metrics?.auditEvents.inc({ action: entry.action });

    try {
      await this.repo.createAuditLog({
        organizationId: entry.organizationId,
        actorType: entry.actor.type,
        actorId: entry.actor.id,
        actorLabel: entry.actor.label,
        action: entry.action,
        resourceType: entry.resourceType,
        resourceId: entry.resourceId ?? null,
        ipAddress: entry.ipAddress ?? null,
        requestId: entry.requestId ?? null,
        metadata,
      });
    } catch (err) {
      this.metrics?.infrastructureErrors.inc({ component: "database" });

      this.logger.error(
        { action: entry.action, err: { message: (err as Error).message } },
        "audit log row could not be written (the log line above is the record)",
      );
    }
  }
}
