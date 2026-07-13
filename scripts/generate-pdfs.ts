// Render scenarios/S*.json + templates/<template>.html to fixtures/pdfs/<id>.pdf
// via Edge headless (no PDF library — see SPEC §11.4), then regenerate
// scenarios/expected.md (the regression checklist for the manual demo run).
//
// Run: npx tsx scripts/generate-pdfs.ts

import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

const ROOT = resolve(process.cwd());
const SCENARIOS_DIR = join(ROOT, "scenarios");
const TEMPLATES_DIR = join(ROOT, "templates");
const OUT_DIR = join(ROOT, "fixtures", "pdfs");

const EDGE_CANDIDATES = [
  String.raw`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`,
  String.raw`C:\Program Files\Microsoft\Edge\Application\msedge.exe`,
];

interface PdfLine {
  description: string;
  quantity: number;
  unit: string;
  unit_price: number;
  line_total: number;
}

interface Scenario {
  id: string;
  template: string;
  erp: {
    po_number: string;
    supplier_name: string;
    supplier_email: string;
    order_date: string;
    items: {
      line_no: number;
      sku: string;
      description: string;
      dimensions: string | null;
      quantity: number;
      unit: string;
      unit_price: number;
    }[];
  };
  pdf: {
    confirmation_no: string;
    date: string;
    customer_po: string | null;
    lines: PdfLine[];
    net_total: number;
  };
  mail: { subject: string; body: string };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  expected: Record<string, any>;
}

function findEdge(): string {
  for (const candidate of EDGE_CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `msedge.exe not found. Checked:\n  ${EDGE_CANDIDATES.join("\n  ")}\nInstall Microsoft Edge or adjust EDGE_CANDIDATES in scripts/generate-pdfs.ts.`,
  );
}

