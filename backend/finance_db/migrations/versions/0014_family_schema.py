"""Family metadata, membership and audit groundwork; runtime stays denied."""
from pathlib import Path

import sqlparse
from alembic import op

revision = "0014_family_schema"
down_revision = "0013_profile_type"
branch_labels = None
depends_on = None


def upgrade() -> None:
    source = (Path(__file__).resolve().parents[1] / "ddl" / "0014_family_schema.sql").read_text(encoding="utf-8")
    for statement in sqlparse.split(source):
        if statement.strip():
            op.get_bind().exec_driver_sql(statement.replace("%", "%%"))


def downgrade() -> None:
    raise RuntimeError("Family memberships and audit require forward repair or verified backup restore")
