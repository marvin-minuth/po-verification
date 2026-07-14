// Typed fetch client for the Mini-ERP REST API (SPEC §5).
//
// All /api/* routes require header X-API-Key (ERP_API_KEY); base URL = ERP_BASE_URL.
// Every call throws on !ok EXCEPT the 409 duplicate on createConfirmation, which is
// returned as a typed { duplicate: true, id }.

import { getEnv } from "./env.js";
import type {
  OrderDetail,
  OrderSummary,
  ConfirmationRow,
  CreateConfirmationInput,
  CreateConfirmationResult,
  UpdateConfirmationPatch,
  MatchResultInput,
  EscalationReason,
} from "./types.js";

// Normalize a PO number for lookup: trim + uppercase (SPEC §5).
export function normalizePoNumber(po: string): string {
  return po.trim().toUpperCase();
}

export interface ErpClient {
  findOrderByPoNumber(poNumber: string): Promise<OrderDetail | null>;
  listOpenOrders(): Promise<OrderSummary[]>;
  getOrder(id: number): Promise<OrderDetail>;
  getConfirmation(id: number): Promise<ConfirmationRow>;
  createConfirmation(
    input: CreateConfirmationInput
  ): Promise<CreateConfirmationResult>;
  updateConfirmation(
    id: number,
    patch: UpdateConfirmationPatch
  ): Promise<void>;
  saveResults(id: number, results: MatchResultInput[]): Promise<void>;
  confirmOrder(
    orderId: number,
    confirmationId: number,
    note: string
  ): Promise<{ transitioned: boolean }>;
  escalateOrder(
    orderId: number,
    confirmationId: number,
    reason: EscalationReason,
    summary: string
  ): Promise<{ reviewId: number; transitioned: boolean }>;
  escalateUnmatched(
    confirmationId: number,
    reason: EscalationReason,
    summary: string
  ): Promise<{ reviewId: number; transitioned: boolean }>;
}

export function createErpClient(): ErpClient {
  const base = getEnv("ERP_BASE_URL").replace(/\/+$/, "");
  const apiKey = getEnv("ERP_API_KEY");

  function headers(withBody: boolean): Record<string, string> {
    const h: Record<string, string> = { "X-API-Key": apiKey };
    if (withBody) h["Content-Type"] = "application/json";
    return h;
  }

  async function req<T>(
    method: string,
    path: string,
    body?: unknown
  ): Promise<T> {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: headers(body !== undefined),
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      throw new Error(
        `ERP ${method} ${path} failed (${res.status}): ${await res.text()}`
      );
    }
    return (await res.json()) as T;
  }

  return {
    async findOrderByPoNumber(poNumber) {
      const normalized = normalizePoNumber(poNumber);
      const data = await req<{ orders: OrderSummary[] }>(
        "GET",
        `/api/orders?po_number=${encodeURIComponent(normalized)}`
      );
      const summary = (data.orders ?? [])[0];
      if (!summary) return null;
      return this.getOrder(summary.id);
    },

    async listOpenOrders() {
      const data = await req<{ orders: OrderSummary[] }>(
        "GET",
        `/api/orders?status=awaiting_confirmation`
      );
      return data.orders ?? [];
    },

    async getOrder(id) {
      return req<OrderDetail>("GET", `/api/orders/${id}`);
    },

    // NOTE: GET /api/confirmations/:id is NOT in the SPEC §5 table. It is only
    // used for the 409-continuation path (SPEC §8.4). Flagged for Agent A.
    async getConfirmation(id) {
      return req<ConfirmationRow>("GET", `/api/confirmations/${id}`);
    },

    async createConfirmation(input) {
      const res = await fetch(`${base}/api/confirmations`, {
        method: "POST",
        headers: headers(true),
        body: JSON.stringify(input),
      });
      if (res.status === 201) {
        const data = (await res.json()) as { id: number };
        return { duplicate: false, id: data.id };
      }
      if (res.status === 409) {
        const data = (await res.json()) as { id: number };
        return { duplicate: true, id: data.id };
      }
      throw new Error(
        `ERP POST /api/confirmations failed (${res.status}): ${await res.text()}`
      );
    },

    async updateConfirmation(id, patch) {
      await req<{ ok: boolean }>("PATCH", `/api/confirmations/${id}`, patch);
    },

    async saveResults(id, results) {
      await req<{ ok: boolean }>(
        "POST",
        `/api/confirmations/${id}/results`,
        { results }
      );
    },

    async confirmOrder(orderId, confirmationId, note) {
      const data = await req<{ ok: boolean; transitioned: boolean }>(
        "POST",
        `/api/orders/${orderId}/confirm`,
        { confirmationId, note }
      );
      return { transitioned: data.transitioned };
    },

    async escalateOrder(orderId, confirmationId, reason, summary) {
      const data = await req<{ ok: boolean; reviewId: number; transitioned: boolean }>(
        "POST",
        `/api/orders/${orderId}/escalate`,
        { confirmationId, reason, summary }
      );
      return { reviewId: data.reviewId, transitioned: data.transitioned };
    },

    async escalateUnmatched(confirmationId, reason, summary) {
      const data = await req<{ ok: boolean; reviewId: number; transitioned: boolean }>(
        "POST",
        `/api/confirmations/${confirmationId}/escalate-unmatched`,
        { reason, summary }
      );
      return { reviewId: data.reviewId, transitioned: data.transitioned };
    },
  };
}
