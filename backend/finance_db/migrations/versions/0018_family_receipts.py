"""Serialize reads and bind new command receipts to their authenticated actor."""
from alembic import op

revision = "0018_family_receipts"
down_revision = "0017_family_rls"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        CREATE FUNCTION finance.lock_financial_read() RETURNS boolean
        LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, finance AS $$
        DECLARE
          p finance.finance_profiles%ROWTYPE;
          actor text := NULLIF(current_setting('fh.user_id',true),'');
          target uuid := NULLIF(current_setting('fh.profile_id',true),'')::uuid;
        BEGIN
          IF actor IS NULL OR target IS NULL THEN RETURN false; END IF;
          SELECT * INTO p FROM finance.finance_profiles WHERE id=target FOR SHARE;
          IF NOT FOUND THEN RETURN false; END IF;
          IF p.profile_type='personal' THEN RETURN p.owner_user_id=actor; END IF;
          RETURN EXISTS (SELECT 1 FROM finance.family_memberships WHERE profile_id=target AND user_id=actor);
        END $$
    """)
    op.execute("REVOKE ALL ON FUNCTION finance.lock_financial_read() FROM PUBLIC")
    op.execute("GRANT EXECUTE ON FUNCTION finance.lock_financial_read() TO fh_finance_runtime")
    # Existing personal receipts remain valid. Family receipts did not exist
    # before family financial RLS was introduced and must carry the real actor.
    op.execute("ALTER TABLE finance.command_receipts ADD COLUMN actor_user_id varchar(32)")
    op.execute("ALTER TABLE finance.command_receipts ALTER COLUMN actor_user_id SET DEFAULT NULLIF(current_setting('fh.user_id',true),'')")
    op.execute("ALTER TABLE finance.command_receipts ADD CHECK (actor_user_id ~ '^[0-9a-f]{32}$')")
    op.execute("""
        CREATE POLICY receipt_actor_read ON finance.command_receipts AS RESTRICTIVE FOR SELECT
        USING (finance.family_role() IS NULL OR actor_user_id=NULLIF(current_setting('fh.user_id',true),''))
    """)
    op.execute("""
        CREATE POLICY receipt_actor_insert ON finance.command_receipts AS RESTRICTIVE FOR INSERT
        WITH CHECK (actor_user_id=NULLIF(current_setting('fh.user_id',true),''))
    """)


def downgrade() -> None:
    raise RuntimeError("Actor-bound receipts must survive rollback; use compatible forward repair")
