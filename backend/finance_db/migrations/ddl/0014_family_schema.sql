-- Family data is deliberately inaccessible to runtime until audited APIs and
-- operation-specific policies are added. Existing profiles are not changed.
ALTER TABLE finance.finance_profiles
  ADD COLUMN family_name varchar(120),
  ADD COLUMN family_archived_at timestamptz,
  ADD CONSTRAINT finance_profile_family_metadata CHECK (
    (profile_type = 'personal' AND family_name IS NULL AND family_archived_at IS NULL)
    OR (profile_type = 'family' AND family_name IS NOT NULL
        AND length(btrim(family_name)) BETWEEN 1 AND 120)
  );
ALTER TABLE finance.finance_profiles ADD CONSTRAINT finance_profiles_id_type_key UNIQUE (id,profile_type);

CREATE TABLE finance.family_memberships (
  profile_id uuid NOT NULL,
  profile_type varchar(8) NOT NULL DEFAULT 'family' CHECK (profile_type = 'family'),
  FOREIGN KEY (profile_id,profile_type) REFERENCES finance.finance_profiles(id,profile_type) ON DELETE RESTRICT,
  user_id varchar(32) NOT NULL CHECK (user_id ~ '^[0-9a-f]{32}$'),
  role varchar(8) NOT NULL CHECK (role IN ('owner','editor','viewer')),
  joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (profile_id,user_id)
);
CREATE UNIQUE INDEX family_memberships_one_owner
  ON finance.family_memberships(profile_id) WHERE role = 'owner';
CREATE INDEX family_memberships_by_user ON finance.family_memberships(user_id,profile_id);

CREATE TABLE finance.family_invitations (
  id uuid PRIMARY KEY,
  profile_id uuid NOT NULL,
  profile_type varchar(8) NOT NULL DEFAULT 'family' CHECK (profile_type = 'family'),
  FOREIGN KEY (profile_id,profile_type) REFERENCES finance.finance_profiles(id,profile_type) ON DELETE RESTRICT,
  recipient_user_id varchar(32) NOT NULL CHECK (recipient_user_id ~ '^[0-9a-f]{32}$'),
  invited_by_user_id varchar(32) NOT NULL CHECK (invited_by_user_id ~ '^[0-9a-f]{32}$'),
  role varchar(8) NOT NULL CHECK (role IN ('editor','viewer')),
  secret_digest bytea NOT NULL UNIQUE CHECK (octet_length(secret_digest) = 32),
  status varchar(12) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','accepted','declined','cancelled','expired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '168 hours'),
  resolved_at timestamptz,
  CHECK (expires_at = created_at + interval '168 hours'),
  CHECK ((status = 'pending') = (resolved_at IS NULL))
);
CREATE UNIQUE INDEX family_invitations_one_pending
  ON finance.family_invitations(profile_id,recipient_user_id) WHERE status = 'pending';
CREATE INDEX family_invitations_recipient ON finance.family_invitations(recipient_user_id,status);

-- A resolved invitation cannot be replayed or have its recipient, role or
-- digest rewritten. Expiry is checked at the actual transition time.
CREATE FUNCTION finance.guard_family_invitation_transition() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, finance AS $family_invitation$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' OR NEW.resolved_at IS NOT NULL THEN
      RAISE EXCEPTION 'new invitation must be pending' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status <> 'pending' OR NEW.status NOT IN ('accepted','declined','cancelled','expired')
     OR NEW.id IS DISTINCT FROM OLD.id OR NEW.profile_id IS DISTINCT FROM OLD.profile_id
     OR NEW.profile_type IS DISTINCT FROM OLD.profile_type
     OR NEW.recipient_user_id IS DISTINCT FROM OLD.recipient_user_id
     OR NEW.invited_by_user_id IS DISTINCT FROM OLD.invited_by_user_id
     OR NEW.role IS DISTINCT FROM OLD.role OR NEW.secret_digest IS DISTINCT FROM OLD.secret_digest
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
    RAISE EXCEPTION 'invalid invitation transition' USING ERRCODE = '23514';
  END IF;
  IF (NEW.status IN ('accepted','declined') AND clock_timestamp() >= OLD.expires_at)
     OR (NEW.status = 'expired' AND clock_timestamp() < OLD.expires_at) THEN
    RAISE EXCEPTION 'invitation expiration mismatch' USING ERRCODE = '23514';
  END IF;
  NEW.resolved_at := clock_timestamp();
  RETURN NEW;
END $family_invitation$;
REVOKE ALL ON FUNCTION finance.guard_family_invitation_transition() FROM PUBLIC;
CREATE TRIGGER family_invitation_transition BEFORE INSERT OR UPDATE ON finance.family_invitations
  FOR EACH ROW EXECUTE FUNCTION finance.guard_family_invitation_transition();
