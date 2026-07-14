// Trigger the "po-check-inbox-now" task (the reliable demo path, SPEC §8.3)
// and poll the run until it finishes. Requires TRIGGER_SECRET_KEY in .env and
// a connected `npm run dev` session (dev runs execute through the local CLI).
//
// Usage: npx tsx scripts/trigger-check-inbox.ts

import { loadDotEnv } from "../src/lib/dotenv.js";
loadDotEnv();

const { tasks, runs, configure } = await import("@trigger.dev/sdk/v3");
configure({ secretKey: process.env.TRIGGER_SECRET_KEY });

const handle = await tasks.trigger("po-check-inbox-now", {});
console.log(`Triggered po-check-inbox-now — run ${handle.id}`);

const terminal = new Set([
  "COMPLETED",
  "FAILED",
  "CANCELED",
  "CRASHED",
  "SYSTEM_FAILURE",
  "EXPIRED",
  "TIMED_OUT",
  "INTERRUPTED",
]);

for (;;) {
  const run = await runs.retrieve(handle.id);
  console.log(`  status: ${run.status}`);
  if (terminal.has(run.status)) {
    if (run.status === "COMPLETED") {
      console.log("output:", JSON.stringify(run.output));
      process.exit(0);
    }
    console.error("run did not complete:", JSON.stringify(run.error ?? run.status));
    process.exit(1);
  }
  await new Promise((r) => setTimeout(r, 5000));
}
