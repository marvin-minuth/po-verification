# Integration Notes

Status of the PO-Verification showcase after the integration/verification pass.
Companion to `docs/SPEC.md` (the authoritative spec). Everything below was
validated **without any external API calls** — no Anthropic, no Microsoft Graph.

Last verified: 2026-07-14 (second pass: residual resume-idempotency + counter + max_tokens).

---

## 1. What was verified

### 1a. Adversarial contract / spec review (all green)

Compared SPEC §5/§7/§8/§10 against the implementation, field by field:

- **REST contract (SPEC §5)** — `src/erp/routes/api.ts` ↔ `src/trigger/shared/erp-client.ts`
  ↔ `src/trigger/shared/types.ts`: every route, body shape, status code and the
  `X-API-Key` gate match. The auth hook (`src/erp/server.ts`) protects `/api/*`
  except `/api/events`; UI routes (`/`, `/orders/*`, `/review/*`, `/files/*`) and
  the SSE stream are unauthenticated, as specified. `POST /api/confirmations`
  returns `201 {id}` / `409 {id}` on the `graph_message_id` UNIQUE. The 409 path
  in the client returns a typed `{duplicate,id}` instead of throwing.
- **Processor algorithm (SPEC §8.4)** — `src/trigger/po-verification/process-confirmation.ts`:
  all branches present and correct — no-PDF skip, 409 duplicate/continuation
  (loads the existing row and continues **only if `processed_at IS NULL`**),
  not-a-confirmation escalation, unmatched-PO escalation (direct PO lookup →
  LLM fallback with `confidence === "high"` gate), confirm path, escalate path,
  `markMail` categories (`picked-up`/`processed`/`skipped`), and the §12 mail
  templates (light HTML, teal accent, confirm table vs. escalation red rows).
- **Decision rules (SPEC §8.5)** — `rules.ts`: priority
  `missing → mismatch → extra → price → low_confidence`, `TOLERATED_EXTRAS`
  (pallet/packaging/deposit), `PRICE_TOLERANCE = 1 %`. Covered by
  `scripts/test-rules.ts` (12/12).
- **Graph (SPEC §7)** — `graph.ts`: `$filter`/`$select` URL-encoded, attachment
  filter checks `@odata.type === "#microsoft.graph.fileAttachment"` + PDF
  content-type/extension, `sendMail` uses the `fileAttachment` shape, `markMail`
  PATCHes `{isRead:true, categories:[…]}`.
- **Claude (SPEC §9/§10)** — `claude.ts` + `prompts.ts`: no `temperature`/`top_p`/
  `top_k` sent, `thinking: {type:"adaptive"}`, **document block before the text
  block**, `output_config.format = json_schema`, first `text` block parsed +
  Zod-validated, `stop_reason` `max_tokens`/`refusal` → throw. All JSON schemas
  use `additionalProperties:false` with every field `required`. The line-coverage
  plausibility check (`assertLineCoverage`) runs inside `verify()`.
- **UI (SPEC §6)** — `ui.ts` + `public/style.css` + `public/app.js`: verdict
  badges (match=teal, notes=amber-outline, mismatch/missing=red), the review
  money-shot (PDF `<iframe>` left, verdicts right, unmatched → "No matching
  purchase order found"), and the SSE wiring (`order.updated` swaps the badge +
  reloads the detail page after 800 ms; `review.created` bumps the nav counter).

Two real bugs were found and fixed in this pass (see §3).

### 1b. Simulated end-to-end (27/27 assertions, live server, faked Claude)

`scripts/sim-e2e.ts` drives `processConfirmationCore()` in dry-run mode against a
**live ERP server**, injecting hand-crafted extraction/verification objects that
mirror `scenarios/S3.json` (aggregate-line auto-confirm) and `S4.json` (quantity
mismatch). Results are verified **only over the ERP's HTTP surface** (REST JSON +
the SSR order page) — never by reading SQLite directly. `sendMails:false` +
injected Claude ⇒ zero external calls.

