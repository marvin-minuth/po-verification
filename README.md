# PO-Verify: purchase order confirmation matching

A supplier emails you a PDF order confirmation. Someone has to open it, find the
matching purchase order in the ERP, and check it line by line: right products,
right quantities, right dimensions, right prices. In a timber trading company
that happens dozens of times a day, and it is slow, boring, and easy to get
wrong on a busy afternoon.

PO-Verify does that check automatically. A confirmation lands in a shared
mailbox, an automation picks it up, Claude reads the PDF and compares it against
the open purchase order, and a set of deterministic rules decides the outcome.
Every processed confirmation lands in a central **Verification Center** in the
ERP, where each entry opens a compare view with the confirmation PDF, the ERP
order lines, and the AI verdicts side by side — everything checkable in one
place. If everything is consistent, the order is auto-confirmed. If anything
contradicts the order, it is flagged for review. Mail is only an attention ping
("something needs review") with a link into that compare view; it is no longer
the information carrier.

The interesting part is not the plumbing. It is the matching. ERP item data is
messy: descriptions are outdated, dimensions live inside free-text fields, and a
supplier may bill twelve 2.4 m boards as a single "28.8 lm" line. Field-by-field
comparison breaks on all of that. Reading the document the way a purchasing
clerk would does not. That is the story below.

> **Rebuilt from a client prototype. All data in this repository is synthetic.**
> The original was built for a lumber supplier on a different stack. This is a
> from-scratch rebuild with a fictional company, fictional suppliers, and
> generated PDFs, so it can be shown publicly.

---

## Architecture

Claude only ever *reads*. It extracts the PDF and reports, line by line, whether
each ordered item is present and consistent, with the evidence quoted from the
document. It never decides confirm-or-escalate. That decision is made by pure,
deterministic functions in `rules.ts` (quantity/price tolerances, escalation
priority, tolerated extras). That boundary is deliberate: the model does the
reading a human is bad at scaling, the rules do the judgment you want to be
predictable and auditable.

```
   Supplier                    Microsoft Graph
   (email + PDF)  ───────────►  shared mailbox po-inbox@…
                                       │
                                       │  poll every minute  /  check-inbox-now
                                       ▼
                        ┌──────────  trigger.dev tasks  ──────────┐
                        │   poll-inbox → process-confirmation      │
                        └────────────────────┬─────────────────────┘
                                             │
              ═══════════════ AI reads │ rules decide ═══════════════
                                             │
             Claude call 1        Claude call 2         rules.ts (pure)
             extract PDF   ─►     verify each      ─►   confirm | escalate
             (what it says)       ERP line             (deterministic)
                                             │
                                             │   REST over HTTP (X-API-Key)
                                             ▼
                              Mini-ERP  (Fastify + SQLite)
                                             │
                                     order status, verdicts,
                                     review queue, timeline
                                             │
                                             ▼
                        Web UI  ◄────── SSE ──────  live badge flips
                     (TimberCore ERP)              review money-shot
```

The trigger.dev tasks never touch the SQLite file directly. They talk to the ERP
over its REST API like any real integration would, which is also why the ERP can
run as its own process with its own web UI.

The result surfaces in the ERP's **Verification Center** (`/verifications`): one
row per processed confirmation — received time, supplier, matched PO, match
method, result badge, and a verdict summary — each opening a compare view (PDF
left; AI summary and the ERP lines with per-line verdicts right). This is the
single place a human checks anything, so the summary and review views can't
diverge. Mail is only a thin notification with a link into that view. The
auto-confirm mail is off by default (`NOTIFY_ON_CONFIRM`); escalations always
send a short ping.

![The compare view: PDF left, ERP verdicts right](docs/diagrams/ui-compare-view.png)

---

## The 7-step chain

![From a supplier PDF to a confirmed order](docs/diagrams/7-step-flow.png)

1. **Order recorded.** Purchasing enters the order in the ERP; it sits in
   `awaiting_confirmation`.
2. **Confirmation arrives.** The supplier emails an order confirmation PDF to the
   shared mailbox.
3. **Pickup.** A trigger.dev task polls the mailbox via Microsoft Graph, hands the
   PDF to the processor, and marks the mail as picked up.
4. **Match to a PO.** Claude extracts the confirmation. The processor finds the
   open purchase order by the quoted PO number, or, if the supplier omitted it,
   falls back to an LLM match against the open orders (only accepted at high
   confidence).
5. **Line-by-line verification.** Claude checks every ERP line against the
   confirmation, recalculating aggregate measures and quoting the evidence for
   each verdict.
