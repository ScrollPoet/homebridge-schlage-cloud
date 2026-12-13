import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // Tests never touch ~/.homebridge: anything that needs a storage
    // directory gets a fresh one under the gitignored .scratch-storage/.
    restoreMocks: true,
    testTimeout: 15_000,
  },
});
