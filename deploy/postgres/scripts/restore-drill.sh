#!/usr/bin/env bash
# Offline restore into a disposable container with no network and no published ports.
set -euo pipefail
umask 077
if [ "$#" -ne 1 ] || [ ! -f "$1" ]; then echo "Usage: restore-drill.sh BACKUP.gpg" >&2; exit 2; fi
: "${FH_FINANCE_GPG_HOME:?Local decryption keyring required for restore}"
IMAGE="postgres:17@sha256:5b96f1a16bd9768b060dd2ffe55cb6225c4d9ef4d214a8b21eb08134869a97e4"
name="fh-finance-restore-$$"
cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT
docker run -d --name "$name" --network none \
  --tmpfs /var/lib/postgresql/data:rw,size=384m \
  --tmpfs /tmp:rw,noexec,nosuid,size=16m \
  --memory 512m --cpus 0.5 --pids-limit 128 \
  -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=fh_restore "$IMAGE" >/dev/null
# The official image first starts a *temporary* postmaster during initdb,
# shuts it down and then starts the final service. pg_isready alone can report
# the temporary server ready and make pg_restore race its shutdown.
ready=false
for i in $(seq 1 60); do
  if docker logs "$name" 2>&1 | grep -F 'PostgreSQL init process complete; ready for start up.' >/dev/null &&
     docker exec "$name" pg_isready -U postgres -d fh_restore >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 1
done
if [ "$ready" != true ]; then
  echo "Isolated PostgreSQL restore instance did not become ready" >&2
  exit 1
fi
# The dump deliberately preserves GRANT/REVOKE; cluster-level roles are
# external to pg_dump and must be provisioned before restoring table ACLs.
# The disposable role has no password; --network none prevents remote login.
docker exec "$name" psql -v ON_ERROR_STOP=1 -U postgres -d fh_restore \
  -c 'CREATE ROLE fh_finance_migrator LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOINHERIT' >/dev/null
docker exec "$name" psql -v ON_ERROR_STOP=1 -U postgres -d fh_restore \
  -c 'CREATE ROLE fh_finance_runtime LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOINHERIT' >/dev/null
gpg --homedir "$FH_FINANCE_GPG_HOME" --batch --no-tty --decrypt "$1" \
  | docker exec -i "$name" pg_restore -U postgres --exit-on-error -d fh_restore
# Derive expected schema only from the restored, versioned Alembic head.
# Old encrypted owner backups (15 tables) remain restorable after #6 adds a table.
version="$(docker exec "$name" psql -X -v ON_ERROR_STOP=1 -U postgres -d fh_restore -Atc \
  'SELECT version_num FROM finance.alembic_version')"
case "$version" in
  0001_initial|0002_linked_void|0003_import_source|0004_reserve_plans|0005_reserved_payment)
    expected_tables=15 ;;
  0006_reserve_events)
    expected_tables=16 ;;
  0007_bank_statements)
    expected_tables=18 ;;
  0008_budget_rules)
    expected_tables=21 ;;
  0009_financial_goals)
    expected_tables=23 ;;
  0010_account_reset)
    expected_tables=24 ;;
  0011_planner_preferences|0012_planner_notes|0013_profile_type)
    expected_tables=25 ;;
  0014_family_schema|0015_family_admin|0016_family_invites|0017_family_rls|0018_family_receipts|0019_family_directory)
    expected_tables=28 ;;
  0020_family_outbox|0021_family_import_actor|0022_family_expiry_audit|0023_family_inbox_metadata|0024_private_import_source)
    expected_tables=29 ;;
  0025_daily_templates) expected_tables=30 ;;
  0026_bank_category_rules) expected_tables=31 ;;
  0027_planning) expected_tables=32 ;;
  0028_rules) expected_tables=33 ;;
  0030_display|0031_favorites|0032_weekly) expected_tables=35 ;;
  0033_alerts) expected_tables=36 ;;
  0034_valuations) expected_tables=37 ;;
  0035_expense_links) expected_tables=37 ;;
  0029_automation) expected_tables=34 ;;
  *)
    echo "Unsupported finance migration version in backup" >&2
    exit 1 ;;
