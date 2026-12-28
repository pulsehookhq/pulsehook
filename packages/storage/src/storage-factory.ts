import {
  ConfigurationError,
  DatabaseDriver,
  type ControlPlaneRepository,
  type StorageRepository,
} from "@pulsehook/core";
import { PostgresStorageRepository } from "./postgres/postgres-storage-repository";
import { PostgresControlPlaneRepository } from "./postgres/postgres-control-plane-repository";
import { MongoStorageRepository } from "./mongo/mongo-storage-repository";
import { MongoControlPlaneRepository } from "./mongo/mongo-control-plane-repository";

/**
 * Binds exactly one concrete StorageRepository for the configured driver
 * (spec §4.4). The driver is resolved from the DATABASE_URL scheme by
 * @pulsehook/config at startup; this function never inspects the URL itself
 * and never tries to make one ORM serve both databases (ADR-008). Does not
 * connect — callers invoke `connect()` during bootstrap.
 */
export function createStorageRepository(database: {
  url: string;
  driver: DatabaseDriver;
  poolSize?: number;
}): StorageRepository {
  return createStorage(database).storage;
}

/**
 * Both storage ports for one database, sharing one connection pool:
 * `storage` (data plane) owns the connection lifecycle (`connect`,
 * `disconnect`, `ping`); `controlPlane` (ADR-018) uses the same client.
 */
export function createStorage(database: { url: string; driver: DatabaseDriver; poolSize?: number }): {
  storage: StorageRepository;
  controlPlane: ControlPlaneRepository;
} {
  switch (database.driver) {
    case DatabaseDriver.Postgresql: {
      const storage = new PostgresStorageRepository(database.url, database.poolSize);

      return { storage, controlPlane: new PostgresControlPlaneRepository(storage.client) };
    }

    case DatabaseDriver.Mongodb: {
      const storage = new MongoStorageRepository(database.url, database.poolSize);
      const { conn, models } = storage.connection;

      return { storage, controlPlane: new MongoControlPlaneRepository(conn, models) };
    }

    default: {
      const unsupported: never = database.driver;

      throw new ConfigurationError(`Unsupported storage driver: ${String(unsupported)}`);
    }
  }
}
