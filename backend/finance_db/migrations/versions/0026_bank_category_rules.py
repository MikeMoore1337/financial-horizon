"""Optional, profile-scoped statement category rules."""
from alembic import op

revision = "0026_bank_category_rules"
down_revision = "0025_daily_templates"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        CREATE TABLE finance.bank_category_rules (
            profile_id uuid NOT NULL, id uuid NOT NULL,
            pattern varchar(100) NOT NULL CHECK (btrim(pattern) <> ''),
            match_type text NOT NULL CHECK (match_type IN ('exact','contains')),
            category_id uuid NOT NULL,
            version bigint NOT NULL DEFAULT 1 CHECK(version>0),
            archived boolean NOT NULL DEFAULT false,
            PRIMARY KEY(profile_id,id),
            FOREIGN KEY(profile_id, category_id) REFERENCES finance.budget_categories(profile_id,id) ON DELETE CASCADE
        )
    """)
    op.execute("ALTER TABLE finance.bank_category_rules ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE finance.bank_category_rules FORCE ROW LEVEL SECURITY")
    op.execute("""
        CREATE POLICY read_bank_category_rules ON finance.bank_category_rules FOR SELECT TO fh_finance_runtime
        USING (profile_id=nullif(current_setting('fh.profile_id',true),'')::uuid
          AND EXISTS (SELECT 1 FROM finance.finance_profiles p WHERE p.id=profile_id))
    """)
    permitted = """
        (profile_id=nullif(current_setting('fh.profile_id',true),'')::uuid
          AND (EXISTS (SELECT 1 FROM finance.finance_profiles p WHERE p.id=profile_id
            AND p.profile_type='personal' AND p.owner_user_id=nullif(current_setting('fh.user_id',true),''))
            OR finance.family_write_allowed()))
    """
    op.execute("CREATE POLICY add_bank_category_rules ON finance.bank_category_rules FOR INSERT "
               "TO fh_finance_runtime WITH CHECK " + permitted)
    op.execute("CREATE POLICY change_bank_category_rules ON finance.bank_category_rules FOR UPDATE "
               "TO fh_finance_runtime USING " + permitted + " WITH CHECK " + permitted)
    op.execute("GRANT SELECT, INSERT, UPDATE ON finance.bank_category_rules TO fh_finance_runtime")


def downgrade():
    raise RuntimeError("Preserve bank_category_rules during application rollback")
