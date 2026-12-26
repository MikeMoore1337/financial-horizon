"""Append-only manual positions in the active financial profile."""
from alembic import op

revision = "0034_valuations"
down_revision = "0033_alerts"
branch_labels = depends_on = None


def upgrade():
    op.execute("""
        CREATE TABLE finance.position_history (
            profile_id uuid NOT NULL REFERENCES finance.finance_profiles(id) ON DELETE CASCADE,
            id uuid NOT NULL, version integer NOT NULL CHECK(version>0),
            effective date NOT NULL, actor text NOT NULL,
            recorded_at timestamptz NOT NULL DEFAULT now(),
            position_type text NOT NULL, name text NOT NULL,
            amount_minor bigint NOT NULL CHECK(amount_minor BETWEEN 0 AND 9007199254740991),
            liquid boolean NOT NULL, archived boolean NOT NULL, note text NOT NULL,
            PRIMARY KEY(profile_id,id,version)
        )""")
    op.execute("ALTER TABLE finance.position_history ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE finance.position_history FORCE ROW LEVEL SECURITY")
    scope = """profile_id=nullif(current_setting('fh.profile_id',true),'')::uuid
        AND EXISTS (SELECT 1 FROM finance.finance_profiles p WHERE p.id=position_history.profile_id)"""
    op.execute("CREATE POLICY positions_read ON finance.position_history FOR SELECT TO fh_finance_runtime USING (" + scope + ")")
    op.execute("""CREATE POLICY positions_add ON finance.position_history FOR INSERT TO fh_finance_runtime
        WITH CHECK (""" + scope + """ AND actor=current_setting('fh.user_id',true)
        AND EXISTS (SELECT 1 FROM finance.finance_profiles p WHERE p.id=position_history.profile_id
        AND (p.profile_type='personal' OR finance.family_write_allowed())))""")
    op.execute("GRANT SELECT,INSERT ON finance.position_history TO fh_finance_runtime")


def downgrade():
    raise RuntimeError("Retain manual position history on application rollback")
