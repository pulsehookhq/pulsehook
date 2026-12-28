import { describe, expect, it } from "vitest";
import { resolveDatabaseDriver, UnsupportedDatabaseSchemeError } from "./database-driver";

describe("resolveDatabaseDriver", () => {
  it("resolves postgresql:// to postgresql", () => {
    expect(resolveDatabaseDriver("postgresql://user:pass@localhost:5432/db")).toBe("postgresql");
  });

  it("resolves postgres:// to postgresql", () => {
    expect(resolveDatabaseDriver("postgres://user:pass@localhost:5432/db")).toBe("postgresql");
  });

  it("resolves mongodb:// to mongodb", () => {
    expect(resolveDatabaseDriver("mongodb://localhost:27017/db")).toBe("mongodb");
  });

  it("resolves mongodb+srv:// to mongodb", () => {
    expect(resolveDatabaseDriver("mongodb+srv://cluster.example.mongodb.net/db")).toBe("mongodb");
  });

  it("throws UnsupportedDatabaseSchemeError for unsupported scheme", () => {
    expect(() => resolveDatabaseDriver("mysql://localhost/db")).toThrow(UnsupportedDatabaseSchemeError);
  });

  it("throws UnsupportedDatabaseSchemeError for malformed URL", () => {
    expect(() => resolveDatabaseDriver("not-a-url")).toThrow(UnsupportedDatabaseSchemeError);
  });

  it("throws for empty string", () => {
    expect(() => resolveDatabaseDriver("")).toThrow(UnsupportedDatabaseSchemeError);
  });

  it("never puts an unparsable URL (and so its password) into the error", () => {
    const leaky = "postgresql://user:pa/ss-SECRET-99@db:5432/x";

    try {
      resolveDatabaseDriver(leaky);

      throw new Error("expected a throw");
    } catch (err) {
      expect((err as Error).message).not.toContain("SECRET-99");
      expect((err as Error).message).toContain("not a valid URL");
    }
  });
});
