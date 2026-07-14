// Offline end-to-end simulation of the confirmation processor against the LIVE
// ERP server, with FAKED Claude results (no Anthropic key, no Microsoft Graph).
//
//   1. npm run reset          (seeds S1..S7, server stopped)
//   2. npm run erp            (start the ERP server)
//   3. npx tsx scripts/sim-e2e.ts
//
// It drives processConfirmationCore() in dry-run mode with hand-crafted
// extraction/verification objects that mirror scenarios/S3.json (happy path,
// aggregate-line wow-moment) and S4.json (quantity mismatch), then verifies the
// outcome exclusively over the ERP's HTTP surface (REST JSON + the SSR order
// page) — never by reading the SQLite file directly. It also re-runs the same
// message ids to exercise the 409 duplicate / idempotency path (SPEC §8.4).
//
// This does NOT test src/trigger/shared/claude.ts (the real Anthropic wrapper);
// the Claude surface is injected. It tests the processor, rules, ERP client and
// the ERP API/DB wiring, which is everything that can be exercised without keys.

import { loadDotEnv } from "../src/lib/dotenv.js";
loadDotEnv();

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  processConfirmationCore,
  type ClaudeImpl,
  type CoreResult,
} from "../src/trigger/po-verification/process-confirmation.js";
import type {
  ExtractionResult,
  VerificationResult,
  FallbackMatchResult,
} from "../src/trigger/shared/prompts.js";
import type { FallbackCandidate } from "../src/trigger/shared/types.js";

const BASE = (process.env.ERP_BASE_URL ?? "http://localhost:3000").replace(/\/+$/, "");
const API_KEY = process.env.ERP_API_KEY ?? "dev-local-key";

// ─── tiny assertion harness ──────────────────────────────────────────────────

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean, detail = ""): void {
  if (cond) {
    console.log(`  PASS  ${name}`);
    passed++;
  } else {
    console.error(`  FAIL  ${name}${detail ? `  — ${detail}` : ""}`);
    failed++;
  }
}

// ─── ERP HTTP helpers (REST + SSR page) ──────────────────────────────────────

async function apiGet<T>(path: string): Promise<T> {
  const res = await fetch(`${BASE}${path}`, { headers: { "X-API-Key": API_KEY } });
  if (!res.ok) throw new Error(`GET ${path} -> ${res.status}`);
  return (await res.json()) as T;
}

async function apiPatch(path: string, body: unknown): Promise<void> {
  const res = await fetch(`${BASE}${path}`, {
    method: "PATCH",
    headers: { "X-API-Key": API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`PATCH ${path} -> ${res.status}`);
}

interface OrderSummary {
  id: number;
  po_number: string;
  status: string;
  net_total: number;
}
interface OrderEvent {
  actor: string;
  text: string;
}
interface ConfirmationRow {
  id: number;
  overall_result: string | null;
  processed_at: string | null;
}
interface OrderDetail {
  order: { id: number; po_number: string; status: string };
  items: unknown[];
  events: OrderEvent[];
  confirmations: ConfirmationRow[];
}
interface ReviewItem {
  id: number;
  po_number: string | null;
  reason: string;
  status: string;
}

async function findOrder(poNumber: string): Promise<OrderSummary> {
  const { orders } = await apiGet<{ orders: OrderSummary[] }>(
    `/api/orders?po_number=${encodeURIComponent(poNumber)}`,
  );
  if (!orders[0]) throw new Error(`order ${poNumber} not found`);
  return orders[0];
}

async function getDetail(id: number): Promise<OrderDetail> {
  return apiGet<OrderDetail>(`/api/orders/${id}`);
}

async function openReviews(): Promise<ReviewItem[]> {
  const { items } = await apiGet<{ items: ReviewItem[] }>(`/api/review-queue?status=open`);
  return items;
}

// The SSR order-detail page is part of the running server's HTTP surface (not
// the SQLite file), so scraping it for the rendered calculation/verdict honours
// the "talk to the ERP over its API" architecture rule.
async function getOrderHtml(id: number): Promise<string> {
  const res = await fetch(`${BASE}/orders/${id}`);
  if (!res.ok) throw new Error(`GET /orders/${id} -> ${res.status}`);
  return res.text();
}

// Generic SSR page fetch (unauthenticated UI surface).
async function getHtml(path: string): Promise<string> {
  const res = await fetch(`${BASE}${path}`);
  if (!res.ok) throw new Error(`GET ${path} -> ${res.status}`);
  return res.text();
}

// ─── minimal SSE listener (no EventSource in Node) ───────────────────────────

interface SseEvent {
  type: string;
  data: Record<string, unknown>;
}

async function openSse(sink: SseEvent[]): Promise<() => void> {
  const controller = new AbortController();
  const res = await fetch(`${BASE}/api/events`, {
    headers: { Accept: "text/event-stream" },
    signal: controller.signal,
  });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf("\n\n")) !== -1) {
          const raw = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          let type = "message";
          let data = "";
          for (const line of raw.split("\n")) {
            if (line.startsWith("event:")) type = line.slice(6).trim();
            else if (line.startsWith("data:")) data += line.slice(5).trim();
          }
          if (data) {
            try {
              sink.push({ type, data: JSON.parse(data) });
            } catch {
              /* comment / heartbeat line */
            }
          }
        }
      }
    } catch {
      /* aborted on shutdown */
    }
  })();
  return () => controller.abort();
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ─── faked Claude surfaces (mirror S3.json / S4.json expected outcomes) ──────

