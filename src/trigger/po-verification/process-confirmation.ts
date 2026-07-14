// Kern-Processor (SPEC §8.4). The core logic lives in `processConfirmationCore`
// so it can run both from the Trigger.dev task (real inbox mail) and from the
// dry-run script (local PDF, no Graph). The schemaTask is a thin wrapper.

import { schemaTask } from "@trigger.dev/sdk";
import { z } from "zod";
import { getEnv } from "../shared/env.js";
import {
  getPdfAttachment,
  getMailMetadata,
  markMail,
  sendEmail,
} from "../shared/graph.js";
import * as claude from "../shared/claude.js";
import { createErpClient } from "../shared/erp-client.js";
import { decide } from "./rules.js";
import type {
  OrderItem,
  OrderDetail,
  MatchResultInput,
  MatchMethod,
  OverallResult,
  Decision,
  EscalationReason,
  FallbackCandidate,
  VerifyOrderInput,
} from "../shared/types.js";
import type {
  VerificationResult,
  ExtractionResult,
  FallbackMatchResult,
} from "../shared/prompts.js";

// Notification mails are sent FROM the shared mailbox (the PO-Verify system's
// own address) TO purchasing by default. NOTIFY_SENDER_USER_ID optionally
// overrides the sender (e.g. a licensed user mailbox) — see .env.example.
function purchasing(): string {
  return getEnv("PURCHASING_EMAIL");
}
function systemMailbox(): string {
  return getEnv("PO_MAILBOX");
}
function notifySender(): string {
  return process.env.NOTIFY_SENDER_USER_ID || getEnv("PO_MAILBOX");
}
function erpBaseUrl(): string {
  return getEnv("ERP_BASE_URL").replace(/\/+$/, "");
}

const now = (): string => new Date().toISOString();

// ─── Input / core ────────────────────────────────────────────────────────────

export type CoreInput =
  | { messageId: string }
  | {
      dryRun: {
        scenarioId: string;
        pdfBase64: string;
        fromAddress: string;
        subject: string;
        // Optional stable idempotency anchor. When omitted a unique id is
        // generated per run. The offline sim sets a fixed value to exercise the
        // 409-duplicate/continuation path (SPEC §8.4).
        graphMessageId?: string;
      };
    };

// Minimal Claude surface used by the core. Production leaves this unset and the
// real shared/claude module is used; the offline simulation harness injects
// deterministic fakes (no live Anthropic call). Signatures mirror shared/claude.
export interface ClaudeImpl {
  extract(pdfBase64: string): Promise<ExtractionResult>;
  fallbackMatch(
    extraction: ExtractionResult,
    openOrders: FallbackCandidate[]
  ): Promise<FallbackMatchResult>;
  verify(
    pdfBase64: string,
    order: VerifyOrderInput
  ): Promise<VerificationResult>;
}

export interface CoreOptions {
  sendMails: boolean;
  claude?: ClaudeImpl;
  // Observability hook, fired once at each point where a notification mail is
  // (or would be) sent — AFTER the transition-idempotency gate, but INDEPENDENT
  // of sendMails. Lets the offline sim assert that a 409-continuation resume
  // (SPEC §8.4) does not re-send mail: the count stays 1 across first run +
  // resume. Not used on real runs.
  onMailIntent?: (kind: "confirm" | "escalate" | "unmatched") => void;
}

export interface CoreResult {
  result:
    | "skipped_no_pdf"
    | "skipped_duplicate"
    | "auto_confirmed"
    | "escalated"
    | "unmatched";
  confirmationId?: number;
  poNumber?: string;
  reviewId?: number;
  matchMethod?: MatchMethod;
  decision?: Decision;
  verification?: VerificationResult;
  verdictCounts?: Record<string, number>;
}

function netTotal(items: OrderItem[]): number {
  return (
    Math.round(items.reduce((s, i) => s + i.quantity * i.unit_price, 0) * 100) /
    100
  );
}

function buildMatchResults(v: VerificationResult): MatchResultInput[] {
  const results: MatchResultInput[] = v.line_verdicts.map((lv) => ({
    erpLineNo: lv.erp_line_no,
    verdict: lv.verdict,
    confidence: lv.confidence,
    reasoning: lv.reasoning,
    evidence: lv.evidence,
    calculation: lv.calculation,
  }));
  for (const e of v.extra_confirmation_lines) {
    results.push({
      erpLineNo: null,
      verdict: "extra_in_confirmation",
      confidence: "medium",
      reasoning: e.note,
      evidence: `${e.quantity ?? "?"} x ${e.description}${
        e.unit_price != null ? ` @ ${e.unit_price}` : ""
      }`,
      calculation: null,
    });
  }
  return results;
}

