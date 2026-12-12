"""#238 additive planner preferences and bounded payment metadata."""
from alembic import op

revision = "0011_planner_preferences"
down_revision = "0010_account_reset"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # 0011 is still unreleased. Preserve the existing wire shape for rows
    # without payment methods, and keep the metadata under obligation RLS.
    op.execute("""
        ALTER TABLE finance.obligations ADD COLUMN payment_methods jsonb
          CHECK (payment_methods IS NULL OR (
            direction='expense' AND recurrence_unit IN ('month','year')
            AND jsonb_typeof(payment_methods)='array'
            AND jsonb_array_length(payment_methods) BETWEEN 1 AND 6
            AND octet_length(payment_methods::text) <= 1610000
          ))
    """)
    op.execute("GRANT UPDATE (payment_methods) ON finance.obligations TO fh_finance_runtime")
    op.execute("""
        CREATE TABLE finance.planner_preferences (
          profile_id uuid NOT NULL UNIQUE REFERENCES finance.finance_profiles(id) ON DELETE CASCADE,
          id uuid NOT NULL,
          entity_revision bigint NOT NULL DEFAULT 1
            CHECK (entity_revision BETWEEN 1 AND 9007199254740991),
          categories jsonb NOT NULL CHECK (jsonb_typeof(categories)='array'
              AND jsonb_array_length(categories) <= 100),
          payment_reminders jsonb NOT NULL CHECK (jsonb_typeof(payment_reminders)='object'),
          PRIMARY KEY (profile_id,id)
        )
    """)
    op.execute("ALTER TABLE finance.planner_preferences ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE finance.planner_preferences FORCE ROW LEVEL SECURITY")
    op.execute("""
        CREATE POLICY owner_scope ON finance.planner_preferences
        USING (profile_id = NULLIF(current_setting('fh.profile_id',true),'')::uuid
          AND EXISTS (SELECT 1 FROM finance.finance_profiles p WHERE p.id=profile_id))
        WITH CHECK (profile_id = NULLIF(current_setting('fh.profile_id',true),'')::uuid
          AND EXISTS (SELECT 1 FROM finance.finance_profiles p WHERE p.id=profile_id))
    """)
    op.execute("GRANT SELECT,INSERT ON finance.planner_preferences TO fh_finance_runtime")
    op.execute("GRANT UPDATE (entity_revision,categories,payment_reminders) ON finance.planner_preferences TO fh_finance_runtime")


def downgrade() -> None:
    raise RuntimeError("Planner preferences must survive rollback; use compatible forward repair")