function extraction(po: string, net: number): ExtractionResult {
  return {
    document_type: "order_confirmation",
    po_number: po,
    supplier_name: "Fake Supplier",
    confirmation_number: "AB-FAKE",
    expected_delivery: null,
    line_items: [],
    totals: { net, currency: "EUR" },
  };
}

// S3: aggregate-line happy path. Line 1 carries the wow-moment calculation.
// ERP net = 12*19.80 + 8*21.90 + 5*48.50 = 655.30 = PDF net (no price delta).
const S3_CLAUDE: ClaudeImpl = {
  async extract() {
    return extraction("PO-2026-0143", 655.3);
  },
  async fallbackMatch(): Promise<FallbackMatchResult> {
    return { matched_po_number: null, confidence: "low", reasoning: "n/a" };
  },
  async verify(): Promise<VerificationResult> {
    return {
      line_verdicts: [
        {
          erp_line_no: 1,
          verdict: "match_with_notes",
          confidence: "high",
          reasoning:
            "ERP 12 pcs of a 2.4 m board aggregated on the confirmation as a single 28.8 lm line.",
          evidence: "Siberian larch decking 28x145 mm, smooth — 28.8 lm total",
          calculation: "12 pcs x 2.4 m = 28.8 lm; 12 x 19.80 EUR = 28.8 x 8.25 EUR = 237.60 EUR",
        },
        {
          erp_line_no: 2,
          verdict: "match",
          confidence: "high",
          reasoning: "KVH spruce 60x120x5000, 8 pcs at 21.90 — identical.",
          evidence: "KVH spruce 60x120x5000, strength graded",
          calculation: null,
        },
        {
          erp_line_no: 3,
          verdict: "match_with_notes",
          confidence: "high",
          reasoning: "Oak plank matched via supplier catalog wording.",
          evidence: "European Oak Plank 25 x 150 x 3000 mm, grade A/B, kiln dried",
          calculation: null,
        },
      ],
      extra_confirmation_lines: [],
      overall_notes: "All lines reconcile; one aggregate conversion.",
    };
  },
};

// S4: quantity mismatch on line 1 (confirmation 10 pcs vs PO 12 pcs).
const S4_CLAUDE: ClaudeImpl = {
  async extract() {
    return extraction("PO-2026-0144", 1027.45);
  },
  async fallbackMatch(): Promise<FallbackMatchResult> {
    return { matched_po_number: null, confidence: "low", reasoning: "n/a" };
  },
  async verify(): Promise<VerificationResult> {
    return {
      line_verdicts: [
        {
          erp_line_no: 1,
          verdict: "mismatch",
          confidence: "high",
          reasoning: "Confirmation states 10 pcs, PO ordered 12 pcs.",
          evidence: "10 pcs",
          calculation: null,
        },
        { erp_line_no: 2, verdict: "match", confidence: "high", reasoning: "identical", evidence: null, calculation: null },
        { erp_line_no: 3, verdict: "match", confidence: "high", reasoning: "identical", evidence: null, calculation: null },
        { erp_line_no: 4, verdict: "match", confidence: "high", reasoning: "identical", evidence: null, calculation: null },
      ],
      extra_confirmation_lines: [],
      overall_notes: "One quantity mismatch.",
    };
  },
};

