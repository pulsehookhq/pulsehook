import type { OutboxRecord, StorageRepository } from "@pulsehook/core";
import type { DeliveryQueue } from "./delivery-queue";

export interface OutboxPublisherHooks {
  onPublished?: (record: OutboxRecord) => void;
  onPublishError?: (record: OutboxRecord, err: Error) => void;
}

/**
 * Moves committed outbox rows into BullMQ (spec §16, ADR-009).
 *
 * Two call paths share this class:
 * - Fast path (`publishRecords`): the API calls it right after the
 *   event+outbox transaction commits, so the common case has no polling
 *   latency. Failures are swallowed — the row simply stays `pending`.
 * - Recovery path (`publishPendingBatch`): the worker polls `pending` rows
 *   on an interval. This is what closes the "DB committed, enqueue failed /
 *   process crashed" window: nothing that reached the database can be lost
 *   without a later poll picking it up.
 *
 * Enqueue is idempotent per outbox row (deterministic BullMQ jobId), and
 * marking a row published is idempotent, so the fast path and one or more
 * recovery runs racing on the same row produce one job, not several.
 * An enqueue failure leaves the row `pending` so it is retried on the next
 * poll; only a row that can never be published (its event no longer exists)
 * is marked `failed`.
 */
export class OutboxPublisher {
  constructor(
    private readonly storage: StorageRepository,
    private readonly queue: DeliveryQueue,
    private readonly hooks: OutboxPublisherHooks = {},
  ) {}

  async publishRecords(records: OutboxRecord[]): Promise<{ published: number; failed: number }> {
    let published = 0;
    let failed = 0;

    for (const record of records) {
      // Sequential on purpose: a Redis outage fails the first record fast
      // and each later one in turn, rather than fanning out N concurrent
      // doomed requests.
      // eslint-disable-next-line no-await-in-loop
      if (await this.publishOne(record)) published++;
      else failed++;
    }

    return { published, failed };
  }

  /**
   * The API's fast path for an event that was just committed: enqueue every row, then settle the outbox rows and
   * the event's status in ONE transaction (`markPublishedAndQueued`). A row whose enqueue failed stays `pending`
   * for the recovery job. If the settling write fails, the jobs are already enqueued: the rows stay `pending`, a
   * later poll re-enqueues them, and the deterministic job id makes that a no-op.
   */
  async publishFastPath(eventId: string, records: OutboxRecord[]): Promise<{ published: number; failed: number }> {
    const enqueued: OutboxRecord[] = [];
    let failed = 0;

    for (const record of records) {
      // Sequential on purpose, as in publishRecords.
      // eslint-disable-next-line no-await-in-loop
      if (await this.enqueueOne(record)) enqueued.push(record);
      else failed++;
    }

    if (enqueued.length > 0) {
      try {
        await this.storage.markPublishedAndQueued(
          eventId,
          enqueued.map((r) => r.id),
          failed === 0,
        );

        for (const record of enqueued) this.hooks.onPublished?.(record);
      } catch (err) {
        for (const record of enqueued) this.hooks.onPublishError?.(record, err as Error);
      }
    }

    return { published: enqueued.length, failed };
  }

  async publishPendingBatch(limit: number): Promise<number> {
    const batch = await this.storage.fetchPendingOutboxBatch(limit);
    const events = await this.storage.getEvents([...new Set(batch.map((r) => r.eventId))]);
    const eventById = new Map(events.map((e) => [e.id, e]));
    let published = 0;

    for (const record of batch) {
      const event = eventById.get(record.eventId);

      if (!event) {
        // eslint-disable-next-line no-await-in-loop
        await this.storage.markOutboxFailed(record.id, "event no longer exists");
        continue;
      }

      // The origin (ingest/replay/dlq-replay) is read from the row itself, so
      // the recovery job and the API fast path always enqueue a row identically —
      // whichever wins the race, the job carries the same origin.
      // eslint-disable-next-line no-await-in-loop
      if (await this.publishOne(record)) published++;
    }

    return published;
  }

  /** Adds the delivery job; on failure releases any claim and reports it. True when the job is enqueued. */
  private async enqueueOne(record: OutboxRecord): Promise<boolean> {
    try {
      await this.queue.enqueueDelivery({
        eventId: record.eventId,
        targetId: record.targetId,
        outboxRecordId: record.id,
        origin: record.origin,
      });
    } catch (err) {
      // publishPendingBatch's fetch already claimed this row; release the
      // claim so the next poll retries it instead of waiting out the claim
      // timeout. (The fast path never claims, so releasing here is a no-op
      // for it — see StorageRepository.releaseOutboxClaim.)
      await this.storage.releaseOutboxClaim(record.id).catch(() => undefined);
      this.hooks.onPublishError?.(record, err as Error);

      return false;
    }

    return true;
  }

  private async publishOne(record: OutboxRecord): Promise<boolean> {
    if (!(await this.enqueueOne(record))) return false;

    try {
      await this.storage.markOutboxPublished(record.id);
    } catch (err) {
      // The job IS enqueued; failing to flip the flag means a later poll
      // re-enqueues it, which the deterministic jobId turns into a no-op.
      this.hooks.onPublishError?.(record, err as Error);

      return true;
    }

    this.hooks.onPublished?.(record);

    return true;
  }
}
