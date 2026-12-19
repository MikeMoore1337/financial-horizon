"""Opaque outgoing requests prevent account enumeration through the outbox."""
from alembic import op

revision = "0020_family_outbox"
down_revision = "0019_family_directory"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        CREATE TABLE finance.family_invitation_requests (
          id uuid PRIMARY KEY,
          profile_id uuid NOT NULL,
          profile_type varchar(8) NOT NULL DEFAULT 'family' CHECK(profile_type='family'),
          role varchar(8) NOT NULL CHECK(role IN ('editor','viewer')),
          created_at timestamptz NOT NULL DEFAULT now(),
          expires_at timestamptz NOT NULL DEFAULT now()+interval '168 hours',
          cancelled_at timestamptz,
          FOREIGN KEY(profile_id,profile_type) REFERENCES finance.finance_profiles(id,profile_type) ON DELETE RESTRICT
        )
    """)
    op.execute("CREATE INDEX family_invitation_requests_profile ON finance.family_invitation_requests(profile_id,created_at)")
    op.execute("ALTER TABLE finance.family_invitation_requests ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE finance.family_invitation_requests FORCE ROW LEVEL SECURITY")
    op.execute("""
        CREATE POLICY family_requests_admin ON finance.family_invitation_requests FOR ALL TO fh_finance_migrator
        USING(profile_id=NULLIF(current_setting('fh.profile_id',true),'')::uuid)
        WITH CHECK(profile_id=NULLIF(current_setting('fh.profile_id',true),'')::uuid)
    """)
    op.execute("""
        CREATE FUNCTION finance.family_request_invitation(request_id uuid, recipient text, requested_role text, digest bytea)
        RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, finance AS $$
        DECLARE target uuid := NULLIF(current_setting('fh.profile_id',true),'')::uuid;
        BEGIN
          PERFORM 1 FROM finance.finance_profiles WHERE id=target AND profile_type='family' AND family_archived_at IS NULL FOR UPDATE;
          IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM finance.family_memberships WHERE profile_id=target
              AND user_id=NULLIF(current_setting('fh.user_id',true),'') AND role='owner') THEN
            RAISE EXCEPTION 'family unavailable' USING ERRCODE='42501'; END IF;
          INSERT INTO finance.family_invitation_requests(id,profile_id,role) VALUES(request_id,target,requested_role);
          IF recipient IS NOT NULL THEN
            BEGIN
              PERFORM finance.family_invite('create',request_id,recipient,requested_role,digest);
            EXCEPTION WHEN check_violation OR unique_violation THEN
              -- Existing member or duplicate pending invitation; preserve the opaque request.
              NULL;
            END;
          END IF;
        END $$
    """)
    op.execute("""
        CREATE FUNCTION finance.family_cancel_request(request_id uuid) RETURNS text
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, finance AS $$
        DECLARE target uuid := NULLIF(current_setting('fh.profile_id',true),'')::uuid;
        BEGIN
          PERFORM 1 FROM finance.finance_profiles WHERE id=target AND profile_type='family' AND family_archived_at IS NULL FOR UPDATE;
          IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM finance.family_memberships WHERE profile_id=target
              AND user_id=NULLIF(current_setting('fh.user_id',true),'') AND role='owner') THEN
            RAISE EXCEPTION 'family unavailable' USING ERRCODE='42501'; END IF;
          UPDATE finance.family_invitation_requests SET cancelled_at=clock_timestamp()
           WHERE id=request_id AND profile_id=target AND cancelled_at IS NULL AND expires_at>clock_timestamp()
             AND NOT EXISTS (SELECT 1 FROM finance.family_invitations i WHERE i.id=request_id AND i.status<>'pending');
          IF NOT FOUND THEN RAISE EXCEPTION 'invitation unavailable' USING ERRCODE='42501'; END IF;
          IF EXISTS (SELECT 1 FROM finance.family_invitations i WHERE i.id=request_id AND i.status='pending') THEN
             PERFORM finance.family_invite('cancel',request_id,NULL,NULL,NULL);
          END IF;
          RETURN 'cancelled';
        END $$
    """)
    op.execute("""
        CREATE FUNCTION finance.family_outbox() RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
        SET search_path = pg_catalog, finance AS $$
          SELECT COALESCE(jsonb_agg(jsonb_build_object('id',r.id,'profile_id',r.profile_id,'role',r.role,
              'created_at',r.created_at,'expires_at',r.expires_at,'status',CASE
                WHEN r.cancelled_at IS NOT NULL THEN 'cancelled'
                WHEN i.status IN ('accepted','declined') THEN i.status
                WHEN r.expires_at<=now() THEN 'expired' ELSE 'pending' END) ORDER BY r.created_at DESC,r.id),'[]'::jsonb)
          FROM finance.family_invitation_requests r LEFT JOIN finance.family_invitations i ON i.id=r.id
          WHERE r.profile_id=NULLIF(current_setting('fh.profile_id',true),'')::uuid
            AND EXISTS (SELECT 1 FROM finance.family_memberships m WHERE m.profile_id=r.profile_id
                    AND m.user_id=NULLIF(current_setting('fh.user_id',true),'') AND m.role='owner')
        $$
    """)
    # The original listing function is incoming-only now; raw real invitation
    # counts must never bypass the opaque outbox.
    op.execute("""
        CREATE OR REPLACE FUNCTION finance.family_invitation_list(incoming boolean) RETURNS jsonb
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, finance AS $$
          SELECT COALESCE(jsonb_agg(jsonb_build_object('id',i.id,'profile_id',i.profile_id,
             'recipient_user_id',i.recipient_user_id,'role',i.role,'created_at',i.created_at,
             'expires_at',i.expires_at,'status',CASE WHEN i.status='pending' AND i.expires_at<=now()
               THEN 'expired' ELSE i.status END) ORDER BY i.created_at DESC,i.id),'[]'::jsonb)
          FROM finance.family_invitations i
          WHERE incoming AND i.recipient_user_id=NULLIF(current_setting('fh.user_id',true),'')
        $$
    """)
    for signature in ("family_request_invitation(uuid,text,text,bytea)", "family_cancel_request(uuid)", "family_outbox()"):
        op.execute(f"REVOKE ALL ON FUNCTION finance.{signature} FROM PUBLIC")
        op.execute(f"GRANT EXECUTE ON FUNCTION finance.{signature} TO fh_finance_runtime")


def downgrade() -> None:
    raise RuntimeError("Invitation history must be preserved through forward repair or verified restore")
