# Family Budget backend contract (#43, Package 1)

## Activation and compatibility

The FastAPI application accepts `enable_family_candidate=True` in explicit application wiring. The deployed startup defaults to family OFF. Package 4 provides the explicit `FH_FINANCE_FAMILY_RUNTIME=on` configuration, requiring account-online v2, reset fencing, bank import, budgets, goals and legacy import OFF. See the [release checklist](../../docs/operations/FAMILY_BUDGET_RELEASE_43.md) before any activation. Bootstrap through `POST /api/auth/email/finance/session` and keep using the existing revocable HttpOnly FH cookies. All family API results are private/no-store. POST requests require the existing trusted Origin. The existing per-IP and global throttles apply, and sending invitations and generating recipient codes additionally consume actor quotas (20 and 10 attempts per hour respectively).

Personal APIs retain the existing default personal profile. When requesting an existing finance route for a family, supply **all** of these headers:

```
X-FH-Family-Profile: <selected family UUID>
X-FH-Expected-Profile: <same UUID>
X-FH-Expected-Actor: <current immutable FH user ID>
```

Missing, duplicate, noncanonical or inconsistent selectors are rejected. The actor comes from session validation; selectors establish no authority. Never retry a rejected family request against a personal profile. Existing command contracts, strong ETags, If-Match, entity revisions and idempotency keys apply per selected profile. Family snapshot page cursors include the selected profile UUID before the revision/kind/entity suffix; the server and client reject cursors from another space. Personal cursor format is unchanged. The same routes handle state, changes, accounts, planner, goals, budgets and available import operations under the existing route opt-ins. A client must clear stale state when its selection changes. Account reset stays on `/api/auth/email/finance/reset` and always resolves the personal profile.

## Routes

Family administration routes use the `/api/finance/v2` prefix. UUID path values identify the resource; JSON has no actor-identity field.

| Method and path | Request | Success |
| --- | --- | --- |
| GET `/spaces` | none | `{spaces: [{profile_id,type,role,name?,archived_at?}]}`; personal first |
| POST `/families` | `{name: string}` (1–120 chars) | 201 `{profile_id}` |
| GET `/families/{profile_id}` | none | `{profile_id,name,archived_at,role,members:[{user_id,role}]}` |
| POST `/families/{profile_id}/actions` | `{action, target_user?, role?}` | 200 `{ok:true}` |
| POST `/family-recipient-code` | none | `{code}` (opaque, seven days, replaced upon regeneration) |
| POST `/families/{profile_id}/invitations` | `{kind:"email"\|"code",recipient:string,role:"editor"\|"viewer"}` | 202 `{accepted:true,request_id}` |
| GET `/family-invitations` | none | `{invitations:[{id,profile_id,family_name,archived_at,recipient_user_id,invited_by_user_id,role,created_at,expires_at,status}]}` |
| GET `/families/{profile_id}/invitations` | none | owner outbox `{invitations:[{id,profile_id,role,created_at,expires_at,status}]}` |
| POST `/families/{profile_id}/invitations/{invitation_id}/actions` | `{action:"accept"\|"decline"\|"cancel"}` | `{status}` |

`actions` accepts `role` (target_user and editor/viewer role), `remove` (target_user), `transfer` (target_user), `leave` and `archive`. Active ownership is unique; the current owner becomes editor on transfer. Owner cannot leave an active family. Archiving freezes financial writes while members may retain read access and leave. Irreversible family deletion is deferred pending an approved retention policy.

Email lookup requires FH verification (`users.verified_at`), not an OAuth-provided address. An OAuth-only account can generate a recipient code authenticated to its FH ID. The code is consumed once and stored only as a digest in the private SQLite auth store. A valid recipient receives an authenticated inbox entry. Delivery is in-app; no outbound email delivery is assumed. The recipient's authenticated session proves entitlement to accept/decline that invitation. The underlying SQL secret is a random digest-bound credential and is not included in lists or audit. Expired requests and invitations are displayed as expired, and transitions persist expiration when an operation resolves them. A request to an unknown/disabled recipient is indistinguishable by response shape and pending outbox status from a real request; no recipient address or existence indicator is returned. The owner can cancel by request ID. Actual recipient acceptance/decline is visible to the owner. Recipient codes should be shared only with the intended inviter. Rate limiting bounds account-probing attempts; identical processing latency is not guaranteed.

Responses use the existing finance error conventions (401 unauthenticated, 403 forbidden, 409 conflict, 412 stale revision, 422 invalid command, 429 rate limited, 503 unavailable). Resource denial is intentionally generic. The existing FastAPI validation response applies to malformed JSON. Some conflicting receipt keys may result in a generic database error with a full transaction rollback; no receipt or data is replayed across actors.

## PostgreSQL authorization and transaction boundary

| capability | owner | editor | viewer |
| --- | --- | --- | --- |
| read permitted shared finance | yes | yes | yes |
| write or import shared finance (active space) | yes | yes | no |
| create/cancel invites, change roles, remove, transfer, archive | yes | no | no |
| leave | after transfer or archive | yes | yes |

Runtime still has the original column/table grants and never gains BYPASSRLS, schema ownership, DELETE for immutable financial journals, or direct grants on family administration tables. All finance tables retain FORCE RLS. Personal policies remain restricted to the personal owner. Family SELECT requires membership, INSERT and UPDATE require an active space and a fresh owner/editor check. Administrative procedures have fixed search paths and use scoped migrator policies; they derive principal/target from transaction-local context and do not accept role claims. The runtime can set context because the existing trusted backend validates the session; database credentials are not end-user credentials. No E2EE is supplied.

