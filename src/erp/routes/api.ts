import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import * as db from "../db.js";
import {
  emitConfirmationProcessed,
  emitOrderUpdated,
  emitReviewCreated,
  emitReviewResolved,
} from "../events.js";

// ---------------------------------------------------------------------------
// Body schemas
// ---------------------------------------------------------------------------

const confirmBody = z.object({
  confirmationId: z.number().int().optional(),
  note: z.string(),
});

const escalateBody = z.object({
  confirmationId: z.number().int(),
  reason: z.enum([
    "line_mismatch",
    "missing_line",
    "extra_line",
    "price_deviation",
    "unmatched_po",
    "low_confidence",
    "not_a_confirmation",
  ]),
  summary: z.string(),
});

const escalateUnmatchedBody = z.object({
  reason: z.enum([
    "unmatched_po",
    "not_a_confirmation",
    "line_mismatch",
    "missing_line",
    "extra_line",
    "price_deviation",
    "low_confidence",
  ]),
  summary: z.string(),
});

const createConfirmationBody = z.object({
  graphMessageId: z.string().min(1),
  fromAddress: z.string(),
  subject: z.string(),
  receivedAt: z.string(),
  pdfBase64: z.string().min(1),
});

const patchConfirmationBody = z.object({
  poId: z.number().int().nullable().optional(),
  extractedPoNumber: z.string().nullable().optional(),
  matchMethod: z.enum(["po_number", "llm_fallback", "unmatched"]).nullable().optional(),
  overallResult: z.enum(["auto_confirmed", "escalated", "unmatched"]).nullable().optional(),
  processedAt: z.string().nullable().optional(),
});

const verdictEnum = z.enum([
  "match",
  "match_with_notes",
  "mismatch",
  "missing_in_confirmation",
  "extra_in_confirmation",
]);

const resultsBody = z.object({
  results: z.array(
    z.object({
      erpLineNo: z.number().int().nullable(),
      verdict: verdictEnum,
      confidence: z.enum(["high", "medium", "low"]),
      reasoning: z.string(),
      evidence: z.string().nullable().optional(),
      calculation: z.string().nullable().optional(),
    }),
  ),
});

const resolveBody = z.object({
  resolution: z.enum(["approved", "rejected"]),
  note: z.string().optional(),
});

function badRequest(reply: import("fastify").FastifyReply, err: z.ZodError): void {
  reply.code(400).send({ error: "invalid_body", details: err.flatten() });
}

