import { describe, expect, it } from "vitest";
import type { EventRecord, OutboxRecord, StorageRepository } from "@pulsehook/core";
import type { DeliveryQueue } from "./delivery-queue";
import { deliveryJobId, jobNameForOrigin, JOB_NAMES, type DeliveryJobData } from "./jobs";
import { OutboxPublisher } from "./outbox-publisher";

/**
 * Unit tests of the publisher's control flow with in-memory stand-ins. Real
 * Redis/BullMQ behavior (jobId dedupe, retries) is covered by the
 * Testcontainers integration suite and the E2E outbox-recovery test.
 */
function record(id: string, origin: OutboxRecord["origin"] = "ingest"): OutboxRecord {
  return {
    id,
    eventId: `evt-${id}`,
    targetId: "t",
    origin,
    status: "pending",
    attempts: 0,
    lastError: null,
    createdAt: new Date(),
    publishedAt: null,
  };
}

function harness(
  opts: {
    failEnqueue?: Set<string>;
    failMark?: Set<string>;
    failSettle?: boolean;
    missingEvents?: Set<string>;
    pending?: OutboxRecord[];
  } = {},
) {
  const enqueued: DeliveryJobData[] = [];
  const published: string[] = [];
  const failed: Array<[string, string]> = [];
  const released: string[] = [];
  const settled: Array<{ eventId: string; ids: string[]; queueEvent: boolean }> = [];

  const storage = {
    fetchPendingOutboxBatch: async (limit: number) => (opts.pending ?? []).slice(0, limit),
    releaseOutboxClaim: async (id: string) => {
      released.push(id);
    },
    getEvent: async (id: string) => (opts.missingEvents?.has(id) ? null : ({ id } as EventRecord)),
    getEvents: async (ids: string[]) =>
      ids.filter((id) => !opts.missingEvents?.has(id)).map((id) => ({ id }) as EventRecord),
    markOutboxPublished: async (id: string) => {
      if (opts.failMark?.has(id)) throw new Error("db down");

      published.push(id);
    },
    markOutboxFailed: async (id: string, err: string) => {
      failed.push([id, err]);
    },
    markPublishedAndQueued: async (eventId: string, ids: string[], queueEvent: boolean) => {
      if (opts.failSettle) throw new Error("db down");

      settled.push({ eventId, ids, queueEvent });
    },
  } as unknown as StorageRepository;

  const queue = {
    enqueueDelivery: async (data: DeliveryJobData) => {
      if (opts.failEnqueue?.has(data.outboxRecordId)) throw new Error("redis down");

      enqueued.push(data);
    },
  } as unknown as DeliveryQueue;

  const errors: string[] = [];
  const onPublished: string[] = [];

  const publisher = new OutboxPublisher(storage, queue, {
    onPublishError: (r) => errors.push(r.id),
    onPublished: (r) => onPublished.push(r.id),
  });

  return { publisher, enqueued, published, failed, errors, released, settled, onPublished };
}

describe("job contract", () => {
  it("derives a deterministic, colon-free job id from the outbox row", () => {
    expect(deliveryJobId("abc")).toBe("outbox-abc");
    expect(deliveryJobId("abc")).not.toContain(":");
  });

  it("maps each origin to its job name", () => {
    expect(jobNameForOrigin("ingest")).toBe(JOB_NAMES.DELIVERY);
    expect(jobNameForOrigin("replay")).toBe(JOB_NAMES.REPLAY);
    expect(jobNameForOrigin("dlq-replay")).toBe(JOB_NAMES.DLQ_REPLAY);
  });
});

describe("OutboxPublisher", () => {
  it("enqueues with the origin stored on the row, then marks it published", async () => {
    const h = harness();
    const result = await h.publisher.publishRecords([record("a"), record("b", "dlq-replay")]);

    expect(result).toEqual({ published: 2, failed: 0 });

    expect(h.enqueued.map((j) => [j.outboxRecordId, j.origin])).toEqual([
      ["a", "ingest"],
      ["b", "dlq-replay"],
    ]);

    expect(h.published).toEqual(["a", "b"]);
  });

  it("leaves a row pending (not failed) when enqueue fails, so the outbox-publish job retries it", async () => {
    const h = harness({ failEnqueue: new Set(["a"]) });
    const result = await h.publisher.publishRecords([record("a"), record("b")]);

    expect(result).toEqual({ published: 1, failed: 1 });
    expect(h.published).toEqual(["b"]);
    expect(h.failed).toEqual([]);
    expect(h.errors).toEqual(["a"]);
  });

  it("releases the row's claim when enqueue fails, so the next poll doesn't wait out the claim timeout", async () => {
    const h = harness({ failEnqueue: new Set(["a"]) });

    await h.publisher.publishRecords([record("a")]);
    expect(h.released).toEqual(["a"]);
  });

  it("counts a row as published when the job was enqueued but the status flip failed", async () => {
    const h = harness({ failMark: new Set(["a"]) });
    const result = await h.publisher.publishRecords([record("a")]);

    expect(result).toEqual({ published: 1, failed: 0 });
    expect(h.enqueued).toHaveLength(1);
  });

  it("poller marks rows whose event no longer exists as failed instead of retrying forever", async () => {
    const h = harness({ pending: [record("gone"), record("ok", "replay")], missingEvents: new Set(["evt-gone"]) });

    expect(await h.publisher.publishPendingBatch(10)).toBe(1);
    expect(h.failed).toEqual([["gone", "event no longer exists"]]);
    expect(h.enqueued.map((j) => [j.outboxRecordId, j.origin])).toEqual([["ok", "replay"]]);
  });

  describe("OutboxPublisher fast path", () => {
    it("enqueues every row, then settles the rows and the event in one call", async () => {
      const h = harness();
      const result = await h.publisher.publishFastPath("evt_1", [record("a"), record("b")]);

      expect(result).toEqual({ published: 2, failed: 0 });
      expect(h.enqueued.map((j) => j.outboxRecordId)).toEqual(["a", "b"]);
      expect(h.settled).toEqual([{ eventId: "evt_1", ids: ["a", "b"], queueEvent: true }]);
      expect(h.published).toEqual([]); // no per-row commit
      expect(h.onPublished).toEqual(["a", "b"]);
    });

    it("does not mark the event queued when some row failed to enqueue, and leaves that row pending", async () => {
      const h = harness({ failEnqueue: new Set(["a"]) });
      const result = await h.publisher.publishFastPath("evt_1", [record("a"), record("b")]);

      expect(result).toEqual({ published: 1, failed: 1 });
      expect(h.settled).toEqual([{ eventId: "evt_1", ids: ["b"], queueEvent: false }]);
      expect(h.errors).toEqual(["a"]);
    });

    it("settles nothing when nothing was enqueued", async () => {
      const h = harness({ failEnqueue: new Set(["a"]) });

      expect(await h.publisher.publishFastPath("evt_1", [record("a")])).toEqual({ published: 0, failed: 1 });
      expect(h.settled).toEqual([]);
    });

    it("reports (and survives) a failed settlement: the jobs exist and the recovery poll will re-mark the rows", async () => {
      const h = harness({ failSettle: true });
      const result = await h.publisher.publishFastPath("evt_1", [record("a")]);

      expect(result).toEqual({ published: 1, failed: 0 });
      expect(h.enqueued).toHaveLength(1);
      expect(h.errors).toEqual(["a"]);
      expect(h.onPublished).toEqual([]);
    });
  });
});
