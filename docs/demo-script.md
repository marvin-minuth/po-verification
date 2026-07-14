# Demo video script (3-4 min)

Supersedes SPEC §13.3. Updated 2026-07-14 for the Verification Center product
change: the story ends in the compare view, not in a mailbox. Auto-confirm sends
no mail (default); escalation sends a thin ping with a link.

Target: Upwork portfolio asset 6 + LinkedIn build-in-public clip. Screen recording
with voiceover (EN). Keep the pace brisk; the processing gap (~16-18 s per
document) is covered by the trigger.dev live logs.

---

## Pre-flight checklist (not filmed)

1. Stop the ERP server if running, then `npm run reset` (WAL lock: server must be
   fully stopped). DB is now seeded with S1-S7, all `awaiting confirmation`.
2. Clean the mailboxes for the take: mark everything in `po-inbox@` as read;
   tidy the purchasing inbox so the escalation ping will be the newest mail.
3. `.env`: `NOTIFY_ON_CONFIRM` unset or `false` (default) — the "no mail on
   auto-confirm" line in the narration depends on it.
4. Terminal A: `npm run erp` · Terminal B: `npm run dev` (wait for
   "Local worker ready") · Terminal C: prepared commands (see scenes).
5. Browser tabs, in order: ① `http://localhost:3000/verifications`
   ② `http://localhost:3000/` (orders) ③ Outlook Web `po-inbox@` (inbox)
   ④ Outlook Web purchasing inbox ⑤ trigger.dev dashboard (runs view).
6. Recording setup via cam-setup / OBS; hide bookmarks bar, close noisy apps,
   1080p+, dark OS theme (matches the UI).
7. **Timing note:** the cron (`po-poll-inbox`) fires every minute while the dev
   CLI runs. To keep takes deterministic, send the scenario mail and run
   `trigger-check-inbox` immediately (inside the same minute). If the cron beats
   you to it, the demo still works — the badge just flips "on its own"; adapt
   the narration ("the poller caught it before I could even trigger it").
8. Rehearsal rule (SPEC M5): two full takes with `npm run reset` in between must
   behave identically before recording for real.

---

## Scene 1 — The problem in the data (~20 s)

**Screen:** tab ② orders list → click `PO-2026-0143` → point at the item rows.

**Show:** messy description `Oak plank grade AB - 25x150, L=3000 (old art. E-4471)`
on another PO if preferred; on 0143 point at `Larch decking board, smooth`,
12 pcs, 2.4 m — dimensions partly in the description text, not the fields.

**Say (draft):**
> "This is a purchasing system for a timber merchant. Orders go out, suppliers
> send back PDF confirmations, and someone checks them line by line. The ERP
> data is messy — outdated descriptions, dimensions buried in text. That's what
> makes this hard to automate the textbook way."

## Scene 2 — A confirmation arrives (~25 s)

**Screen:** terminal C: `npx tsx scripts/send-scenario.ts S3` → tab ③ po-inbox,
open the mail, open the PDF attachment briefly.

**Show:** the supplier PDF has ONE line for the decking: `28.8 lm total` at a
per-lm price. No piece count anywhere.

**Say:**
> "A confirmation comes in for that order. Look at the decking line: the ERP
> ordered twelve 2.4-meter boards. The supplier confirms one line — 28.8 linear
> meters. Different unit, different price basis, different wording. A
> field-by-field comparison has nothing to compare."

## Scene 3 — The run (~30 s)

**Screen:** terminal C: `npx tsx scripts/trigger-check-inbox.ts` → switch to
tab ⑤ trigger.dev run logs (extract → match → verify → decide) → tab ② orders
list already open: the `PO-2026-0143` badge flips to `confirmed` live (SSE, no
reload).

**Say:**
> "A scheduled task polls the mailbox every minute — I'm triggering it manually
> so we don't wait. It pulls the PDF, Claude reads it against the ERP order,
> and a set of deterministic rules makes the call. The model reads. The rules
> decide. Sixteen seconds later: confirmed. No human touched it."

## Scene 4 — The proof (~30 s)

**Screen:** tab ① Verification Center: new row `auto-confirmed · 3/3 verified`
→ click it → compare view: PDF left, verdicts right → expand line 1 details.

**Show:** the calculation string: `12 x 2.4 m = 28.8 lm` (+ price conversion).

**Say:**
> "Every processed confirmation lands here, in the Verification Center. PDF on
> the left, ERP lines and the AI's verdicts on the right. And here's the part I
> like: it did the math. Twelve boards times 2.4 meters is 28.8 linear meters —
> matches, evidence quoted, auto-confirmed. No summary email to dig through;
> the proof lives where the data lives."

## Scene 5 — The mismatch (~45 s)

**Screen:** terminal C: `npx tsx scripts/send-scenario.ts S4` →
`npx tsx scripts/trigger-check-inbox.ts` → tab ② `PO-2026-0144` flips to
`needs review`, Review Queue counter jumps to 1 → tab ④ purchasing inbox: thin
ping mail ("needs review — line mismatch" + link) → click the link → compare
view: PDF line 1 shows **10 pcs**, ERP line 1 shows **12 pcs**, red mismatch
badge, evidence quoted → click **Reject / contact supplier**.

**Say:**
> "Now the interesting case. This confirmation says ten pieces — we ordered
> twelve. The system doesn't guess and it doesn't silently confirm. It
> escalates: the order flips to needs-review, and purchasing gets one short
> mail — no data in it, just a link. The link lands exactly here: the
> discrepancy already located, the evidence quoted from the PDF. I see it,
> I reject it, I contact the supplier. Ten seconds instead of hunting through
> a four-line PDF."

## Scene 6 — Wrap (~20 s)

**Screen:** tab ① Verification Center list (both rows: one auto-confirmed, one
escalated/resolved) → brief cut to trigger.dev dashboard runs list.

**Say:**
> "That's the whole loop: mail in, verified against the ERP, confirmed or
> escalated with the reason attached — all checkable in one place. It runs
> unattended on a schedule, and the AI cost is cents per document. Rebuilt
> from a client project where this auto-verified about eighty percent of
> confirmations. All data here is synthetic."

---

## Variance & fallbacks

- Verdicts are stable across takes (deltas are deliberately large), but the
  LLM's reasoning/evidence WORDING differs per run — never read it verbatim in
  the narration, paraphrase.
- If a Claude call is slow (>25 s), stay on the trigger.dev logs; the narration
  for Scene 3 has room.
- If the S3 run escalates or S4 confirms (should not happen), stop, `npm run
  reset`, investigate before re-recording — do not improvise around a wrong
  outcome.
- Keep both takes; pick the one where the SSE badge flip is visible on camera.

## Post-take

- `npm run reset`, mark mailbox mails read.
- Export ~1080p MP4; target length 3:00-3:30.
- Upload as asset 6 of Upwork portfolio entry 1; clip Scene 4 (the 28.8 lm
  moment) separately for LinkedIn.