| Group | Assertions |
|---|---|
| **(a) S3 happy path** | core result `auto_confirmed`; order `confirmed`; an `ai` order_event exists; exactly one confirmation with `overall_result=auto_confirmed` and `processed_at` set; order page renders the aggregate calculation (`28.8 lm`) and a `match (notes)` badge; no review item created. |
| **(b) S4 mismatch** | core result `escalated`, reason `line_mismatch`; order `needs_review`; exactly one open review item with reason `line_mismatch`; **SSE `order.updated(needs_review)` and `review.created` both fired**. |
| **(c) duplicate (re-run same message id)** | re-run short-circuits (`skipped_duplicate`, same confirmation id); still exactly one confirmation per order; statuses unchanged; **no second review item**. |
| **(d) 409-continuation** | reset `processed_at` to NULL via the REST PATCH, re-run: processor **resumes** (escalates again, not skipped); still exactly one confirmation and **exactly one open review** (idempotent escalate — Fix 2); **exactly one `Escalated for review` order_event** on the PO (no duplicate timeline row — Fix 3); and the **notification-mail intent count stays 1** across first run + duplicate + resume (no re-notify — Fix 3). Mail intents are observed via the new `onMailIntent` core hook (fires after the transition gate, independent of `sendMails`). |

Reproduce:

```bash
npm run reset      # server must be stopped
npm run erp        # keep running in another terminal
npx tsx scripts/sim-e2e.ts
```

`scripts/sim-e2e.ts` is kept (not throwaway): it is the only way to exercise the
full processor + ERP wiring without credentials, and it is a useful regression
guard for the contract.

---

## 2. Deliberate deviations from SPEC.md

1. **`GET /api/confirmations/:id`** (not in the §5 route table). Required by the
   §8.4 continuation path to load the existing confirmation and inspect
   `processed_at`. Read-only, `X-API-Key`-gated. *(Added in `13ffc8a`.)*
2. **`POST /api/confirmations/:id/escalate-unmatched`** — explicitly sanctioned by
   the SPEC §8.4 footnote (the `*` note prescribes exactly this route); it is just
   not repeated in the §5 table. Inserts a `review_queue` row with `po_id NULL` +
   emits `review.created`.
3. **`match_results` write contract uses `erpLineNo`** — the `POST
   /api/confirmations/:id/results` body sends `{erpLineNo, verdict, …}` (null =
   extra line); the server resolves `order_item_id` from `po_id + erpLineNo`. This
   is the concrete shape behind the SPEC's abstract `MatchResultInput[]`. *(`13ffc8a`.)*
4. **`saveResults` idempotency** — delete-then-insert per `confirmation_id` (SPEC
   only said "bulk-insert"). Makes retries / 409-continuation safe. *(`13ffc8a`.)*
5. **`NOTIFY_SENDER_USER_ID` env** — optional sender override for notification
   mails, defaults to `PO_MAILBOX`. Not in the original `.env.example` body.
   *(`13ffc8a`.)*
6. **`review_queue` idempotency (this pass, Fix 2)** — `escalateOrder` /
   `escalateUnmatched` now delete any prior review row for the same
   `confirmation_id` before inserting, mirroring `saveResults`. Beyond the SPEC,
   but consistent with its idempotency intent (§8.4).
7. **Lazy `PO_MAILBOX` (this pass, Fix 1)** — the processor core no longer reads
   `PO_MAILBOX` eagerly, so the offline dry-run/sim path works without Graph
   credentials. No behavioural change for real runs.
