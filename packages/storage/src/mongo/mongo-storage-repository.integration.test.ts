import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MongoDBContainer, type StartedMongoDBContainer } from "@testcontainers/mongodb";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { ConfigurationError } from "@pulsehook/core";
import { runStorageContract } from "../contract/storage-contract";
import { runControlPlaneContract } from "../contract/control-plane-contract";
import { MongoStorageRepository } from "./mongo-storage-repository";
import { MongoControlPlaneRepository } from "./mongo-control-plane-repository";

/**
 * Real MongoDB via Testcontainers — no mocks (spec §24.2). MongoDBContainer
 * starts mongod with --replSet and initiates a single-node replica set, which
 * the adapter requires for its transactional outbox.
 */
function mongoUrl(container: StartedMongoDBContainer, db: string): string {
  return `${container.getConnectionString()}/${db}?directConnection=true`;
}

runStorageContract("MongoDB (Mongoose)", async () => {
  const container = await new MongoDBContainer("mongo:7").start();
  const repo = new MongoStorageRepository(mongoUrl(container, "pulsehook_contract"));

  await repo.connect();

  return {
    repo,
    teardown: async () => {
      await repo.disconnect();
      await container.stop();
    },
  };
});

runControlPlaneContract("MongoDB (Mongoose)", async () => {
  const container = await new MongoDBContainer("mongo:7").start();
  const repo = new MongoStorageRepository(mongoUrl(container, "pulsehook_control_plane"));

  await repo.connect();
  const { conn, models } = repo.connection;

  return {
    repo,
    cp: new MongoControlPlaneRepository(conn, models),
    teardown: async () => {
      await repo.disconnect();
      await container.stop();
    },
  };
});

describe("MongoStorageRepository — MongoDB-specific behavior", () => {
  let container: StartedMongoDBContainer;

  beforeAll(async () => {
    container = await new MongoDBContainer("mongo:7").start();
  }, 180_000);

  afterAll(async () => {
    await container?.stop();
  });

  it("initializes the schema: collections and the unique idempotency index exist after connect()", async () => {
    const repo = new MongoStorageRepository(mongoUrl(container, "pulsehook_schema"));

    await repo.connect();

    try {
      const { MongoClient } = await import("mongodb");
      const client = await MongoClient.connect(mongoUrl(container, "pulsehook_schema"));

      try {
        const db = client.db("pulsehook_schema");
        const collections = (await db.listCollections().toArray()).map((c) => c.name).sort();

        expect(collections).toEqual(
          [
            "dead_letter_events",
            "delivery_attempts",
            "delivery_targets",
            "events",
            "outbox_records",
            "replay_records",
            "tenants",
            "webhook_sources",
            // control plane (ADR-018)
            "api_keys",
            "audit_logs",
            "environments",
            "projects",
          ].sort(),
        );

        const indexes = await db.collection("events").indexes();
        const idem = indexes.find((i) => i.name === "uniq_tenant_idempotency_key");

        expect(idem?.unique).toBe(true);
        expect(idem?.key).toEqual({ tenantId: 1, idempotencyKey: 1 });
      } finally {
        await client.close();
      }
    } finally {
      await repo.disconnect();
    }
  });

  it("connect() is idempotent across restarts against an existing database", async () => {
    const url = mongoUrl(container, "pulsehook_restart");
    const first = new MongoStorageRepository(url);

    await first.connect();
    const tenant = await first.createTenant({ name: "survives-restart" });

    await first.disconnect();

    const second = new MongoStorageRepository(url);

    await second.connect();
    expect((await second.getTenant(tenant.id))?.name).toBe("survives-restart");
    await second.disconnect();
  });

  it("ping() returns false (does not throw) after disconnect", async () => {
    const repo = new MongoStorageRepository(mongoUrl(container, "pulsehook_ping"));

    await repo.connect();
    expect(await repo.ping()).toBe(true);
    await repo.disconnect();
    expect(await repo.ping()).toBe(false);
  });
});

describe("MongoStorageRepository — standalone mongod is rejected", () => {
  let standalone: StartedTestContainer;

  beforeAll(async () => {
    standalone = await new GenericContainer("mongo:7")
      .withExposedPorts(27017)
      .withWaitStrategy(Wait.forLogMessage(/waiting for connections/i))
      .start();
  }, 180_000);

  afterAll(async () => {
    await standalone?.stop();
  });

  it("fails connect() with ConfigurationError instead of silently dropping transactional guarantees", async () => {
    const url = `mongodb://${standalone.getHost()}:${standalone.getMappedPort(27017)}/pulsehook?directConnection=true`;
    const repo = new MongoStorageRepository(url);

    await expect(repo.connect()).rejects.toBeInstanceOf(ConfigurationError);
    expect(await repo.ping()).toBe(false);
  });
});
