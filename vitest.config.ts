import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["test/global-setup.ts"],
    // The flow tests run real git in parallel; 5 s is not enough under load.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
