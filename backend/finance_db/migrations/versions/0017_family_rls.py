"""Operation-specific family financial policies."""
from pathlib import Path
import sqlparse
from alembic import op

revision = "0017_family_rls"
down_revision = "0016_family_invites"
branch_labels = None
depends_on = None


def upgrade() -> None:
    source = (Path(__file__).resolve().parents[1] / "ddl" / "0017_family_rls.sql").read_text(encoding="utf-8")
    for statement in sqlparse.split(source):
        if statement.strip():
            op.get_bind().exec_driver_sql(statement.replace("%", "%%"))


def downgrade() -> None:
    raise RuntimeError("Family permissions require forward repair or verified restore")
