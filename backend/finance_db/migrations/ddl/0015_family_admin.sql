-- Administrative operations are callable only by the restricted runtime and
-- use the authenticated transaction context. Direct table writes stay denied.
CREATE POLICY family_admin_profiles ON finance.finance_profiles FOR ALL TO fh_finance_migrator
 USING (id = NULLIF(current_setting('fh.profile_id',true),'')::uuid AND profile_type='family')
 WITH CHECK (id = NULLIF(current_setting('fh.profile_id',true),'')::uuid AND profile_type='family');
CREATE POLICY family_admin_members ON finance.family_memberships FOR ALL TO fh_finance_migrator
 USING (profile_id = NULLIF(current_setting('fh.profile_id',true),'')::uuid)
 WITH CHECK (profile_id = NULLIF(current_setting('fh.profile_id',true),'')::uuid);
CREATE POLICY family_admin_audit ON finance.family_admin_events FOR INSERT TO fh_finance_migrator
 WITH CHECK (profile_id = NULLIF(current_setting('fh.profile_id',true),'')::uuid
 AND actor_user_id = NULLIF(current_setting('fh.user_id',true),''));

CREATE FUNCTION finance.family_manage(action text, target_user text DEFAULT NULL,
  requested_role text DEFAULT NULL, requested_name text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, finance AS $manage$
DECLARE
  actor text := NULLIF(current_setting('fh.user_id',true),'');
  target uuid := NULLIF(current_setting('fh.profile_id',true),'')::uuid;
  profile finance.finance_profiles%ROWTYPE;
  member_role text;
  event text;
BEGIN
 IF session_user <> 'fh_finance_runtime' OR actor IS NULL OR actor !~ '^[0-9a-f]{32}$' OR target IS NULL THEN
   RAISE EXCEPTION 'invalid family context' USING ERRCODE='42501';
 END IF;
 IF action = 'create' THEN
   IF requested_name IS NULL OR length(btrim(requested_name)) NOT BETWEEN 1 AND 120 THEN
     RAISE EXCEPTION 'invalid family name' USING ERRCODE='23514';
   END IF;
   INSERT INTO finance.finance_profiles(id,owner_user_id,profile_type,family_name)
     VALUES (target,actor,'family',btrim(requested_name));
   INSERT INTO finance.family_memberships(profile_id,user_id,role) VALUES (target,actor,'owner');
   event := 'family_created';
 ELSE
   SELECT * INTO profile FROM finance.finance_profiles WHERE id=target AND profile_type='family' FOR UPDATE;
   IF NOT FOUND THEN RAISE EXCEPTION 'family unavailable' USING ERRCODE='42501'; END IF;
   SELECT role INTO member_role FROM finance.family_memberships WHERE profile_id=target AND user_id=actor;
   IF member_role IS NULL OR (action <> 'leave' AND member_role <> 'owner') THEN
     RAISE EXCEPTION 'family administration denied' USING ERRCODE='42501';
   END IF;
   IF profile.family_archived_at IS NOT NULL AND action <> 'leave' THEN
     RAISE EXCEPTION 'archived family' USING ERRCODE='42501';
   END IF;
   CASE action
    WHEN 'role' THEN
     IF requested_role IS NULL OR requested_role NOT IN ('editor','viewer') THEN
       RAISE EXCEPTION 'invalid member role' USING ERRCODE='23514'; END IF;
     UPDATE finance.family_memberships SET role=requested_role WHERE profile_id=target AND user_id=target_user AND role<>'owner';
     IF NOT FOUND THEN RAISE EXCEPTION 'member unavailable' USING ERRCODE='42501'; END IF;
     event := 'role_changed';
    WHEN 'remove' THEN
     DELETE FROM finance.family_memberships WHERE profile_id=target AND user_id=target_user AND role<>'owner';
     IF NOT FOUND THEN RAISE EXCEPTION 'member unavailable' USING ERRCODE='42501'; END IF;
     event := 'member_removed';
    WHEN 'leave' THEN
     IF member_role='owner' AND profile.family_archived_at IS NULL THEN
       RAISE EXCEPTION 'transfer ownership first' USING ERRCODE='42501'; END IF;
     DELETE FROM finance.family_memberships WHERE profile_id=target AND user_id=actor;
     target_user := actor;
     event := 'member_left';
    WHEN 'transfer' THEN
     IF target_user IS NULL OR target_user=actor OR NOT EXISTS (
       SELECT 1 FROM finance.family_memberships WHERE profile_id=target AND user_id=target_user AND role<>'owner') THEN
       RAISE EXCEPTION 'member unavailable' USING ERRCODE='42501'; END IF;
     UPDATE finance.family_memberships SET role='editor' WHERE profile_id=target AND user_id=actor;
     UPDATE finance.family_memberships SET role='owner' WHERE profile_id=target AND user_id=target_user;
     UPDATE finance.finance_profiles SET owner_user_id=target_user WHERE id=target;
     event := 'ownership_transferred';
    WHEN 'archive' THEN
     UPDATE finance.finance_profiles SET family_archived_at=clock_timestamp() WHERE id=target;
     event := 'family_archived';
    ELSE RAISE EXCEPTION 'unsupported family action' USING ERRCODE='23514';
   END CASE;
 END IF;
 INSERT INTO finance.family_admin_events(id,profile_id,actor_user_id,subject_user_id,event_type)
 VALUES (gen_random_uuid(),target,actor,target_user,event);
END $manage$;
REVOKE ALL ON FUNCTION finance.family_manage(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finance.family_manage(text,text,text,text) TO fh_finance_runtime;

CREATE FUNCTION finance.family_metadata() RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, finance AS $metadata$
DECLARE
 actor text := NULLIF(current_setting('fh.user_id',true),'');
 target uuid := NULLIF(current_setting('fh.profile_id',true),'')::uuid;
 result jsonb;
BEGIN
 IF session_user <> 'fh_finance_runtime' OR actor IS NULL OR target IS NULL THEN
   RAISE EXCEPTION 'invalid family context' USING ERRCODE='42501'; END IF;
 SELECT jsonb_build_object('profile_id',p.id,'name',p.family_name,'archived_at',p.family_archived_at,
   'role',m.role,'members',(SELECT jsonb_agg(jsonb_build_object('user_id',f.user_id,'role',f.role) ORDER BY f.user_id)
    FROM finance.family_memberships f WHERE f.profile_id=p.id)) INTO result
 FROM finance.finance_profiles p JOIN finance.family_memberships m ON m.profile_id=p.id
 WHERE p.id=target AND p.profile_type='family' AND m.user_id=actor;
 IF result IS NULL THEN RAISE EXCEPTION 'family unavailable' USING ERRCODE='42501'; END IF;
 RETURN result;
END $metadata$;
REVOKE ALL ON FUNCTION finance.family_metadata() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finance.family_metadata() TO fh_finance_runtime;
