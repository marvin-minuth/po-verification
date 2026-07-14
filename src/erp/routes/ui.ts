import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import * as db from "../db.js";
import type {
  ConfirmationListRow,
  MatchMethod,
  MatchResultRow,
  OrderItem,
  OrderStatus,
  OverallResult,
  ReviewItem,
  Verdict,
} from "../db.js";

// ---------------------------------------------------------------------------
// Small view helpers
// ---------------------------------------------------------------------------

function esc(value: unknown): string {
  if (value == null) return "";
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function money(n: number, currency = "EUR"): string {
  return `${n.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
}

/** "2026-07-14T08:40:28.772Z" / "2026-07-14 08:40:28" → "2026-07-14 08:40". */
function ts(value: string | null): string {
  if (!value) return "";
  const m = String(value).match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/);
  return m ? `${m[1]} ${m[2]}` : String(value);
}

const STATUS_LABEL: Record<OrderStatus, string> = {
  open: "open",
  awaiting_confirmation: "awaiting confirmation",
  confirmed: "confirmed",
  needs_review: "needs review",
};

function statusBadge(status: OrderStatus): string {
  return `<span class="badge status-${status}" data-status="${status}">${STATUS_LABEL[status] ?? status}</span>`;
}

interface VerdictStyle {
  cls: string;
  symbol: string;
  label: string;
}

const VERDICT_STYLE: Record<Verdict, VerdictStyle> = {
  match: { cls: "v-match", symbol: "✓", label: "match" },
  match_with_notes: { cls: "v-notes", symbol: "✓", label: "match (notes)" },
  mismatch: { cls: "v-mismatch", symbol: "✗", label: "mismatch" },
  missing_in_confirmation: { cls: "v-missing", symbol: "—", label: "missing" },
  extra_in_confirmation: { cls: "v-extra", symbol: "+", label: "extra line" },
};

function verdictBadge(verdict: Verdict): string {
  const s = VERDICT_STYLE[verdict] ?? VERDICT_STYLE.match;
  return `<span class="vbadge ${s.cls}">${s.symbol} ${s.label}</span>`;
}

function reasonChip(reason: string): string {
  return `<span class="chip chip-${reason}">${esc(reason.replace(/_/g, " "))}</span>`;
}

function verdictDetails(row: MatchResultRow): string {
  const parts: string[] = [];
  if (row.reasoning) parts.push(`<p class="reason">${esc(row.reasoning)}</p>`);
  if (row.evidence)
    parts.push(`<p class="evidence"><span class="lbl">Evidence</span> ${esc(row.evidence)}</p>`);
  if (row.calculation)
    parts.push(
      `<p class="calc"><span class="lbl">Calculation</span> <code>${esc(row.calculation)}</code></p>`,
    );
  if (!parts.length) return "";
  return `<details class="vdetail"><summary>details</summary>${parts.join("")}</details>`;
}

// ---------------------------------------------------------------------------
// Shared verdict rendering (used by both the order detail and the verification
// detail compare view — extracted so the two views cannot diverge)
// ---------------------------------------------------------------------------

function itemLineTotal(it: OrderItem): number {
  return it.quantity * it.unit_price;
}

interface SplitVerdicts {
  byLine: Map<number, MatchResultRow>;
  extras: MatchResultRow[];
}

function splitVerdicts(verdicts: MatchResultRow[]): SplitVerdicts {
  const byLine = new Map<number, MatchResultRow>();
  const extras: MatchResultRow[] = [];
  for (const v of verdicts) {
    if (v.line_no != null) byLine.set(v.line_no, v);
    else extras.push(v);
  }
  return { byLine, extras };
}

/** The ERP lines table with per-line verdict badges + expandable details. */
function erpItemsTable(
  items: OrderItem[],
  byLine: Map<number, MatchResultRow>,
  currency: string,
): string {
  const itemRows = items
    .map((it) => {
      const v = byLine.get(it.line_no);
      const verdictCell = v ? `${verdictBadge(v.verdict)}${verdictDetails(v)}` : "";
      return `<tr>
        <td class="num">${it.line_no}</td>
        <td class="mono">${esc(it.sku)}</td>
        <td>${esc(it.description)}</td>
        <td class="mono">${esc(it.dimensions ?? "")}</td>
        <td class="num">${it.quantity}</td>
        <td>${esc(it.unit)}</td>
        <td class="num">${money(it.unit_price, currency)}</td>
        <td class="num">${money(itemLineTotal(it), currency)}</td>
        <td class="verdict-cell">${verdictCell}</td>
      </tr>`;
    })
    .join("\n");
  const netTotal = items.reduce((s, it) => s + itemLineTotal(it), 0);
  return `<table class="grid items">
      <thead><tr>
        <th class="num">#</th><th>SKU</th><th>Description</th><th>Dimensions</th>
        <th class="num">Qty</th><th>Unit</th><th class="num">Unit price</th>
        <th class="num">Line total</th><th>Verdict</th>
      </tr></thead>
      <tbody>${itemRows}</tbody>
      <tfoot><tr><td colspan="7" class="num strong">Net total</td>
        <td class="num strong">${money(netTotal, currency)}</td><td></td></tr></tfoot>
    </table>`;
}

/** The "Extra lines on confirmation" block, or "" when there are none. */
function extrasTable(extras: MatchResultRow[]): string {
  if (!extras.length) return "";
  const extraRows = extras
    .map(
      (v) => `<tr class="extra-row">
        <td class="mono">extra</td>
        <td>${esc(v.reasoning)}</td>
        <td class="verdict-cell">${verdictBadge(v.verdict)}${verdictDetails(v)}</td>
      </tr>`,
    )
    .join("\n");
  return `<h2>Extra lines on confirmation</h2>
       <table class="grid"><tbody>${extraRows}</tbody></table>`;
}

// ---------------------------------------------------------------------------
// Verification Center helpers (result badge, match-method chip, verdict summary)
// ---------------------------------------------------------------------------

const RESULT_LABEL: Record<OverallResult, string> = {
  auto_confirmed: "auto-confirmed",
  escalated: "escalated",
  unmatched: "unmatched",
};

/** Overall result badge. processed_at NULL renders a muted "pending" chip. */
function resultBadge(overall: OverallResult | null, processedAt: string | null): string {
  if (!processedAt || !overall) {
    return `<span class="badge result-pending">pending</span>`;
  }
  return `<span class="badge result-${overall}">${RESULT_LABEL[overall]}</span>`;
}

function methodChip(method: MatchMethod | null): string {
  if (!method) return `<span class="muted">—</span>`;
  return `<span class="mchip mchip-${method}">${esc(method)}</span>`;
}

/** Short verdict summary for the list, e.g. "4/4 verified" or "1 mismatch, 3 ok". */
function verdictSummary(
  verdicts: MatchResultRow[],
  overall: OverallResult | null,
  processedAt: string | null,
): string {
  if (!processedAt) return "pending";
  const { byLine, extras } = splitVerdicts(verdicts);
  const lineResults = [...byLine.values()];
  if (!lineResults.length) {
    return overall === "unmatched" ? "no matching order" : "—";
  }
  const ok = lineResults.filter(
    (v) => v.verdict === "match" || v.verdict === "match_with_notes",
  ).length;
  const mismatch = lineResults.filter((v) => v.verdict === "mismatch").length;
  const missing = lineResults.filter(
    (v) => v.verdict === "missing_in_confirmation",
  ).length;
  const total = lineResults.length;
  if (ok === total && !extras.length) return `${ok}/${total} verified`;
  const parts: string[] = [];
  if (mismatch) parts.push(`${mismatch} mismatch`);
  if (missing) parts.push(`${missing} missing`);
  if (extras.length) parts.push(`${extras.length} extra`);
  parts.push(`${ok} ok`);
  return parts.join(", ");
}

/** The auto-confirm decision note, recomputed from stored verdicts (mirrors rules.ts). */
function confirmNote(byLine: Map<number, MatchResultRow>): string {
  const lineResults = [...byLine.values()];
  const nMatch = lineResults.filter(
    (v) => v.verdict === "match" || v.verdict === "match_with_notes",
  ).length;
  const nNotes = lineResults.filter((v) => v.verdict === "match_with_notes").length;
  const nTotal = lineResults.length;
  return `${nMatch}/${nTotal} lines verified` + (nNotes ? `, ${nNotes} with notes` : "");
}

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

function layout(opts: {
  title: string;
  active: "orders" | "verifications" | "review";
  body: string;
  openReviews: number;
}): string {
  const counter =
    opts.openReviews > 0
      ? `<span class="nav-counter" id="review-counter">${opts.openReviews}</span>`
      : `<span class="nav-counter hidden" id="review-counter">0</span>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(opts.title)} · TimberCore ERP</title>
<link rel="stylesheet" href="/public/style.css">
</head>
<body>
<header class="topbar">
  <div class="brand">
    <span class="brand-mark">Northgate Timber Supply Ltd.</span>
    <span class="brand-sub">TimberCore ERP — Purchasing</span>
  </div>
  <nav class="mainnav">
    <a href="/" class="${opts.active === "orders" ? "active" : ""}">Purchase Orders</a>
    <a href="/verifications" class="${opts.active === "verifications" ? "active" : ""}">Verifications</a>
    <a href="/review" class="${opts.active === "review" ? "active" : ""}">Review Queue ${counter}</a>
  </nav>
</header>
<main>
${opts.body}
</main>
<script src="/public/app.js"></script>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

function ordersPage(): string {
  const orders = db.listOrders();
  const rows = orders
    .map(
      (o) => `<tr data-po-id="${o.id}" onclick="location.href='/orders/${o.id}'">
      <td class="mono">${esc(o.po_number)}</td>
      <td>${esc(o.supplier_name)}</td>
      <td>${esc(o.order_date)}</td>
      <td class="num">${o.line_count}</td>
      <td class="num">${money(o.net_total, o.currency)}</td>
      <td>${statusBadge(o.status)}</td>
    </tr>`,
    )
    .join("\n");
  const body = `<section class="panel">
    <h1>Purchase Orders</h1>
    <table class="grid orders">
      <thead><tr>
        <th>PO number</th><th>Supplier</th><th>Order date</th>
        <th class="num">Lines</th><th class="num">Net total</th><th>Status</th>
      </tr></thead>
      <tbody>${rows || `<tr><td colspan="6" class="empty">No purchase orders. Run the seed script.</td></tr>`}</tbody>
    </table>
  </section>`;
  return layout({ title: "Purchase Orders", active: "orders", body, openReviews: db.countOpenReviews() });
}

function orderDetailPage(id: number): string | null {
  const order = db.getOrder(id);
  if (!order) return null;
  const items = db.getItems(id);
  const events = db.getEvents(id);
  const verdicts = db.getVerdictsForOrder(id);
  const { byLine, extras } = splitVerdicts(verdicts);

  const itemsTable = erpItemsTable(items, byLine, order.currency);
  const extrasBlock = extrasTable(extras);

  const timeline = events.length
    ? events
        .map(
          (e) => `<li class="tl-item tl-${esc(e.actor)}">
          <span class="tl-actor">${esc(e.actor)}</span>
          <span class="tl-text">${esc(e.text)}</span>
          <span class="tl-time">${esc(ts(e.at))}</span>
        </li>`,
        )
        .join("\n")
    : `<li class="tl-item empty">No events yet.</li>`;

  const body = `<section class="panel" data-po-id="${order.id}">
    <a class="back" href="/">&larr; Purchase Orders</a>
    <div class="detail-head">
      <div>
        <h1 class="mono">${esc(order.po_number)}</h1>
        <p class="muted">${esc(order.supplier_name)} · ${esc(order.supplier_email)}</p>
        <p class="muted">Ordered ${esc(order.order_date)}${order.expected_delivery ? ` · expected ${esc(order.expected_delivery)}` : ""}</p>
      </div>
      <div class="head-status">${statusBadge(order.status)}</div>
    </div>

    ${itemsTable}

    ${extrasBlock}

    <h2>Timeline</h2>
    <ul class="timeline">${timeline}</ul>
  </section>`;
  return layout({
    title: order.po_number,
    active: "orders",
    body,
    openReviews: db.countOpenReviews(),
  });
}

function reviewQueuePage(): string {
  const items = db.listReviewQueue("open");
  const rows = items
    .map((r) => {
      const supplier = r.supplier_name ?? r.from_address ?? "unknown sender";
      const po = r.po_number ?? "unmatched";
      // Items link straight to the verification detail (the single compare view).
      return `<li class="review-item" onclick="location.href='/verifications/${r.confirmation_id}'">
        <div class="ri-top">
          <span class="mono ri-po">${esc(po)}</span>
          ${reasonChip(r.reason)}
          <span class="ri-time">${esc(ts(r.created_at))}</span>
        </div>
        <div class="ri-supplier">${esc(supplier)}</div>
        <div class="ri-summary">${esc(r.summary)}</div>
      </li>`;
    })
    .join("\n");
  const body = `<section class="panel">
    <h1>Review Queue</h1>
    <ul class="review-list">${rows || `<li class="empty">Nothing to review. Every confirmation cleared automatically.</li>`}</ul>
  </section>`;
  return layout({ title: "Review Queue", active: "review", body, openReviews: db.countOpenReviews() });
}

// ---------------------------------------------------------------------------
// Verification Center — the single place every processed confirmation lands in,
// each opening a compare view (PDF + ERP lines + AI verdicts side by side).
// ---------------------------------------------------------------------------

function verificationsListPage(): string {
  const confs = db.listConfirmations();
  const rows = confs
    .map((c: ConfirmationListRow) => {
      const verdicts = db.getResultsForConfirmation(c.id);
      const summary = verdictSummary(verdicts, c.overall_result, c.processed_at);
      const supplier = c.supplier_name ?? c.from_address;
      const poCell =
        c.po_id != null
          ? `<a class="mono" href="/orders/${c.po_id}" onclick="event.stopPropagation()">${esc(c.po_number ?? "")}</a>`
          : `<span class="muted">unmatched</span>`;
      const openFlag =
        c.open_reviews > 0 ? ` <span class="open-flag">review open</span>` : "";
      return `<tr data-conf-id="${c.id}" onclick="location.href='/verifications/${c.id}'">
        <td class="nowrap">${esc(ts(c.received_at))}</td>
        <td>${esc(supplier)}</td>
        <td>${esc(c.subject)}</td>
        <td>${poCell}</td>
        <td>${methodChip(c.match_method)}</td>
        <td>${resultBadge(c.overall_result, c.processed_at)}${openFlag}</td>
        <td>${esc(summary)}</td>
      </tr>`;
    })
    .join("\n");
  const body = `<section class="panel" data-page="verifications-list">
    <h1>Verifications</h1>
    <p class="muted vc-sub">Every processed confirmation — the PDF, the ERP lines and the AI verdicts, checkable in one place.</p>
    <table class="grid verifications">
      <thead><tr>
        <th>Received</th><th>From / supplier</th><th>Confirmation</th>
        <th>Matched PO</th><th>Method</th><th>Result</th><th>Verdicts</th>
      </tr></thead>
      <tbody>${rows || `<tr><td colspan="7" class="empty">No confirmations processed yet. Send a scenario mail.</td></tr>`}</tbody>
    </table>
  </section>`;
  return layout({
    title: "Verifications",
    active: "verifications",
    body,
    openReviews: db.countOpenReviews(),
  });
}

function verificationDetailPage(confId: number): string | null {
  const conf = db.getConfirmation(confId);
  if (!conf) return null;

  const review: ReviewItem | undefined = db.getReviewByConfirmation(confId);
  const openReview = review && review.status === "open" ? review : undefined;
  const order = conf.po_id != null ? db.getOrder(conf.po_id) : undefined;
  const items = order ? db.getItems(order.id) : [];
  const verdicts = db.getResultsForConfirmation(conf.id);
  const { byLine, extras } = splitVerdicts(verdicts);

  // Decision note (auto-confirm) OR escalation reason + summary (escalate/unmatched).
  let decisionBlock: string;
  if (review) {
    decisionBlock = `<div class="decision-line">${reasonChip(review.reason)}</div>
      <p class="summary-box">${esc(review.summary)}</p>`;
  } else if (conf.overall_result === "auto_confirmed") {
    decisionBlock = `<p class="decision-note">${esc(confirmNote(byLine))}</p>`;
  } else if (!conf.processed_at) {
    decisionBlock = `<p class="muted">Not processed yet.</p>`;
  } else {
    decisionBlock = "";
  }

  const aiSummary = `<div class="ai-summary">
      <div class="ai-summary-head">
        ${resultBadge(conf.overall_result, conf.processed_at)}
        ${
          order
            ? `<a class="mono ai-po" href="/orders/${order.id}">${esc(order.po_number)}</a>`
            : `<span class="muted">unmatched</span>`
        }
      </div>
      ${decisionBlock}
      <dl class="ai-meta">
        <div><dt>Extracted PO</dt><dd class="mono">${conf.extracted_po_number ? esc(conf.extracted_po_number) : "—"}</dd></div>
        <div><dt>Match method</dt><dd>${methodChip(conf.match_method)}</dd></div>
        <div><dt>Processed</dt><dd>${conf.processed_at ? esc(ts(conf.processed_at)) : "pending"}</dd></div>
        <div><dt>From</dt><dd>${esc(conf.from_address)}</dd></div>
        <div><dt>Subject</dt><dd>${esc(conf.subject)}</dd></div>
        <div><dt>Received</dt><dd>${esc(ts(conf.received_at))}</dd></div>
      </dl>
    </div>`;

  // Below the summary: the ERP lines table for a matched PO, or the extraction
  // result panel + "No matching purchase order found" for the unmatched case.
  let linesBlock: string;
  if (order) {
    linesBlock = `<div class="table-scroll">${erpItemsTable(items, byLine, order.currency)}</div>
      ${extrasTable(extras)}`;
  } else {
    linesBlock = `<div class="rline flagged">
        <div class="rline-head">No matching purchase order found</div>
        <div class="rline-desc">
          ${
            conf.extracted_po_number
              ? `Confirmation quotes PO <span class="mono">${esc(conf.extracted_po_number)}</span>, which is not an open order.`
              : "The confirmation did not quote a recognisable purchase order number."
          }
        </div>
        <p class="evidence">From ${esc(conf.from_address)} · ${esc(conf.subject)}</p>
      </div>`;
  }

  // Inline resolve actions only when an OPEN review exists for this confirmation.
  let actions = "";
  if (openReview) {
    actions = `<div class="review-actions" data-review-id="${openReview.id}"${
      openReview.po_id != null ? ` data-po-id="${openReview.po_id}"` : ""
    }>
        <button class="btn btn-approve" data-resolution="approved">Approve anyway</button>
        <button class="btn btn-reject" data-resolution="rejected">Reject / contact supplier</button>
      </div>`;
  } else if (review && review.status === "resolved") {
    actions = `<div class="resolved-note">Resolved: ${esc(review.resolution ?? "")}</div>`;
  }

  const body = `<section class="panel review-detail" data-conf-id="${conf.id}">
    <a class="back" href="/verifications">&larr; Verifications</a>
    <div class="rd-grid">
      <div class="rd-pdf">
        <iframe src="/files/${conf.id}" title="Order confirmation PDF"></iframe>
      </div>
      <div class="rd-verdicts">
        ${aiSummary}
        ${linesBlock}
        ${actions}
      </div>
    </div>
  </section>`;
  return layout({
    title: `Verification ${order?.po_number ?? conf.id}`,
    active: "verifications",
    body,
    openReviews: db.countOpenReviews(),
  });
}

// ---------------------------------------------------------------------------
// Route registration
// ---------------------------------------------------------------------------

export async function registerUiRoutes(app: FastifyInstance): Promise<void> {
  app.get("/", async (_req, reply) => {
    reply.type("text/html").send(ordersPage());
  });

  app.get("/orders/:id", async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const html = Number.isInteger(id) ? orderDetailPage(id) : null;
    if (!html) return reply.code(404).type("text/html").send(notFoundPage("Order not found"));
    reply.type("text/html").send(html);
  });

  // Verification Center list.
  app.get("/verifications", async (_req, reply) => {
    reply.type("text/html").send(verificationsListPage());
  });

  // Verification detail — the single compare view for ANY confirmation.
  app.get("/verifications/:id", async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const html = Number.isInteger(id) ? verificationDetailPage(id) : null;
    if (!html)
      return reply.code(404).type("text/html").send(notFoundPage("Verification not found"));
    reply.type("text/html").send(html);
  });

  app.get("/review", async (_req, reply) => {
    reply.type("text/html").send(reviewQueuePage());
  });

  // Legacy review detail URL now redirects to the unified verification detail
  // (resolve the confirmation id from the review row). Keeps old mail links and
  // bookmarks working while there is only one compare view.
  app.get("/review/:id", async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const review = Number.isInteger(id) ? db.getReview(id) : undefined;
    if (!review)
      return reply.code(404).type("text/html").send(notFoundPage("Review not found"));
    return reply.redirect(`/verifications/${review.confirmation_id}`, 302);
  });

  // PDF of a confirmation for the review iframe.
  app.get("/files/:confirmationId", async (req, reply) => {
    const id = Number((req.params as { confirmationId: string }).confirmationId);
    if (!Number.isInteger(id)) return reply.code(400).send({ error: "invalid_id" });
    const conf = db.getConfirmation(id);
    if (!conf || !conf.pdf_path) return reply.code(404).send({ error: "not_found" });
    try {
      const buf = readFileSync(resolve(process.cwd(), conf.pdf_path));
      reply
        .type("application/pdf")
        .header("Content-Disposition", `inline; filename="confirmation-${id}.pdf"`)
        .send(buf);
    } catch {
      reply.code(404).send({ error: "file_missing" });
    }
  });
}

function notFoundPage(msg: string): string {
  return layout({
    title: "Not found",
    active: "orders",
    body: `<section class="panel"><h1>${esc(msg)}</h1><a class="back" href="/">&larr; Back</a></section>`,
    openReviews: db.countOpenReviews(),
  });
}