function countVerdicts(v: VerificationResult): Record<string, number> {
  const c: Record<string, number> = {
    match: 0,
    match_with_notes: 0,
    mismatch: 0,
    missing_in_confirmation: 0,
    extra_in_confirmation: v.extra_confirmation_lines.length,
  };
  for (const lv of v.line_verdicts) c[lv.verdict]++;
  return c;
}

export async function processConfirmationCore(
  input: CoreInput,
  opts: CoreOptions
): Promise<CoreResult> {
  const isDry = "dryRun" in input;
  const erp = createErpClient();
  const ai: ClaudeImpl = opts.claude ?? claude;
  // The Graph mailbox is only needed on real (non-dry) runs. Reading it eagerly
  // would throw ("PO_MAILBOX is not set") in dry-run/offline mode, where Graph
  // credentials are intentionally absent. Set it lazily in the non-dry branch;
  // every later use is guarded by realMessageId (non-null only when non-dry).
  let mailbox = "";

  // ── Step 1: obtain PDF + mail metadata ─────────────────────────────────────
  let pdfBase64: string;
  let fromAddress: string;
  let subject: string;
  let receivedAt: string;
  let graphMessageId: string;
  const realMessageId = isDry ? null : input.messageId;

  if (isDry) {
    console.log(`Step 1: dry-run scenario ${input.dryRun.scenarioId}`);
    pdfBase64 = input.dryRun.pdfBase64;
    fromAddress = input.dryRun.fromAddress;
    subject = input.dryRun.subject;
    receivedAt = now();
    graphMessageId =
      input.dryRun.graphMessageId ??
      `dryrun-${input.dryRun.scenarioId}-${Date.now()}`;
  } else {
    mailbox = systemMailbox();
    console.log(`Step 1: fetching PDF + metadata for message ${input.messageId}`);
    const pdf = await getPdfAttachment(mailbox, input.messageId);
    const meta = await getMailMetadata(mailbox, input.messageId);
    fromAddress = meta.from;
    subject = meta.subject;
    receivedAt = meta.receivedDateTime;
    graphMessageId = input.messageId;
    if (!pdf) {
      console.log("No PDF attachment — skipping.");
      await markMail(mailbox, input.messageId, "po-verify/skipped");
      return { result: "skipped_no_pdf" };
    }
    pdfBase64 = pdf.contentBytes;
  }

  // ── Step 2: create confirmation (idempotency anchor) ───────────────────────
  console.log("Step 2: creating confirmation row");
  const created = await erp.createConfirmation({
    graphMessageId,
    fromAddress,
    subject,
    receivedAt,
    pdfBase64,
  });
  const confId = created.id;

  if (created.duplicate) {
    // 409: a prior run already created this confirmation. Continue only if it
    // never finished (processed_at IS NULL); otherwise it's a true duplicate.
    // NOTE: needs GET /api/confirmations/:id (not in SPEC §5 — flagged for A).
    let existing = null;
    try {
      existing = await erp.getConfirmation(confId);
    } catch (e) {
      console.log(
        `Duplicate confirmation ${confId}; getConfirmation failed (${
          (e as Error).message
        }) — treating as processed duplicate.`
      );
      return { result: "skipped_duplicate", confirmationId: confId };
    }
    if (existing.processed_at) {
      console.log(`Duplicate confirmation ${confId} already processed — skip.`);
      return { result: "skipped_duplicate", confirmationId: confId };
    }
    console.log(
      `Duplicate confirmation ${confId} with processed_at NULL — continuing.`
    );
  }

  // ── Step 3: extract (Call 1) ───────────────────────────────────────────────
  console.log("Step 3: extracting document (Claude call 1)");
  const extraction = await ai.extract(pdfBase64);
  console.log(
    `  document_type=${extraction.document_type} po_number=${extraction.po_number}`
  );

  if (extraction.document_type !== "order_confirmation") {
    console.log("  Not an order confirmation — escalating as unmatched.");
    await erp.updateConfirmation(confId, {
      matchMethod: "unmatched",
      overallResult: "unmatched",
      processedAt: now(),
    });
    const summary = "The attached document is not a supplier order confirmation.";
    const { reviewId, transitioned } = await erp.escalateUnmatched(
      confId,
      "not_a_confirmation",
      summary
    );
    if (transitioned) {
      opts.onMailIntent?.("unmatched");
      if (opts.sendMails) {
        await sendUnmatchedMail(subject, "not_a_confirmation", summary, reviewId, null);
      }
    }
    if (realMessageId) await markMail(mailbox, realMessageId, "po-verify/processed");
    return {
      result: "unmatched",
      confirmationId: confId,
      reviewId,
      matchMethod: "unmatched",
    };
  }

  // ── Step 4: PO matching ────────────────────────────────────────────────────
  console.log("Step 4: matching to an ERP order");
  let orderDetail: OrderDetail | null = null;
  let matchMethod: MatchMethod | null = null;

  if (extraction.po_number) {
    orderDetail = await erp.findOrderByPoNumber(extraction.po_number);
    if (orderDetail) matchMethod = "po_number";
  }

  if (!orderDetail) {
    console.log("  No direct PO match — trying LLM fallback (Claude call 1b)");
    const openSummaries = await erp.listOpenOrders();
    const openFull = await Promise.all(
      openSummaries.map((s) => erp.getOrder(s.id))
    );
    const candidates: FallbackCandidate[] = openFull.map((f) => ({
      po_number: f.order.po_number,
      supplier_name: f.order.supplier_name,
      order_date: f.order.order_date,
      net_total: netTotal(f.items),
      items: f.items.map((i) => ({
        quantity: i.quantity,
        description: i.description,
      })),
    }));
    const fb = await ai.fallbackMatch(extraction, candidates);
    console.log(
      `  fallback matched_po_number=${fb.matched_po_number} confidence=${fb.confidence}`
    );
    if (fb.matched_po_number && fb.confidence === "high") {
      orderDetail = await erp.findOrderByPoNumber(fb.matched_po_number);
      if (orderDetail) matchMethod = "llm_fallback";
    }
  }

  if (!orderDetail) {
    console.log("  No matching PO — escalating as unmatched_po.");
    await erp.updateConfirmation(confId, {
      extractedPoNumber: extraction.po_number,
      matchMethod: "unmatched",
      overallResult: "unmatched",
      processedAt: now(),
    });
    const summary = `No open purchase order matches this confirmation (extracted PO: ${
      extraction.po_number ?? "none"
    }).`;
    const { reviewId, transitioned } = await erp.escalateUnmatched(
      confId,
      "unmatched_po",
      summary
    );
    if (transitioned) {
      opts.onMailIntent?.("unmatched");
      if (opts.sendMails) {
        await sendUnmatchedMail(
          subject,
          "unmatched_po",
          summary,
          reviewId,
          extraction.po_number
        );
      }
    }
    if (realMessageId) await markMail(mailbox, realMessageId, "po-verify/processed");
    return {
      result: "unmatched",
      confirmationId: confId,
      reviewId,
      matchMethod: "unmatched",
    };
  }

  console.log(
    `  Matched ${orderDetail.order.po_number} (id ${orderDetail.order.id}) via ${matchMethod}`
  );

  // ── Step 5: link + verify (Call 2) ─────────────────────────────────────────
  console.log("Step 5: verifying line by line (Claude call 2)");
  await erp.updateConfirmation(confId, {
    poId: orderDetail.order.id,
    extractedPoNumber: extraction.po_number,
    matchMethod: matchMethod!,
  });
  const verification = await ai.verify(pdfBase64, {
    po_number: orderDetail.order.po_number,
    supplier_name: orderDetail.order.supplier_name,
    currency: orderDetail.order.currency,
    items: orderDetail.items.map((i) => ({
      line_no: i.line_no,
      sku: i.sku,
      description: i.description,
      dimensions: i.dimensions,
      quantity: i.quantity,
      unit: i.unit,
      unit_price: i.unit_price,
    })),
  });

  // ── Step 6: decide (deterministic rules) ───────────────────────────────────
  console.log("Step 6: applying decision rules");
  const decision = decide(verification, extraction, {
    items: orderDetail.items,
  });
  console.log(`  decision: ${JSON.stringify(decision)}`);

  // ── Step 7: persist match results ──────────────────────────────────────────
  console.log("Step 7: saving match results");
  await erp.saveResults(confId, buildMatchResults(verification));

  // ── Step 8: confirm or escalate ────────────────────────────────────────────
  let overallResult: OverallResult;
  let reviewId: number | undefined;

  if (decision.action === "confirm") {
    console.log("Step 8: auto-confirming");
    const confirmRes = await erp.confirmOrder(
      orderDetail.order.id,
      confId,
      decision.note
    );
    overallResult = "auto_confirmed";
    // Only notify on a genuine transition — a 409-continuation resume (SPEC
    // §8.4) re-enters here with transitioned:false and must not re-send mail.
    if (confirmRes.transitioned) {
      opts.onMailIntent?.("confirm");
      if (opts.sendMails) {
        await sendConfirmMail(orderDetail, verification, orderDetail.order.id);
      }
    }
  } else {
    console.log(`Step 8: escalating (${decision.reason})`);
    const res = await erp.escalateOrder(
      orderDetail.order.id,
      confId,
      decision.reason,
      decision.summary
    );
    reviewId = res.reviewId;
    overallResult = "escalated";
    if (res.transitioned) {
      opts.onMailIntent?.("escalate");
      if (opts.sendMails) {
        await sendEscalationMail(
          orderDetail.order.po_number,
          decision.reason,
          decision.summary,
          verification,
          reviewId
        );
      }
    }
  }

  // ── Step 9: finalize ───────────────────────────────────────────────────────
  console.log("Step 9: finalizing");
  await erp.updateConfirmation(confId, {
    overallResult,
    processedAt: now(),
  });
  if (realMessageId) await markMail(mailbox, realMessageId, "po-verify/processed");

  const verdictCounts = countVerdicts(verification);
  console.log(
    `Done: ${orderDetail.order.po_number} → ${overallResult} ${JSON.stringify(
      verdictCounts
    )}`
  );

  return {
    result: overallResult,
    confirmationId: confId,
    poNumber: orderDetail.order.po_number,
    reviewId,
    matchMethod: matchMethod!,
    decision,
    verification,
    verdictCounts,
  };
}

