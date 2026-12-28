import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    // Each suite starts real listening sockets; keep them in one process.
    pool: "forks",
    // --expose-gc lets the external-buffer test observe the finalizer releasing the budget.
    poolOptions: { forks: { singleFork: true, execArgv: ["--expose-gc"] } },
  },
});
