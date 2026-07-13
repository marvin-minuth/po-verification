// Unit tests for rules.decide() (SPEC §8.5). No network, no ERP — pure.
//   npx tsx scripts/test-rules.ts
// Exits non-zero on any failure.

import assert from "node:assert/strict";
import { decide, TOLERATED_EXTRAS, PRICE_TOLERANCE } from "../src/trigger/po-verification/rules.js";
import type { OrderItem } from "../src/trigger/shared/types.js";
import type {
  VerificationResult,
  ExtractionResult,
} from "../src/trigger/shared/prompts.js";

type LineVerdict = VerificationResult["line_verdicts"][number];
type ExtraLine = VerificationResult["extra_confirmation_lines"][number];
type Confidence = "high" | "medium" | "low";

// ─── factories ───────────────────────────────────────────────────────────────

function lv(
  erp_line_no: number,
  verdict: LineVerdict["verdict"],
  confidence: Confidence = "high"
): LineVerdict {
  return {
    erp_line_no,
    verdict,
    confidence,
    reasoning: `reason for line ${erp_line_no}`,
    evidence: null,
    calculation: null,
  };
}

function extra(description: string): ExtraLine {
  return { description, quantity: 1, unit_price: 9.5, note: "extra line" };
}

function verification(
  line_verdicts: LineVerdict[],
  extras: ExtraLine[] = []
): VerificationResult {
  return {
    line_verdicts,
    extra_confirmation_lines: extras,
    overall_notes: null,
  };
}

function extraction(net: number | null = null): ExtractionResult {
  return {
    document_type: "order_confirmation",
    po_number: "PO-TEST",
    supplier_name: "Test Supplier",
    confirmation_number: null,
    expected_delivery: null,
    line_items: [],
    totals: { net, currency: "EUR" },
  };
}

function item(line_no: number, quantity: number, unit_price: number): OrderItem {
  return {
    id: line_no,
    po_id: 1,
    line_no,
    sku: `SKU-${line_no}`,
    description: `desc ${line_no}`,
    dimensions: null,
    quantity,
    unit: "pcs",
    unit_price,
  };
}

// Two-line order, ERP net = 1000 + 250 = 1250.
const order2 = { items: [item(1, 10, 100), item(2, 5, 50)] };
const order1 = { items: [item(1, 10, 100)] }; // ERP net = 1000

// ─── harness ─────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
function test(name: string, fn: () => void): void {
  try {
    fn();
    console.log(`  ok   ${name}`);
    passed++;
  } catch (e) {
    console.error(`  FAIL ${name}\n       ${(e as Error).message}`);
    failed++;
  }
}

// ─── tests ───────────────────────────────────────────────────────────────────

test("all match → confirm", () => {
  const d = decide(verification([lv(1, "match"), lv(2, "match")]), extraction(), order2);
  assert.equal(d.action, "confirm");
  if (d.action === "confirm") {
    assert.ok(/2\/2 lines verified/.test(d.note), d.note);
    assert.ok(!/with notes/.test(d.note));
  }
});

test("match_with_notes → confirm with a note", () => {
  const d = decide(
    verification([lv(1, "match"), lv(2, "match_with_notes")]),
    extraction(),
    order2
  );
  assert.equal(d.action, "confirm");
  if (d.action === "confirm") {
    assert.ok(/2\/2 lines verified/.test(d.note), d.note);
    assert.ok(/1 with notes/.test(d.note), d.note);
  }
});

test("one missing → missing_line", () => {
  const d = decide(
    verification([lv(1, "match"), lv(2, "missing_in_confirmation")]),
    extraction(),
    order2
  );
  assert.equal(d.action, "escalate");
  if (d.action === "escalate") {
    assert.equal(d.reason, "missing_line");
    assert.ok(/Line 2/.test(d.summary), d.summary);
  }
});

