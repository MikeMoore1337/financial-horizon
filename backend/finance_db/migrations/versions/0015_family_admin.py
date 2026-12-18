"""Scope-bound family administration procedures."""
from pathlib import Path
import sqlparse
from alembic import op

revision = "0015_family_admin"
down_revision = "0014_family_schema"
branch_labels = None
depends_on = None


def upgrade() -> None:
    source = (Path(__file__).resolve().parents[1] / "ddl" / "0015_family_admin.sql").read_text(encoding="utf-8")
    for statement in sqlparse.split(source):
        if statement.strip():
            op.get_bind().exec_driver_sql(statement.replace("%", "%%"))


def downgrade() -> None:
    raise RuntimeError("Family administrative history requires forward repair or verified restore")
