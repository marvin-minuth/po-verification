import type { ServerResponse } from "node:http";

/**
 * Minimal Server-Sent-Events broadcaster.
 *
 * The Fastify SSE route hijacks the reply and registers its raw response here.
 * broadcast() writes a named SSE event to every open connection. Dead sockets
 * are dropped on the first failed write.
 *
 * Event contract (docs/SPEC.md §5):
 *   order.updated          { poId, status }
 *   review.created         { reviewId }
 *   confirmation.processed { confirmationId, poId, result }
 *   review.resolved        { reviewId }   (deviation, see INTEGRATION-NOTES §2:
 *                                          decrements the nav open-counter)
 */

const clients = new Set<ServerResponse>();

export function addClient(res: ServerResponse): void {
  clients.add(res);
}

export function removeClient(res: ServerResponse): void {
  clients.delete(res);
}

export function clientCount(): number {
  return clients.size;
}

export function broadcast(type: string, payload: unknown): void {
  const message = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) {
    try {
      res.write(message);
    } catch {
      clients.delete(res);
    }
  }
}

export function emitOrderUpdated(poId: number, status: string): void {
  broadcast("order.updated", { poId, status });
}

export function emitReviewCreated(reviewId: number): void {
  broadcast("review.created", { reviewId });
}

export function emitReviewResolved(reviewId: number): void {
  broadcast("review.resolved", { reviewId });
}

export function emitConfirmationProcessed(
  confirmationId: number,
  poId: number | null,
  result: string,
): void {
  broadcast("confirmation.processed", { confirmationId, poId, result });
}
