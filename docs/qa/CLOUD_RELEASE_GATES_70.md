# Financial Horizon #70 - independent cloud finance acceptance

**Public rollout: NO_GO.** This is an evidence inventory, not an
independent reviewer approval or authority to change an installation.

## Current acceptance scope - 9 December 2026

The product is the owner's personal Excel replacement with an authenticated
online financial profile and a separate local guest mode. PostgreSQL is the
authoritative server store. Preserve the existing supported offline/cached
features and recovery behavior, but do not finish, promise or re-enable
the cancelled comprehensive offline/encryption initiatives.

The later owner decisions recorded in [#34](https://github.com/MikeMoore1337/financial-horizon/issues/34),
[#45](https://github.com/MikeMoore1337/financial-horizon/issues/45),
[#51](https://github.com/MikeMoore1337/financial-horizon/issues/51) and
[#68](https://github.com/MikeMoore1337/financial-horizon/issues/68) take precedence over the historical
requirements below. All four issues are closed as `not_planned`, not completed.
The private release does not authorize public registration or public cloud
onboarding. Do not remove any existing controls or change runtime flags,
enable the temporary migration window, or delete local records or backups.

The existing candidate gate implementation and its fail-closed tests remain
unchanged. Its historical offline/encryption inventory is not a mandate to
reopen cancelled development, and its self-reported evidence assessment
must never be converted into a deployment authorization or a public GO.

### Evidence baseline

Reviewed main and deployed frontend:
`6b70998b2f8f89a367e5aa29f97a5cd2d77791dc`.
Active compatible backend:
`ecdbdbeb59746e0bd8d38f0e14ab3439bdebace2`.
The two releases need not share a SHA; the intervening changes are an
on-demand migrator source fix (#213) and the frontend/test-only #227.
No new backend publication or database migration is required by this QA
documentation/test change.

| Personal acceptance area | Baseline evidence and disposition |
| --- | --- |
| Source and release | [Tests](https://github.com/MikeMoore1337/financial-horizon/actions/runs/48247463420), [two-browser PostgreSQL](https://github.com/MikeMoore1337/financial-horizon/actions/runs/48247463430), [Security Vault](https://github.com/MikeMoore1337/financial-horizon/actions/runs/48247463438), [CodeQL](https://github.com/MikeMoore1337/financial-horizon/actions/runs/48247461158), [static CD](https://github.com/MikeMoore1337/financial-horizon/actions/runs/48247463642): 13 jobs successful on the baseline. |
| Financial integrity and online multi-device convergence | 408 PostgreSQL/API tests; 186 real SQL/browser scenarios in each of two integration jobs, including linked payment/void, exact minor units, replay, stale revision, lost response and #135 three tranches. Existing same-profile multi-device and multi-tab scenarios passed. |
| Account isolation and session lifecycle | 314 auth tests, 35 subtests; real browser account/guest isolation, logout, session revocation and account switching; PostgreSQL tenant and transaction tests. Baseline coverage is split across scenarios, not a claimed combined eight-tab matrix. |
| Combined 2 users × 2 devices × 2 tabs | A new isolated online regression in `tests/e2e/finance-real-multidevice.spec.mjs` uses real FastAPI/PostgreSQL and separate browser contexts to verify each user's ordinary account changes and display after refresh, exact balances and no private API entries in CacheStorage. Its result is pending the exact new PR/main CI. No production test accounts or financial writes. |
| Browser/PWA and privacy | 122 passing ordinary E2E cases per Chromium/WebKit engine (85 skipped per engine, SQL cases run separately); #44 accessibility regressions, #135 QR/CSP, PWA shell, guest/local storage and backup. Existing SW excludes private API routes from its cache. Physical Safari/VoiceOver remains NOT_RUN under #81. |
| Migration | [#69 final owner receipt](https://github.com/MikeMoore1337/financial-horizon/issues/69#issuecomment-7084584267) and [#224 follow-up](https://github.com/MikeMoore1337/financial-horizon/issues/224#issuecomment-7515019243), including explicit consent, original preservation, verified restoration, lost committed-response regression and import window OFF. Do not reopen it. |
| Basic backup/restore and rollback | [#66 production receipt](https://github.com/MikeMoore1337/financial-horizon/issues/66#issuecomment-6854869519) and #224 owner receipt; current CI encrypted disposable restore of 23 tables and failed-health rollback regression PASS. No live rollback or fresh direct root inspection of archive contents claimed. |
| Production and restricted access | [Public smoke](https://github.com/MikeMoore1337/financial-horizon/actions/runs/48247463642/job/148122001193): exact public frontend SHA, OAuth providers and anonymous session/finance denial PASS, owner-only email configuration denied with HTTP 403. The verified frontend keeps public email auth disabled. Protected Hermes read-only operator receipt 2026-12-09T09:18:14.826707Z: PASS, services ACTIVE, anonymous guards PASS, backend unchanged. This is not a new authenticated owner browser test or a full root audit. |

### Reviewer and residual-risk record

For the owner-only acceptance, use the existing approved private scope,
critical source review, actual CI logs and previously accepted owner
receipts. Record the reviewer type accurately. Independent human AppSec
approval and real public onboarding are not established. The stricter
independent reviewer gate below remains mandatory for any future public
launch. A successful CI is never a substitute for a human approval when
such approval is required.

| Residual risk / limitation | Disposition |
| --- | --- |
| Full VPS loss can also destroy local backups | Previously accepted owner risk in #66. Retain regular encrypted backups and the demonstrated isolated restore process; do not claim offsite/PITR or a guaranteed RPO/RTO. |
| Local records are not universally encrypted or synchronized | #34/#68 cancelled; preserve scope isolation, explicit transfer and encrypted backup. Do not infer universal at-rest protection or comprehensive offline support. Existing encrypted features and safe pending-operation reconciliation remain supported. |
| Physical browser/device differences | WebKit and automated WCAG evidence are not native Safari or VoiceOver acceptance. #81 remains separate; no claim of physical testing. |
| Public email registration, onboarding and public cloud | Out of personal scope, #51 not_planned. No public activation or independent public AppSec approval. Retain all authentication, authorization, privacy and rate-limit controls. |
| Runtime verification limits | Protected status and public smoke attest only their actual checks. Previous owner receipts establish the accepted backup/restore/rollback baseline; no new direct root archive/Docker audit, authenticated owner write or live rollback is claimed. |
| Existing server import and source history | #69 accepted and closed; retain explicit consent and recovery capability, keep the temporary production import window disabled. Never run a real migration as a QA shortcut. |

Final acceptance of this package is recorded in [#70](https://github.com/MikeMoore1337/financial-horizon/issues/70)
and [#7](https://github.com/MikeMoore1337/financial-horizon/issues/7) only after the combined matrix
passes, the exact reviewed main CI and normal delivery requirements are
verified, and the final public/protected receipts are recorded. The baseline
above is not a receipt for the untested new commit.

---

The following sections preserve the historical public-cloud and earlier
private-release inventory for reference. They do not supersede the
later owner scope decisions and cannot authorize runtime changes.

## Owner decision 12 Nov 2026 - private single-user mode

The owner explicitly rejected mandatory LUKS2, an external backup VPS,
continuous WAL archiving, PITR and fixed RPO/RTO targets for this personal
Excel-replacement app. The strict historical public-cloud gate remains
available only for any future public multi-user launch.

The opt-in `mode='private-single-user'` inventory requires a **confirmed
disabled public registration** flag, working existing-owner FH session,
PostgreSQL tenant isolation, **encrypted backup and an actual isolated local
restore**, approved owner v2 contract, linked payment invariants, encrypted
offline outbox, explicit conflict decisions, transactionally verified import,
and exact-SHA CI/health/rollback. A root-disk failure can destroy local-only
backups; this is a documented owner-accepted residual risk, not a claim of
disaster recovery.

No test helper can change a public registration flag or enable finance sync.
The source inventory always returns NO_GO or NEEDS_EXTERNAL_ATTESTATION;
a real single-user deployment still requires actual production runtime and
backup restore receipts. Two independent real inboxes, separate offsite
infrastructure and human AppSec audit remain **NOT_VERIFIED** rather than
fictitiously PASS.

## Required release dependencies

1. **#51 real email auth acceptance**: independent human APPROVED on exact SHA,
   two distinct real inboxes with full email-change/old-email notification,
   authentic Turnstile Siteverify/replay/rate-limit/CSRF-IDOR checks. OAuth
   support is not a replacement for this requirement.
2. **#66 PostgreSQL durability**: inspected dedicated LUKS2 mount, independent
   encrypted offsite recovery, actual isolated restore, verified encrypted WAL
   / point-in-time recovery meeting RPO (target 15 minutes), measured RTO,
   filesystem capacity, connection/lock monitoring and successful rollback.
   Synthetic CI database is not production evidence.
3. **#67 payment invariants**: one money movement per verified fact,
   atomic payment fact void + append-only compensating posting,
   idempotency/replay/concurrent writes/RLS and authenticated sessions. An
   unapproved opt-in HTTP v2 candidate is not a public-ready API contract.
4. **#34/#68 offline-first sync**: real encrypted IndexedDB durable snapshot
   + cursor + outbox + applied receipt atomic CAS, two accounts x two devices
   x two tabs, logout/revoke, reconnect, old PWA, resume and crash tests.
5. **#69 migration**: physical independent encrypted v1/v2 backup, preview,
   explicit consent/account scope, deterministic source inventory, accepted
   server import transaction, collision/idempotency/timeout recovery and
   independently exercised restore of actual controlled test data.
6. **#70 delivery**: exact-SHA all-required CI, signed human security review,
   Chromium and WebKit E2E, physical iOS Safari PWA marked NOT_RUN unless
   actually tested, load/failure matrix, source/DB rollback procedure and
   verified production receipt from a restricted *backend* executor. Existing
   static-asset SSH deploy cannot attest PostgreSQL release.

## Explicit protocol and data-integrity subgates

The required evidence inventory also denies release when any of these
independent claims is missing, stale or unverified:

- `accounts_real_fh_session_api_parity_33`: the approved Accounts React
  screen is actually mounted with a revocable FH identity, and real v1/v2
  HTTP/PostgreSQL commands match the currently published contract.
- `api_v2_public_contract_reviewed_67`: exact versioned OpenAPI v2 plus
  an independent human approval of all exposed routes and linked payment
  cancellation invariants. Candidate DTOs and disposable CI alone are not
  equivalent to public approval.
- `sync_explicit_conflict_resolution_68`: a user-facing manual comparison
  and safe resolution are exercised on real authenticated clients, not just
  encrypted recording of a proposed preference.
- `import_server_atomic_commit_and_replay_69`: accepted source data,
  approved preview, one server-side SQL commit (facts, revisions, receipts),
  restart/replay consistency, collision rejection and measured rollback.
  A staged source manifest with no monetary writes does not satisfy it.

These checks remain **NOT_VERIFIED**. The gate's output cannot become GO
from self-reported links or simulated HTTP/DB receipts.

## Evidence recording

The source-only inventory
`src/cloud/release-gate-candidate.mjs` lists required checks. It marks a
missing, blocked, failing, unrun or different-SHA check as NO_GO.

**Even if an untrusted JSON document claims every check PASS, the helper
returns NEEDS_EXTERNAL_ATTESTATION and never returns GO or approves
deployment.** An independent reviewer must authenticate GitHub approval
identity and exact SHA, real device/inbox test receipts, restore logs, current
production runtime and rollback separately. Recording a public link alone
is not evidence that the claimed test occurred.

Use synthetic local CI only to verify the inventory's fail-closed logic.
Never place real bank amounts, emails, OAuth tokens, keys, dumps, or other
private data in the public repository or CI artifacts.

## Required result format per release

Record the exact merged source SHA, GitHub PR and CI IDs, reviewer identity
and decision, LUKS2/WAL/backups/restore check statuses, two-user E2E matrix
and PWA browser/device matrix, a guarded deployment manifest, public
health/API smoke and a verified rollback command/result.

Until all external conditions are really met, keep Issues #33/#66/#67/#68/
#69/#70 and #51 OPEN as appropriate; new financial operations, public cloud
feature flags and backend deployment remain OFF.