function parseId(raw: string): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export async function registerApiRoutes(app: FastifyInstance): Promise<void> {
  // GET /api/orders?status=&po_number=
  app.get("/api/orders", async (req) => {
    const q = req.query as { status?: string; po_number?: string };
    const orders = db.listOrders({ status: q.status, poNumber: q.po_number });
    return { orders };
  });

  // GET /api/orders/:id
  app.get("/api/orders/:id", async (req, reply) => {
    const id = parseId((req.params as { id: string }).id);
    if (!id) return reply.code(400).send({ error: "invalid_id" });
    const order = db.getOrder(id);
    if (!order) return reply.code(404).send({ error: "not_found" });
    return {
      order,
      items: db.getItems(id),
      events: db.getEvents(id),
      confirmations: db.getConfirmationsForOrder(id),
    };
  });

  // POST /api/orders/:id/confirm
  app.post("/api/orders/:id/confirm", async (req, reply) => {
    const id = parseId((req.params as { id: string }).id);
    if (!id) return reply.code(400).send({ error: "invalid_id" });
    const parsed = confirmBody.safeParse(req.body);
    if (!parsed.success) return badRequest(reply, parsed.error);
    const order = db.getOrder(id);
    if (!order) return reply.code(404).send({ error: "not_found" });

    const { transitioned } = db.confirmOrder(id, parsed.data.note, "ai");
    emitOrderUpdated(id, "confirmed");
    // `transitioned` is additive (existing `ok` field unchanged). The processor
    // uses it to skip re-sending the confirm mail on a 409-continuation resume.
    return { ok: true, transitioned };
  });

  // POST /api/orders/:id/escalate
  app.post("/api/orders/:id/escalate", async (req, reply) => {
    const id = parseId((req.params as { id: string }).id);
    if (!id) return reply.code(400).send({ error: "invalid_id" });
    const parsed = escalateBody.safeParse(req.body);
    if (!parsed.success) return badRequest(reply, parsed.error);
    const order = db.getOrder(id);
    if (!order) return reply.code(404).send({ error: "not_found" });

    const { reviewId, transitioned } = db.escalateOrder(
      id,
      parsed.data.confirmationId,
      parsed.data.reason,
      parsed.data.summary,
    );
    emitOrderUpdated(id, "needs_review");
    emitReviewCreated(reviewId);
    return { ok: true, reviewId, transitioned };
  });

  // POST /api/confirmations
  app.post("/api/confirmations", async (req, reply) => {
    const parsed = createConfirmationBody.safeParse(req.body);
    if (!parsed.success) return badRequest(reply, parsed.error);
    const { graphMessageId, fromAddress, subject, receivedAt, pdfBase64 } = parsed.data;

    const created = db.createConfirmation({
      graphMessageId,
      fromAddress,
      subject,
      receivedAt,
      pdfPath: "", // set after we know the id
    });
    if (created.duplicate) {
      return reply.code(409).send({ id: created.id });
    }

    const pdfDir = db.getPdfDir();
    mkdirSync(resolve(process.cwd(), pdfDir), { recursive: true });
    const relPath = join(pdfDir, `${created.id}.pdf`);
    writeFileSync(resolve(process.cwd(), relPath), Buffer.from(pdfBase64, "base64"));
    db.setConfirmationPdfPath(created.id, relPath);

    return reply.code(201).send({ id: created.id });
  });

  // GET /api/confirmations/:id
  // Used by the processor's 409-continuation path (SPEC §8.4): after a duplicate
  // create it loads the existing row to decide whether to resume (processed_at
  // NULL) or skip (already processed). Returns the confirmations row directly.
  app.get("/api/confirmations/:id", async (req, reply) => {
    const id = parseId((req.params as { id: string }).id);
    if (!id) return reply.code(400).send({ error: "invalid_id" });
    const conf = db.getConfirmation(id);
    if (!conf) return reply.code(404).send({ error: "not_found" });
    return conf;
  });

  // PATCH /api/confirmations/:id
  app.patch("/api/confirmations/:id", async (req, reply) => {
    const id = parseId((req.params as { id: string }).id);
    if (!id) return reply.code(400).send({ error: "invalid_id" });
    const parsed = patchConfirmationBody.safeParse(req.body);
    if (!parsed.success) return badRequest(reply, parsed.error);
    const conf = db.getConfirmation(id);
    if (!conf) return reply.code(404).send({ error: "not_found" });

    db.updateConfirmation(id, parsed.data);
    if (parsed.data.overallResult) {
      const poId = parsed.data.poId ?? conf.po_id ?? null;
      emitConfirmationProcessed(id, poId, parsed.data.overallResult);
    }
    return { ok: true };
  });

  // POST /api/confirmations/:id/results
  app.post("/api/confirmations/:id/results", async (req, reply) => {
    const id = parseId((req.params as { id: string }).id);
    if (!id) return reply.code(400).send({ error: "invalid_id" });
    const parsed = resultsBody.safeParse(req.body);
    if (!parsed.success) return badRequest(reply, parsed.error);
    const conf = db.getConfirmation(id);
    if (!conf) return reply.code(404).send({ error: "not_found" });

    db.saveResults(id, parsed.data.results);
    return { ok: true };
  });

  // POST /api/confirmations/:id/escalate-unmatched
  app.post("/api/confirmations/:id/escalate-unmatched", async (req, reply) => {
    const id = parseId((req.params as { id: string }).id);
    if (!id) return reply.code(400).send({ error: "invalid_id" });
    const parsed = escalateUnmatchedBody.safeParse(req.body);
    if (!parsed.success) return badRequest(reply, parsed.error);
    const conf = db.getConfirmation(id);
    if (!conf) return reply.code(404).send({ error: "not_found" });

    const { reviewId, transitioned } = db.escalateUnmatched(
      id,
      parsed.data.reason,
      parsed.data.summary,
    );
    emitReviewCreated(reviewId);
    return { ok: true, reviewId, transitioned };
  });

  // GET /api/review-queue?status=open
  app.get("/api/review-queue", async (req) => {
    const q = req.query as { status?: string };
    const items = db.listReviewQueue(q.status);
    return { items };
  });

  // POST /api/review/:id/resolve
  app.post("/api/review/:id/resolve", async (req, reply) => {
    const id = parseId((req.params as { id: string }).id);
    if (!id) return reply.code(400).send({ error: "invalid_id" });
    const parsed = resolveBody.safeParse(req.body);
    if (!parsed.success) return badRequest(reply, parsed.error);

    const result = db.resolveReview(id, parsed.data.resolution, parsed.data.note);
    if (!result.ok) return reply.code(404).send({ error: "not_found" });

    if (result.poId != null) {
      emitOrderUpdated(result.poId, result.orderConfirmed ? "confirmed" : "needs_review");
    }
    // Decrement the nav "Review Queue" open-counter in the UI (SPEC §6): the
    // counter bumped up on review.created, so a resolve must emit its inverse.
    emitReviewResolved(id);
    return { ok: true };
  });
}