CREATE TABLE finance.family_admin_events (
  id uuid PRIMARY KEY,
  profile_id uuid NOT NULL,
  profile_type varchar(8) NOT NULL DEFAULT 'family' CHECK (profile_type = 'family'),
  FOREIGN KEY (profile_id,profile_type) REFERENCES finance.finance_profiles(id,profile_type) ON DELETE RESTRICT,
  actor_user_id varchar(32) NOT NULL CHECK (actor_user_id ~ '^[0-9a-f]{32}$'),
  subject_user_id varchar(32) CHECK (subject_user_id ~ '^[0-9a-f]{32}$'),
  event_type varchar(32) NOT NULL CHECK (event_type IN
    ('family_created','invitation_created','invitation_accepted','invitation_declined',
     'invitation_cancelled','invitation_expired','role_changed','member_removed',
     'member_left','ownership_transferred','family_archived')),
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX family_admin_events_profile ON finance.family_admin_events(profile_id,occurred_at,id);

ALTER TABLE finance.family_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.family_memberships FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.family_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.family_invitations FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.family_admin_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.family_admin_events FORCE ROW LEVEL SECURITY;
-- The narrow migrator read policies exist only for the deferred integrity
-- trigger. No application role gets access to the three tables in this step.
CREATE POLICY family_memberships_integrity_read ON finance.family_memberships FOR SELECT
  USING (current_user = 'fh_finance_migrator'
    AND profile_id = NULLIF(current_setting('fh.profile_id',true),'')::uuid);
CREATE POLICY profiles_integrity_read ON finance.finance_profiles FOR SELECT
  USING (current_user = 'fh_finance_migrator'
    AND id = NULLIF(current_setting('fh.profile_id',true),'')::uuid);

CREATE FUNCTION finance.check_family_ownership() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, finance AS $family_integrity$
DECLARE
  target uuid;
  p finance.finance_profiles%ROWTYPE;
  owner_count integer;
  matching_count integer;
BEGIN
  IF TG_TABLE_NAME = 'finance_profiles' THEN
    -- The personal reset function rotates fh.profile_id inside one transaction.
    -- Personal INSERTs and ordinary personal updates cannot add memberships;
    -- the membership trigger independently validates membership changes.
    IF NEW.profile_type = 'personal' AND
       (TG_OP = 'INSERT' OR OLD.profile_type = 'personal') THEN
      RETURN NULL;
    END IF;
    target := NEW.id;
  ELSE
    IF TG_OP = 'UPDATE' AND NEW.profile_id IS DISTINCT FROM OLD.profile_id THEN
      RAISE EXCEPTION 'membership profile is immutable' USING ERRCODE = '23514';
    END IF;
    target := COALESCE(NEW.profile_id, OLD.profile_id);
  END IF;
  IF target IS DISTINCT FROM NULLIF(current_setting('fh.profile_id',true),'')::uuid THEN
    RAISE EXCEPTION 'family integrity scope mismatch' USING ERRCODE = '23514';
  END IF;
  SELECT * INTO p FROM finance.finance_profiles WHERE id = target;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  SELECT count(*) FILTER (WHERE role = 'owner'),
         count(*) FILTER (WHERE role = 'owner' AND user_id = p.owner_user_id)
    INTO owner_count, matching_count
    FROM finance.family_memberships WHERE profile_id = target;
  IF p.profile_type = 'personal' THEN
    IF EXISTS (SELECT 1 FROM finance.family_memberships WHERE profile_id = target) THEN
      RAISE EXCEPTION 'personal profiles cannot have family members' USING ERRCODE = '23514';
    END IF;
  ELSIF (p.family_archived_at IS NULL AND (owner_count <> 1 OR matching_count <> 1))
        OR (owner_count > 0 AND matching_count <> 1) THEN
    RAISE EXCEPTION 'family ownership invariant violated' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $family_integrity$;
REVOKE ALL ON FUNCTION finance.check_family_ownership() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER profile_family_ownership
  AFTER INSERT OR UPDATE ON finance.finance_profiles DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION finance.check_family_ownership();
CREATE CONSTRAINT TRIGGER membership_family_ownership
  AFTER INSERT OR UPDATE OR DELETE ON finance.family_memberships DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION finance.check_family_ownership();

CREATE FUNCTION finance.reject_family_admin_event_mutation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, finance AS $family_audit$
BEGIN
  RAISE EXCEPTION 'family administration audit is append only' USING ERRCODE = '23514';
END $family_audit$;
REVOKE ALL ON FUNCTION finance.reject_family_admin_event_mutation() FROM PUBLIC;
CREATE TRIGGER family_admin_events_no_truncate BEFORE TRUNCATE ON finance.family_admin_events
  FOR EACH STATEMENT EXECUTE FUNCTION finance.reject_family_admin_event_mutation();
CREATE TRIGGER family_admin_events_immutable BEFORE UPDATE OR DELETE ON finance.family_admin_events
  FOR EACH ROW EXECUTE FUNCTION finance.reject_family_admin_event_mutation();
REVOKE ALL ON finance.family_memberships, finance.family_invitations, finance.family_admin_events FROM PUBLIC;
