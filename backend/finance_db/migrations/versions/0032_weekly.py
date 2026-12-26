"""Calendar weeks are anchored to the original local date."""
from alembic import op

revision = "0032_weekly"
down_revision = "0031_favorites"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""ALTER TABLE finance.obligations
        DROP CONSTRAINT obligations_recurrence_unit_check,
        ADD CONSTRAINT obligations_recurrence_unit_check
        CHECK (recurrence_unit IN ('none','week','month','year'))""")


def downgrade():
    raise RuntimeError("Preserve weekly payment history on application rollback")
