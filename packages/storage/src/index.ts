export { PostgresStorageRepository } from "./postgres/postgres-storage-repository";

export { PostgresControlPlaneRepository } from "./postgres/postgres-control-plane-repository";

export { MongoStorageRepository } from "./mongo/mongo-storage-repository";

export { MongoControlPlaneRepository } from "./mongo/mongo-control-plane-repository";

export { createStorage, createStorageRepository } from "./storage-factory";

export { encodeCursor, decodeCursor } from "./cursor";

/** For an extension's own adapters: the same paging and duplicate-key handling as the gateway's (ADR-027). */
export { toPage } from "./postgres/postgres-storage-repository";

export { seekPage, isDuplicateKey } from "./mongo/seek-page";
