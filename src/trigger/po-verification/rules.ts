// Deterministic decision layer (SPEC §8.5).
// Operator principle: the AI only READS; the rules DECIDE. Pure, no I/O.

import type { OrderItem, Decision, EscalationReason } from "../shared/types.js";
import type {
  VerificationResult,
  ExtractionResult,
} from "../shared/prompts.js";

// Confirmation extra lines matching any of these are tolerated (not an escalation
// reason): pallet/packaging fees, deposits, etc.
export const TOLERATED_EXTRAS: RegExp[] = [/pallet/i, /packaging/i, /deposit/i];

// Net-total tolerance: 1 % of the ERP net total.
export const PRICE_TOLERANCE = 0.01;

type LineVerdict = VerificationResult["line_verdicts"][number];

function lineList(vs: LineVerdict[]): string {
  return vs.map((v) => v.erp_line_no).join(", ");
}

function escalate(reason: EscalationReason, summary: string): Decision {
  return { action: "escalate", reason, summary };
}

// SPEC §8.5. `order` only needs its items (for the ERP net total + line count).
export function decide(
  verification: VerificationResult,
  extraction: ExtractionResult,
  order: { items: OrderItem[] }
): Decision {
  const verdicts = verification.line_verdicts;

  const missing = verdicts.filter(
    (v) => v.verdict === "missing_in_confirmation"
  );
  const mismatch = verdicts.filter((v) => v.verdict === "mismatch");
  const extras = verification.extra_confirmation_lines.filter(
    (e) => !TOLERATED_EXTRAS.some((rx) => rx.test(e.description))
  );
  const lowConf = verdicts.filter((v) => v.confidence === "low");

  const erpNet = order.items.reduce(
    (s, it) => s + it.quantity * it.unit_price,
    0
  );
  const confNet = extraction.totals?.net;
  const priceDelta =
    confNet != null && erpNet > 0
      ? Math.abs(confNet - erpNet) / erpNet
      : 0;

  // Escalation priority (SPEC §8.5): missing → mismatch → extra → price → low-conf.
  if (missing.length) {
    const summary =
      missing.length === 1
        ? `Line ${missing[0].erp_line_no} was ordered but is missing from the confirmation.`
        : `Lines ${lineList(
            missing
          )} were ordered but are missing from the confirmation.`;
    return escalate("missing_line", summary);
  }

  if (mismatch.length) {
    const first = mismatch[0];
    const extra =
      mismatch.length > 1 ? ` (+${mismatch.length - 1} more)` : "";
    return escalate(
      "line_mismatch",
      `Line ${first.erp_line_no} does not match: ${first.reasoning}${extra}`
    );
  }

  if (extras.length) {
    const first = extras[0];
    const qty = first.quantity != null ? `${first.quantity} x ` : "";
    return escalate(
      "extra_line",
      `Confirmation has ${extras.length} line(s) not on the PO, e.g. "${qty}${first.description}".`
    );
  }

  if (priceDelta > PRICE_TOLERANCE) {
    return escalate(
      "price_deviation",
      `Net total on confirmation deviates ${(priceDelta * 100).toFixed(
        1
      )}% from PO (confirmation ${confNet}, PO ${erpNet.toFixed(2)}).`
    );
  }

  if (lowConf.length) {
    const first = lowConf[0];
    const extra =
      lowConf.length > 1 ? ` (+${lowConf.length - 1} more)` : "";
    return escalate(
      "low_confidence",
      `Low confidence on line ${first.erp_line_no}: ${first.reasoning}${extra}`
    );
  }

  // All clear → confirm.
  const nMatch = verdicts.filter(
    (v) => v.verdict === "match" || v.verdict === "match_with_notes"
  ).length;
  const nNotes = verdicts.filter(
    (v) => v.verdict === "match_with_notes"
  ).length;
  const nTotal = verdicts.length;
  const note =
    `${nMatch}/${nTotal} lines verified` +
    (nNotes ? `, ${nNotes} with notes` : "");
  return { action: "confirm", note };
}
