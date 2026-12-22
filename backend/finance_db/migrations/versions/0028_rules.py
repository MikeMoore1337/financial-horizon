"""Non-posting planning records."""
from alembic import op

revision = "0028_rules"
down_revision = "0027_planning"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        CREATE TABLE finance.planning_rules (
            profile_id uuid NOT NULL REFERENCES finance.finance_profiles(id) ON DELETE CASCADE,
            payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='object'),
            version bigint NOT NULL DEFAULT 1 CHECK(version>0), PRIMARY KEY(profile_id)
        )
    """)
    op.execute("ALTER TABLE finance.planning_rules ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE finance.planning_rules FORCE ROW LEVEL SECURITY")
    op.execute("""
        CREATE POLICY read_planning_rules ON finance.planning_rules FOR SELECT TO fh_finance_runtime
        USING (profile_id=nullif(current_setting('fh.profile_id',true),'')::uuid
          AND EXISTS (SELECT 1 FROM finance.finance_profiles p WHERE p.id=profile_id))
    """)
    permitted = """
        (profile_id=nullif(current_setting('fh.profile_id',true),'')::uuid
          AND (EXISTS (SELECT 1 FROM finance.finance_profiles p WHERE p.id=profile_id
            AND p.profile_type='personal' AND p.owner_user_id=nullif(current_setting('fh.user_id',true),''))
            OR finance.family_write_allowed()))
    """
    op.execute("CREATE POLICY add_planning_rules ON finance.planning_rules FOR INSERT "
               "TO fh_finance_runtime WITH CHECK " + permitted)
    op.execute("CREATE POLICY change_planning_rules ON finance.planning_rules FOR UPDATE "
               "TO fh_finance_runtime USING " + permitted + " WITH CHECK " + permitted)
    op.execute("GRANT SELECT, INSERT, UPDATE ON finance.planning_rules TO fh_finance_runtime")


def downgrade():
    raise RuntimeError("Preserve planning_rules during application rollback")
