import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(__filename);

/**
 * An extension sees only what the packages declare (ADR-027): the libraries'
 * roots, the stack harness, and the API's and the worker's extension entries.
 * A deep import into a package's build output is refused.
 */
describe("package exports", () => {
  it.each([
    "@pulsehook/core",
    "@pulsehook/config",
    "@pulsehook/storage",
    "@pulsehook/security",
    "@pulsehook/observability",
    "@pulsehook/crypto-rust",
    "@pulsehook/testing",
    "@pulsehook/testing/e2e",
    "@pulsehook/api/extension",
    "@pulsehook/worker/extension",
  ])("resolves %s", (specifier) => {
    expect(require.resolve(specifier)).toMatch(/\/dist\/.+\.js$/);
  });

  it.each([
    "@pulsehook/core/dist/index.js",
    "@pulsehook/storage/dist/postgres/postgres-storage-repository",
    "@pulsehook/testing/dist/e2e/harness",
    "@pulsehook/api",
    "@pulsehook/api/dist/tokens",
    "@pulsehook/api/dist/common/auth/authorization.service",
    "@pulsehook/worker/dist/runtime",
  ])("refuses %s", (specifier) => {
    expect(() => require.resolve(specifier)).toThrow(
      expect.objectContaining({ code: "ERR_PACKAGE_PATH_NOT_EXPORTED" }),
    );
  });
});
