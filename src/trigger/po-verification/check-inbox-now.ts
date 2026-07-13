// On-demand inbox scan (SPEC §8.3). Empty-object schema so it can be triggered
// from the Trigger.dev dashboard or a _demo_trigger-style script. This is the
// reliable video path (no waiting for the cron).

import { schemaTask } from "@trigger.dev/sdk";
import { z } from "zod";
import { scanInbox } from "../shared/graph.js";

export const checkInboxNow = schemaTask({
  id: "po-check-inbox-now",
  schema: z.object({}),
  run: async () => {
    return await scanInbox();
  },
});