The shared profile row lock linearizes writes, membership changes and invitation actions. Following lock acquisition, family write permission reads membership again. Readers of multi-statement snapshots acquire a shared lock with membership validation. Direct SQL writes under the runtime role are subject to the same RLS permission function. Command receipt visibility and inserts are actor-bound, while legacy personal receipts remain compatible. Staged file imports and bank-import batch replay are associated with their original actor, target and revision. No cross-space transfers or aggregations are introduced.

## Migration and rollback

0013–0024 add the profile discriminator, family administration tables, RLS, receipts, directory/outbox, import actors, expiry audit and actor-private raw import recovery. Existing personal profile IDs and revisions remain intact; no families are made automatically. All new data tables join the existing encrypted backup and isolated restore process, now expecting 29 finance tables. The migration does not change existing financial values. The previous schema head was 0012; apply versioned Alembic upgrades only. Destructive downgrade is unsupported: use a compatible forward repair or reviewed isolated backup restore, including assessment of records committed after the backup. SQLite recipient codes use the existing AuthStore initialization and backup boundaries.

## Security review and validation

The implementation review specifically checks IDOR, actor-bound replay, default-deny policies, role escalation, cross-space writes, archived spaces, personal reset, concurrent revoke/write, invitation token exposure, enumeration by outbox, fixed SQL/search paths and runtime grants. Synthetic PostgreSQL and HTTP tests are in `backend/finance_db/tests/test_family_*.py`, with supporting existing regressions. Real-device and production evidence is outside Package 1. The owner waived independent security review for the Package 1 head in PR #247. Automated CodeQL/Bandit and author review are separate evidence. Later release gates are tracked in Issue #43.


## Package 2 browser integration

The authenticated `/api/auth/email/me` response advertises `finance_family_spaces_v1` only with the explicit family API opt-in. The Account-only app then loads accessible spaces, starting with personal, and renders the toolbar selector and family administration dialog. The startup flag is OFF by default. Family administration accepts the optional expected-actor fence and rejects mismatches against the real session.

The current space is held solely in JavaScript memory. Each financial transport captures its actor, profile, role and abort signal once. On switch, loss of membership or an offline transition, old controllers and pending previews are invalidated; previous responses cannot enter the new screen. An unavailable family requires explicit selection of another authorized space. Session loss clears all financial views. The backend remains authoritative for permission changes and uncertain financial writes. The shared online payment planner uses memory-only commands; old personal payment-recovery storage is never used for family payment commands.

Financial state, command receipts, reserves, planner, analytics and bank-import requests use the same explicit family selector headers. Viewer and archived contexts disable mutation controls and reject write transport calls; PostgreSQL still enforces the real role. XLSX selects the current profile when previewing, displays its name, and keeps actor/target/revision/ETag fencing at staging and commit. Switching clears pending file previews. Personal reset and legacy migration remain in personal Settings. No family selection or financial records are persisted to browser storage. A reload starts with the personal budget and requires explicit family selection.

Run `tests/family-space.test.mjs` for client negative boundary checks and `tests/e2e/family-budget.spec.mjs` with `FH_E2E_REAL_FINANCE=yes`, `FH_E2E_ACCOUNT_ONLY=yes`, `FH_E2E_ACCOUNT_RESET=yes`, and `FH_E2E_FAMILY=yes` against the disposable PostgreSQL browser fixture. The CI job runs Chromium and WebKit. All financial fixtures and invitations use synthetic identities.

## Package 3 acceptance hardening

Revision 0024 revokes runtime table-wide SELECT on import_batches and grants only metadata columns required for shared deduplication. The archived canonical source is read through finance.read_import_source(uuid,bytea), which uses the existing profile read lock, verifies the current actor, profile, committed batch and digest, and permits NULL legacy actors only in the authenticated personal space. Direct raw-column reads are forbidden to runtime even within a family. Same-actor replay and source recovery remain available; other members can still reconcile shared import metadata. The revision changes privileges and adds a guarded function without modifying stored financial data or source bytes. Restore validation checks the new ACL/function and compares synthetic raw-source-containing import rows before and after the encrypted CI restore.

Family page cursors bind the selected profile as well as revision and the last entity. The account-only family selector reuses the already-issued actor-scoped HttpOnly finance cookie's public bootstrap capability metadata in RAM across space switches. Every state or write request still sends its expected actor/profile and uses the server-authorized session and RLS. Reusing these flags prevents repetitive session issuance from exhausting the existing quota; it does not cache credentials or authorize requests when a session has expired.

Acceptance now includes real AuthStore/FastAPI/PostgreSQL financial command matrices, same UUIDs in separate profiles, actual personal reset while families persist, actor-bound import restore and replay, bank compensation, competing HTTP writers, revocation after input parsing, OAuth-only recipient identity, and real Chromium/WebKit financial projections in four browser contexts. Source and financial fixtures remain synthetic.

## Package 4 release preparation

The production release checklist links migration and restore prerequisites, current runtime flags, explicit proxy route exposure, exact-SHA CI and post-release verification. The setting is independent of existing feature flags and rejects an incomplete online account configuration at startup. The release itself requires separate owner authorization and evidence from the deployed revision.
