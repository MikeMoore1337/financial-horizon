"""Scope-bound family invitation lifecycle."""
from pathlib import Path
import sqlparse
from alembic import op

revision = "0016_family_invites"
down_revision = "0015_family_admin"
branch_labels = None
depends_on = None


def upgrade() -> None:
    source = (Path(__file__).resolve().parents[1] / "ddl" / "0016_family_invites.sql").read_text(encoding="utf-8")
    for statement in sqlparse.split(source):
        if statement.strip():
            op.get_bind().exec_driver_sql(statement.replace("%", "%%"))


def downgrade() -> None:
    raise RuntimeError("Family invitation history requires forward repair or verified restore")
