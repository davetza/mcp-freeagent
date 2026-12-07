import { defineConfig } from "vitest/config";

// Plain Node environment. Everything under test is pure TS or uses Web-standard
// globals (URL, crypto, fetch) that Node 20+ provides natively. warmTokens is
// tested with an in-memory fake KV + a stubbed global fetch — no Workers runtime
// or Miniflare needed, which keeps the suite fast and dependency-light.
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    globals: false,
  },
});
