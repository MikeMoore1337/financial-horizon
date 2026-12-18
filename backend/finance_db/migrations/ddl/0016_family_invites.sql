-- Invitation transitions use the same profile row lock as family administration.
CREATE POLICY family_admin_invitations ON finance.family_invitations FOR ALL TO fh_finance_migrator
 USING (profile_id = NULLIF(current_setting('fh.profile_id',true),'')::uuid)
 WITH CHECK (profile_id = NULLIF(current_setting('fh.profile_id',true),'')::uuid);
CREATE FUNCTION finance.family_invite(action text, invitation_id uuid, recipient text DEFAULT NULL,
 requested_role text DEFAULT NULL, digest bytea DEFAULT NULL)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, finance AS $invite$
DECLARE
 actor text := NULLIF(current_setting('fh.user_id',true),'');
 target uuid := NULLIF(current_setting('fh.profile_id',true),'')::uuid;
 profile finance.finance_profiles%ROWTYPE;
 invitation finance.family_invitations%ROWTYPE;
 result text;
BEGIN
 IF session_user <> 'fh_finance_runtime' OR actor IS NULL OR target IS NULL OR invitation_id IS NULL THEN
   RAISE EXCEPTION 'invalid family invitation context' USING ERRCODE='42501'; END IF;
 SELECT * INTO profile FROM finance.finance_profiles WHERE id=target AND profile_type='family' FOR UPDATE;
 IF NOT FOUND OR profile.family_archived_at IS NOT NULL THEN
   RAISE EXCEPTION 'family unavailable' USING ERRCODE='42501'; END IF;
 IF action IN ('create','cancel') AND NOT EXISTS (SELECT 1 FROM finance.family_memberships
      WHERE profile_id=target AND user_id=actor AND role='owner') THEN
   RAISE EXCEPTION 'invitation administration denied' USING ERRCODE='42501'; END IF;
 IF action='create' THEN
   IF recipient IS NULL OR recipient !~ '^[0-9a-f]{32}$' OR requested_role IS NULL
       OR requested_role NOT IN ('editor','viewer') OR digest IS NULL OR octet_length(digest)<>32
       OR EXISTS (SELECT 1 FROM finance.family_memberships WHERE profile_id=target AND user_id=recipient) THEN
     RAISE EXCEPTION 'invitation unavailable' USING ERRCODE='23514'; END IF;
   UPDATE finance.family_invitations SET status='expired'
      WHERE profile_id=target AND recipient_user_id=recipient AND status='pending' AND expires_at<=clock_timestamp();
   INSERT INTO finance.family_invitations(id,profile_id,recipient_user_id,invited_by_user_id,role,secret_digest)
      VALUES(invitation_id,target,recipient,actor,requested_role,digest);
   result := 'created';
 ELSE
   SELECT * INTO invitation FROM finance.family_invitations WHERE profile_id=target AND id=invitation_id FOR UPDATE;
   IF NOT FOUND OR invitation.status<>'pending' OR (action<>'cancel' AND invitation.recipient_user_id<>actor) THEN
     RAISE EXCEPTION 'invitation unavailable' USING ERRCODE='42501'; END IF;
   IF action NOT IN ('accept','decline','cancel') OR action IS NULL THEN
     RAISE EXCEPTION 'invalid invitation operation' USING ERRCODE='23514'; END IF;
   IF action='accept' AND (digest IS NULL OR invitation.secret_digest<>digest) THEN
     RAISE EXCEPTION 'invitation unavailable' USING ERRCODE='42501'; END IF;
   recipient := invitation.recipient_user_id;
   IF invitation.expires_at <= clock_timestamp() THEN
     result := 'expired';
   ELSIF action='accept' THEN
     IF EXISTS (SELECT 1 FROM finance.family_memberships WHERE profile_id=target AND user_id=actor) THEN
       RAISE EXCEPTION 'membership already exists' USING ERRCODE='23514'; END IF;
     INSERT INTO finance.family_memberships(profile_id,user_id,role) VALUES(target,actor,invitation.role);
     result := 'accepted';
   ELSIF action='decline' THEN result := 'declined';
   ELSE result := 'cancelled'; END IF;
   UPDATE finance.family_invitations SET status=result WHERE id=invitation_id AND profile_id=target;
 END IF;
 INSERT INTO finance.family_admin_events(id,profile_id,actor_user_id,subject_user_id,event_type)
 VALUES(gen_random_uuid(),target,actor,recipient,'invitation_'||result);
 RETURN result;
END $invite$;
REVOKE ALL ON FUNCTION finance.family_invite(text,uuid,text,text,bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finance.family_invite(text,uuid,text,text,bytea) TO fh_finance_runtime;
