# PO-Verify — AI-powered purchase order confirmation matching

> **Status: work in progress.** Full README lands with milestone M6. See `docs/SPEC.md` for the complete implementation spec.

Automated verification of supplier order confirmations (PDF) against purchase orders in an ERP system:
incoming mail → PDF extraction → human-like line matching (Claude) → deterministic rules → auto-confirm or escalate to a review queue.

Rebuilt from a client prototype. **All data in this repository is synthetic.**
