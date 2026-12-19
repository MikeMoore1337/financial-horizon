"""Actor-scoped family directory and invitation inbox."""
from alembic import op

revision = "0019_family_directory"
down_revision = "0018_family_receipts"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        CREATE POLICY family_actor_directory ON finance.family_memberships FOR SELECT TO fh_finance_migrator
        USING (user_id=NULLIF(current_setting('fh.user_id',true),''))
    """)
    op.execute("""
        CREATE POLICY family_profile_directory ON finance.finance_profiles FOR SELECT TO fh_finance_migrator
        USING (profile_type='family' AND EXISTS (SELECT 1 FROM finance.family_memberships m
           WHERE m.profile_id=finance_profiles.id AND m.user_id=NULLIF(current_setting('fh.user_id',true),'')))
    """)
    op.execute("""
        CREATE POLICY family_invitation_inbox ON finance.family_invitations FOR SELECT TO fh_finance_migrator
        USING (recipient_user_id=NULLIF(current_setting('fh.user_id',true),''))
    """)
    op.execute("""
        CREATE FUNCTION finance.family_directory() RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
        SET search_path = pg_catalog, finance AS $$
          SELECT COALESCE(jsonb_agg(jsonb_build_object('profile_id',p.id,'name',p.family_name,
             'archived_at',p.family_archived_at,'role',m.role) ORDER BY p.id),'[]'::jsonb)
          FROM finance.family_memberships m JOIN finance.finance_profiles p ON p.id=m.profile_id
          WHERE p.profile_type='family' AND m.user_id=NULLIF(current_setting('fh.user_id',true),'')
        $$
    """)
    op.execute("""
        CREATE FUNCTION finance.family_invitation_list(incoming boolean) RETURNS jsonb
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, finance AS $$
          SELECT COALESCE(jsonb_agg(jsonb_build_object('id',i.id,'profile_id',i.profile_id,
             'recipient_user_id',i.recipient_user_id,'role',i.role,'created_at',i.created_at,
             'expires_at',i.expires_at,'status',CASE WHEN i.status='pending' AND i.expires_at<=now()
               THEN 'expired' ELSE i.status END) ORDER BY i.created_at DESC,i.id),'[]'::jsonb)
          FROM finance.family_invitations i
          WHERE (incoming AND i.recipient_user_id=NULLIF(current_setting('fh.user_id',true),''))
             OR (NOT incoming AND i.profile_id=NULLIF(current_setting('fh.profile_id',true),'')::uuid
                 AND EXISTS (SELECT 1 FROM finance.family_memberships m WHERE m.profile_id=i.profile_id
                    AND m.user_id=NULLIF(current_setting('fh.user_id',true),'') AND m.role='owner'))
        $$
    """)
    op.execute("""
        CREATE FUNCTION finance.family_accept_inbox(invitation_id uuid) RETURNS text
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, finance AS $$
        DECLARE token_digest bytea;
        BEGIN
          SELECT i.secret_digest INTO token_digest FROM finance.family_invitations i
           WHERE i.id=invitation_id AND i.profile_id=NULLIF(current_setting('fh.profile_id',true),'')::uuid
             AND i.recipient_user_id=NULLIF(current_setting('fh.user_id',true),'');
          IF NOT FOUND THEN RAISE EXCEPTION 'invitation unavailable' USING ERRCODE='42501'; END IF;
          RETURN finance.family_invite('accept',invitation_id,NULL,NULL,token_digest);
        END $$
    """)
    for signature in ("family_directory()", "family_invitation_list(boolean)", "family_accept_inbox(uuid)"):
        op.execute(f"REVOKE ALL ON FUNCTION finance.{signature} FROM PUBLIC")
        op.execute(f"GRANT EXECUTE ON FUNCTION finance.{signature} TO fh_finance_runtime")


def downgrade() -> None:
    raise RuntimeError("Family invitation and membership history require forward repair")
