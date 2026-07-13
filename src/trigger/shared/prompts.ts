// System/user prompts + JSON schemas + Zod schemas for the three Claude calls.
//
// The prompt texts and JSON schemas are transcribed verbatim from SPEC §10 —
// do not paraphrase. em-dashes below are intentional (spec content, not prose).

import { z } from "zod";
import type { VerifyOrderInput, FallbackCandidate } from "./types.js";

// ─── Call 1 — Extraction (SPEC §10.1) ───────────────────────────────────────

export const EXTRACTION_SYSTEM = `You are a precise document parser for a timber trading company's purchasing department.
You read supplier order confirmations (PDF) and extract their content verbatim.
You never judge or compare — you only read what is on the document.
If a value is not present on the document, return null for it. Never invent values.`;

export const EXTRACTION_USER = `Extract the content of this document. Rules:
- document_type: "order_confirmation" if this is a supplier order confirmation
  (Auftragsbestätigung / order acknowledgement), otherwise "other".
- po_number: the customer purchase order reference the supplier quotes
  (labels vary: "Your order", "Your ref.", "PO", "Order no."). Null if absent.
- line_items: one entry per printed line item, in document order.
  dimensions_text: any size/measure info as printed (e.g. "25x150x3000 mm", "28.8 lm total").
- totals.net: the net total (excluding VAT) if printed.`;

export const EXTRACTION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "document_type",
    "po_number",
    "supplier_name",
    "confirmation_number",
    "expected_delivery",
    "line_items",
    "totals",
  ],
  properties: {
    document_type: { type: "string", enum: ["order_confirmation", "other"] },
    po_number: { type: ["string", "null"] },
    supplier_name: { type: ["string", "null"] },
    confirmation_number: { type: ["string", "null"] },
    expected_delivery: { type: ["string", "null"] },
    line_items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "position",
          "description",
          "quantity",
          "unit",
          "unit_price",
          "line_total",
          "dimensions_text",
        ],
        properties: {
          position: { type: "integer" },
          description: { type: "string" },
          quantity: { type: ["number", "null"] },
          unit: { type: ["string", "null"] },
          unit_price: { type: ["number", "null"] },
          line_total: { type: ["number", "null"] },
          dimensions_text: { type: ["string", "null"] },
        },
      },
    },
    totals: {
      type: "object",
      additionalProperties: false,
      required: ["net", "currency"],
      properties: {
        net: { type: ["number", "null"] },
        currency: { type: ["string", "null"] },
      },
    },
  },
};

export const ExtractionZod = z.object({
  document_type: z.enum(["order_confirmation", "other"]),
  po_number: z.string().nullable(),
  supplier_name: z.string().nullable(),
  confirmation_number: z.string().nullable(),
  expected_delivery: z.string().nullable(),
  line_items: z.array(
    z.object({
      position: z.number().int(),
      description: z.string(),
      quantity: z.number().nullable(),
      unit: z.string().nullable(),
      unit_price: z.number().nullable(),
      line_total: z.number().nullable(),
      dimensions_text: z.string().nullable(),
    })
  ),
  totals: z.object({
    net: z.number().nullable(),
    currency: z.string().nullable(),
  }),
});

export type ExtractionResult = z.infer<typeof ExtractionZod>;

// ─── Call 1b — Fallback match (text only, SPEC §10.2) ────────────────────────

export const FALLBACK_SYSTEM = `You are a precise document parser for a timber trading company's purchasing department.
You read supplier order confirmations (PDF) and extract their content verbatim.
You never judge or compare — you only read what is on the document.
If a value is not present on the document, return null for it. Never invent values.
You match an extracted order confirmation to one of our open purchase orders.`;

export function buildFallbackUser(
  extraction: ExtractionResult,
  openOrders: FallbackCandidate[]
): string {
  const list = openOrders
    .map((o) => {
      const items = o.items
        .map((it) => `${it.quantity ?? "?"} x ${it.description}`)
        .join("; ");
      return `- ${o.po_number} | ${o.supplier_name} | ${o.order_date} | net ${o.net_total} | items: ${items}`;
    })
    .join("\n");
  return `Extracted order confirmation:
${JSON.stringify(extraction, null, 2)}

Open purchase orders:
${list}

Which open purchase order does this confirmation belong to?
Only answer with high confidence if supplier, line items and totals clearly point to exactly one PO.
If two or more POs are plausible, or none fits, return null.`;
}

export const FALLBACK_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["matched_po_number", "confidence", "reasoning"],
  properties: {
    matched_po_number: { type: ["string", "null"] },
    confidence: { type: "string", enum: ["high", "medium", "low"] },
    reasoning: { type: "string" },
  },
};

export const FallbackZod = z.object({
  matched_po_number: z.string().nullable(),
  confidence: z.enum(["high", "medium", "low"]),
  reasoning: z.string(),
});

export type FallbackMatchResult = z.infer<typeof FallbackZod>;

// ─── Call 2 — Verification (SPEC §10.3) ──────────────────────────────────────

