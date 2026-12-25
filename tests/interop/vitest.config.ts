// Interop tests drive the old Rust host and the new TypeScript host beside each other, so they have their own config.
//
//   set M4CODE_INTEROP_RUST_HOST and M4CODE_INTEROP_RUST_FAKE_AGENT to the old Rust programs
//   vp test run --config tests/interop/vitest.config.ts
import { resolve } from "node:path";
import { defineConfig } from "vite-plus";

export default defineConfig({
  root: resolve(import.meta.dirname, "../.."),
  test: {
    environment: "node",
    include: ["tests/interop/**/*.test.ts"],
    fileParallelism: true,
    maxWorkers: 2,
    testTimeout: 180_000,
    hookTimeout: 180_000,
  },
});