6. **Auto-confirm.** If the deterministic rules find no contradiction, the order
   flips to `confirmed` and the confirmation appears in the Verification Center
   as `auto-confirmed`. No mail is sent by default (opt in with
   `NOTIFY_ON_CONFIRM=true` for a thin ping).
7. **Escalate.** Any mismatch, missing line, extra line, or price deviation opens
   a review-queue item and sends a thin notification mail — the 1-2 sentence
   rules summary plus a link to the Verification Center compare view
   (`/verifications/<id>`: PDF left, AI summary and ERP verdicts right, approve
   or reject inline). The review queue stays as the "needs attention" filter; its
   items open the same compare view.

---

## Why not field-by-field matching

The obvious approach is to extract the confirmation into structured fields and
compare them to the ERP fields one by one. It is the textbook approach, and on
real ERP data it falls apart.

Three things break it, all present in the fixtures:

- **Messy descriptions.** The ERP says
  `Oak plank grade AB - 25x150, L=3000 (old art. E-4471)`. The supplier's
  confirmation says `European Oak Plank 25 x 150 x 3000 mm, grade A/B, kiln
  dried`. Same product, completely different strings. A string comparison flags a
  mismatch that is not one.
- **Dimensions in the wrong place.** For some items the size is not in the
  `dimensions` field at all. It is buried in the description text. A field-by-field
  comparator reads an empty dimensions field and either fails or silently passes.
- **Aggregate measures.** The ERP has 12 pieces of a 2.4 m decking board. The
  confirmation shows one line, `28.8 lm total`, at a per-lineal-meter price. There
  is no piece count to compare against. You have to do arithmetic
  (12 × 2.4 m = 28.8 lm; 8.25 EUR/lm × 2.4 m = 19.80 EUR/pc) before the two lines
  even describe the same thing.

To make field-by-field work you would first have to clean up the entire ERP. That
was never going to happen.

So the tool reads the document the way a clerk does. A line **matches unless
something on the confirmation contradicts it**. Different wording, abbreviations,
reordered dimension figures, and old article numbers are fine. A `mismatch` is
reported only on an actual contradiction: wrong quantity, wrong dimensions, wrong
product, or a different unit price for the same item. When the model has to
interpret something (reword a description, derive a quantity, convert a unit) it
returns `match_with_notes` and shows its work. Aggregates are recalculated and the
calculation is stored as evidence.

Claude produces the reading. The rules produce the decision. That split is the
whole design.

![The rules decide. The model never does.](docs/diagrams/decision-logic.png)

---

## Scenario matrix

Seven fixtures cover the outcomes the demo has to show. Each is one seeded PO plus
one generated PDF plus an expected result. Deltas are deliberately large (10 vs.
12, +8 %) so the outcome is stable across runs.

| # | PO | Delta on the PDF vs. the ERP | Expected outcome |
|---|---|---|---|
| S1 | PO-2026-0141 | None; only supplier catalog wording | Auto-confirm, all `match` / `match_with_notes` |
| S2 | PO-2026-0142 | Heavily reworded descriptions; ERP dimensions only in the description text | Auto-confirm, `match_with_notes` |
| S3 | PO-2026-0143 | Aggregate: 12 × 2.4 m boards billed as one `28.8 lm total` line | Auto-confirm, `match_with_notes` with `calculation: "12 x 2.4 m = 28.8 lm"` |
| S4 | PO-2026-0144 | One line shows 10 pcs instead of the ordered 12 | Escalate, `line_mismatch` |
| S5 | PO-2026-0145 | One ERP line is missing from the confirmation | Escalate, `missing_line` |
| S6 | PO-2026-0146 | One unit price is +8 % (48.50 → 52.40) | Escalate, `line_mismatch` / `price_deviation` |
| S7 | PO-2026-0147 | PDF quotes `PO-2026-9999`, which does not exist, and matches no open PO clearly | Escalate, `unmatched_po` |

All seven pass live against the real Claude API with the expected outcome,
including the S3 aggregate case: the model recalculates the total and auto-confirms
with the calculation shown as evidence.

---

## Setup

### Environment

Copy `.env.example` to `.env` and fill in:

| Variable | What it is |
|---|---|
| `TRIGGER_SECRET_KEY` | Trigger.dev dev key for this project (do not reuse another project's ref) |
| `ANTHROPIC_API_KEY` | Anthropic API key |
| `CLAUDE_MODEL` | `claude-opus-4-8` (default) or `claude-sonnet-5` (cheaper) |
| `AZURE_TENANT_ID` / `AZURE_CLIENT_ID` / `AZURE_CLIENT_SECRET` | App-only Microsoft Graph credentials |
| `PO_MAILBOX` | Shared mailbox that receives supplier confirmations |
| `SUPPLIER_SENDER_USER_ID` | Licensed account the demo sends "as the supplier" from |
| `PURCHASING_EMAIL` | Recipient of the auto-confirm / escalation notifications |
| `NOTIFY_SENDER_USER_ID` | Optional sender for notification mails; defaults to `PO_MAILBOX` |
| `ERP_BASE_URL` | Mini-ERP URL, default `http://localhost:3000` |
| `ERP_API_KEY` | Shared secret for the ERP's `X-API-Key` gate |
| `ERP_DB_PATH` / `ERP_PDF_DIR` | SQLite path and incoming-PDF directory (gitignored) |

### Microsoft Graph (app-only)

The mailbox path uses the portfolio Azure app in app-only (client-credentials)
mode. It needs two **application** permissions with **admin consent**:

- `Mail.ReadWrite`: read the inbox, fetch attachments, mark mail as read/categorized.
- `Mail.Send`: send the auto-confirm and escalation notifications.

The confirmations land in a dedicated **shared mailbox**
(`po-inbox@minuth-automation.de`), which is licence-free. Optionally scope the app
to just that mailbox with an Exchange `New-ApplicationAccessPolicy` for
least-privilege.

---

## Demo runbook

The reliable, repeatable path (full loop over real mail):

```bash
npm run reset                              # seed S1..S7 into the ERP (server stopped)
npm run erp                                # terminal A: the mini-ERP + web UI on :3000
npm run dev                                # terminal B: the trigger.dev worker
npx tsx scripts/graph-spike.ts --send S3   # send the S3 confirmation "as the supplier"
npx tsx scripts/trigger-check-inbox.ts     # run check-inbox-now, poll until done
```

Open the ERP at `http://localhost:3000`, then open the **Verification Center**
(`/verifications`) — everything in one place: every processed confirmation with
its result badge, each row opening the PDF + ERP lines + AI verdicts compare
view. Watch the S3 order badge flip to `confirmed` live over SSE (the
verifications list updates live too). Swap `S3` for `S4` to see the escalation:
a review-queue item, a thin notification mail with a link, and the same compare
view with the mismatching line flagged and inline approve/reject. Mails are
notification-only now; the auto-confirm mail is off by default
(`NOTIFY_ON_CONFIRM`).

End to end over real mail (Graph pickup → Claude extract → PO match → line
verification → rules → ERP auto-confirm) runs in about 16 to 18 seconds per
document.

**Without the mail loop.** Two cheaper paths for development and CI:

```bash
npx tsx scripts/dry-run.ts S3     # full processor on the S3 fixture — real Claude, no Graph/mail
npx tsx scripts/sim-e2e.ts        # full processor + live ERP — faked model, no credentials at all
```

`sim-e2e.ts` drives the real processor against the running mini-ERP with an
injected model, so it checks the whole contract (REST, SSE, idempotency,
escalation) without spending a cent or needing any API keys.

### Idempotency

A re-polled mail cannot be processed twice. Three layers guard it: the
`idempotencyKey` on the trigger, a `UNIQUE` constraint on the Graph message id in
the database, and the mailbox read/category state. A duplicate short-circuits
before any second confirmation, review item, or notification mail. This is proven
live and by the offline sim.

---

## Cost per document

Each document costs two Claude calls: one to extract the PDF, one to verify it
against the PO. With Opus 4.8 that is roughly $0.10 to $0.20 per document. With
Sonnet 5 (set `CLAUDE_MODEL=claude-sonnet-5`) it is roughly $0.03 to $0.06. Both
models handle PDF input and structured output; Sonnet is the cost-optimized
choice, Opus the more thorough one.

---

## Repository layout

```
src/erp/            Fastify mini-ERP: REST API, SSR web UI, SQLite, SSE
src/trigger/        trigger.dev tasks + shared Graph/Claude/ERP clients + rules
scenarios/          S1..S7 fixtures (seed data + PDF spec + expected result)
fixtures/pdfs/      generated confirmation PDFs, committed for byte-identical takes
scripts/            reset, seed, generate PDFs, send, dry-run, sim, trigger helpers
docs/SPEC.md        the authoritative implementation spec
docs/case-study.md  the write-up behind the profile hook
docs/INTEGRATION-NOTES.md  what has been verified, and how
```
