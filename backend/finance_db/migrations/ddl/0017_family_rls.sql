-- Role is obtained from the server-validated actor and selected profile only.
CREATE FUNCTION finance.family_role() RETURNS text LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, finance AS $role$
 SELECT m.role::text FROM finance.family_memberships m
 JOIN finance.finance_profiles p ON p.id=m.profile_id
 WHERE p.profile_type='family' AND p.id=NULLIF(current_setting('fh.profile_id',true),'')::uuid
   AND m.user_id=NULLIF(current_setting('fh.user_id',true),'')
$role$;
REVOKE ALL ON FUNCTION finance.family_role() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finance.family_role() TO fh_finance_runtime;

-- VOLATILE: after the shared serialization lock, obtain a fresh membership
-- snapshot. Family administration and invitation resolution use this row lock.
CREATE FUNCTION finance.family_write_allowed() RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, finance AS $write$
DECLARE
 target uuid := NULLIF(current_setting('fh.profile_id',true),'')::uuid;
 actor text := NULLIF(current_setting('fh.user_id',true),'');
 archived timestamptz;
 membership text;
BEGIN
 IF target IS NULL OR actor IS NULL THEN RETURN false; END IF;
 SELECT family_archived_at INTO archived FROM finance.finance_profiles
 WHERE id=target AND profile_type='family' FOR UPDATE;
 IF NOT FOUND OR archived IS NOT NULL THEN RETURN false; END IF;
 SELECT role INTO membership FROM finance.family_memberships WHERE profile_id=target AND user_id=actor;
 RETURN COALESCE(membership IN ('owner','editor'),false);
END $write$;
REVOKE ALL ON FUNCTION finance.family_write_allowed() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finance.family_write_allowed() TO fh_finance_runtime;

CREATE POLICY profiles_family_select ON finance.finance_profiles FOR SELECT TO fh_finance_runtime
 USING (id=NULLIF(current_setting('fh.profile_id',true),'')::uuid AND profile_type='family'
        AND finance.family_role() IS NOT NULL);
CREATE POLICY profiles_family_update ON finance.finance_profiles FOR UPDATE TO fh_finance_runtime
 USING (id=NULLIF(current_setting('fh.profile_id',true),'')::uuid AND profile_type='family'
        AND finance.family_write_allowed())
 WITH CHECK (id=NULLIF(current_setting('fh.profile_id',true),'')::uuid AND profile_type='family'
        AND finance.family_write_allowed());

-- Preserve personal authorization and all existing grants. The old policy
-- cannot remain unchanged after profile SELECT is extended to family members.
DO $policies$
DECLARE table_name text;
BEGIN
 FOREACH table_name IN ARRAY ARRAY[
    'accounts','obligations','loans','reserves','ledger_transactions','ledger_postings',
    'settlements','loan_payments','ledger_payment_links','reserve_allocations','reserve_events',
    'command_receipts','change_log','import_batches','import_record_map','bank_import_batches',
    'bank_import_rows','budget_categories','budget_rules','budget_assignments','financial_goals',
    'goal_events','planner_preferences'
 ] LOOP
   EXECUTE format('DROP POLICY owner_scope ON finance.%I',table_name);
   EXECUTE format($policy$CREATE POLICY personal_scope ON finance.%I FOR ALL USING (
     profile_id=NULLIF(current_setting('fh.profile_id',true),'')::uuid AND EXISTS (
       SELECT 1 FROM finance.finance_profiles p WHERE p.id=profile_id AND p.profile_type='personal'
       AND p.owner_user_id=NULLIF(current_setting('fh.user_id',true),''))) WITH CHECK (
     profile_id=NULLIF(current_setting('fh.profile_id',true),'')::uuid AND EXISTS (
       SELECT 1 FROM finance.finance_profiles p WHERE p.id=profile_id AND p.profile_type='personal'
       AND p.owner_user_id=NULLIF(current_setting('fh.user_id',true),'')))$policy$,table_name);
   EXECUTE format($policy$CREATE POLICY family_read ON finance.%I FOR SELECT USING (
      profile_id=NULLIF(current_setting('fh.profile_id',true),'')::uuid AND finance.family_role() IS NOT NULL)$policy$,table_name);
   EXECUTE format($policy$CREATE POLICY family_insert ON finance.%I FOR INSERT WITH CHECK (
      profile_id=NULLIF(current_setting('fh.profile_id',true),'')::uuid AND finance.family_write_allowed())$policy$,table_name);
   EXECUTE format($policy$CREATE POLICY family_update ON finance.%I FOR UPDATE USING (
      profile_id=NULLIF(current_setting('fh.profile_id',true),'')::uuid AND finance.family_write_allowed()) WITH CHECK (
      profile_id=NULLIF(current_setting('fh.profile_id',true),'')::uuid AND finance.family_write_allowed())$policy$,table_name);
 END LOOP;
END $policies$;
