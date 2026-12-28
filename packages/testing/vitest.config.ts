import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 240_000,
    pool: "forks",
    // Each file starts a whole stack (containers, API with the native ingress, worker). With every file at
    // once, the io_uring rings of all those ingresses exceed the user's locked-memory limit (8 MiB here) and
    // io_uring_queue_init fails with ENOMEM; four at a time stays well inside it.
    poolOptions: { forks: { maxForks: 4, minForks: 1 } },
    // One shared stack of containers + API + worker per file; run tests in order.
    sequence: { concurrent: false },
  },
});
