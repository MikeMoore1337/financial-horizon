"""Scoped alert delivery queue. No notification text or endpoints."""
from alembic import op

revision="0033_alerts"
down_revision="0032_weekly"
branch_labels=None
depends_on=None


def upgrade():
    op.execute("""CREATE TABLE finance.alert_deliveries(
        profile_id uuid NOT NULL REFERENCES finance.finance_profiles(id) ON DELETE CASCADE,
        user_id text NOT NULL, device_key text NOT NULL, event_key text NOT NULL,
        state text NOT NULL CHECK(state IN ('queued','sending','retry','accepted','failed','expired')),
        attempts integer NOT NULL CHECK(attempts BETWEEN 0 AND 3),
        next_run_at timestamptz NOT NULL,
        PRIMARY KEY(profile_id,user_id,device_key,event_key))""")
    op.execute("CREATE INDEX alerts_due ON finance.alert_deliveries(state,next_run_at)")
    op.execute("ALTER TABLE finance.alert_deliveries ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE finance.alert_deliveries FORCE ROW LEVEL SECURITY")
    condition="""(profile_id=nullif(current_setting('fh.profile_id',true),'')::uuid
        AND user_id=nullif(current_setting('fh.user_id',true),'')
        AND EXISTS(SELECT 1 FROM finance.finance_profiles p WHERE p.id=profile_id))"""
    op.execute("CREATE POLICY alert_owner ON finance.alert_deliveries FOR ALL TO fh_finance_runtime USING "
               +condition+" WITH CHECK "+condition)
    op.execute("GRANT SELECT, INSERT, UPDATE, DELETE ON finance.alert_deliveries TO fh_finance_runtime")


def downgrade():
    raise RuntimeError("Retain delivery keys to prevent duplicate reminders")
