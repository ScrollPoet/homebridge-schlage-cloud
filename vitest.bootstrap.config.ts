import { defineConfig } from "vitest/config";

// Downloads from PyPI into .scratch-storage/. Not part of `npm test`; CI runs it
// in its own jobs (ci.yml, runtime-macos.yml).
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
