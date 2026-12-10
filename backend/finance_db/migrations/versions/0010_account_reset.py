"""#236 owner-scoped reset generation registry.

Add the reset registry and a narrowly scoped, explicitly invoked transaction.
Applying the migration does not reset any account.
"""
from pathlib import Path

import sqlparse
from alembic import op

revision = "0010_account_reset"
down_revision = "0009_financial_goals"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        CREATE TABLE finance.profile_reset_state (
            owner_user_id varchar(32) PRIMARY KEY
              CHECK (owner_user_id ~ '^[0-9a-f]{32}$'),
            current_profile_id uuid NOT NULL UNIQUE
              REFERENCES finance.finance_profiles(id) DEFERRABLE INITIALLY DEFERRED,
            previous_profile_id uuid NOT NULL,
            request_id uuid NOT NULL,
            previous_revision bigint NOT NULL CHECK (previous_revision >= 0),
            generation bigint NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991),
            reset_xid bigint,
            CHECK (current_profile_id <> previous_profile_id)
        )
    """)
    op.execute("ALTER TABLE finance.profile_reset_state ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE finance.profile_reset_state FORCE ROW LEVEL SECURITY")
    # Only reset metadata is visible by authenticated owner. All financial
    # tables keep their original dual owner/profile RLS and journal protection.
    op.execute("""
        CREATE POLICY reset_owner ON finance.profile_reset_state
        USING (owner_user_id = NULLIF(current_setting('fh.user_id', true),''))
        WITH CHECK (owner_user_id = NULLIF(current_setting('fh.user_id', true),''))
    """)
    op.execute("GRANT SELECT ON finance.profile_reset_state TO fh_finance_runtime")
    script = Path(__file__).resolve().parents[1] / "ddl" / "0010_account_reset.sql"
    for statement in sqlparse.split(script.read_text(encoding="utf-8")):
        if statement.strip():
            op.get_bind().exec_driver_sql(statement.replace("%", "%%"))


def downgrade() -> None:
    raise RuntimeError("Account reset generations must survive rollback; use compatible forward repair")