export const VERIFY_SYSTEM = `You verify a supplier order confirmation (the attached PDF) against a purchase order
from our ERP system (provided as JSON).

Context you must know about our ERP data:
- Item descriptions in our ERP are often outdated or worded differently than the
  supplier's catalog text. Dimensions sometimes appear inside the description text
  instead of the dedicated dimensions field.
- A line MATCHES if nothing on the confirmation contradicts it. Different wording,
  abbreviations, reordered dimension figures or old article numbers are fine.
- Use verdict "match_with_notes" when the line matches but you had to interpret
  something (reworded description, derived quantity, unit conversion).
- The confirmation may aggregate quantities: e.g. we ordered 12 pieces of a 2.4 m
  board and the confirmation shows one line "28.8 lm". Recalculate such aggregates
  (quantity x piece length/area) and show the calculation.
- Report "mismatch" ONLY on an actual contradiction: wrong quantity, wrong dimensions,
  wrong product type, or a different unit price for the same item.
- Report "missing_in_confirmation" if an ERP line does not appear on the confirmation
  at all, directly or aggregated.
- List confirmation lines that do not correspond to any ERP line under
  extra_confirmation_lines (e.g. surcharges, added products).
- Always quote the exact evidence from the PDF (figures, description fragment).
  When you derive a quantity, fill "calculation" with the arithmetic; otherwise null.
- Confidence: "high" when the evidence is unambiguous, "medium" when interpretation
  was needed, "low" when you are unsure. Never inflate confidence.`;

export function buildVerifyUser(order: VerifyOrderInput): string {
  const payload = {
    po_number: order.po_number,
    supplier_name: order.supplier_name,
    currency: order.currency,
    items: order.items.map((i) => ({
      line_no: i.line_no,
      sku: i.sku,
      description: i.description,
      dimensions: i.dimensions,
      quantity: i.quantity,
      unit: i.unit,
      unit_price: i.unit_price,
    })),
  };
  return `Purchase order from our ERP:
${JSON.stringify(payload, null, 2)}

Verify every ERP line against the attached confirmation. Return one verdict per ERP line
(erp_line_no must cover every line exactly once), plus any extra confirmation lines.`;
}

export const VERIFY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["line_verdicts", "extra_confirmation_lines", "overall_notes"],
  properties: {
    line_verdicts: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "erp_line_no",
          "verdict",
          "confidence",
          "reasoning",
          "evidence",
          "calculation",
        ],
        properties: {
          erp_line_no: { type: "integer" },
          verdict: {
            type: "string",
            enum: [
              "match",
              "match_with_notes",
              "mismatch",
              "missing_in_confirmation",
            ],
          },
          confidence: { type: "string", enum: ["high", "medium", "low"] },
          reasoning: { type: "string" },
          evidence: { type: ["string", "null"] },
          calculation: { type: ["string", "null"] },
        },
      },
    },
    extra_confirmation_lines: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["description", "quantity", "unit_price", "note"],
        properties: {
          description: { type: "string" },
          quantity: { type: ["number", "null"] },
          unit_price: { type: ["number", "null"] },
          note: { type: "string" },
        },
      },
    },
    overall_notes: { type: ["string", "null"] },
  },
};

export const VerificationZod = z.object({
  line_verdicts: z.array(
    z.object({
      erp_line_no: z.number().int(),
      verdict: z.enum([
        "match",
        "match_with_notes",
        "mismatch",
        "missing_in_confirmation",
      ]),
      confidence: z.enum(["high", "medium", "low"]),
      reasoning: z.string(),
      evidence: z.string().nullable(),
      calculation: z.string().nullable(),
    })
  ),
  extra_confirmation_lines: z.array(
    z.object({
      description: z.string(),
      quantity: z.number().nullable(),
      unit_price: z.number().nullable(),
      note: z.string(),
    })
  ),
  overall_notes: z.string().nullable(),
});

export type VerificationResult = z.infer<typeof VerificationZod>;

// ─── Plausibility check (SPEC §9/§10) ────────────────────────────────────────

// line_verdicts must cover every ERP line number exactly once. Anything else
// (missing / extra / duplicated line) throws → Trigger.dev retries.
export function assertLineCoverage(
  verification: VerificationResult,
  lineNos: number[]
): void {
  const expected = [...lineNos].sort((a, b) => a - b);
  const counts = new Map<number, number>();
  for (const v of verification.line_verdicts) {
    counts.set(v.erp_line_no, (counts.get(v.erp_line_no) ?? 0) + 1);
  }
  const missing = expected.filter((n) => !counts.has(n));
  const extra = [...counts.keys()].filter((n) => !expected.includes(n));
  const duplicated = [...counts.entries()]
    .filter(([, c]) => c > 1)
    .map(([n]) => n);
  if (missing.length || extra.length || duplicated.length) {
    const got = [...counts.keys()].sort((a, b) => a - b);
    throw new Error(
      `Verification line coverage invalid. Expected lines [${expected.join(
        ", "
      )}], got [${got.join(", ")}]. missing=[${missing.join(
        ", "
      )}] extra=[${extra.join(", ")}] duplicated=[${duplicated.join(", ")}]`
    );
  }
}
