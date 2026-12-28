import { type ValueOf } from "./const-enum";

/** The two storage backends behind `StorageRepository`; chosen from the `DATABASE_URL` scheme (ADR-007, ADR-008). */
export const DatabaseDriver = { Postgresql: "postgresql", Mongodb: "mongodb" } as const;

export type DatabaseDriver = ValueOf<typeof DatabaseDriver>;
