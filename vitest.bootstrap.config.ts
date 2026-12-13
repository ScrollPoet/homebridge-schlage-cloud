import { defineConfig } from "vitest/config";

// OPT-IN: downloads from PyPI into .scratch-storage/. Not part of `npm test` or CI.
export default defineConfig({
  test: {
    include: ["test/bootstrap/**/*.check.ts"],
    environment: "node",
    testTimeout: 30 * 60_000,
    hookTimeout: 60_000,
    fileParallelism: false,
    sequence: { concurrent: false },
  },
});
