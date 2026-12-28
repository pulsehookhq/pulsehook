import { DatabaseDriver } from "@pulsehook/core";

export { DatabaseDriver };

const POSTGRES_SCHEMES = new Set(["postgresql:", "postgres:"]);
const MONGO_SCHEMES = new Set(["mongodb:", "mongodb+srv:"]);

export class UnsupportedDatabaseSchemeError extends Error {
  /** `scheme` is only ever a parsed URL protocol, or null for an unparsable URL — never the URL itself, which carries the password. */
  constructor(public readonly scheme: string | null) {
    super(
      scheme === null
        ? "DATABASE_URL is not a valid URL (a password with reserved characters such as '/' or '@' must be percent-encoded)"
        : `Unsupported DATABASE_URL scheme "${scheme}". Supported schemes: postgresql://, postgres://, mongodb://, mongodb+srv://`,
    );

    this.name = "UnsupportedDatabaseSchemeError";
  }
}

/**
 * Resolves which storage adapter to bind at bootstrap. Deliberately does NOT
 * attempt to make one ORM (Prisma) dynamically target both databases — see
 * docs/architecture.md ADR-008. This only inspects the URL scheme; it does
 * not open a connection.
 */
export function resolveDatabaseDriver(databaseUrl: string): DatabaseDriver {
  let parsed: URL;

  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new UnsupportedDatabaseSchemeError(null);
  }

  if (POSTGRES_SCHEMES.has(parsed.protocol)) {
    return DatabaseDriver.Postgresql;
  }

  if (MONGO_SCHEMES.has(parsed.protocol)) {
    return DatabaseDriver.Mongodb;
  }

  throw new UnsupportedDatabaseSchemeError(parsed.protocol);
}
