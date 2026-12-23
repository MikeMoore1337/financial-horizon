"""Non-posting automation metadata."""
from alembic import op

revision = "0029_automation"
down_revision = "0028_rules"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        CREATE TABLE finance.automation_records (
            profile_id uuid NOT NULL REFERENCES finance.finance_profiles(id) ON DELETE CASCADE,
            record_key text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='object'),
            version bigint NOT NULL DEFAULT 1 CHECK(version>0), PRIMARY KEY(profile_id,record_key)
        )
    """)
    op.execute("ALTER TABLE finance.automation_records ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE finance.automation_records FORCE ROW LEVEL SECURITY")
    op.execute("""
        CREATE POLICY read_automation_records ON finance.automation_records FOR SELECT TO fh_finance_runtime
        USING (profile_id=nullif(current_setting('fh.profile_id',true),'')::uuid
          AND EXISTS (SELECT 1 FROM finance.finance_profiles p WHERE p.id=profile_id))
    """)
    permitted = """
        (profile_id=nullif(current_setting('fh.profile_id',true),'')::uuid
          AND (EXISTS (SELECT 1 FROM finance.finance_profiles p WHERE p.id=profile_id
            AND p.profile_type='personal' AND p.owner_user_id=nullif(current_setting('fh.user_id',true),''))
            OR finance.family_write_allowed()))
    """
    op.execute("CREATE POLICY add_automation_records ON finance.automation_records FOR INSERT "
               "TO fh_finance_runtime WITH CHECK " + permitted)
    op.execute("CREATE POLICY change_automation_records ON finance.automation_records FOR UPDATE "
               "TO fh_finance_runtime USING " + permitted + " WITH CHECK " + permitted)
    op.execute("GRANT SELECT, INSERT, UPDATE ON finance.automation_records TO fh_finance_runtime")


def downgrade():
    raise RuntimeError("Preserve automation_records during application rollback")