test("one mismatch → line_mismatch", () => {
  const d = decide(
    verification([lv(1, "mismatch"), lv(2, "match")]),
    extraction(),
    order2
  );
  assert.equal(d.action, "escalate");
  if (d.action === "escalate") {
    assert.equal(d.reason, "line_mismatch");
    assert.ok(/Line 1/.test(d.summary), d.summary);
  }
});

test("missing wins over mismatch", () => {
  const d = decide(
    verification([lv(1, "mismatch"), lv(2, "missing_in_confirmation")]),
    extraction(),
    order2
  );
  assert.equal(d.action, "escalate");
  if (d.action === "escalate") assert.equal(d.reason, "missing_line");
});

test("tolerated extra (EUR-pallet deposit) → no escalation", () => {
  const d = decide(
    verification([lv(1, "match")], [extra("EUR-pallet deposit")]),
    extraction(),
    order1
  );
  assert.equal(d.action, "confirm");
});

test("non-tolerated extra → extra_line", () => {
  const d = decide(
    verification([lv(1, "match")], [extra("Extra oak plank surcharge")]),
    extraction(),
    order1
  );
  assert.equal(d.action, "escalate");
  if (d.action === "escalate") assert.equal(d.reason, "extra_line");
});

test("price delta 1.5% → price_deviation", () => {
  // ERP net = 1000, confirmation net = 1015 → 1.5% > 1% tolerance.
  const d = decide(verification([lv(1, "match")]), extraction(1015), order1);
  assert.equal(d.action, "escalate");
  if (d.action === "escalate") {
    assert.equal(d.reason, "price_deviation");
    assert.ok(/1\.5%/.test(d.summary), d.summary);
  }
});

test("price delta within tolerance → confirm", () => {
  // ERP net = 1000, confirmation net = 1005 → 0.5% < 1% tolerance.
  const d = decide(verification([lv(1, "match")]), extraction(1005), order1);
  assert.equal(d.action, "confirm");
});

test("low confidence → low_confidence", () => {
  const d = decide(
    verification([lv(1, "match", "low")]),
    extraction(1000), // matching net → no price deviation
    order1
  );
  assert.equal(d.action, "escalate");
  if (d.action === "escalate") {
    assert.equal(d.reason, "low_confidence");
    assert.ok(/line 1/i.test(d.summary), d.summary);
  }
});

test("priority: missing > mismatch > extra > price > low", () => {
  // Everything wrong at once → missing_line wins.
  const all = verification(
    [lv(1, "missing_in_confirmation"), lv(2, "mismatch", "low")],
    [extra("Random surcharge")]
  );
  const d1 = decide(all, extraction(9999), order2);
  assert.equal(d1.action === "escalate" && d1.reason, "missing_line");

  // Remove missing → line_mismatch wins.
  const noMissing = verification(
    [lv(1, "mismatch"), lv(2, "match", "low")],
    [extra("Random surcharge")]
  );
  const d2 = decide(noMissing, extraction(9999), order2);
  assert.equal(d2.action === "escalate" && d2.reason, "line_mismatch");

  // Remove mismatch → extra_line wins over price + low-conf.
  const onlyExtra = verification(
    [lv(1, "match", "low")],
    [extra("Random surcharge")]
  );
  const d3 = decide(onlyExtra, extraction(9999), order1);
  assert.equal(d3.action === "escalate" && d3.reason, "extra_line");

  // Remove extra → price_deviation wins over low-conf.
  const onlyPrice = verification([lv(1, "match", "low")]);
  const d4 = decide(onlyPrice, extraction(9999), order1);
  assert.equal(d4.action === "escalate" && d4.reason, "price_deviation");
});

test("exported constants are sane", () => {
  assert.equal(PRICE_TOLERANCE, 0.01);
  assert.ok(TOLERATED_EXTRAS.some((rx) => rx.test("EUR-pallet deposit")));
  assert.ok(TOLERATED_EXTRAS.some((rx) => rx.test("packaging fee")));
  assert.ok(!TOLERATED_EXTRAS.some((rx) => rx.test("oak plank surcharge")));
});

// ─── summary ─────────────────────────────────────────────────────────────────

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
