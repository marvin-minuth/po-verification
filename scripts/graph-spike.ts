// Graph connectivity spike (SPEC §3.5) — validates the app-only Graph setup
// end to end without touching the processor or Trigger.dev:
//   1. token + Mail.Read on the shared mailbox (list inbox)
//   2. optional --send S<n>: send that scenario's mail "as the supplier"
//   3. fetch the first unread PDF mail's attachment and save it to data/spike/
//
// Usage:
//   npx tsx scripts/graph-spike.ts            # read-only check
//   npx tsx scripts/graph-spike.ts --send S1  # send S1, then read it back
//
// Requires .env: AZURE_TENANT_ID/CLIENT_ID/SECRET, PO_MAILBOX;
// --send additionally needs SUPPLIER_SENDER_USER_ID.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadDotEnv } from "../src/lib/dotenv.js";

loadDotEnv();

const {
  listUnprocessedMails,
  getPdfAttachment,
  sendEmail,
} = await import("../src/trigger/shared/graph.js");
const { getEnv } = await import("../src/trigger/shared/env.js");

const mailbox = getEnv("PO_MAILBOX");
const sendIdx = process.argv.indexOf("--send");
const scenarioId = sendIdx > -1 ? process.argv[sendIdx + 1] : null;

console.log(`=== graph spike — mailbox ${mailbox} ===\n`);

// 1. List (validates token + Mail.Read + mailbox provisioning)
let mails = await listUnprocessedMails(mailbox);
console.log(`Step 1: list inbox OK — ${mails.length} unread mail(s) with attachments`);

// 2. Optionally send a scenario mail as the supplier
if (scenarioId) {
  const scenario = JSON.parse(
    readFileSync(resolve(`scenarios/${scenarioId}.json`), "utf8")
  ) as { mail: { subject: string; body: string } };
  const pdf = readFileSync(resolve(`fixtures/pdfs/${scenarioId}.pdf`));
  await sendEmail({
    fromUserId: getEnv("SUPPLIER_SENDER_USER_ID"),
    to: mailbox,
    subject: scenario.mail.subject,
    bodyHtml: scenario.mail.body,
    attachments: [
      { name: `${scenarioId}.pdf`, contentBytes: pdf.toString("base64") },
    ],
  });
  console.log(`Step 2: sent ${scenarioId} mail OK — waiting for delivery...`);
  for (let i = 0; i < 12 && mails.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 5000));
    mails = await listUnprocessedMails(mailbox);
  }
  console.log(`         inbox now has ${mails.length} unread mail(s)`);
}

// 3. Fetch the first PDF attachment
if (mails.length === 0) {
  console.log("Step 3: skipped — no unread mail with attachments present.");
  console.log("        (Send one manually or re-run with --send S1.)");
  process.exit(0);
}
const mail = mails[0];
console.log(`Step 3: fetching attachment of "${mail.subject}" (from ${mail.from.emailAddress.address})`);
const att = await getPdfAttachment(mailbox, mail.id);
if (!att) {
  console.error("        FAIL — no PDF fileAttachment found on the message");
  process.exit(1);
}
mkdirSync(resolve("data/spike"), { recursive: true });
const out = resolve("data/spike", att.name);
writeFileSync(out, Buffer.from(att.contentBytes, "base64"));
console.log(`        OK — saved ${att.name} (${Buffer.from(att.contentBytes, "base64").length} bytes) to ${out}`);
console.log("\nSpike PASSED — Graph token, mailbox read, attachment download all work.");
console.log("Note: the mail was NOT marked read — the real pipeline will pick it up.");
