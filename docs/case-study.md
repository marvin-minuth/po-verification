# Case study: matching order confirmations the way a human does

## The problem

A lumber supplier needed to match purchase orders in their ERP system against
order confirmations coming in as PDFs. A classic document-processing job: someone
orders material, the supplier sends back a confirmation, and a person has to check
that the confirmation matches the order. Right products, right quantities, right
dimensions, right prices.

It was done by hand, one PDF at a time, minutes per document, and it was
error-prone. On a busy day a wrong quantity or a shifted price slips through
because a human has read forty of these already and is tired.

## The failed textbook approach

The whole team (all developers) immediately agreed on the "right" approach: build
a data model, extract the PDF data into structured fields, then compare field by
field. Standardize the data first, then compare. From a traditional software
perspective that is the clean way to do it.

It failed. Badly.

The ERP data was a mess. Product descriptions were outdated. Measurements were
scattered across random fields instead of the dedicated ones, sometimes sitting
inside the free-text description. To make field-by-field comparison work, we would
have had to clean up the entire ERP system before we could even start. We spent
days on this, trying to force the data into a shape that would compare cleanly. It
did not.

## The human-like approach

Then I stepped back and asked: how would a human do this?

A human does not extract data into a spreadsheet first. They put both sources side
by side and check whether things match up. Product descriptions can differ
slightly, as long as they do not contradict each other. Nobody flags
"European Oak Plank 25 x 150 x 3000 mm, kiln dried" as wrong just because the ERP
row reads "Oak plank grade AB - 25x150, L=3000 (old art. E-4471)". It is obviously
the same board.

So that is what I built. Give the AI the ERP data for an item, let it check the
PDF for a matching item with the right size and quantity. Match, move on. No match,
flag it. A line matches unless something on the confirmation actually contradicts
it.

Three rules make that concrete, and they are exactly where the field-by-field
approach broke:

- Different wording, abbreviations, reordered dimension figures, and old article
  numbers do not count as a mismatch.
- When the model has to interpret something to line the two up, it says so and
  shows its reasoning, rather than pretending it was a clean match.
- Aggregate measures get recalculated. The ERP has 12 pieces of a 2.4 m decking
  board; the confirmation bills one line, "28.8 lm total". The model computes
  12 × 2.4 m = 28.8 lm, confirms the two describe the same thing, and stores the
  calculation as evidence.

It took a fraction of the time to build, and it worked immediately, far better
than the data model ever did.

The takeaway: as developers we were trapped in "standardize first, compare later"
thinking. That is the correct approach for traditional software. But an LLM does
not need perfectly structured data to reason about whether two things match. It
works more like a human, and giving it the same context a human would have was the
whole trick.

## The architecture

The rebuild keeps the AI on a short leash. It reads, it does not decide.

- A confirmation PDF arrives in a shared mailbox. A trigger.dev task picks it up
  over Microsoft Graph.
- Claude extracts the PDF, then verifies every ERP line against it, quoting the
  evidence and showing any calculation.
- Deterministic rules (plain functions, no model) take those verdicts and decide:
  auto-confirm if nothing contradicts the order, escalate otherwise. Quantity and
  price tolerances, escalation priority, and tolerated extras like pallet deposits
  all live in that rules layer, where the behavior is predictable and auditable.
- Auto-confirmed orders flip status in the ERP and purchasing gets a summary mail.
  Escalations open a review item with the PDF and the ERP lines side by side, the
  contradicting line highlighted with its evidence, and an approve-or-reject action.

The model handles the reading that does not scale by hand. The rules handle the
judgment you want to stay consistent from one document to the next.

## The result

In the original client project, this human-like matching auto-verified about 80 %
of incoming order confirmations without anyone touching them, and turned a check
that took minutes per document into one that took seconds. The remaining share was
routed to a person with the discrepancy already located, so even the exceptions
were faster to clear than the old fully-manual process.

What that means in hours: a mid-size merchant receiving 25 to 30 confirmations a
day spends around two hours on the comparison work alone, at a few minutes per
document. With 80 % verified untouched and the flagged rest taking about two
minutes each (the discrepancy is already located), the same volume needs about
15 minutes of human time. That is a full working day won back every week, on
the order of 400 hours a year, for one document type, at an LLM cost of cents
per document.

The 80 % figure comes from the original client build, not from this rebuild; the
volume arithmetic is an illustrative scenario for a merchant of that size.

## Rebuild note

This repository is a from-scratch rebuild of that client prototype, built to show
the approach publicly. The company (Northgate Timber Supply Ltd.), the suppliers,
the product catalog, and every PDF are synthetic. The original was built for a
real client on a different stack; none of their data is here.

The rebuild runs the full loop end to end over real mail (Microsoft Graph pickup,
Claude extraction, PO matching, line-by-line verification, deterministic rules, ERP
auto-confirm) in about 16 to 18 seconds per document, at two Claude calls per
document (roughly $0.03 to $0.20 depending on the model). Seven fixture scenarios,
including the 28.8 lm aggregate case, pass live with the expected outcome, and an
offline harness exercises the whole thing with no credentials at all.
