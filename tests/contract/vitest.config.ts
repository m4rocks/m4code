// The black-box suite's own configuration: the app's `vite.config.ts` only includes the web client's tests.
//
//   vp test run --config tests/contract/vitest.config.ts
import { resolve } from "node:path";
import { defineConfig } from "vite-plus";

export default defineConfig({
  root: resolve(import.meta.dirname, "../.."),
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    // Every test file starts its hosts in its own temporary folders and on its own ports, so files can run side by
    // side; the cap keeps hosts and their agents from starving one another (and the pace checks honest) on a small
    // CI runner.
    fileParallelism: true,
    maxWorkers: 4,
    // Parity runs inside one file in parallel.
    maxConcurrency: 4,
    testTimeout: 180_000,
    hookTimeout: 180_000,
  },
});
