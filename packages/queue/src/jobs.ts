import { DeliveryOrigin } from "@pulsehook/core";

/**
 * Explicit job names and payload contracts (spec §8). Payloads reference IDs
 * only — the worker loads the encrypted event and target from storage — so
 * no plaintext payload, signing secret, or downstream header ever sits in
 * Redis as part of a job.
 */
export type { DeliveryOrigin };

export const QUEUE_NAME = "pulsehook-delivery";

/** Cluster-wide periodic jobs (outbox recovery). Separate queue so delivery concurrency never starves it. */
export const MAINTENANCE_QUEUE_NAME = "pulsehook-maintenance";

export const JOB_NAMES = {
  DELIVERY: "event.delivery",
  REPLAY: "event.replay",
  DLQ_REPLAY: "event.dlq-replay",
  OUTBOX_PUBLISH: "event.outbox-publish",
} as const;

export type JobName = (typeof JOB_NAMES)[keyof typeof JOB_NAMES];

export type DeliveryJobName = Exclude<JobName, typeof JOB_NAMES.OUTBOX_PUBLISH>;

/** BullMQ job-scheduler id for the recurring outbox publish; one per cluster, upserted idempotently by every worker. */
export const OUTBOX_PUBLISH_SCHEDULER_ID = "outbox-publish";

export interface OutboxPublishJobData {
  batchSize: number;
}

export interface DeliveryJobData {
  eventId: string;
  targetId: string;
  /** The outbox row that produced this job; used as the BullMQ jobId so re-publishing the same outbox row is a no-op. */
  outboxRecordId: string;
  origin: DeliveryOrigin;
  /**
   * 1-based delivery attempt number. Delivery retries are rescheduled by the
   * worker itself (job.moveToDelayed) so each target's own retry policy can
   * be applied; BullMQ's attemptsMade therefore only counts *processing*
   * failures (e.g. database down mid-job), not HTTP delivery attempts.
   */
  attempt?: number;
  /**
   * When organization policy first held this delivery (epoch ms): set while
   * the organization is suspended, so a hold is bounded
   * (DELIVERY_POLICY_MAX_HOLD_MS) before the delivery is dead-lettered.
   * Added for the control plane; older jobs simply lack it.
   */
  heldSince?: number;
}

export function jobNameForOrigin(origin: DeliveryOrigin): DeliveryJobName {
  switch (origin) {
    case DeliveryOrigin.Ingest:
      return JOB_NAMES.DELIVERY;
    case DeliveryOrigin.Replay:
      return JOB_NAMES.REPLAY;
    case DeliveryOrigin.DlqReplay:
      return JOB_NAMES.DLQ_REPLAY;
  }
}

/**
 * Deterministic jobId: BullMQ ignores `add()` for a jobId that already
 * exists, so an outbox row that gets published twice (publisher crash after
 * enqueue but before marking the row `published`) still yields exactly one
 * job. This narrows — but does not eliminate — duplicate delivery, which is
 * why the system is documented as at-least-once (ADR-017).
 */
export function deliveryJobId(outboxRecordId: string): string {
  // BullMQ rejects custom job ids containing ":" (its own key separator).
  return `outbox-${outboxRecordId}`;
}
