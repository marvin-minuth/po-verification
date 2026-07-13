import { defineConfig } from "@trigger.dev/sdk/v3";

export default defineConfig({
  // TODO(M0): replace with the ref of the NEW trigger.dev project (do NOT reuse the portfolio project)
  project: "proj_REPLACE_ME",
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
