// Shared TypeScript types for the PO-Verification showcase.
//
// LLM result types (ExtractionResult, FallbackMatchResult, VerificationResult)
// are inferred from the Zod schemas in `prompts.ts` and exported from there.
// This file holds the ERP-domain types (mirroring the REST contract in SPEC §5)
// plus the decision/escalation types produced by `rules.ts`.

// ─── ERP domain (SPEC §4 / §5) ──────────────────────────────────────────────

export type OrderStatus =
  | "open"
  | "awaiting_confirmation"
  | "confirmed"
  | "needs_review";

export type MatchMethod = "po_number" | "llm_fallback" | "unmatched";

export type OverallResult = "auto_confirmed" | "escalated" | "unmatched";

export interface Order {
  id: number;
  po_number: string;
  supplier_name: string;
  supplier_email: string;
  order_date: string;
  expected_delivery: string | null;
  currency: string;
  status: OrderStatus;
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

export interface OrderEvent {
  id: number;
  po_id: number;
  at: string;
  actor: string;
  text: string;
}

export interface OrderSummary {
  id: number;
  po_number: string;
  supplier_name: string;
  order_date: string;
  currency: string;
  line_count: number;
  net_total: number;
  status: OrderStatus;
}

export interface ConfirmationRow {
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

export interface OrderDetail {
  order: Order;
  items: OrderItem[];
  events: OrderEvent[];
  confirmations: ConfirmationRow[];
}

// ─── ERP client I/O ─────────────────────────────────────────────────────────

export interface CreateConfirmationInput {
  graphMessageId: string;
  fromAddress: string;
  subject: string;
  receivedAt: string;
  pdfBase64: string;
}

export type CreateConfirmationResult =
  | { duplicate: false; id: number }
  | { duplicate: true; id: number };

export interface UpdateConfirmationPatch {
  poId?: number;
  extractedPoNumber?: string | null;
  matchMethod?: MatchMethod;
  overallResult?: OverallResult;
  processedAt?: string;
}

export type MatchResultVerdict =
  | "match"
  | "match_with_notes"
  | "mismatch"
  | "missing_in_confirmation"
  | "extra_in_confirmation";

// One row for POST /api/confirmations/:id/results.
// The server resolves order_item_id via (po_id + erpLineNo); erpLineNo === null
// marks an extra confirmation line (order_item_id NULL).
// NOTE: the field is `erpLineNo` to match the server Zod contract in
// src/erp/routes/api.ts (resultsBody). Do not rename to line_no.
export interface MatchResultInput {
  erpLineNo: number | null;
  verdict: MatchResultVerdict;
  confidence: "high" | "medium" | "low";
  reasoning: string;
  evidence: string | null;
  calculation: string | null;
}

// ─── LLM call inputs (built by the processor, consumed by prompts/claude) ────

export interface VerifyItem {
  line_no: number;
  sku: string;
  description: string;
  dimensions: string | null;
  quantity: number;
  unit: string;
  unit_price: number;
}

export interface VerifyOrderInput {
  po_number: string;
  supplier_name: string;
  currency: string;
  items: VerifyItem[];
}

export interface FallbackCandidate {
  po_number: string;
  supplier_name: string;
  order_date: string;
  net_total: number;
  items: { quantity: number | null; description: string }[];
}

// ─── Decision (rules.ts, SPEC §8.5) ─────────────────────────────────────────

// review_queue.reason values (SPEC §4). rules.decide() only ever emits the
// first five; `unmatched_po` and `not_a_confirmation` are decided directly in
// the processor (SPEC §8.4 steps 3/4).
export type EscalationReason =
  | "line_mismatch"
  | "missing_line"
  | "extra_line"
  | "price_deviation"
  | "unmatched_po"
  | "low_confidence"
  | "not_a_confirmation";

export type Decision =
  | { action: "confirm"; note: string }
  | { action: "escalate"; reason: EscalationReason; summary: string };
