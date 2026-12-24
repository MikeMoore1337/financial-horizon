"""Private favorites. Preserve previously shared templates."""
from alembic import op

revision = "0031_favorites"
down_revision = "0030_display"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""ALTER TABLE finance.transaction_templates
        ADD COLUMN owner_id text DEFAULT NULL,
        ADD COLUMN position integer NOT NULL DEFAULT 0""")
    op.execute("""ALTER TABLE finance.transaction_templates ALTER COLUMN owner_id
        SET DEFAULT nullif(current_setting('fh.user_id',true),'')""")
    op.execute("""CREATE INDEX favorite_order ON finance.transaction_templates
        (profile_id,owner_id,position,name,id) WHERE NOT archived""")
    op.execute("""CREATE POLICY favorite_visibility ON finance.transaction_templates
        AS RESTRICTIVE FOR ALL TO fh_finance_runtime
        USING (owner_id IS NULL OR owner_id=current_setting('fh.user_id',true))
        WITH CHECK (owner_id IS NULL OR owner_id=current_setting('fh.user_id',true))""")
    op.execute("""CREATE POLICY favorite_owner ON finance.transaction_templates
        AS RESTRICTIVE FOR INSERT TO fh_finance_runtime
        WITH CHECK (owner_id=current_setting('fh.user_id',true))""")
    op.execute("REVOKE UPDATE ON finance.transaction_templates FROM fh_finance_runtime")
    op.execute("""GRANT UPDATE(name,kind,amount_minor,account_id,category_id,note,version,archived,position)
        ON finance.transaction_templates TO fh_finance_runtime""")


def downgrade():
    raise RuntimeError("Retain private template isolation on application rollback")
