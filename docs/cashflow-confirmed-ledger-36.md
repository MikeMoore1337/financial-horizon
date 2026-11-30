# Issue #36 - Cashflow integration and release evidence

Base main: dfe5200ebc0a037556821a2b1a60c083fc205b1c. Integration PR: #216.
Status: staged, forecast feature flag disabled. This document is not a deployment receipt.

## Implemented contract

- Pure integer-kopeck engine, 1/3/6/12-month calendar, dated initial balance, earliest shortage, minimum available balance, and plan versus confirmed fact.
- Read-only server and guest projection. An explicitly owner-confirmed dated start-of-day checkpoint is required per account, matching scope and revision. Each account's replay is reconciled against the confirmed balance and allocated totals. A revision match alone does not prove provenance. The confirmation is kept in memory, not in financial storage.
- Real payment facts are consumed once using a verified posting identity and original occurrence. Partial payments reduce the residual only. A dated reversal compensates on its actual date and no longer settles a plan. Own-account transfers do not count as consolidated external income or expense. Balance adjustments remain separate.
- Mandatory reserve cycles (#6), voluntary goals (#37), and pre-due contributions within the selected horizon are earmarking operations, not additional spending. Their allocations are reconciled against each account.
- The existing approximate loanLedger monthly model supplies the starting debt and actual coverage. Hypothetical future and overdue repayments are capped by the remaining modeled debt, including the last partial installment. No simulated repayment is a real posting or settlement. No claim of #39 contractual or bank parity.
- Guest inputs use the existing isolated v2 guest bank journal and explicit payment links. Matching amount/date alone does not establish identity. Old backups lacking required bank history remain readable and show insufficient data; no balances are invented.
- React workspace integrates the chart, daily calendar, shortage warning, horizon controls, plan/fact and approved visual design. No backend changes, database migrations or new dependencies. Existing profile-scoped snapshots and encrypted vault paths are reused. The offline view is explicitly stale: the snapshot receipt date is not persisted by the existing contract.
- Unsupported or ambiguous historical reserve journals (including certain archived reserves with payments), future facts, incompatible snapshots, missing payment links and invalid balances fail closed. They are not interpreted as zero. These cases remain a coverage limitation; no silent migration or historical reconstruction is introduced.

## Owner design decision

The owner replied "Согласовано" to the proposed visual design and manual confirmation of the dated opening balance. Recorded in https://github.com/MikeMoore1337/financial-horizon/issues/36#issuecomment-7245545725.

Approved standalone preview SHA-256:
6610f99a166e293cb708bc1fd9f24d0f129716e177099351de7cf8e5a0b246ef.

The preview was rendered at desktop and mobile sizes in both themes. Owner UX approval is distinct from production functional acceptance. Native independent ALL_THREE design tool execution is not verified.

## Critical self-review and security pass

A separate critical self-review (not independent approval) identified and corrected:
- Settings test counted the optional forecast navigation card as a mandatory base card. Verify the eight base cards and separately gated planning shortcuts, including rendered React behavior.
- Reserve contributions disappeared when the due date fell outside a short forecast horizon. Include in-window funding for the existing and following cycle.
- The legacy repeating loan calendar could project full payments beyond debt payoff and retain obsolete overdue exposure. Cap the debt model, keep actual and planned values independent, and reject ambiguous, out-of-range or unsafe input.
- Offline calculation date could be mistaken for a bank snapshot freshness date. Explicitly distinguish the two.
- Normalize the Settings component test formatting; do not suppress format, lint or test checks.

Security review of the changed paths is a self-review only. The forecast does not add endpoints, credentials, storage writes, financial mutations or external requests. It uses the existing scoped, confirmed snapshots; checks account identity/revision and rejects incomplete histories. React renders user-supplied titles as text. The new real PostgreSQL E2E includes a hostile synthetic title, partial settlement, reversal, reserve release and goal allocation. Existing vault checks are triggered for forecast changes. No independent review/CodeQL success is asserted.

## Executed evidence (historical SHA, not final-head CI)

- SHA 237b7af7066e4cf214e1476d8ab8513222a16f2a: finance-sync-browser 144 passed; ordinary E2E 117 passed per Chromium and WebKit (80 intended real-finance skips per browser); two-browser SQL 176 passed. The #36 guest and authenticated cases passed in Chromium/WebKit, including the 5,000 RUB oracle, revision refresh and offline behavior. PostgreSQL and email/auth jobs succeeded. App unit 1109 passed, 1 Settings source-count test failed.
  - https://github.com/MikeMoore1337/financial-horizon/actions/runs/46188744051
  - https://github.com/MikeMoore1337/financial-horizon/actions/runs/46188744096
- SHA a9367daa4052acb33d8a68192fa518e3ce0075ed: app-tests succeeded after the Settings source test fix (run 46191274852).
- SHA fc0b69da3571ea49fcc15c9fe93aa4f839d948c8: pinned-source isolated Node 24.22.0 run of `node --test tests/*cashflow*.test.mjs tests/settings-ui.test.mjs` returned 103 passed, 0 failed. Exact-head GitHub lint and typecheck succeeded; format failed on an extra blank line in the new Settings component test, subsequently corrected. Isolated crypto succeeded (run 46192130813).
- Additional real-browser legacy v1 encrypted restore and actual PostgreSQL reserve/payment/reversal/goal scenarios have been added. Their results must be checked on the release candidate SHA; source presence is not execution.

## Release boundary

Check all required CI jobs on the actual final PR SHA, record the available independent review and security evidence, and resolve blocking findings before merge. Do not label absent review or CodeQL as successful. Review all legacy-history limitations against the acceptance criteria. Keep the forecast disabled until release gates pass.

The existing static-only CD can deploy the feature without changing backend/PostgreSQL. Verify current production release, runtime/API compatibility, backups and rollback baseline before activation. Verify exact deployed SHA, release receipt, public HTTPS/assets/PWA/auth, guest/account forecast, old sections and preservation of data after activation. The previous release must be available for compatible rollback; do not perform destructive rollback of real finance data. Direct production VPS execution was not available in this review session. No merge, flag activation, production deployment, live data acceptance or closure has been performed.

Issue #36 remains open until all mandatory release gates and real owner acceptance are evidenced.
