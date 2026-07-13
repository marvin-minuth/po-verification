// Scheduled poll of the shared mailbox (SPEC §8.2). Cron "* * * * *".
// In dev the cron only fires while the CLI runs — for the demo, check-inbox-now
// is the reliable video path. On a cloud deploy, relax to "*/5" to save calls.

import { schedules } from "@trigger.dev/sdk";
import { scanInbox } from "../shared/graph.js";

export const pollInbox = schedules.task({
  id: "po-poll-inbox",
  cron: "* * * * *",
  run: async () => {
    return await scanInbox();
  },
});
