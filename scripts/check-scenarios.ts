// Validate scenarios/S*.json for internal consistency before they are seeded,
// rendered to PDF or sent. Pure static check — does not touch the ERP, Graph
// or Claude. Run: npx tsx scripts/check-scenarios.ts
//
// Checks (fatal, exit code 1 on failure):
//   - required fields present (id, template, erp.*, pdf.*, mail.*, expected.*)
//   - pdf line_total = quantity x unit_price (+/- 0.01)
//   - pdf net_total = sum(line_total) (+/- 0.01)
//   - erp.po_number unique across all scenario files
//   - erp.items[].line_no gapless starting at 1
//   - expected block present
//
// Plus a few non-fatal warnings (e.g. ERP vs PDF net total drift on a
// scenario whose `expected.overall` is "auto_confirmed", where the two
// should normally match).

import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(process.cwd());
const SCENARIOS_DIR = join(ROOT, "scenarios");
const TOLERANCE = 0.01;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

interface Issue {
  scenario: string;
  message: string;
}

function loadScenarioFiles(): { file: string; data: Json }[] {
  let files: string[];
  try {
    files = readdirSync(SCENARIOS_DIR).filter((f) => /^S\d+\.json$/.test(f)).sort();
  } catch {
    console.error(`No scenarios directory found at ${SCENARIOS_DIR}`);
    process.exit(1);
  }
  if (files.length === 0) {
    console.error(`No S*.json files found in ${SCENARIOS_DIR}`);
    process.exit(1);
  }
  return files.map((file) => {
    const raw = readFileSync(join(SCENARIOS_DIR, file), "utf8");
    let data: Json;
    try {
      data = JSON.parse(raw);
    } catch (err) {
      console.error(`${file}: invalid JSON — ${(err as Error).message}`);
      process.exit(1);
    }
    return { file, data: data! };
  });
}

/** Push an error if `path` (dot notation) is missing on `obj`. `allowNull`
 *  permits the field to exist and be explicitly null (e.g. dimensions,
 *  customer_po). */
function requireField(errors: Issue[], scenario: string, obj: Json, path: string, allowNull = false): void {
  const parts = path.split(".");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let cur: any = obj;
  for (const p of parts) {
    if (cur === undefined || cur === null || typeof cur !== "object" || !(p in cur)) {
      errors.push({ scenario, message: `missing required field '${path}'` });
      return;
    }
    cur = cur[p];
  }
  if (cur === undefined) {
    errors.push({ scenario, message: `required field '${path}' is undefined` });
  } else if (cur === null && !allowNull) {
    errors.push({ scenario, message: `required field '${path}' is null (not allowed here)` });
  }
}

function approxEqual(a: number, b: number, tol = TOLERANCE): boolean {
  return Math.abs(a - b) <= tol;
}

