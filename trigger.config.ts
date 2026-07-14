import { defineConfig } from "@trigger.dev/sdk/v3";

export default defineConfig({
  project: "proj_qunesrutifhxknlrmlqr",
  dirs: ["./src/trigger"],
  maxDuration: 300,
  retries: {
    enabledInDev: false,
    default: {
      maxAttempts: 3,
      minTimeoutInMs: 1000,
      maxTimeoutInMs: 10_000,
      factor: 2,
    },
  },
});
