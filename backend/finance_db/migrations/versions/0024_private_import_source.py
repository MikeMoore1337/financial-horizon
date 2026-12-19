"""Preserve shared import metadata without exposing another actor's original file."""
from alembic import op

revision = "0024_private_import_source"
down_revision = "0023_family_inbox_metadata"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Metadata remains readable by family members for duplicate detection.
    # Raw source may contain records and settings excluded from the import.
    op.execute("REVOKE SELECT ON finance.import_batches FROM fh_finance_runtime")
    op.execute("""
        GRANT SELECT (profile_id,id,source_sha256,status,base_revision,
                      started_at,committed_at,actor_user_id)
        ON finance.import_batches TO fh_finance_runtime
    """)
    op.execute("""
        CREATE FUNCTION finance.read_import_source(batch_id uuid, digest bytea)
        RETURNS bytea LANGUAGE plpgsql VOLATILE SECURITY DEFINER
        SET search_path = pg_catalog, finance AS $$
        DECLARE
            actor text := NULLIF(current_setting('fh.user_id',true),'');
            target uuid := NULLIF(current_setting('fh.profile_id',true),'')::uuid;
            archived bytea;
        BEGIN
            IF actor IS NULL OR target IS NULL OR batch_id IS NULL
               OR digest IS NULL OR octet_length(digest)<>32
               OR NOT finance.lock_financial_read() THEN
                RETURN NULL;
            END IF;
            SELECT b.source_canonical_json INTO archived
            FROM finance.import_batches b
            JOIN finance.finance_profiles p ON p.id=b.profile_id
            WHERE b.profile_id=target AND b.id=batch_id
              AND b.status='committed' AND b.source_sha256=digest
              AND (b.actor_user_id=actor
                   OR (b.actor_user_id IS NULL AND p.profile_type='personal'));
            RETURN archived;
        END $$;
    """)
    op.execute("REVOKE ALL ON FUNCTION finance.read_import_source(uuid,bytea) FROM PUBLIC")
    op.execute("GRANT EXECUTE ON FUNCTION finance.read_import_source(uuid,bytea) TO fh_finance_runtime")


def downgrade() -> None:
    raise RuntimeError("Import source privacy requires compatible forward repair")
