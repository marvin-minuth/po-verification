// Microsoft Graph client (app-only client_credentials, native fetch).
// Based on portfolio-project's shared/email.ts, extended per SPEC §7.
//
// getMsGraphToken + sendEmail carry over; listUnprocessedMails / getPdfAttachment
// / getMailMetadata / markMail are new. scanInbox (SPEC §8.1) lives here and
// dispatches the processor task per mail.

import { getEnv } from "./env.js";
import { processOrderConfirmation } from "../po-verification/process-confirmation.js";

const GRAPH_BASE = "https://graph.microsoft.com/v1.0";

export interface MailHeader {
  id: string;
  subject: string;
  from: { emailAddress: { address: string } };
  receivedDateTime: string;
}

export async function getMsGraphToken(): Promise<string> {
  const tenantId = getEnv("AZURE_TENANT_ID");
  const clientId = getEnv("AZURE_CLIENT_ID");
  const clientSecret = getEnv("AZURE_CLIENT_SECRET");

  const res = await fetch(
    `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
        scope: "https://graph.microsoft.com/.default",
      }),
    }
  );
  if (!res.ok) {
    throw new Error(`MS Graph token request failed: ${await res.text()}`);
  }
  const data = (await res.json()) as { access_token: string };
  return data.access_token;
}

async function graphGet<T>(token: string, path: string): Promise<T> {
  const res = await fetch(`${GRAPH_BASE}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    throw new Error(`Graph GET ${path} failed (${res.status}): ${await res.text()}`);
  }
  return (await res.json()) as T;
}

// List unread mails with attachments in the shared mailbox inbox.
export async function listUnprocessedMails(
  mailbox: string
): Promise<MailHeader[]> {
  const filter = encodeURIComponent(
    "isRead eq false and hasAttachments eq true"
  );
  const select = encodeURIComponent("id,subject,from,receivedDateTime");
  const token = await getMsGraphToken();
  const data = await graphGet<{ value: MailHeader[] }>(
    token,
    `/users/${encodeURIComponent(
      mailbox
    )}/mailFolders/Inbox/messages?$filter=${filter}&$select=${select}&$top=25`
  );
  return data.value ?? [];
}

interface GraphAttachment {
  "@odata.type": string;
  name: string;
  contentType?: string;
  contentBytes?: string;
}

// First PDF file-attachment on the message; null if none.
export async function getPdfAttachment(
  mailbox: string,
  messageId: string
): Promise<{ name: string; contentBytes: string } | null> {
  const token = await getMsGraphToken();
  const data = await graphGet<{ value: GraphAttachment[] }>(
    token,
    `/users/${encodeURIComponent(mailbox)}/messages/${encodeURIComponent(
      messageId
    )}/attachments`
  );
  const att = (data.value ?? []).find(
    (a) =>
      a["@odata.type"] === "#microsoft.graph.fileAttachment" &&
      (a.contentType === "application/pdf" ||
        a.name?.toLowerCase().endsWith(".pdf")) &&
      typeof a.contentBytes === "string"
  );
  if (!att || !att.contentBytes) return null;
  return { name: att.name, contentBytes: att.contentBytes };
}

// Subject / from-address / receivedDateTime for a single message.
export async function getMailMetadata(
  mailbox: string,
  messageId: string
): Promise<{ subject: string; from: string; receivedDateTime: string }> {
  const token = await getMsGraphToken();
  const select = encodeURIComponent("subject,from,receivedDateTime");
  const data = await graphGet<{
    subject?: string;
    from?: { emailAddress?: { address?: string } };
    receivedDateTime?: string;
  }>(
    token,
    `/users/${encodeURIComponent(mailbox)}/messages/${encodeURIComponent(
      messageId
    )}?$select=${select}`
  );
  return {
    subject: data.subject ?? "",
    from: data.from?.emailAddress?.address ?? "",
    receivedDateTime: data.receivedDateTime ?? new Date().toISOString(),
  };
}

// Mark a message read + tag it: "po-verify/picked-up" | "/processed" | "/skipped".
export async function markMail(
  mailbox: string,
  messageId: string,
  category: string
): Promise<void> {
  const token = await getMsGraphToken();
  const res = await fetch(
    `${GRAPH_BASE}/users/${encodeURIComponent(
      mailbox
    )}/messages/${encodeURIComponent(messageId)}`,
    {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ isRead: true, categories: [category] }),
    }
  );
  if (!res.ok) {
    throw new Error(
      `Graph PATCH message failed (${res.status}): ${await res.text()}`
    );
  }
}

// Send mail via /users/{fromUserId}/sendMail, with optional PDF attachments.
// Fetches its own token (SPEC §7 signature).
export async function sendEmail(opts: {
  fromUserId: string;
  to: string;
  subject: string;
  bodyHtml: string;
  attachments?: { name: string; contentBytes: string }[];
}): Promise<void> {
  const token = await getMsGraphToken();
  const message: Record<string, unknown> = {
    subject: opts.subject,
    body: { contentType: "HTML", content: opts.bodyHtml },
    toRecipients: [{ emailAddress: { address: opts.to } }],
  };
  if (opts.attachments && opts.attachments.length > 0) {
    message.attachments = opts.attachments.map((a) => ({
      "@odata.type": "#microsoft.graph.fileAttachment",
      name: a.name,
      contentType: "application/pdf",
      contentBytes: a.contentBytes,
    }));
  }

  const res = await fetch(
    `${GRAPH_BASE}/users/${encodeURIComponent(opts.fromUserId)}/sendMail`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ message }),
    }
  );
  if (!res.ok) {
    throw new Error(`sendMail failed (${res.status}): ${await res.text()}`);
  }
}

// SPEC §8.1: list mails → trigger the processor per mail (idempotencyKey = messageId)
// → mark the mail picked-up so the next poll skips it.
export async function scanInbox(): Promise<{ found: number }> {
  const mailbox = getEnv("PO_MAILBOX");
  const mails = await listUnprocessedMails(mailbox);
  console.log(`scanInbox: ${mails.length} unprocessed mail(s) in ${mailbox}`);
  for (const mail of mails) {
    await processOrderConfirmation.trigger(
      { messageId: mail.id },
      { idempotencyKey: mail.id }
    );
    await markMail(mailbox, mail.id, "po-verify/picked-up");
    console.log(`  picked up "${mail.subject}" (${mail.id})`);
  }
  return { found: mails.length };
}