// ─── E-Mail templates (SPEC §12) — light HTML, teal accent ───────────────────

const TEAL = "#14b8a6";

const REASON_LABELS: Record<EscalationReason, string> = {
  line_mismatch: "quantity mismatch",
  missing_line: "missing line",
  extra_line: "unexpected extra line",
  price_deviation: "price deviation",
  unmatched_po: "no matching purchase order",
  low_confidence: "low confidence",
  not_a_confirmation: "not an order confirmation",
};

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function verdictLabel(verdict: string): string {
  switch (verdict) {
    case "match":
      return "✓ match";
    case "match_with_notes":
      return "✓ notes";
    case "mismatch":
      return "✗ mismatch";
    case "missing_in_confirmation":
      return "— missing";
    default:
      return verdict;
  }
}

function shell(title: string, inner: string): string {
  return `<!doctype html><html><body style="margin:0;padding:24px;background:#f4f5f7;font-family:Segoe UI,Arial,sans-serif;color:#1f2933;">
  <div style="max-width:640px;margin:0 auto;background:#ffffff;border:1px solid #e4e7eb;border-radius:8px;overflow:hidden;">
    <div style="border-top:4px solid ${TEAL};padding:20px 24px;">
      <h2 style="margin:0 0 12px;font-size:18px;">${escapeHtml(title)}</h2>
      ${inner}
    </div>
  </div>
</body></html>`;
}

