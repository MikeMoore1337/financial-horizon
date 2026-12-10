# Account reset (#236) - staged implementation and release gates

Status: incomplete. The optional Settings view, typed confirmation, owner-scoped
reset registry (migration 0010), gated read-only reset status and strict request
parser are preparation, not an enabled reset feature. The application does not
supply the callback. The candidate reset route and transaction are implemented behind the disabled flag; no general runtime deletion privilege is introduced.
The generation lookup preserves the deterministic profile ID for users who have
never reset; a verified replacement mapping resolves only for its owner.

## Observed storage boundaries

- `storage.js`: legacy claim, guest and per-user account state, revision CAS,
  cutover fences and account-scoped online-payment recovery.
- `finance_profiles` and profile-scoped server tables: accounts, obligations,
  loans, reserves, ledger transactions/postings, settlements, loan payments,
  links, allocations/events, command receipts, change log, legacy import
  batches/maps, bank import batches/rows, budget categories/rules/assignments,
  financial goals/events. Include migrations 0001 through 0009 and any later
  schema before considering a reset complete.
- PostgreSQL uses owner RLS, restricted runtime grants and immutable journal
  triggers. Normal commands and import operations must retain those protections.
- `FinanceSyncController` and encrypted cloud cache store snapshots, pending
  commands and conflicts independently of the legacy local ledger. Snapshot
  refresh intentionally preserves pending commands. A locally generated vault
  epoch is not a server reset generation.
- AuthStore identities and sign-in providers are separate and must not be
  changed. User-exported backups are not under application control.

## Required server and client contract before activation

1. Define the physical erasure contract for the active financial database without
   granting broad deletion privileges or weakening existing tenant/journal guards.
   The existing encrypted backup policy retains the three newest archives regardless
   of age and prunes the remaining archives older than 30 days. A reset must disclose
   that backup retention, not promise instant deletion of historical backup copies.
   An empty view of retained rows is not physical erasure.
2. Establish an owner-scoped reset operation with current authenticated session,
   strict origin, freshness and replay protection, current strong profile ETag,
   atomicity, and an unambiguous recovery outcome after a lost response. Preserve
   monotonic revision/version semantics and fail closed for outdated clients.
3. Establish a server-authoritative reset boundary that every old command,
   replay, import and snapshot recovery respects. Merely changing the current
   snapshot or a local vault epoch does not suffice.
4. Following a confirmed server outcome, verify an empty full snapshot; clean
   or invalidate the same user's local state, payment recovery, encrypted cache,
   outbox/conflicts and in-progress imports. Preserve other account and guest
   data. A partial client cleanup must remain recoverable and must not display
   a global reset success.
5. Wire the optional Settings callback only when these guarantees are present.
   Capture the verified account and revision before confirmation, revalidate
   before executing, use the shared typed confirmation with the exact phrase
   СБРОСИТЬ, and avoid starting a request if the confirmation is cancelled.
   The client confirmation is an accidental-action safeguard, not authorization.
6. Verify all financial screens, multi-device recovery, unauthorized and stale
   requests, concurrent writes, retries, rollback, protected storage, and
   the complete schema inventory on synthetic profiles. Run exact-SHA CI,
   independent review, production migration and rollback checks before enabling
   the action. Do not exercise a destructive reset on actual production data.

## Unchanged behavior

The existing local clear action remains local; for connected accounts the UI
and confirmation now explicitly say that server records are unaffected. It must
not be presented as the full reset. Guest action and ordinary single-record
confirmation behavior are preserved.



## Candidate implementation and rollout

The account reset transaction is exposed only when the finance runtime explicitly
advertises its capability. `FH_FINANCE_ACCOUNT_RESET_RUNTIME=off` remains the
default. Apply migration 0010 and verify the complete candidate before enabling
it. After the first committed reset, preserve generation-aware routing in any
rollback: use `readonly` to suspend resets, not `off` or a pre-0010 backend.
The current profile ID is rotated on reset; old ETags, profile fences and
encrypted queues cannot authorize writes to the replacement profile.

Client reconciliation is based exclusively on authenticated reset status.
Each local store commits its account-specific reset generation with cleanup;
a pending marker blocks the legacy ledger until the encrypted and staging
stores are reconciled. The same generation can be retried after interruption
without deleting new records created after a completed cleanup. The browser
cannot remotely erase a disconnected device; that device reconciles on its
next confirmed online session. External user backups and retained encrypted
server backups are not erased by this operation.

Production activation and exact-SHA browser/SQL acceptance are still required.