// ─── scenario runner ─────────────────────────────────────────────────────────

function pdfBase64(id: string): string {
  return readFileSync(resolve("fixtures", "pdfs", `${id}.pdf`)).toString("base64");
}

async function runScenario(
  id: string,
  poNumber: string,
  msgId: string,
  claude: ClaudeImpl,
  onMailIntent?: (kind: string) => void,
): Promise<CoreResult> {
  return processConfirmationCore(
    {
      dryRun: {
        scenarioId: id,
        pdfBase64: pdfBase64(id),
        fromAddress: `orders@${id.toLowerCase()}.example`,
        subject: `Order confirmation ${id} — ${poNumber}`,
        graphMessageId: msgId, // stable → collides on re-run (409 path)
      },
    },
    // sendMails:false ⇒ no Graph calls. onMailIntent fires AFTER the
    // transition-idempotency gate but INDEPENDENT of sendMails, so it counts
    // how many times a notification mail WOULD be sent (assert: 1 across first
    // run + resume, i.e. a 409-continuation does not re-notify — SPEC §8.4).
    { sendMails: false, claude, onMailIntent },
  );
}

// ─── main ────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log(`\n=== sim-e2e against ${BASE} (faked Claude, no external APIs) ===\n`);

  const events: SseEvent[] = [];
  const closeSse = await openSse(events);
  await sleep(200); // let the SSE handshake settle

  // Count notification-mail intents per PO across ALL of its runs (first run +
  // any duplicate/continuation re-runs). A correct 409-continuation resume must
  // NOT re-notify, so each of these must end at exactly 1.
  let s3MailIntents = 0;
  let s4MailIntents = 0;
  const s3Counter = (): void => {
    s3MailIntents++;
  };
  const s4Counter = (): void => {
    s4MailIntents++;
  };

  // ── (a) S3 happy path ──────────────────────────────────────────────────────
  console.log("[S3] happy path (aggregate line → auto-confirm)");
  const r3 = await runScenario("S3", "PO-2026-0143", "sim-S3-msg", S3_CLAUDE, s3Counter);
  check("S3 core result = auto_confirmed", r3.result === "auto_confirmed", r3.result);

  const o3 = await findOrder("PO-2026-0143");
  const d3 = await getDetail(o3.id);
  check("S3 order status = confirmed", d3.order.status === "confirmed", d3.order.status);
  check(
    "S3 has an 'ai' order_event (auto-confirm note)",
    d3.events.some((e) => e.actor === "ai"),
    JSON.stringify(d3.events.map((e) => e.actor)),
  );
  const conf3 = d3.confirmations[0];
  check("S3 exactly one confirmation row", d3.confirmations.length === 1, `${d3.confirmations.length}`);
  check("S3 confirmation.overall_result = auto_confirmed", conf3?.overall_result === "auto_confirmed", `${conf3?.overall_result}`);
  check("S3 confirmation.processed_at set", !!conf3?.processed_at);

  const html3 = await getOrderHtml(o3.id);
  check("S3 order page renders the aggregate calculation (28.8 lm)", html3.includes("28.8 lm"), "calculation string not found in SSR");
  check("S3 order page renders a match(notes) verdict badge", html3.includes("match (notes)"));
  const reviews3 = await openReviews();
  check(
    "S3 created no review item",
    !reviews3.some((r) => r.po_number === "PO-2026-0143"),
    JSON.stringify(reviews3.map((r) => r.po_number)),
  );

  // ── (b) S4 mismatch path ────────────────────────────────────────────────────
  console.log("\n[S4] mismatch path (quantity 10 vs 12 → escalate line_mismatch)");
  events.length = 0; // isolate SSE assertions to the S4 run
  const r4 = await runScenario("S4", "PO-2026-0144", "sim-S4-msg", S4_CLAUDE, s4Counter);
  check("S4 core result = escalated", r4.result === "escalated", r4.result);
  check(
    "S4 decision reason = line_mismatch",
    r4.decision?.action === "escalate" && r4.decision.reason === "line_mismatch",
    JSON.stringify(r4.decision),
  );

  const o4 = await findOrder("PO-2026-0144");
  const d4 = await getDetail(o4.id);
  const conf4Id = d4.confirmations[0]?.id;
  check("S4 order status = needs_review", d4.order.status === "needs_review", d4.order.status);

  const reviews4 = await openReviews();
  const s4Reviews = reviews4.filter((r) => r.po_number === "PO-2026-0144");
  check("S4 exactly one open review item", s4Reviews.length === 1, `${s4Reviews.length}`);
  check("S4 review reason = line_mismatch", s4Reviews[0]?.reason === "line_mismatch", `${s4Reviews[0]?.reason}`);

  await sleep(400); // let SSE deliver
  const sawOrderUpdated = events.some(
    (e) => e.type === "order.updated" && e.data.poId === o4.id && e.data.status === "needs_review",
  );
  const sawReviewCreated = events.some((e) => e.type === "review.created");
  check("S4 SSE order.updated(needs_review) fired", sawOrderUpdated, JSON.stringify(events));
  check("S4 SSE review.created fired", sawReviewCreated, JSON.stringify(events.map((e) => e.type)));

  // ── (c) duplicate / idempotency path (SPEC §8.4) ────────────────────────────
  console.log("\n[dup] re-run same message ids (409 → no second confirmation / review)");
  const r3b = await runScenario("S3", "PO-2026-0143", "sim-S3-msg", S3_CLAUDE, s3Counter);
  const r4b = await runScenario("S4", "PO-2026-0144", "sim-S4-msg", S4_CLAUDE, s4Counter);
  check("S3 re-run short-circuits (skipped_duplicate)", r3b.result === "skipped_duplicate", r3b.result);
  check("S3 re-run reuses the same confirmation id", r3b.confirmationId === conf3?.id, `${r3b.confirmationId} vs ${conf3?.id}`);
  check("S4 re-run short-circuits (skipped_duplicate)", r4b.result === "skipped_duplicate", r4b.result);

  const d3b = await getDetail(o3.id);
  const d4b = await getDetail(o4.id);
  check("S3 still exactly one confirmation (no duplicate)", d3b.confirmations.length === 1, `${d3b.confirmations.length}`);
  check("S4 still exactly one confirmation (no duplicate)", d4b.confirmations.length === 1, `${d4b.confirmations.length}`);
  check("S3 order still confirmed after re-run", d3b.order.status === "confirmed", d3b.order.status);
  check("S4 order still needs_review after re-run", d4b.order.status === "needs_review", d4b.order.status);

  const reviewsAfter = await openReviews();
  check(
    "S4 still exactly one open review after re-run (no second review item)",
    reviewsAfter.filter((r) => r.po_number === "PO-2026-0144").length === 1,
    `${reviewsAfter.filter((r) => r.po_number === "PO-2026-0144").length}`,
  );

  // ── (d) 409-continuation path (processed_at NULL → resume) ──────────────────
  // Reset processed_at to NULL over the REST API (not SQLite), then re-run the
  // same message: the processor must RESUME (not skip) and re-escalate. This
  // exercises the continuation branch + the review_queue delete-then-insert
  // idempotency, so a resumed escalation replaces rather than duplicates the
  // open review item.
  console.log("\n[cont] 409-continuation (processed_at NULL → resume, no dup review)");
  await apiPatch(`/api/confirmations/${conf4Id}`, { processedAt: null });
  const r4c = await runScenario("S4", "PO-2026-0144", "sim-S4-msg", S4_CLAUDE, s4Counter);
  check("S4 continuation resumes (escalated again, not skipped)", r4c.result === "escalated", r4c.result);
  const d4c = await getDetail(o4.id);
  check("S4 continuation still exactly one confirmation", d4c.confirmations.length === 1, `${d4c.confirmations.length}`);
  check(
    "S4 continuation still exactly one open review (idempotent escalate)",
    (await openReviews()).filter((r) => r.po_number === "PO-2026-0144").length === 1,
    `${(await openReviews()).filter((r) => r.po_number === "PO-2026-0144").length}`,
  );

  // Finding 1 (resume-idempotency): a resumed escalation must NOT append a
  // second identical order_event. Count via the REST order-detail JSON only.
  const escEvents = d4c.events.filter(
    (e) => e.actor === "ai" && e.text.startsWith("Escalated for review"),
  );
  check(
    "S4 continuation: exactly one 'Escalated for review' order_event on the PO",
    escEvents.length === 1,
    `${escEvents.length} escalation events: ${JSON.stringify(d4c.events.map((e) => e.text))}`,
  );

  // ── (e) Verification Center (list + detail + legacy /review redirect) ───────
  // The product change: every processed confirmation lands in /verifications and
  // opens a compare view. Mail is only a ping now. Assert the pages render.
  console.log("\n[vc] verification center (list, detail, /review redirect)");
  const vcList = await getHtml("/verifications");
  check(
    "verifications list shows the S3 row with an auto_confirmed badge",
    vcList.includes("PO-2026-0143") && vcList.includes("result-auto_confirmed"),
    "S3 row/badge not found in /verifications",
  );
  check(
    "verifications list shows the S4 row with an escalated badge",
    vcList.includes("PO-2026-0144") && vcList.includes("result-escalated"),
    "S4 row/badge not found in /verifications",
  );

  const vc3 = await getHtml(`/verifications/${conf3?.id}`);
  check(
    "S3 verification detail marks the result auto_confirmed",
    vc3.includes("auto_confirmed"),
    "auto_confirmed marker not found in S3 detail",
  );
  check(
    "S3 verification detail renders the aggregate calculation (28.8 lm)",
    vc3.includes("28.8 lm"),
    "calculation string not found in S3 detail",
  );

  const vc4 = await getHtml(`/verifications/${conf4Id}`);
  check(
    "S4 verification detail shows the line_mismatch reason",
    vc4.includes("line_mismatch"),
    "line_mismatch not found in S4 detail",
  );
  check(
    "S4 verification detail has inline resolve buttons",
    vc4.includes('data-resolution="approved"') && vc4.includes('data-resolution="rejected"'),
    "resolve buttons not present in S4 detail",
  );

  // legacy /review/:id must 302-redirect to the unified verification detail.
  // Fetch the CURRENT open review id (block (d) delete-then-inserted it).
  const s4OpenNow = (await openReviews()).find((r) => r.po_number === "PO-2026-0144");
  check("S4 has a current open review for the redirect test", !!s4OpenNow, "no open S4 review");
  const redir = await fetch(`${BASE}/review/${s4OpenNow?.id}`, { redirect: "manual" });
  check("legacy /review/:id returns a 302 redirect", redir.status === 302, `status ${redir.status}`);
  check(
    "legacy /review/:id redirects to the S4 verification detail",
    (redir.headers.get("location") ?? "") === `/verifications/${conf4Id}`,
    `location ${redir.headers.get("location")}`,
  );

  // ── mail-intent behaviour (product change: auto-confirm mail OFF by default) ─
  // Finding 1 (resume-idempotency): the escalation mail is sent at most once
  // across the first run + the 409-continuation resume. The S4 order was
  // processed 3× (first run b, duplicate-skip c, continuation-resume d); only
  // the first run should have triggered a mail intent. Unchanged by this change.
  check(
    "S4 escalation mail-send attempts across first run + duplicate + resume == 1 (no re-notify)",
    s4MailIntents === 1,
    `${s4MailIntents}`,
  );
  // With NOTIFY_ON_CONFIRM unset, an auto-confirm must NOT trigger any mail
  // intent — the Verification Center is the carrier, not the mail.
  check(
    "S3 auto-confirm triggers NO mail intent (NOTIFY_ON_CONFIRM unset)",
    s3MailIntents === 0,
    `${s3MailIntents}`,
  );

  closeSse();
  await sleep(100);

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  if (failed > 0) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