function reviewButton(url: string, label: string): string {
  return `<p style="margin:20px 0 0;"><a href="${url}" style="display:inline-block;background:${TEAL};color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:6px;font-weight:600;">${escapeHtml(
    label
  )}</a></p>`;
}

async function sendConfirmMail(
  orderDetail: OrderDetail,
  verification: VerificationResult,
  orderId: number
): Promise<void> {
  const po = orderDetail.order.po_number;
  const nMatch = verification.line_verdicts.filter(
    (v) => v.verdict === "match" || v.verdict === "match_with_notes"
  ).length;
  const nTotal = verification.line_verdicts.length;
  const subject = `✔ ${po} auto-confirmed (${nMatch}/${nTotal} lines verified)`;

  const rows = verification.line_verdicts
    .map(
      (v) =>
        `<tr>
          <td style="padding:6px 10px;border-bottom:1px solid #eef1f4;">${v.erp_line_no}</td>
          <td style="padding:6px 10px;border-bottom:1px solid #eef1f4;">${escapeHtml(
            verdictLabel(v.verdict)
          )}</td>
          <td style="padding:6px 10px;border-bottom:1px solid #eef1f4;color:#52606d;">${escapeHtml(
            v.calculation ?? v.reasoning
          )}</td>
        </tr>`
    )
    .join("");

  const table = `<table style="width:100%;border-collapse:collapse;font-size:13px;margin-top:8px;">
    <thead><tr style="text-align:left;color:#7b8794;">
      <th style="padding:6px 10px;border-bottom:2px solid #e4e7eb;">Line</th>
      <th style="padding:6px 10px;border-bottom:2px solid #e4e7eb;">Verdict</th>
      <th style="padding:6px 10px;border-bottom:2px solid #e4e7eb;">Note / calculation</th>
    </tr></thead><tbody>${rows}</tbody></table>`;

  const link = `${erpBaseUrl()}/orders/${orderId}`;
  const footer = `<p style="margin:18px 0 0;font-size:12px;color:#7b8794;">Verified automatically by PO-Verify · <a href="${link}" style="color:${TEAL};">Open order in ERP</a></p>`;

  await sendEmail({
    fromUserId: notifySender(),
    to: purchasing(),
    subject,
    bodyHtml: shell(
      `${po} auto-confirmed`,
      `<p style="margin:0;color:#52606d;">All ordered lines verified against the supplier confirmation.</p>${table}${footer}`
    ),
  });
}

