# Financial PostgreSQL internals

SQLAlchemy 2 mappings cover all 15 tables. Alembic reviewable DDL is the
authoritative source of physical constraints, RLS and grants. Autogenerate
and Base.metadata.create_all are not a replacement for this migration.

The one-shot migration image reads FH_FINANCE_PASSWORD_FILE from a private
Docker secret, opens a psycopg connection with the password held in memory,
then passes that connection to Alembic. No .pgpass, environment variable or
URL with credentials is persisted. CI-only direct Alembic invocation may
use synthetic CI credentials. Use FH_FINANCE_DATABASE_URL with the
unprivileged runtime role for transactional access.

finance_transaction(engine, verified_user_id, profile_id) binds transaction
scope with SET LOCAL. The finance API in #67 must first validate the real
auth SQLite session and authorized profile. RLS does not secure arbitrary
untrusted SQL able to set session GUCs. There are no HTTP endpoints here.


### Неизменяемость начального остатка

`accounts.opening_minor` указывается явно только при создании счёта и не
может обновляться runtime-ролью. Исправление баланса после создания
записывается отдельной `adjustment`-проводкой, которая сохраняется в
неизменяемом финансовом журнале. Тип счёта `kind` допускает изменение
в пределах доменного CHECK, а tenant/profile ID - никогда.


### Направления денежных потоков по обязательствам

Привязанный `settlement` с `obligations.direction='income'` должен
создавать **положительную** проводку `ledger_transactions.kind='payment'`,
а с `direction='expense'` - **отрицательную**. Кредитный платёж всегда
отрицательный. Проверка знака/суммы выполняется в отложенном DB-триггере
после добавления ссылки и проводки в одной транзакции. После первой отметки
settlement нельзя изменить направление обязательства, иначе исторические
проводки потеряли бы экономический смысл.

### Family schema preparation (revision 0014)

Revision `0014_family_schema` adds family metadata, memberships, invitations and
append-only administrative events. Existing profiles remain personal and retain
their identifiers, balances and revisions. The new tables use FORCE RLS and do
not grant access to the finance runtime. They do not expose family functionality
until the separate authenticated API and operation-specific policies are added.
An active family and its matching owner membership must be created or transferred
in one transaction with the transaction-local profile context set. Invitations
store a digest, not a plaintext secret; permitted transitions and expiry checks
are enforced by database triggers. These schema checks do not replace recipient
verification, authentication, rate limiting or application authorization.

The encrypted restore drill recognizes revision 0014 and checks all 28 finance
tables and FORCE RLS. Downgrade is intentionally unsupported: after family data
exists, reverting the schema could discard membership and audit history. Use a
compatible forward repair or a verified, isolated backup restore, and assess data
written after the backup before any recovery action. Permanent family deletion
and its retention policy are not implemented.

Later revisions 0015–0023 extend this groundwork with scoped administration, family financial RLS, invitation inbox/outbox, and import actor bindings. See [the Family Budget backend contract](FAMILY_BUDGET_API.md) for the current API and migration behavior.