8. **`transitioned` on confirm/escalate responses (this pass, Fix 3)** —
   additive field on three responses:
   `POST /api/orders/:id/confirm` → `{ok, transitioned}`,
   `POST /api/orders/:id/escalate` → `{ok, reviewId, transitioned}`,
   `POST /api/confirmations/:id/escalate-unmatched` → `{ok, reviewId, transitioned}`.
   `transitioned` is `true` only when the call actually performed the status
   transition for the first time; a 409-continuation resume (SPEC §8.4) re-runs
   step 8 and gets `false`. The processor uses it to skip the (already-sent)
   notification mail and `db.ts` uses the same signal to skip the duplicate
   `order_events` insert. Existing fields are unchanged, so it is backward
   compatible. Mirrored through `erp-client.ts`.
9. **`review.resolved` SSE event (this pass, Fix 4)** — SPEC §5/§6 list only
   `order.updated` / `review.created` / `confirmation.processed`. The nav
   "Review Queue" open-counter bumped up on `review.created` but never came
   down. `POST /api/review/:id/resolve` now also emits `review.resolved
   {reviewId}` and `public/app.js` decrements the counter (floored at 0).
10. **`claude.ts` `max_tokens: 16000` (this pass, Fix 5)** — SPEC §9 specifies
    `8000`. Raised to `16000` because `thinking:{type:"adaptive"}` tokens count
    against `max_tokens`; the verification call (Call 2, the heaviest) could hit
    `stop_reason:"max_tokens"` → thrown error → dead video take (dev retries are
    off). No new sampling params were added (`temperature`/`top_p`/`top_k` still
    absent — they 400 on Opus 4.8 / Sonnet 5). The request otherwise matches
    SPEC §9.

---

## 3. Bugs fixed in this pass

- **Fix 1 — eager `PO_MAILBOX` broke the offline dry-run path.**
  `process-confirmation.ts` read `systemMailbox()` (→ `getEnv("PO_MAILBOX")`, which
  throws when unset) at the top of `processConfirmationCore`, before the dry-run
  branch. `scripts/dry-run.ts` documents needing only ERP + Anthropic (no Graph),
  so this crashed every offline run. Now the mailbox is resolved lazily inside the
  non-dry branch; every other use is guarded by `realMessageId` (non-null only on
  real runs).
- **Fix 2 — duplicate review item on a 409-continuation.** `saveResults` was
  idempotent, but `escalateOrder`/`escalateUnmatched` always `INSERT`ed a new
  `review_queue` row. If a run created the confirmation and escalated but crashed
  before setting `processed_at`, the Trigger.dev retry re-entered via the
  409-continuation (`processed_at IS NULL`) and produced a **second open review
  item** for the same confirmation. Now both functions delete prior rows for the
  `confirmation_id` first (verified by sim block (d)).

### Second pass (residual findings)

- **Fix 3 — residual 409-continuation non-idempotency: duplicate order_event +
  re-sent mail.** With the review row already deduped (Fix 2), a resume still
  (a) `INSERT`ed a **second identical `order_events` row** via
  `confirmOrder`/`escalateOrder`, and (b) **re-sent the notification mail** (mail
  is sent in step 8, before `processed_at` is set in step 9). Fix: `confirmOrder`
  / `escalateOrder` / `escalateUnmatched` in `db.ts` are now **transition-aware**
  — they detect whether this confirmation already produced the target state
  (order already `confirmed`; or a `review_queue` row for this `confirmation_id`
  already exists) and gate the `order_events` insert on that, returning
  `transitioned:boolean` through the REST responses and `erp-client.ts`. The
  processor sends the notification mail only when `transitioned === true`.
  Verified by sim block (d) (one escalation event; one mail intent across first
  run + duplicate + resume).
- **Fix 4 — nav Review-Queue counter never decremented.** The counter bumped up
  on `review.created` but had no inverse. `POST /api/review/:id/resolve` now
  emits `review.resolved`; `public/app.js` decrements (floored at 0).
- **Fix 5 — verification call could truncate.** `claude.ts` sent
  `max_tokens:8000` with `thinking:{type:"adaptive"}`; thinking tokens count
  against `max_tokens`, so Call 2 could hit `stop_reason:"max_tokens"` → throw →
  dead take. Raised to `16000` (no other sampling params added).