esac
# No financial values or identifiers enter public logs.
count="$(docker exec "$name" psql -U postgres -d fh_restore -Atc \
  "SELECT count(*) FROM pg_catalog.pg_tables WHERE schemaname='finance' AND tablename <> 'alembic_version'")"
test "$count" -eq "$expected_tables"
# The schema must belong to the unprivileged migrator, not the restoring
# superuser; otherwise the next Alembic upgrade would fail after disaster
# recovery even if read-only smoke tests appeared healthy.
test "$(docker exec "$name" psql -U postgres -d fh_restore -Atc \
  "SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname='finance'")" = "fh_finance_migrator"
test "$(docker exec "$name" psql -U postgres -d fh_restore -Atc \
  "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON c.relnamespace=n.oid
     WHERE n.nspname='finance' AND c.relkind='r' AND c.relname<>'alembic_version'
       AND pg_get_userbyid(c.relowner)='fh_finance_migrator'")" = "$expected_tables"
# The restored ACL and FORCE RLS must permit only scoped data access.
# Confirm actual source grant survives backup/restore; local trust is safe only
# in this isolated disposable --network none container.
test "$(docker exec "$name" psql -U fh_finance_runtime -d fh_restore -Atc \
  "SELECT has_table_privilege(current_user,'finance.accounts','SELECT')")" = "t"
test "$(docker exec "$name" psql -U fh_finance_runtime -d fh_restore -Atc \
  "SELECT has_table_privilege(current_user,'finance.ledger_transactions','DELETE')")" = "f"
test "$(docker exec "$name" psql -U fh_finance_runtime -d fh_restore -Atc \
  "SELECT count(*) FROM finance.finance_profiles")" = "0"
test "$(docker exec "$name" psql -U postgres -d fh_restore -Atc \
  "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE n.nspname='finance' AND c.relkind='r'
     AND c.relname<>'alembic_version'
     AND c.relrowsecurity AND c.relforcerowsecurity")" = "$expected_tables"
if [ "$version" = "0024_private_import_source" ] || [ "$version" = "0025_daily_templates" ] || [ "$version" = "0026_bank_category_rules" ] || [ "$version" = "0027_planning" ] || [ "$version" = "0028_rules" ] || [ "$version" = "0029_automation" ] || [ "$version" = "0030_display" ] || [ "$version" = "0031_favorites" ] || [ "$version" = "0032_weekly" ] || [ "$version" = "0033_alerts" ] || [ "$version" = "0034_valuations" ] || [ "$version" = "0035_expense_links" ]; then
  test "$(docker exec "$name" psql -U fh_finance_runtime -d fh_restore -Atc \
    "SELECT has_column_privilege(current_user,'finance.import_batches','source_canonical_json','SELECT')")" = "f"
  test "$(docker exec "$name" psql -U fh_finance_runtime -d fh_restore -Atc \
    "SELECT has_column_privilege(current_user,'finance.import_batches','status','SELECT') AND has_function_privilege(current_user,'finance.read_import_source(uuid,bytea)','EXECUTE')")" = "t"
  test "$(docker exec "$name" psql -U fh_finance_runtime -d fh_restore -Atc \
    "SELECT finance.read_import_source(NULL,NULL) IS NULL")" = "t"
fi
# pg_amcheck requires amcheck in the target DB. Install in disposable restore DB,
# never in source or production data.
docker exec "$name" psql -v ON_ERROR_STOP=1 -U postgres -d fh_restore \
  -c 'CREATE EXTENSION IF NOT EXISTS amcheck' >/dev/null
docker exec "$name" pg_amcheck -U postgres -d fh_restore --no-dependent-indexes >/dev/null
printf 'RESTORE_DRILL_PASS: %s finance tables, no ports, disposable volume\n' "$count"
