# Account reset (#236) - staged implementation and release gates

Status: incomplete. The optional Settings view and explicit confirmation are a
UI preparation, not an enabled reset feature. The application does not supply
the callback. No server reset route or deletion privilege is introduced by this
stage.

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

1. Decide and document the lifecycle of the old financial records and retained
   encrypted server backups. An empty view of archived records is not physical
   erasure. No general runtime DELETE/TRUNCATE grant or relaxed tenant isolation.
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
