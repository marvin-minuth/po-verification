import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import * as db from "../db.js";
import type {
  Confirmation,
  MatchResultRow,
  OrderItem,
  OrderStatus,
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
// Layout
// ---------------------------------------------------------------------------

function layout(opts: {
  title: string;
  active: "orders" | "review";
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

function itemLineTotal(it: OrderItem): number {
  return it.quantity * it.unit_price;
}

function orderDetailPage(id: number): string | null {
  const order = db.getOrder(id);
  if (!order) return null;
  const items = db.getItems(id);
  const events = db.getEvents(id);
  const verdicts = db.getVerdictsForOrder(id);
  const byLine = new Map<number, MatchResultRow>();
  const extras: MatchResultRow[] = [];
  for (const v of verdicts) {
    if (v.line_no != null) byLine.set(v.line_no, v);
    else extras.push(v);
  }
  const netTotal = items.reduce((s, it) => s + itemLineTotal(it), 0);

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
        <td class="num">${money(it.unit_price, order.currency)}</td>
        <td class="num">${money(itemLineTotal(it), order.currency)}</td>
        <td class="verdict-cell">${verdictCell}</td>
      </tr>`;
    })
    .join("\n");

  const extraRows = extras
    .map(
      (v) => `<tr class="extra-row">
        <td class="mono">extra</td>
        <td>${esc(v.reasoning)}</td>
        <td class="verdict-cell">${verdictBadge(v.verdict)}${verdictDetails(v)}</td>
      </tr>`,
    )
    .join("\n");

  const extrasBlock = extras.length
    ? `<h2>Extra lines on confirmation</h2>
       <table class="grid"><tbody>${extraRows}</tbody></table>`
    : "";

  const timeline = events.length
    ? events
        .map(
          (e) => `<li class="tl-item tl-${esc(e.actor)}">
          <span class="tl-actor">${esc(e.actor)}</span>
          <span class="tl-text">${esc(e.text)}</span>
          <span class="tl-time">${esc(e.at)}</span>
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

    <table class="grid items">
      <thead><tr>
        <th class="num">#</th><th>SKU</th><th>Description</th><th>Dimensions</th>
        <th class="num">Qty</th><th>Unit</th><th class="num">Unit price</th>
        <th class="num">Line total</th><th>Verdict</th>
      </tr></thead>
      <tbody>${itemRows}</tbody>
      <tfoot><tr><td colspan="7" class="num strong">Net total</td>
        <td class="num strong">${money(netTotal, order.currency)}</td><td></td></tr></tfoot>
    </table>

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
      return `<li class="review-item" onclick="location.href='/review/${r.id}'">
        <div class="ri-top">
          <span class="mono ri-po">${esc(po)}</span>
          ${reasonChip(r.reason)}
          <span class="ri-time">${esc(r.created_at)}</span>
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

function confirmationForReview(review: { confirmation_id: number }): Confirmation | undefined {
  return db.getConfirmation(review.confirmation_id);
}

function reviewDetailPage(id: number): string | null {
  const review = db.getReview(id);
  if (!review) return null;
  const conf = confirmationForReview(review);
  const pdfSrc = conf ? `/files/${conf.id}` : "";

  let rightCol: string;
  if (review.po_id != null) {
    const order = db.getOrder(review.po_id);
    const items = order ? db.getItems(order.id) : [];
    const verdicts = conf ? db.getResultsForConfirmation(conf.id) : [];
    const byLine = new Map<number, MatchResultRow>();
    const extras: MatchResultRow[] = [];
    for (const v of verdicts) {
      if (v.line_no != null) byLine.set(v.line_no, v);
      else extras.push(v);
    }
    const itemRows = items
      .map((it) => {
        const v = byLine.get(it.line_no);
        const flagged = v && (v.verdict === "mismatch" || v.verdict === "missing_in_confirmation");
        const verdictCell = v ? `${verdictBadge(v.verdict)}` : "";
        const evidence = v && v.evidence ? `<p class="evidence">${esc(v.evidence)}</p>` : "";
        const calc = v && v.calculation ? `<p class="calc"><code>${esc(v.calculation)}</code></p>` : "";
        const reason = v && v.reasoning ? `<p class="reason">${esc(v.reasoning)}</p>` : "";
        return `<div class="rline ${flagged ? "flagged" : ""}">
          <div class="rline-head">
            <span class="mono">${esc(it.sku)}</span> ${verdictCell}
          </div>
          <div class="rline-desc">${esc(it.description)} · ${it.quantity} ${esc(it.unit)} @ ${money(it.unit_price, order?.currency ?? "EUR")}</div>
          ${reason}${evidence}${calc}
        </div>`;
      })
      .join("\n");
    const extraBlock = extras
      .map(
        (v) => `<div class="rline flagged">
          <div class="rline-head"><span class="mono">extra</span> ${verdictBadge(v.verdict)}</div>
          <div class="rline-desc">${esc(v.reasoning)}</div>
          ${v.evidence ? `<p class="evidence">${esc(v.evidence)}</p>` : ""}
        </div>`,
      )
      .join("\n");
    rightCol = `<div class="rq-head">
        <h2 class="mono">${esc(review.po_number ?? "")}</h2>
        <p class="muted">${esc(review.supplier_name ?? "")}</p>
        ${reasonChip(review.reason)}
        <p class="summary-box">${esc(review.summary)}</p>
      </div>
      ${itemRows}${extraBlock}`;
  } else {
    // Unmatched: no purchase order was found.
    rightCol = `<div class="rq-head">
        ${reasonChip(review.reason)}
        <p class="summary-box">${esc(review.summary)}</p>
      </div>
      <div class="rline flagged">
        <div class="rline-head">No matching purchase order found</div>
        <div class="rline-desc">
          ${conf?.extracted_po_number ? `Confirmation quotes PO <span class="mono">${esc(conf.extracted_po_number)}</span>, which is not an open order.` : "The confirmation did not quote a recognisable purchase order number."}
        </div>
        ${conf ? `<p class="evidence">From ${esc(conf.from_address)} · ${esc(conf.subject)}</p>` : ""}
      </div>`;
  }

  const resolved = review.status === "resolved";
  const actions = resolved
    ? `<div class="resolved-note">Resolved: ${esc(review.resolution ?? "")}</div>`
    : `<div class="review-actions" data-review-id="${review.id}"${review.po_id != null ? ` data-po-id="${review.po_id}"` : ""}>
        <button class="btn btn-approve" data-resolution="approved">Approve anyway</button>
        <button class="btn btn-reject" data-resolution="rejected">Reject / contact supplier</button>
      </div>`;

  const body = `<section class="panel review-detail">
    <a class="back" href="/review">&larr; Review Queue</a>
    <div class="rd-grid">
      <div class="rd-pdf">
        ${pdfSrc ? `<iframe src="${pdfSrc}" title="Order confirmation PDF"></iframe>` : `<div class="empty">No PDF available.</div>`}
      </div>
      <div class="rd-verdicts">
        ${rightCol}
        ${actions}
      </div>
    </div>
  </section>`;
  return layout({
    title: `Review ${review.po_number ?? review.id}`,
    active: "review",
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

  app.get("/review", async (_req, reply) => {
    reply.type("text/html").send(reviewQueuePage());
  });

  app.get("/review/:id", async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const html = Number.isInteger(id) ? reviewDetailPage(id) : null;
    if (!html) return reply.code(404).type("text/html").send(notFoundPage("Review not found"));
    reply.type("text/html").send(html);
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
