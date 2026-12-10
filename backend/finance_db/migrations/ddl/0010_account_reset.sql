-- Explicit owner-authorized reset only. Ordinary journal writes, RLS, and
-- table grants remain unchanged. No reset happens when this DDL is applied.
-- The reset transaction is the sole writer of the transient owner marker.
CREATE OR REPLACE FUNCTION finance.reject_audit_mutation()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, finance
AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_user = 'fh_finance_migrator' THEN
    IF OLD.profile_id = NULLIF(current_setting('fh.profile_id',true),'')::uuid
       AND EXISTS (
         SELECT 1 FROM finance.profile_reset_state r
         WHERE r.owner_user_id = NULLIF(current_setting('fh.user_id',true),'')
           AND r.previous_profile_id = OLD.profile_id
           AND r.reset_xid = txid_current()
       ) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'financial journal is append only' USING ERRCODE='23514';
END $$;

REVOKE ALL ON FUNCTION finance.reject_audit_mutation() FROM PUBLIC;

CREATE FUNCTION finance.replace_financial_profile(
  expected_profile uuid, expected_revision bigint, reset_request_id uuid,
  replacement_profile uuid
) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, finance
AS $$
DECLARE
  actor text := NULLIF(current_setting('fh.user_id',true),'');
  scoped_profile uuid := NULLIF(current_setting('fh.profile_id',true),'')::uuid;
  actual_revision bigint;
  previous_generation bigint := 0;
  registered_profile uuid;
  previous_request uuid;
  next_generation bigint;
BEGIN
  -- The caller is the existing server runtime, with a scope installed only
  -- after FH session verification. Request data never sets the actor.
  IF session_user <> 'fh_finance_runtime' OR current_user <> 'fh_finance_migrator'
     OR actor IS NULL OR scoped_profile IS NULL
     OR expected_profile IS DISTINCT FROM scoped_profile
     OR expected_revision IS NULL OR expected_revision < 0
     OR expected_revision > 9007199254740991
     OR reset_request_id IS NULL OR reset_request_id = '00000000-0000-0000-0000-000000000000'
     OR replacement_profile IS NULL OR replacement_profile = scoped_profile
     OR replacement_profile = '00000000-0000-0000-0000-000000000000' THEN
    RAISE EXCEPTION 'invalid financial reset scope' USING ERRCODE='42501';
  END IF;

  -- Same row lock as every financial writer. A concurrent command changes
  -- the revision and invalidates the consent rather than being erased.
  SELECT revision INTO actual_revision FROM finance.finance_profiles
    WHERE id = scoped_profile AND owner_user_id = actor FOR UPDATE;
  IF NOT FOUND OR actual_revision IS DISTINCT FROM expected_revision THEN
    RETURN NULL;
  END IF;

  SELECT current_profile_id,generation,request_id
    INTO registered_profile,previous_generation,previous_request
    FROM finance.profile_reset_state WHERE owner_user_id = actor FOR UPDATE;
  IF FOUND AND (registered_profile IS DISTINCT FROM scoped_profile
                OR previous_request = reset_request_id) THEN
    RETURN NULL;
  END IF;
  next_generation := COALESCE(previous_generation,0) + 1;

  -- The marker is writable only by the schema owner inside this transaction.
  -- Its FK to the new profile is deferred; no scope is published mid-reset.
  INSERT INTO finance.profile_reset_state
    (owner_user_id,current_profile_id,previous_profile_id,request_id,
     previous_revision,generation,reset_xid)
    VALUES (actor,replacement_profile,scoped_profile,reset_request_id,
            actual_revision,next_generation,txid_current())
    ON CONFLICT (owner_user_id) DO UPDATE SET
      current_profile_id=EXCLUDED.current_profile_id,
      previous_profile_id=EXCLUDED.previous_profile_id,
      request_id=EXCLUDED.request_id,
      previous_revision=EXCLUDED.previous_revision,
      generation=EXCLUDED.generation,
      reset_xid=EXCLUDED.reset_xid;

  -- Explicit dependency order, static statements, a single verified scope.
  -- No dynamic SQL, global cleanup, trigger disabling or RLS override.
  DELETE FROM finance.goal_events WHERE profile_id=scoped_profile;
  DELETE FROM finance.financial_goals WHERE profile_id=scoped_profile;
  DELETE FROM finance.budget_assignments WHERE profile_id=scoped_profile;
  DELETE FROM finance.budget_rules WHERE profile_id=scoped_profile;
  DELETE FROM finance.budget_categories WHERE profile_id=scoped_profile;
  DELETE FROM finance.bank_import_rows WHERE profile_id=scoped_profile;
  DELETE FROM finance.bank_import_batches WHERE profile_id=scoped_profile;
  DELETE FROM finance.reserve_events WHERE profile_id=scoped_profile;
  DELETE FROM finance.reserve_allocations WHERE profile_id=scoped_profile;
  DELETE FROM finance.ledger_payment_links WHERE profile_id=scoped_profile;
  DELETE FROM finance.ledger_postings WHERE profile_id=scoped_profile;
  DELETE FROM finance.settlements WHERE profile_id=scoped_profile;
  DELETE FROM finance.loan_payments WHERE profile_id=scoped_profile;
  DELETE FROM finance.ledger_transactions WHERE profile_id=scoped_profile;
  DELETE FROM finance.reserves WHERE profile_id=scoped_profile;
  DELETE FROM finance.obligations WHERE profile_id=scoped_profile;
  DELETE FROM finance.loans WHERE profile_id=scoped_profile;
  DELETE FROM finance.accounts WHERE profile_id=scoped_profile;
  DELETE FROM finance.import_record_map WHERE profile_id=scoped_profile;
  DELETE FROM finance.import_batches WHERE profile_id=scoped_profile;
  DELETE FROM finance.command_receipts WHERE profile_id=scoped_profile;
  DELETE FROM finance.change_log WHERE profile_id=scoped_profile;
  DELETE FROM finance.finance_profiles WHERE id=scoped_profile AND owner_user_id=actor;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'financial profile reset was not applied' USING ERRCODE='23514';
  END IF;

  PERFORM set_config('fh.profile_id',replacement_profile::text,true);
  INSERT INTO finance.finance_profiles(id,owner_user_id)
    VALUES (replacement_profile,actor);
  UPDATE finance.profile_reset_state SET reset_xid=NULL WHERE owner_user_id=actor;
  PERFORM set_config('fh.profile_id',scoped_profile::text,true);
  RETURN next_generation;
END $$;

REVOKE ALL ON FUNCTION finance.replace_financial_profile(uuid,bigint,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finance.replace_financial_profile(uuid,bigint,uuid,uuid) TO fh_finance_runtime;
