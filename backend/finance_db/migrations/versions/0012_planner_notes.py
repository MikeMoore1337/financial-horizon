"""#244 additive, account-scoped notes for planner records."""
from alembic import op

revision = "0012_planner_notes"
down_revision = "0011_planner_preferences"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("ALTER TABLE finance.obligations ADD COLUMN note varchar(2000)")
    op.execute("ALTER TABLE finance.loans ADD COLUMN note varchar(2000)")
    op.execute("GRANT UPDATE (note) ON finance.obligations, finance.loans TO fh_finance_runtime")


def downgrade() -> None:
    raise RuntimeError("Planner notes must survive rollback; use compatible forward repair")
