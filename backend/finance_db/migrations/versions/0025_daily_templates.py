"""Shared scoped templates. Deleting a reset account removes its templates."""
from alembic import op

revision = "0025_daily_templates"
down_revision = "0024_private_import_source"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        CREATE TABLE finance.transaction_templates (
            profile_id uuid NOT NULL, id uuid NOT NULL, account_id uuid NOT NULL,
            name varchar(80) NOT NULL CHECK (btrim(name) <> ''),
            kind text NOT NULL CHECK (kind IN ('income','expense')),
            category_id uuid, amount_minor bigint CHECK (amount_minor BETWEEN 1 AND 1000000000000),
            note varchar(500) NOT NULL, version bigint NOT NULL DEFAULT 1 CHECK(version>0),
            archived boolean NOT NULL DEFAULT false,
            PRIMARY KEY(profile_id,id),
            FOREIGN KEY(profile_id, account_id) REFERENCES finance.accounts(profile_id,id) ON DELETE CASCADE
        )
    """)
    op.execute("ALTER TABLE finance.transaction_templates ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE finance.transaction_templates FORCE ROW LEVEL SECURITY")
    op.execute("""
        CREATE POLICY read_templates ON finance.transaction_templates FOR SELECT TO fh_finance_runtime
        USING (profile_id=nullif(current_setting('fh.profile_id',true),'')::uuid
          AND EXISTS (SELECT 1 FROM finance.finance_profiles p WHERE p.id=profile_id))
    """)
    permitted = """
        (profile_id=nullif(current_setting('fh.profile_id',true),'')::uuid
          AND (EXISTS (SELECT 1 FROM finance.finance_profiles p WHERE p.id=profile_id
            AND p.profile_type='personal' AND p.owner_user_id=nullif(current_setting('fh.user_id',true),''))
            OR finance.family_write_allowed()))
    """
    op.execute("CREATE POLICY add_templates ON finance.transaction_templates FOR INSERT "
               "TO fh_finance_runtime WITH CHECK " + permitted)
    op.execute("CREATE POLICY change_templates ON finance.transaction_templates FOR UPDATE "
               "TO fh_finance_runtime USING " + permitted + " WITH CHECK " + permitted)
    op.execute("GRANT SELECT, INSERT, UPDATE ON finance.transaction_templates TO fh_finance_runtime")


def downgrade():
    raise RuntimeError("Preserve templates during application rollback")
