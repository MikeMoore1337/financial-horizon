"""Non-posting planning records."""
from alembic import op

revision = "0027_planning"
down_revision = "0026_bank_category_rules"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        CREATE TABLE finance.planning_records (
            profile_id uuid NOT NULL REFERENCES finance.finance_profiles(id) ON DELETE CASCADE,
            kind text NOT NULL CHECK(kind IN ('scenario','review')),
            entry_key text NOT NULL, payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='object'),
            version bigint NOT NULL DEFAULT 1 CHECK(version>0),
            changed_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(profile_id,kind,entry_key)
        )
    """)
    op.execute("ALTER TABLE finance.planning_records ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE finance.planning_records FORCE ROW LEVEL SECURITY")
    op.execute("""
        CREATE POLICY read_planning_records ON finance.planning_records FOR SELECT TO fh_finance_runtime
        USING (profile_id=nullif(current_setting('fh.profile_id',true),'')::uuid
          AND EXISTS (SELECT 1 FROM finance.finance_profiles p WHERE p.id=profile_id))
    """)
    permitted = """
        (profile_id=nullif(current_setting('fh.profile_id',true),'')::uuid
          AND (EXISTS (SELECT 1 FROM finance.finance_profiles p WHERE p.id=profile_id
            AND p.profile_type='personal' AND p.owner_user_id=nullif(current_setting('fh.user_id',true),''))
            OR finance.family_write_allowed()))
    """
    op.execute("CREATE POLICY add_planning_records ON finance.planning_records FOR INSERT "
               "TO fh_finance_runtime WITH CHECK " + permitted)
    op.execute("CREATE POLICY change_planning_records ON finance.planning_records FOR UPDATE "
               "TO fh_finance_runtime USING " + permitted + " WITH CHECK " + permitted)
    op.execute("GRANT SELECT, INSERT, UPDATE ON finance.planning_records TO fh_finance_runtime")


def downgrade():
    raise RuntimeError("Preserve planning_records during application rollback")
