# Issue #36 — confirmed ledger bridge (partial, not enabled)

Base main: dfe5200ebc0a037556821a2b1a60c083fc205b1c.

## Implemented scope

- Reuse the existing integer-kopek forecast engine and authoritative complete-snapshot decoder (#33/#67); never mutate the ledger.
- Require an explicit independently confirmed start-of-day checkpoint for every account, bound to the same profile and revision. Check the account set, per-account replay, exact aggregate and final available amount. This validates consistency, not the independent provenance of the checkpoint.
- Consume a posted payment once, validating its amount, date and obligation/fact relationship; link using the original occurrence date. A live settlement with no linked posting fails closed rather than inventing a cash movement.
- Keep confirmed loan-payment facts separate from future schedule calculation. Never infer installment identity from a prepayment.
- Preserve original cash posting and compensation on their actual dates using a single logical void with optional reversedOn. A voided payment does not settle its plan. Legacy undated void behavior is unchanged.
- Exclude own-account transfers from consolidated external cash flow. Keep fees as their own expense postings; separate balance adjustments from earned income and spending.

## Source projection — server and guest, not connected to the product UI

- Server: assemble regular/one-off obligations and income, preserve occurrence anchors, carry explicitly evidenced older unpaid expenses, map linked payments, replay mandatory reserve cycles (#6) and goal journals (#37), reconcile per-account allocated totals. Use the existing approximate loan calendar with explicitly covered monthly amounts; confirmed early payoff removes obsolete future payments. No bank parity claim.
- Unsupported legacy reserve histories, conflicting reserve schedules and unverified future/archived reserve payments fail closed. Those are remaining product coverage gaps, not accepted zero amounts.
- Guest: read only the isolated v2 guest state and canonical bank journal, reconcile every confirmed account and revision. A legacy settlement or loan payment must be explicitly linked to an existing validated bank movement (identity, direction, date and amount); equality of date/amount alone is not evidence. Missing account/checkpoint or unresolved payment links give insufficient-data. No silent migration, backup modification or invented balance. Guest virtual goals use the existing journal bridge.
- Neither adapter writes to PostgreSQL, IndexedDB, the finance ledger or an outbox.

## Open integration contracts — do not enable the feature

The current account snapshot publishes opening_minor (undated), balance_minor, reserved_minor and available_minor, not an independently confirmed start-of-day balance/date for the forecasting window. A checkpoint must be obtained from authoritative dated data or explicitly confirmed and reconciled by the owner inside the isolated profile. Never infer a historical opening from an undated value. A revision match alone does not establish provenance.

The application still needs the real checkpoint and guest reconciliation workflows, read-only projection wiring, approved visual design, complete unsupported-history handling, offline/stale/conflict behavior, app-level E2E, old-backup restore, independent/security review, exact-head CI including security scans, deployment, rollback and acceptance. #39's bank accuracy is not necessary for a clearly marked approximate loan calendar; #70's relevant multi-profile/sync acceptance remains necessary.

## Executed checks

Node 24.22.0 isolated pinned-source workspace, verified changed blobs; command `node --test tests/*cashflow*.test.mjs`: **87 passed, 0 failed** at code/test commit 041a4952fad38a6b253c83ae06e24989ef3aa5de (28 new integration tests across confirmed ledger, server and guest, existing 12,000 adversarial and 2,000 property scenarios). The synthetic oracle reports 500,000 kopecks shortage on 2026-11-12 for all four horizons. These are not real-data, production or full feature browser E2E tests.

Previous workflow 1340 at the same code/test commit: app-tests, finance-postgres, email-auth-tests succeeded when checked; finance-sync-browser was still running. Do not carry CI results forward to another HEAD as exact-HEAD evidence.

A standalone synthetic preview was rendered in Chromium at 1440, 390 and 320 px, light/dark, with horizon and day interactions, theme, missing-data state, no JS errors or external network requests. Preview SHA-256 6610f99a166e293cb708bc1fd9f24d0f129716e177099351de7cf8e5a0b246ef. This is a preliminary visual candidate, not implemented app UI or approved original-design orchestration. Native ALL_THREE original execution and owner approval are not confirmed. Do not mark visual gate passed.

This PR is deliberately draft and must not close #36 or deploy an incomplete forecast.
