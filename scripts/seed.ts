import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { loadDotEnv } from "../src/lib/dotenv.js";
import {
  getOrderByPoNumber,
  insertOrderEvent,
  insertOrderItem,
  insertPurchaseOrder,
} from "../src/erp/db.js";

/**
 * Seed the mini-ERP from scenario JSON files.
 *
 * Reads every S*.json in the scenario directory (default ./scenarios, override
 * with --dir <path>), inserts the `erp` block as a purchase order with status
 * `awaiting_confirmation` plus one "PO created" order_event per order.
 *
 * Run only while the ERP server is stopped (single SQLite writer).
 */

const erpItemSchema = z.object({
  line_no: z.number().int(),
  sku: z.string(),
  description: z.string(),
  dimensions: z.string().nullable().optional(),
  quantity: z.number(),
  unit: z.string(),
  unit_price: z.number(),
});

const erpBlockSchema = z.object({
  po_number: z.string(),
  supplier_name: z.string(),
  supplier_email: z.string(),
  order_date: z.string(),
  expected_delivery: z.string().nullable().optional(),
  currency: z.string().optional(),
  items: z.array(erpItemSchema),
});

const scenarioSchema = z
  .object({
    id: z.string().optional(),
    erp: erpBlockSchema,
  })
  .passthrough();

export interface SeedResult {
  inserted: number;
  skipped: number;
  files: number;
}

export function seedFromDir(dir = "./scenarios"): SeedResult {
  const dirAbs = resolve(process.cwd(), dir);

  let files: string[];
  try {
    files = readdirSync(dirAbs)
      .filter((f) => /^s.*\.json$/i.test(f))
      .sort();
  } catch {
    console.log(`No scenarios found (directory ${dirAbs} does not exist).`);
    return { inserted: 0, skipped: 0, files: 0 };
  }

  if (files.length === 0) {
    console.log(`No scenarios found in ${dirAbs}.`);
    return { inserted: 0, skipped: 0, files: 0 };
  }

  let inserted = 0;
  let skipped = 0;

  for (const file of files) {
    const raw = readFileSync(resolve(dirAbs, file), "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      console.warn(`  ! ${file}: invalid JSON — skipped (${(err as Error).message})`);
      continue;
    }
    const scenario = scenarioSchema.safeParse(parsed);
    if (!scenario.success) {
      console.warn(`  ! ${file}: does not match scenario schema — skipped`);
      continue;
    }
    const erp = scenario.data.erp;

    if (getOrderByPoNumber(erp.po_number)) {
      console.log(`  = ${file}: ${erp.po_number} already seeded — skipped`);
      skipped += 1;
      continue;
    }

    const poId = insertPurchaseOrder({
      po_number: erp.po_number,
      supplier_name: erp.supplier_name,
      supplier_email: erp.supplier_email,
      order_date: erp.order_date,
      expected_delivery: erp.expected_delivery ?? null,
      currency: erp.currency ?? "EUR",
      status: "awaiting_confirmation",
    });
    for (const item of erp.items) {
      insertOrderItem({
        po_id: poId,
        line_no: item.line_no,
        sku: item.sku,
        description: item.description,
        dimensions: item.dimensions ?? null,
        quantity: item.quantity,
        unit: item.unit,
        unit_price: item.unit_price,
      });
    }
    insertOrderEvent(poId, "system", `PO created — ${erp.items.length} line(s), awaiting confirmation`);
    console.log(`  + ${file}: ${erp.po_number} (${erp.items.length} lines)`);
    inserted += 1;
  }

  console.log(`Seed complete: ${inserted} inserted, ${skipped} skipped, ${files.length} files.`);
  return { inserted, skipped, files: files.length };
}

function parseDirArg(): string {
  const idx = process.argv.indexOf("--dir");
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1];
  return "./scenarios";
}

// CLI entry point
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("seed.ts")) {
  loadDotEnv();
  seedFromDir(parseDirArg());
}
