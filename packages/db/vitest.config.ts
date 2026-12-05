import { defineConfig } from "vitest/config";
import { loadRootEnv } from "./src/env";

loadRootEnv();

export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