function loadScenarios(): Scenario[] {
  const files = readdirSync(SCENARIOS_DIR).filter((f) => /^S\d+\.json$/.test(f)).sort();
  if (files.length === 0) {
    throw new Error(`No S*.json files found in ${SCENARIOS_DIR}`);
  }
  return files.map((f) => JSON.parse(readFileSync(join(SCENARIOS_DIR, f), "utf8")) as Scenario);
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtMoney(n: number): string {
  return n.toFixed(2);
}

function fmtQty(n: number): string {
  return Number.isInteger(n) ? n.toFixed(0) : String(n);
}

function renderLineRows(lines: PdfLine[]): string {
  return lines
    .map(
      (l, i) => `      <tr>
        <td class="pos">${i + 1}</td>
        <td class="desc">${escapeHtml(l.description)}</td>
        <td class="qty">${fmtQty(l.quantity)}</td>
        <td class="unit">${escapeHtml(l.unit)}</td>
        <td class="price">${fmtMoney(l.unit_price)}</td>
        <td class="total">${fmtMoney(l.line_total)}</td>
      </tr>`,
    )
    .join("\n");
}

/** Fill a template with a scenario's dynamic fields. The "Your order: ..."
 *  block is wrapped in CUSTOMER_PO_START/END markers so it can be dropped
 *  entirely for scenarios where the confirmation carries no PO reference
 *  (not used by S1-S7, kept for later llm_fallback scenarios). */
function renderTemplate(templateHtml: string, scenario: Scenario): string {
  const vat = Math.round(scenario.pdf.net_total * 0.19 * 100) / 100;
  const gross = Math.round((scenario.pdf.net_total + vat) * 100) / 100;

  let html = templateHtml;

  html = html.replace(/<!-- CUSTOMER_PO_START -->([\s\S]*?)<!-- CUSTOMER_PO_END -->/, (_match, inner: string) => {
    if (scenario.pdf.customer_po === null || scenario.pdf.customer_po === undefined) return "";
    return inner.replace(/\{\{customer_po\}\}/g, escapeHtml(scenario.pdf.customer_po));
  });

  html = html.replace("<!-- LINES -->", renderLineRows(scenario.pdf.lines));

  const replacements: Record<string, string> = {
    confirmation_no: scenario.pdf.confirmation_no,
    date: scenario.pdf.date,
    net_total: fmtMoney(scenario.pdf.net_total),
    vat_amount: fmtMoney(vat),
    gross_total: fmtMoney(gross),
  };
  for (const [key, value] of Object.entries(replacements)) {
    html = html.replaceAll(`{{${key}}}`, escapeHtml(value));
  }

  const leftover = html.match(/\{\{[a-zA-Z_]+\}\}/g);
  if (leftover) {
    throw new Error(`${scenario.id}: unresolved placeholders left in rendered HTML: ${leftover.join(", ")}`);
  }

  return html;
}

function renderToPdf(html: string, outPath: string, edgePath: string): void {
  const tmpFile = join(tmpdir(), `po-verify-${randomUUID()}.html`);
  writeFileSync(tmpFile, html, "utf8");
  const fileUrl = "file:///" + tmpFile.replace(/\\/g, "/");
  try {
    execFileSync(
      edgePath,
      [
        "--headless",
        "--disable-gpu",
        "--no-pdf-header-footer",
        "--virtual-time-budget=5000",
        `--print-to-pdf=${outPath}`,
        fileUrl,
      ],
      { stdio: "inherit" },
    );
  } finally {
    // Leave the temp file in place only on failure would need extra plumbing;
    // simplest robust behavior is to always clean up — errors above already
    // threw before reaching here on hard failures, so this only runs after a
    // (successful or thrown) attempt.
    try {
      unlinkSync(tmpFile);
    } catch {
      // ignore cleanup failure
    }
  }
}

function escapeMd(s: string): string {
  return s.replace(/\|/g, "\\|");
}

function buildExpectedMarkdown(scenarios: Scenario[]): string {
  const rows = scenarios.map((s) => {
    const exp = s.expected;
    const overall = exp?.overall ?? "?";
    const reviewReason = exp?.review_reason ? ` (${exp.review_reason})` : "";
    const delta = exp?.delta ?? "";
    return `| ${s.id} | ${s.erp.po_number} | ${escapeMd(delta)} | ${overall}${reviewReason} | ☐ |`;
  });

  const lineDetailBlocks = scenarios.map((s) => {
    const exp = s.expected;
    const verdictLines = Object.entries(exp?.line_verdicts ?? {}).map(
      ([lineNo, verdict]) => `- Line ${lineNo}: ${verdict}`,
    );
    const body = verdictLines.length ? verdictLines.join("\n") : "- (no ERP line verified — see delta above)";
    return `### ${s.id} — ${s.erp.po_number}\n\n${body}`;
  });

  const notesBlocks = scenarios
    .filter((s) => Array.isArray(s.expected?.notes) && s.expected.notes.length > 0)
    .map((s) => {
      const bullets = (s.expected.notes as string[]).map((n) => `- ${n}`).join("\n");
      return `### ${s.id}\n\n${bullets}`;
    });

  return [
    "# Scenario Regression Checklist",
    "",
    "Generated by `scripts/generate-pdfs.ts` — do not edit by hand. Edit the `expected` block in `scenarios/S*.json` and re-run `npm run pdfs`.",
    "",
    "Run: `npm run reset` -> for each scenario `npx tsx scripts/send-scenario.ts S<n>` -> trigger `check-inbox-now` -> tick off below against the ERP UI (status, verdicts, review_queue reason) and the received mail.",
    "",
    "| Scenario | PO | Delta (PDF vs ERP) | Expected result | Checked |",
    "|---|---|---|---|---|",
    ...rows,
    "",
    "## Line-level detail",
    "",
    ...lineDetailBlocks.flatMap((b) => [b, ""]),
    "## Deviations from spec / design notes",
    "",
    notesBlocks.length ? notesBlocks.join("\n\n") : "_None._",
    "",
  ].join("\n");
}

function main(): void {
  mkdirSync(OUT_DIR, { recursive: true });
  const edgePath = findEdge();
  console.log(`Using Edge: ${edgePath}`);

  const scenarios = loadScenarios();
  for (const scenario of scenarios) {
    const templatePath = join(TEMPLATES_DIR, `${scenario.template}.html`);
    if (!existsSync(templatePath)) {
      throw new Error(`${scenario.id}: template '${scenario.template}' not found at ${templatePath}`);
    }
    const templateHtml = readFileSync(templatePath, "utf8");
    const rendered = renderTemplate(templateHtml, scenario);
    const outPath = join(OUT_DIR, `${scenario.id}.pdf`);
    console.log(`Rendering ${scenario.id} (${scenario.template}) -> ${outPath}`);
    renderToPdf(rendered, outPath, edgePath);
  }

  const md = buildExpectedMarkdown(scenarios);
  writeFileSync(join(SCENARIOS_DIR, "expected.md"), md, "utf8");

  console.log(`\nDone: ${scenarios.length} PDF(s) in ${OUT_DIR}, scenarios/expected.md regenerated.`);
}

main();
