"""Expose invite context only to the authenticated recipient."""
from alembic import op

revision = "0023_family_inbox_metadata"
down_revision = "0022_family_expiry_audit"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        CREATE POLICY family_profile_inbox ON finance.finance_profiles FOR SELECT TO fh_finance_migrator
        USING (profile_type='family' AND EXISTS (SELECT 1 FROM finance.family_invitations i
          WHERE i.profile_id=finance_profiles.id AND i.recipient_user_id=NULLIF(current_setting('fh.user_id',true),'')))
    """)
    op.execute("""
        CREATE OR REPLACE FUNCTION finance.family_invitation_list(incoming boolean) RETURNS jsonb
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, finance AS $$
          SELECT COALESCE(jsonb_agg(jsonb_build_object('id',i.id,'profile_id',i.profile_id,
             'family_name',p.family_name,'archived_at',p.family_archived_at,
             'recipient_user_id',i.recipient_user_id,'invited_by_user_id',i.invited_by_user_id,
             'role',i.role,'created_at',i.created_at,'expires_at',i.expires_at,
             'status',CASE WHEN i.status='pending' AND i.expires_at<=now() THEN 'expired' ELSE i.status END)
             ORDER BY i.created_at DESC,i.id),'[]'::jsonb)
          FROM finance.family_invitations i JOIN finance.finance_profiles p ON p.id=i.profile_id
          WHERE incoming AND i.recipient_user_id=NULLIF(current_setting('fh.user_id',true),'')
        $$
    """)


def downgrade() -> None:
    raise RuntimeError("Family invitation and audit history require forward repair")
