import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * SQLite data-access layer for the mini-ERP.
 *
 * - Schema init is idempotent (CREATE TABLE IF NOT EXISTS), run on first open.
 * - A single lazily-opened connection is shared by the Fastify process.
 *   Trigger.dev tasks NEVER touch this file directly (they talk to the REST
 *   API); seed/reset scripts run only while the server is stopped.
 * - Exposes typed query helpers used by both the API routes and scripts/seed.ts.
 */

// ---------------------------------------------------------------------------
// Schema (mirrors docs/SPEC.md §4 exactly)
// ---------------------------------------------------------------------------

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS purchase_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  po_number TEXT NOT NULL UNIQUE,
  supplier_name TEXT NOT NULL,
  supplier_email TEXT NOT NULL,
  order_date TEXT NOT NULL,
  expected_delivery TEXT,
  currency TEXT NOT NULL DEFAULT 'EUR',
  status TEXT NOT NULL DEFAULT 'awaiting_confirmation'
    CHECK (status IN ('open','awaiting_confirmation','confirmed','needs_review')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  po_id INTEGER NOT NULL REFERENCES purchase_orders(id),
  line_no INTEGER NOT NULL,
  sku TEXT NOT NULL,
  description TEXT NOT NULL,
  dimensions TEXT,
  quantity REAL NOT NULL,
  unit TEXT NOT NULL,
  unit_price REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS confirmations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  po_id INTEGER REFERENCES purchase_orders(id),
  graph_message_id TEXT NOT NULL UNIQUE,
  from_address TEXT NOT NULL,
  subject TEXT NOT NULL,
  received_at TEXT NOT NULL,
  pdf_path TEXT NOT NULL,
  extracted_po_number TEXT,
  match_method TEXT CHECK (match_method IN ('po_number','llm_fallback','unmatched')),
  overall_result TEXT CHECK (overall_result IN ('auto_confirmed','escalated','unmatched')),
  processed_at TEXT
);

CREATE TABLE IF NOT EXISTS match_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  confirmation_id INTEGER NOT NULL REFERENCES confirmations(id),
  order_item_id INTEGER REFERENCES order_items(id),
  verdict TEXT NOT NULL CHECK (verdict IN
    ('match','match_with_notes','mismatch','missing_in_confirmation','extra_in_confirmation')),
  confidence TEXT NOT NULL CHECK (confidence IN ('high','medium','low')),
  reasoning TEXT NOT NULL,
  evidence TEXT,
  calculation TEXT
);

CREATE TABLE IF NOT EXISTS review_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  confirmation_id INTEGER NOT NULL REFERENCES confirmations(id),
  po_id INTEGER REFERENCES purchase_orders(id),
  reason TEXT NOT NULL CHECK (reason IN
    ('line_mismatch','missing_line','extra_line','price_deviation','unmatched_po','low_confidence','not_a_confirmation')),
  summary TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  resolution TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at TEXT
);

