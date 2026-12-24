"""Personal overview layout, independent from shared financial revisions."""
from alembic import op

revision = "0030_display"
down_revision = "0029_automation"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        CREATE TABLE finance.display_preferences (
            profile_id uuid NOT NULL REFERENCES finance.finance_profiles(id) ON DELETE CASCADE,
            user_id text NOT NULL,
            device text NOT NULL CHECK(device IN ('desktop','mobile')),
            payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='object'),
            revision bigint NOT NULL DEFAULT 1 CHECK(revision>0),
            PRIMARY KEY(profile_id,user_id,device)
        )
    """)
    op.execute("ALTER TABLE finance.display_preferences ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE finance.display_preferences FORCE ROW LEVEL SECURITY")
    op.execute("""
        CREATE POLICY personal_display ON finance.display_preferences TO fh_finance_runtime
        USING (profile_id=nullif(current_setting('fh.profile_id',true),'')::uuid
          AND user_id=nullif(current_setting('fh.user_id',true),'')
          AND EXISTS (SELECT 1 FROM finance.finance_profiles p WHERE p.id=display_preferences.profile_id))
    """)
    op.execute("GRANT SELECT, INSERT, UPDATE ON finance.display_preferences TO fh_finance_runtime")


def downgrade():
    op.execute("DROP TABLE finance.display_preferences")
