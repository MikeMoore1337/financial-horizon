"""Audit implicit expiration when an owner issues another invitation."""
from pathlib import Path
import sqlparse
from alembic import op

revision = "0022_family_expiry_audit"
down_revision = "0021_family_import_actor"
branch_labels = None
depends_on = None


def upgrade() -> None:
    source = (Path(__file__).resolve().parents[1] / "ddl" / "0016_family_invites.sql").read_text(encoding="utf-8")
    function = next(statement for statement in sqlparse.split(source)
                    if "CREATE FUNCTION finance.family_invite(" in statement)
    old = """UPDATE finance.family_invitations SET status='expired'
      WHERE profile_id=target AND recipient_user_id=recipient AND status='pending' AND expires_at<=clock_timestamp();"""
    new = """WITH expired AS (
      UPDATE finance.family_invitations SET status='expired'
      WHERE profile_id=target AND recipient_user_id=recipient AND status='pending' AND expires_at<=clock_timestamp()
      RETURNING recipient_user_id
   ) INSERT INTO finance.family_admin_events(id,profile_id,actor_user_id,subject_user_id,event_type)
     SELECT gen_random_uuid(),target,actor,recipient_user_id,'invitation_expired' FROM expired;"""
    if function.count(old) != 1:
        raise RuntimeError("Unexpected invitation definition; refusing migration")
    function = function.replace("CREATE FUNCTION finance.family_invite(", "CREATE OR REPLACE FUNCTION finance.family_invite(", 1)
    op.get_bind().exec_driver_sql(function.replace(old, new).replace("%", "%%"))


def downgrade() -> None:
    raise RuntimeError("Invitation audit history requires forward repair")