async function sendEscalationMail(
  po: string,
  reason: EscalationReason,
  summary: string,
  verification: VerificationResult,
  reviewId: number
): Promise<void> {
  const subject = `⚠ ${po} needs review — ${REASON_LABELS[reason]}`;

  const problems = verification.line_verdicts.filter(
    (v) => v.verdict === "mismatch" || v.verdict === "missing_in_confirmation"
  );
  const problemRows = problems
    .map(
      (v) =>
        `<tr>
          <td style="padding:6px 10px;border-bottom:1px solid #f6d7d7;color:#b91c1c;">Line ${
            v.erp_line_no
          }</td>
          <td style="padding:6px 10px;border-bottom:1px solid #f6d7d7;color:#b91c1c;">${escapeHtml(
            verdictLabel(v.verdict)
          )}</td>
          <td style="padding:6px 10px;border-bottom:1px solid #f6d7d7;color:#7f1d1d;">${escapeHtml(
            v.evidence ?? v.reasoning
          )}</td>
        </tr>`
    )
    .join("");

  const problemTable = problemRows
    ? `<table style="width:100%;border-collapse:collapse;font-size:13px;margin-top:8px;background:#fef2f2;border-radius:6px;">
        <tbody>${problemRows}</tbody></table>`
    : "";

  const link = `${erpBaseUrl()}/review/${reviewId}`;

  await sendEmail({
    fromUserId: notifySender(),
    to: purchasing(),
    subject,
    bodyHtml: shell(
      `${po} needs review`,
      `<p style="margin:0 0 4px;font-weight:600;color:#b91c1c;">${escapeHtml(
        summary
      )}</p>${problemTable}${reviewButton(link, "Review now →")}`
    ),
  });
}

async function sendUnmatchedMail(
  mailSubject: string,
  reason: EscalationReason,
  summary: string,
  reviewId: number,
  extractedPo: string | null
): Promise<void> {
  const subject = `⚠ Unmatched confirmation — ${REASON_LABELS[reason]}`;
  const link = `${erpBaseUrl()}/review/${reviewId}`;
  const meta = `<p style="margin:8px 0 0;font-size:13px;color:#52606d;">Original subject: ${escapeHtml(
    mailSubject
  )}${
    extractedPo != null
      ? `<br>Extracted PO reference: ${escapeHtml(extractedPo)}`
      : ""
  }</p>`;

  await sendEmail({
    fromUserId: notifySender(),
    to: purchasing(),
    subject,
    bodyHtml: shell(
      "Confirmation needs manual matching",
      `<p style="margin:0;font-weight:600;color:#b91c1c;">${escapeHtml(
        summary
      )}</p>${meta}${reviewButton(link, "Review now →")}`
    ),
  });
}

// ─── Trigger.dev task (thin wrapper) — SPEC §8.4 ─────────────────────────────

export const processOrderConfirmation = schemaTask({
  id: "process-order-confirmation",
  schema: z.object({ messageId: z.string() }),
  retry: { maxAttempts: 3 },
  run: async (payload) =>
    processConfirmationCore(
      { messageId: payload.messageId },
      { sendMails: true }
    ),
});
