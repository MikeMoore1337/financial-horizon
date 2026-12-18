"""Prepare finance profiles for families without changing existing access.

This revision does not create families or grant runtime access to them.
"""
from pathlib import Path

import sqlparse
from alembic import op

revision = "0013_profile_type"
down_revision = "0012_planner_notes"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    bind.exec_driver_sql("ALTER TABLE finance.finance_profiles ADD COLUMN profile_type varchar(8) NOT NULL DEFAULT 'personal' CHECK (profile_type IN ('personal','family'))")
    bind.exec_driver_sql("ALTER TABLE finance.finance_profiles DROP CONSTRAINT finance_profiles_owner_user_id_key")
    bind.exec_driver_sql("CREATE UNIQUE INDEX finance_profiles_personal_owner_key ON finance.finance_profiles(owner_user_id) WHERE profile_type = 'personal'")
    # The current public runtime may provision only personal profiles. Family
    # creation requires its own audited, atomic owner/membership operation.
    bind.exec_driver_sql("DROP POLICY profiles_owner ON finance.finance_profiles")
    bind.exec_driver_sql("""
        CREATE POLICY profiles_owner ON finance.finance_profiles
        USING (profile_type = 'personal'
          AND owner_user_id = NULLIF(current_setting('fh.user_id', true),'')
          AND id = NULLIF(current_setting('fh.profile_id', true),'')::uuid)
        WITH CHECK (profile_type = 'personal'
          AND owner_user_id = NULLIF(current_setting('fh.user_id', true),'')
          AND id = NULLIF(current_setting('fh.profile_id', true),'')::uuid)
    """)
    # Preserve the reviewed reset function exactly, adding a personal-only
    # guard to both the locked lookup and the final DELETE. Fail closed if
    # the historical source no longer has the expected definition.
    source = (Path(__file__).resolve().parents[1] / 'ddl' / '0010_account_reset.sql').read_text(encoding='utf-8')
    function = next(s for s in sqlparse.split(source) if 'CREATE FUNCTION finance.replace_financial_profile(' in s)
    old = 'WHERE id = scoped_profile AND owner_user_id = actor FOR UPDATE;'
    delete = 'WHERE id=scoped_profile AND owner_user_id=actor;'
    if function.count(old) != 1 or function.count(delete) != 1:
        raise RuntimeError('Unexpected account reset definition; refusing migration')
    function = function.replace('CREATE FUNCTION finance.replace_financial_profile(', 'CREATE OR REPLACE FUNCTION finance.replace_financial_profile(', 1)
    function = function.replace(old, "WHERE id = scoped_profile AND owner_user_id = actor AND profile_type = 'personal' FOR UPDATE;")
    function = function.replace(delete, "WHERE id=scoped_profile AND owner_user_id=actor AND profile_type='personal';")
    bind.exec_driver_sql(function.replace('%', '%%'))


def downgrade() -> None:
    raise RuntimeError('Profile types and financial history require forward repair or verified backup restore')
