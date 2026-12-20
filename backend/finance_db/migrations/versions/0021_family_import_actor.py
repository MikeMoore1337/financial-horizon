"""Bind staged and committed import requests to their original actor."""
from alembic import op

revision = "0021_family_import_actor"
down_revision = "0020_family_outbox"
branch_labels = None
depends_on = None


def upgrade() -> None:
    for table in ("import_batches", "bank_import_batches"):
        op.execute(f"ALTER TABLE finance.{table} ADD COLUMN actor_user_id varchar(32)")
        op.execute(f"ALTER TABLE finance.{table} ALTER COLUMN actor_user_id SET DEFAULT NULLIF(current_setting('fh.user_id',true),'')")
        op.execute(f"ALTER TABLE finance.{table} ADD CHECK (actor_user_id ~ '^[0-9a-f]{{32}}$')")
        op.execute(f"""
            CREATE POLICY import_actor_insert ON finance.{table} AS RESTRICTIVE FOR INSERT
            WITH CHECK (actor_user_id=NULLIF(current_setting('fh.user_id',true),''))
        """)
    op.execute("""
        CREATE POLICY import_actor_update ON finance.import_batches AS RESTRICTIVE FOR UPDATE
        USING (finance.family_role() IS NULL OR actor_user_id=NULLIF(current_setting('fh.user_id',true),''))
        WITH CHECK (finance.family_role() IS NULL OR actor_user_id=NULLIF(current_setting('fh.user_id',true),''))
    """)


def downgrade() -> None:
    raise RuntimeError("Import actor bindings require compatible forward repair")