`npx tsc --noEmit`, `npx tsx scripts/test-rules.ts` (12/12) and
`npx tsx scripts/check-scenarios.ts` remain green after all fixes.

---

## 4. Known limitations (not defects — untested surfaces without credentials)

- **`claude.ts` is not exercised.** The sim injects a fake `ClaudeImpl`, so the
  real Anthropic wrapper (request build, `output_config` handling, text-block
  parsing, `assertLineCoverage`) is validated only at the first live run. The
  request shape matches SPEC §9, but the live API's acceptance of
  `output_config.format` + `thinking:{type:"adaptive"}` and the location of the
  JSON in the response has not been confirmed against the running API in this
  pass. If the first `dry-run S3` errors on the request or on "no text block",
  re-check `claude.ts` against current Anthropic API docs (see the `claude-api`
  skill) before blaming the prompt.
- **`graph.ts` is not exercised** (no Azure creds). `listUnprocessedMails` /
  `getPdfAttachment` / `markMail` / `sendEmail` are validated only by the live
  `send-scenario` + `check-inbox-now` path.
- **The Trigger.dev task wrapper** (`processOrderConfirmation`) was not run under a
  real worker; only the extracted `processConfirmationCore` was. The
  `idempotencyKey: messageId` guard at the Trigger.dev layer (the third
  idempotency layer, SPEC §7) is therefore untested here — the DB UNIQUE +
  409-continuation layers ARE tested.
- **Windows file lock on reset.** `data/erp.sqlite` is opened in WAL mode, so
  `npm run reset` must run with the ERP server fully stopped; after stopping the
  server, give the node process a moment to release the file handle or `rmSync`
  can hit `EPERM`.

---

## 5. Remaining M0 blockers (SPEC §3 / §14 — do before the first live run)

| # | Blocker | State |
|---|---|---|
| 1 | `ANTHROPIC_API_KEY` valid + funded | Key now present in `.env`; confirm it is live and has credit. |
| 2 | Azure app: **Application** permission `Mail.ReadWrite` + **admin consent** (app likely has only `Mail.Send`) | Pending. `AZURE_TENANT_ID` / `CLIENT_ID` / `CLIENT_SECRET` still empty in `.env`. |
| 3 | Shared mailbox `po-inbox@minuth-automation.de` created (M365) + `SUPPLIER_SENDER_USER_ID` (a licensed mailbox for `send-scenario`) | Pending. |
| 4 | **New** Trigger.dev project: set `TRIGGER_SECRET_KEY` (dev) and replace `project: "proj_REPLACE_ME"` in `trigger.config.ts` | Pending. |
| 5 | Graph spike (SPEC §3.5): list a manually-sent test mail + save its PDF attachment before trusting the inbox path | Pending. |

---

## 6. First live run — exact commands

**Offline validation (no credentials, safe to run anytime):**

```bash
npm install                       # if node_modules missing
npm run reset                     # seeds S1..S7 (server stopped)
npm run erp                       # terminal A — keep running
npx tsx scripts/sim-e2e.ts        # terminal B — 27/27, faked Claude, no external calls
```

**First live single-scenario run (real Anthropic, no Graph):**

```bash
npm run reset
npm run erp                       # terminal A
npx tsx scripts/dry-run.ts S3     # terminal B — real Claude extract+verify, no mail
# add --send to also send the confirm/escalation mail (needs Graph creds)
```

**Full live demo path (needs Graph + Trigger.dev, blockers §5):**

```bash
npm run reset
npm run dev                       # trigger.dev worker (cron is scenery; use the button)
npm run send S3                   # sends the S3 PDF as a supplier mail via Graph
# then trigger check-inbox-now (Trigger.dev dashboard button or the _demo_trigger pattern)
```

Regression before recording (SPEC §16): `npm run reset`, then for each S1..S7
`npx tsx scripts/dry-run.ts S<n>` and check against `scenarios/expected.md`.