function main(): void {
  const scenarios = loadScenarioFiles();
  const errors: Issue[] = [];
  const warnings: Issue[] = [];
  const poFiles = new Map<string, string[]>();

  for (const { file, data } of scenarios) {
    const id: string = data.id ?? file;

    // --- required fields -----------------------------------------------
    requireField(errors, id, data, "id");
    requireField(errors, id, data, "template");
    requireField(errors, id, data, "erp.po_number");
    requireField(errors, id, data, "erp.supplier_name");
    requireField(errors, id, data, "erp.supplier_email");
    requireField(errors, id, data, "erp.order_date");
    requireField(errors, id, data, "erp.items");
    requireField(errors, id, data, "pdf.confirmation_no");
    requireField(errors, id, data, "pdf.date");
    requireField(errors, id, data, "pdf.customer_po", true);
    requireField(errors, id, data, "pdf.lines");
    requireField(errors, id, data, "pdf.net_total");
    requireField(errors, id, data, "mail.subject");
    requireField(errors, id, data, "mail.body");
    requireField(errors, id, data, "expected.overall");
    requireField(errors, id, data, "expected.line_verdicts");

    // --- po_number uniqueness -------------------------------------------
    const po = data.erp?.po_number;
    if (typeof po === "string") {
      const list = poFiles.get(po) ?? [];
      list.push(file);
      poFiles.set(po, list);
    }

    // --- erp.items: required fields + gapless line_no --------------------
    const items: Json[] = Array.isArray(data.erp?.items) ? data.erp.items : [];
    for (const it of items) {
      for (const f of ["line_no", "sku", "description", "quantity", "unit", "unit_price"]) {
        if (it[f] === undefined) {
          errors.push({ scenario: id, message: `erp item (line_no=${it.line_no ?? "?"}) missing field '${f}'` });
        }
      }
      if (!("dimensions" in it)) {
        errors.push({ scenario: id, message: `erp item (line_no=${it.line_no ?? "?"}) missing field 'dimensions' (must be present, null allowed)` });
      }
    }
    const lineNos = items.map((it) => it.line_no).filter((n) => typeof n === "number").sort((a, b) => a - b);
    lineNos.forEach((n, idx) => {
      if (n !== idx + 1) {
        errors.push({ scenario: id, message: `erp.items.line_no not gapless starting at 1 (got ${JSON.stringify(lineNos)})` });
      }
    });

    // --- pdf.lines: required fields + arithmetic -------------------------
    const lines: Json[] = Array.isArray(data.pdf?.lines) ? data.pdf.lines : [];
    let sumLineTotals = 0;
    lines.forEach((l, i) => {
      for (const f of ["description", "quantity", "unit", "unit_price", "line_total"]) {
        if (l[f] === undefined) errors.push({ scenario: id, message: `pdf.lines[${i}] missing field '${f}'` });
      }
      if (typeof l.quantity === "number" && typeof l.unit_price === "number" && typeof l.line_total === "number") {
        const expectedTotal = l.quantity * l.unit_price;
        if (!approxEqual(expectedTotal, l.line_total)) {
          errors.push({
            scenario: id,
            message: `pdf.lines[${i}] arithmetic mismatch: ${l.quantity} x ${l.unit_price} = ${expectedTotal.toFixed(2)}, but line_total=${l.line_total}`,
          });
        }
        sumLineTotals += l.line_total;
      }
    });
    if (typeof data.pdf?.net_total === "number") {
      if (!approxEqual(sumLineTotals, data.pdf.net_total)) {
        errors.push({
          scenario: id,
          message: `pdf.net_total mismatch: sum(line_total)=${sumLineTotals.toFixed(2)}, declared net_total=${data.pdf.net_total}`,
        });
      }
    }

    // --- informational: ERP net vs PDF net for auto_confirmed scenarios --
    const erpSum = items.reduce(
      (acc, it) => (typeof it.quantity === "number" && typeof it.unit_price === "number" ? acc + it.quantity * it.unit_price : acc),
      0,
    );
    if (data.expected?.overall === "auto_confirmed" && typeof data.pdf?.net_total === "number") {
      if (!approxEqual(erpSum, data.pdf.net_total, 0.02)) {
        warnings.push({
          scenario: id,
          message: `expected.overall is 'auto_confirmed' but ERP net (${erpSum.toFixed(2)}) != PDF net (${data.pdf.net_total.toFixed(2)}) — check for unintended value drift`,
        });
      }
    }
  }

  for (const [po, files] of poFiles) {
    if (files.length > 1) {
      errors.push({ scenario: files.join(", "), message: `duplicate po_number '${po}' used in multiple scenario files` });
    }
  }

  console.log(`Checked ${scenarios.length} scenario file(s): ${scenarios.map((s) => s.file).join(", ")}\n`);

  if (warnings.length) {
    console.log(`Warnings (${warnings.length}):`);
    for (const w of warnings) console.log(`  [${w.scenario}] ${w.message}`);
    console.log("");
  }

  if (errors.length) {
    console.log(`FAILED — ${errors.length} error(s):`);
    for (const e of errors) console.log(`  [${e.scenario}] ${e.message}`);
    process.exit(1);
  }

  console.log(`OK — all ${scenarios.length} scenarios valid.`);
}

main();