CREATE TABLE IF NOT EXISTS order_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  po_id INTEGER NOT NULL REFERENCES purchase_orders(id),
  at TEXT NOT NULL DEFAULT (datetime('now')),
  actor TEXT NOT NULL,
  text TEXT NOT NULL
);
`;

// ---------------------------------------------------------------------------
// Row / input types
// ---------------------------------------------------------------------------

export type OrderStatus = "open" | "awaiting_confirmation" | "confirmed" | "needs_review";
export type MatchMethod = "po_number" | "llm_fallback" | "unmatched";
export type OverallResult = "auto_confirmed" | "escalated" | "unmatched";
export type Verdict =
  | "match"
  | "match_with_notes"
  | "mismatch"
  | "missing_in_confirmation"
  | "extra_in_confirmation";
export type Confidence = "high" | "medium" | "low";
export type ReviewReason =
  | "line_mismatch"
  | "missing_line"
  | "extra_line"
  | "price_deviation"
  | "unmatched_po"
  | "low_confidence"
  | "not_a_confirmation";

export interface PurchaseOrder {
  id: number;
  po_number: string;
  supplier_name: string;
  supplier_email: string;
  order_date: string;
  expected_delivery: string | null;
  currency: string;
  status: OrderStatus;
  created_at: string;
  updated_at: string;
}

export interface OrderItem {
  id: number;
  po_id: number;
  line_no: number;
  sku: string;
  description: string;
  dimensions: string | null;
  quantity: number;
  unit: string;
  unit_price: number;
}

export interface OrderSummary {
  id: number;
  po_number: string;
  supplier_name: string;
  supplier_email: string;
  order_date: string;
  expected_delivery: string | null;
  currency: string;
  status: OrderStatus;
  line_count: number;
  net_total: number;
}

export interface Confirmation {
  id: number;
  po_id: number | null;
  graph_message_id: string;
  from_address: string;
  subject: string;
  received_at: string;
  pdf_path: string;
  extracted_po_number: string | null;
  match_method: MatchMethod | null;
  overall_result: OverallResult | null;
  processed_at: string | null;
}

export interface OrderEvent {
  id: number;
  po_id: number;
  at: string;
  actor: string;
  text: string;
}

export interface MatchResultRow {
  id: number;
  confirmation_id: number;
  order_item_id: number | null;
  line_no: number | null; // joined from order_items
  verdict: Verdict;
  confidence: Confidence;
  reasoning: string;
  evidence: string | null;
  calculation: string | null;
}

export interface ReviewItem {
  id: number;
  confirmation_id: number;
  po_id: number | null;
  po_number: string | null;
  supplier_name: string | null;
  reason: ReviewReason;
  summary: string;
  status: "open" | "resolved";
  resolution: string | null;
  created_at: string;
  resolved_at: string | null;
  from_address: string | null;
  subject: string | null;
}

/**
 * One row per confirmation for the Verification Center list (SSR). Joins the
 * matched purchase order (if any) and a flag for whether the confirmation still
 * has an open review item.
 */
export interface ConfirmationListRow {
  id: number;
  po_id: number | null;
  po_number: string | null;
  supplier_name: string | null;
  from_address: string;
  subject: string;
  received_at: string;
  extracted_po_number: string | null;
  match_method: MatchMethod | null;
  overall_result: OverallResult | null;
  processed_at: string | null;
  open_reviews: number;
}

export interface NewPurchaseOrder {
  po_number: string;
  supplier_name: string;
  supplier_email: string;
  order_date: string;
  expected_delivery?: string | null;
  currency?: string | null;
  status?: OrderStatus;
}

export interface NewOrderItem {
  po_id: number;
  line_no: number;
  sku: string;
  description: string;
  dimensions?: string | null;
  quantity: number;
  unit: string;
  unit_price: number;
}

export interface NewConfirmation {
  graphMessageId: string;
  fromAddress: string;
  subject: string;
  receivedAt: string;
  pdfPath: string;
}

export interface ConfirmationPatch {
  poId?: number | null;
  extractedPoNumber?: string | null;
  matchMethod?: MatchMethod | null;
  overallResult?: OverallResult | null;
  processedAt?: string | null;
}

export interface MatchResultInput {
  erpLineNo: number | null;
  verdict: Verdict;
  confidence: Confidence;
  reasoning: string;
  evidence?: string | null;
  calculation?: string | null;
}

// ---------------------------------------------------------------------------
// Connection management
// ---------------------------------------------------------------------------

export function getDbPath(): string {
  return process.env.ERP_DB_PATH ?? "./data/erp.sqlite";
}

export function getPdfDir(): string {
  return process.env.ERP_PDF_DIR ?? "./data/pdfs";
}

let db: Database.Database | null = null;

/** Open (or create) the database and ensure the schema exists. */
export function initDb(dbPath = getDbPath()): Database.Database {
  const resolved = resolve(process.cwd(), dbPath);
  mkdirSync(dirname(resolved), { recursive: true });
  const database = new Database(resolved);
  database.pragma("journal_mode = WAL");
  database.pragma("foreign_keys = ON");
  database.exec(SCHEMA_SQL);
  db = database;
  return database;
}

/** Shared lazily-opened connection. */
export function getDb(): Database.Database {
  if (!db) initDb();
  return db as Database.Database;
}

function nowExpr(): string {
  return new Date().toISOString().replace("T", " ").slice(0, 19);
}

// ---------------------------------------------------------------------------
// Seed helpers
// ---------------------------------------------------------------------------

export function insertPurchaseOrder(po: NewPurchaseOrder): number {
  const stmt = getDb().prepare(
    `INSERT INTO purchase_orders
       (po_number, supplier_name, supplier_email, order_date, expected_delivery, currency, status)
     VALUES (@po_number, @supplier_name, @supplier_email, @order_date, @expected_delivery, @currency, @status)`,
  );
  const info = stmt.run({
    po_number: po.po_number,
    supplier_name: po.supplier_name,
    supplier_email: po.supplier_email,
    order_date: po.order_date,
    expected_delivery: po.expected_delivery ?? null,
    currency: po.currency ?? "EUR",
    status: po.status ?? "awaiting_confirmation",
  });
  return Number(info.lastInsertRowid);
}

export function insertOrderItem(item: NewOrderItem): number {
  const stmt = getDb().prepare(
    `INSERT INTO order_items
       (po_id, line_no, sku, description, dimensions, quantity, unit, unit_price)
     VALUES (@po_id, @line_no, @sku, @description, @dimensions, @quantity, @unit, @unit_price)`,
  );
  const info = stmt.run({
    po_id: item.po_id,
    line_no: item.line_no,
    sku: item.sku,
    description: item.description,
    dimensions: item.dimensions ?? null,
    quantity: item.quantity,
    unit: item.unit,
    unit_price: item.unit_price,
  });
  return Number(info.lastInsertRowid);
}

export function insertOrderEvent(poId: number, actor: string, text: string): void {
  getDb()
    .prepare(`INSERT INTO order_events (po_id, actor, text) VALUES (?, ?, ?)`)
    .run(poId, actor, text);
}

export function getOrderByPoNumber(poNumber: string): PurchaseOrder | undefined {
  return getDb()
    .prepare(`SELECT * FROM purchase_orders WHERE LOWER(po_number) = LOWER(?)`)
    .get(poNumber.trim()) as PurchaseOrder | undefined;
}

// ---------------------------------------------------------------------------
// Order queries
// ---------------------------------------------------------------------------

export function listOrders(filter: { status?: string; poNumber?: string } = {}): OrderSummary[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.status) {
    where.push("po.status = ?");
    params.push(filter.status);
  }
  if (filter.poNumber) {
    where.push("LOWER(po.po_number) = LOWER(?)");
    params.push(filter.poNumber.trim());
  }
  const sql = `
    SELECT po.*,
      (SELECT COUNT(*) FROM order_items oi WHERE oi.po_id = po.id) AS line_count,
      (SELECT COALESCE(SUM(oi.quantity * oi.unit_price), 0) FROM order_items oi WHERE oi.po_id = po.id) AS net_total
    FROM purchase_orders po
    ${where.length ? "WHERE " + where.join(" AND ") : ""}
    ORDER BY po.id DESC`;
  return getDb().prepare(sql).all(...params) as OrderSummary[];
}

export function getOrder(id: number): PurchaseOrder | undefined {
  return getDb().prepare(`SELECT * FROM purchase_orders WHERE id = ?`).get(id) as
    | PurchaseOrder
    | undefined;
}

export function getItems(poId: number): OrderItem[] {
  return getDb()
    .prepare(`SELECT * FROM order_items WHERE po_id = ? ORDER BY line_no ASC`)
    .all(poId) as OrderItem[];
}

export function getEvents(poId: number): OrderEvent[] {
  return getDb()
    .prepare(`SELECT * FROM order_events WHERE po_id = ? ORDER BY id DESC`)
    .all(poId) as OrderEvent[];
}

export function getConfirmationsForOrder(poId: number): Confirmation[] {
  return getDb()
    .prepare(`SELECT * FROM confirmations WHERE po_id = ? ORDER BY id DESC`)
    .all(poId) as Confirmation[];
}

/**
 * Verdicts (joined with their ERP line number) from the most recent
 * confirmation of this order that actually produced match results.
 */
export function getVerdictsForOrder(poId: number): MatchResultRow[] {
  return getDb()
    .prepare(
      `SELECT mr.*, oi.line_no AS line_no
       FROM match_results mr
       LEFT JOIN order_items oi ON oi.id = mr.order_item_id
       WHERE mr.confirmation_id = (
         SELECT c.id FROM confirmations c
         WHERE c.po_id = ?
           AND EXISTS (SELECT 1 FROM match_results m WHERE m.confirmation_id = c.id)
         ORDER BY c.id DESC LIMIT 1)
       ORDER BY (mr.order_item_id IS NULL), oi.line_no ASC, mr.id ASC`,
    )
    .all(poId) as MatchResultRow[];
}

export function setOrderStatus(id: number, status: OrderStatus): void {
  getDb()
    .prepare(`UPDATE purchase_orders SET status = ?, updated_at = ? WHERE id = ?`)
    .run(status, nowExpr(), id);
}

export interface ConfirmOrderResult {
  /**
   * True when THIS call actually performed the status transition for the first
   * time; false when the order was already in the target state (a 409-
   * continuation / Trigger.dev retry re-executing step 8, SPEC §8.4). Callers
   * use it to suppress a duplicate notification mail.
   */
  transitioned: boolean;
}

export interface EscalateResult {
  reviewId: number;
  /** See ConfirmOrderResult.transitioned. */
  transitioned: boolean;
}

/**
 * Set status confirmed + log an order_event.
 *
 * Transition-aware (SPEC §8.4 resume-idempotency): if the order is already in
 * the target `confirmed` status, a prior run's step 8 already produced this
 * transition. We then skip the duplicate order_event insert and report
 * `transitioned:false` so the caller suppresses the (already-sent) mail.
 */
export function confirmOrder(orderId: number, note: string, actor = "ai"): ConfirmOrderResult {
  const current = getOrder(orderId);
  const transitioned = current?.status !== "confirmed";
  const tx = getDb().transaction(() => {
    setOrderStatus(orderId, "confirmed");
    if (transitioned) insertOrderEvent(orderId, actor, note);
  });
  tx();
  return { transitioned };
}

/**
 * Set status needs_review, create a review_queue entry and log an order_event.
 * Returns the new review id + whether this call actually transitioned.
 *
 * Idempotent per confirmation (SPEC §8.4): if a review row for this
 * confirmation already exists (a 409-continuation / retry re-executing step 8),
 * the prior review row is replaced (delete-then-insert, keeps exactly one open
 * item) but the order_event is NOT inserted again and `transitioned:false` is
 * reported so the caller suppresses the duplicate escalation mail.
 */
export function escalateOrder(
  orderId: number,
  confirmationId: number,
  reason: ReviewReason,
  summary: string,
): EscalateResult {
  const prior = getDb()
    .prepare(`SELECT id FROM review_queue WHERE confirmation_id = ?`)
    .get(confirmationId) as { id: number } | undefined;
  const transitioned = !prior;
  let reviewId = 0;
  const tx = getDb().transaction(() => {
    setOrderStatus(orderId, "needs_review");
    getDb()
      .prepare(`DELETE FROM review_queue WHERE confirmation_id = ?`)
      .run(confirmationId);
    const info = getDb()
      .prepare(
        `INSERT INTO review_queue (confirmation_id, po_id, reason, summary) VALUES (?, ?, ?, ?)`,
      )
      .run(confirmationId, orderId, reason, summary);
    reviewId = Number(info.lastInsertRowid);
    // Only log the timeline event on the first transition — a resume must not
    // append a second identical "Escalated for review" order_event.
    if (transitioned) {
      insertOrderEvent(orderId, "ai", `Escalated for review (${reason}): ${summary}`);
    }
  });
  tx();
  return { reviewId, transitioned };
}

/** Escalation without a matched PO (po_id NULL). Returns review id + transitioned. */
export function escalateUnmatched(
  confirmationId: number,
  reason: ReviewReason,
  summary: string,
): EscalateResult {
  const prior = getDb()
    .prepare(`SELECT id FROM review_queue WHERE confirmation_id = ?`)
    .get(confirmationId) as { id: number } | undefined;
  const transitioned = !prior;
  let reviewId = 0;
  const tx = getDb().transaction(() => {
    // Idempotent per confirmation (see escalateOrder): a retry / 409-continuation
    // must not leave two open review rows for the same confirmation.
    getDb()
      .prepare(`DELETE FROM review_queue WHERE confirmation_id = ?`)
      .run(confirmationId);
    const info = getDb()
      .prepare(
        `INSERT INTO review_queue (confirmation_id, po_id, reason, summary) VALUES (?, NULL, ?, ?)`,
      )
      .run(confirmationId, reason, summary);
    reviewId = Number(info.lastInsertRowid);
  });
  tx();
  return { reviewId, transitioned };
}

// ---------------------------------------------------------------------------
// Confirmation queries
// ---------------------------------------------------------------------------

export interface CreateConfirmationResult {
  id: number;
  duplicate: boolean;
}

/**
 * Insert a confirmation row. On a duplicate graph_message_id return the id of
 * the existing row with duplicate:true (409 path). pdf_path is stored as given.
 */
export function createConfirmation(input: NewConfirmation): CreateConfirmationResult {
  const existing = getDb()
    .prepare(`SELECT id FROM confirmations WHERE graph_message_id = ?`)
    .get(input.graphMessageId) as { id: number } | undefined;
  if (existing) return { id: existing.id, duplicate: true };

  const info = getDb()
    .prepare(
      `INSERT INTO confirmations (graph_message_id, from_address, subject, received_at, pdf_path)
       VALUES (@graphMessageId, @fromAddress, @subject, @receivedAt, @pdfPath)`,
    )
    .run(input);
  return { id: Number(info.lastInsertRowid), duplicate: false };
}

export function getConfirmation(id: number): Confirmation | undefined {
  return getDb().prepare(`SELECT * FROM confirmations WHERE id = ?`).get(id) as
    | Confirmation
    | undefined;
}

/**
 * All confirmations for the Verification Center list, newest first. Joins the
 * matched PO number/supplier and counts open reviews per confirmation.
 */
export function listConfirmations(): ConfirmationListRow[] {
  return getDb()
    .prepare(
      `SELECT c.id, c.po_id, c.from_address, c.subject, c.received_at,
              c.extracted_po_number, c.match_method, c.overall_result, c.processed_at,
              po.po_number AS po_number, po.supplier_name AS supplier_name,
              (SELECT COUNT(*) FROM review_queue rq
                 WHERE rq.confirmation_id = c.id AND rq.status = 'open') AS open_reviews
       FROM confirmations c
       LEFT JOIN purchase_orders po ON po.id = c.po_id
       ORDER BY c.id DESC`,
    )
    .all() as ConfirmationListRow[];
}

export function setConfirmationPdfPath(id: number, pdfPath: string): void {
  getDb().prepare(`UPDATE confirmations SET pdf_path = ? WHERE id = ?`).run(pdfPath, id);
}

export function updateConfirmation(id: number, patch: ConfirmationPatch): void {
  const sets: string[] = [];
  const params: Record<string, unknown> = { id };
  if (patch.poId !== undefined) {
    sets.push("po_id = @poId");
    params.poId = patch.poId;
  }
  if (patch.extractedPoNumber !== undefined) {
    sets.push("extracted_po_number = @extractedPoNumber");
    params.extractedPoNumber = patch.extractedPoNumber;
  }
  if (patch.matchMethod !== undefined) {
    sets.push("match_method = @matchMethod");
    params.matchMethod = patch.matchMethod;
  }
  if (patch.overallResult !== undefined) {
    sets.push("overall_result = @overallResult");
    params.overallResult = patch.overallResult;
  }
  if (patch.processedAt !== undefined) {
    sets.push("processed_at = @processedAt");
    params.processedAt = patch.processedAt;
  }
  if (!sets.length) return;
  getDb()
    .prepare(`UPDATE confirmations SET ${sets.join(", ")} WHERE id = @id`)
    .run(params);
}

/**
 * Bulk-insert match results for a confirmation. order_item_id is resolved via
 * the confirmation's po_id + the input erpLineNo. Extra lines (erpLineNo null)
 * get order_item_id NULL.
 *
 * Idempotent: existing rows for this confirmation are deleted first, so a
 * Trigger.dev retry or a 409-continuation re-run (SPEC §8.4) never accumulates
 * duplicate verdicts.
 */
export function saveResults(confirmationId: number, results: MatchResultInput[]): void {
  const conf = getConfirmation(confirmationId);
  const poId = conf?.po_id ?? null;

  const lineToItemId = new Map<number, number>();
  if (poId != null) {
    for (const item of getItems(poId)) lineToItemId.set(item.line_no, item.id);
  }

  const del = getDb().prepare(
    `DELETE FROM match_results WHERE confirmation_id = ?`,
  );
  const insert = getDb().prepare(
    `INSERT INTO match_results
       (confirmation_id, order_item_id, verdict, confidence, reasoning, evidence, calculation)
     VALUES (@confirmation_id, @order_item_id, @verdict, @confidence, @reasoning, @evidence, @calculation)`,
  );
  const tx = getDb().transaction((rows: MatchResultInput[]) => {
    del.run(confirmationId);
    for (const r of rows) {
      const orderItemId =
        r.erpLineNo != null ? (lineToItemId.get(r.erpLineNo) ?? null) : null;
      insert.run({
        confirmation_id: confirmationId,
        order_item_id: orderItemId,
        verdict: r.verdict,
        confidence: r.confidence,
        reasoning: r.reasoning,
        evidence: r.evidence ?? null,
        calculation: r.calculation ?? null,
      });
    }
  });
  tx(results);
}

export function getResultsForConfirmation(confirmationId: number): MatchResultRow[] {
  return getDb()
    .prepare(
      `SELECT mr.*, oi.line_no AS line_no
       FROM match_results mr
       LEFT JOIN order_items oi ON oi.id = mr.order_item_id
       WHERE mr.confirmation_id = ?
       ORDER BY (mr.order_item_id IS NULL), oi.line_no ASC, mr.id ASC`,
    )
    .all(confirmationId) as MatchResultRow[];
}

// ---------------------------------------------------------------------------
// Review queue
// ---------------------------------------------------------------------------

export function listReviewQueue(status?: string): ReviewItem[] {
  const where = status ? "WHERE rq.status = ?" : "";
  const params = status ? [status] : [];
  return getDb()
    .prepare(
      `SELECT rq.id, rq.confirmation_id, rq.po_id, rq.reason, rq.summary, rq.status,
              rq.resolution, rq.created_at, rq.resolved_at,
              po.po_number AS po_number, po.supplier_name AS supplier_name,
              c.from_address AS from_address, c.subject AS subject
       FROM review_queue rq
       LEFT JOIN purchase_orders po ON po.id = rq.po_id
       LEFT JOIN confirmations c ON c.id = rq.confirmation_id
       ${where}
       ORDER BY rq.id DESC`,
    )
    .all(...params) as ReviewItem[];
}

export function getReview(id: number): ReviewItem | undefined {
  return getDb()
    .prepare(
      `SELECT rq.id, rq.confirmation_id, rq.po_id, rq.reason, rq.summary, rq.status,
              rq.resolution, rq.created_at, rq.resolved_at,
              po.po_number AS po_number, po.supplier_name AS supplier_name,
              c.from_address AS from_address, c.subject AS subject
       FROM review_queue rq
       LEFT JOIN purchase_orders po ON po.id = rq.po_id
       LEFT JOIN confirmations c ON c.id = rq.confirmation_id
       WHERE rq.id = ?`,
    )
    .get(id) as ReviewItem | undefined;
}

/**
 * The review row for a given confirmation, if any. Idempotency guarantees at
 * most one row per confirmation_id (delete-then-insert on escalate), so this
 * returns the single row (open or resolved). Used by the verification detail to
 * show inline Approve/Reject actions when the row is still open.
 */
export function getReviewByConfirmation(confirmationId: number): ReviewItem | undefined {
  return getDb()
    .prepare(
      `SELECT rq.id, rq.confirmation_id, rq.po_id, rq.reason, rq.summary, rq.status,
              rq.resolution, rq.created_at, rq.resolved_at,
              po.po_number AS po_number, po.supplier_name AS supplier_name,
              c.from_address AS from_address, c.subject AS subject
       FROM review_queue rq
       LEFT JOIN purchase_orders po ON po.id = rq.po_id
       LEFT JOIN confirmations c ON c.id = rq.confirmation_id
       WHERE rq.confirmation_id = ?
       ORDER BY rq.id DESC LIMIT 1`,
    )
    .get(confirmationId) as ReviewItem | undefined;
}

export function countOpenReviews(): number {
  const row = getDb()
    .prepare(`SELECT COUNT(*) AS n FROM review_queue WHERE status = 'open'`)
    .get() as { n: number };
  return row.n;
}

export interface ResolveReviewResult {
  ok: boolean;
  poId: number | null;
  orderConfirmed: boolean;
}

/**
 * Resolve a review. approved -> the matched order (if any) becomes confirmed.
 * rejected -> order stays needs_review. Always logs an order_event when there
 * is a matched order.
 */
export function resolveReview(
  id: number,
  resolution: "approved" | "rejected",
  note?: string,
): ResolveReviewResult {
  const review = getDb().prepare(`SELECT * FROM review_queue WHERE id = ?`).get(id) as
    | { id: number; po_id: number | null; status: string }
    | undefined;
  if (!review) return { ok: false, poId: null, orderConfirmed: false };

  const resolutionText = note ? `${resolution}: ${note}` : resolution;
  let orderConfirmed = false;

  const tx = getDb().transaction(() => {
    getDb()
      .prepare(
        `UPDATE review_queue SET status = 'resolved', resolution = ?, resolved_at = ? WHERE id = ?`,
      )
      .run(resolutionText, nowExpr(), id);

    if (review.po_id != null) {
      if (resolution === "approved") {
        setOrderStatus(review.po_id, "confirmed");
        insertOrderEvent(
          review.po_id,
          "user",
          `Review approved${note ? ` — ${note}` : ""}. Order confirmed.`,
        );
        orderConfirmed = true;
      } else {
        insertOrderEvent(
          review.po_id,
          "user",
          `Review rejected${note ? ` — ${note}` : ""}. Supplier to be contacted.`,
        );
      }
    }
  });
  tx();
  return { ok: true, poId: review.po_id, orderConfirmed };
}
