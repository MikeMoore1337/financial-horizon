"""Allow an expense to settle a bill without a second ledger transaction."""
from alembic import op

revision = "0035_expense_links"
down_revision = "0034_valuations"
branch_labels = depends_on = None


def upgrade():
    # Keep the existing tenant policies, amount checks and void-only UPDATE grant.
    op.execute("""
        ALTER TABLE finance.settlements ADD COLUMN expense_transaction_id uuid,
          ADD FOREIGN KEY (profile_id,expense_transaction_id)
          REFERENCES finance.ledger_transactions(profile_id,id) ON DELETE RESTRICT
    """)
    op.execute("""
        CREATE UNIQUE INDEX active_expense_settlement ON finance.settlements
          (profile_id,expense_transaction_id)
          WHERE voided_at IS NULL AND expense_transaction_id IS NOT NULL
    """)
    op.execute("""
        CREATE FUNCTION finance.guard_expense_settlement() RETURNS trigger
        LANGUAGE plpgsql SET search_path = finance, pg_catalog AS $guard$
        BEGIN
          IF TG_TABLE_NAME = 'ledger_transactions' THEN
            IF EXISTS (SELECT 1 FROM settlements WHERE profile_id=NEW.profile_id
                       AND expense_transaction_id=NEW.reversed_transaction_id AND voided_at IS NULL) THEN
              RAISE EXCEPTION 'detach expense before reversing' USING ERRCODE='23514';
            END IF;
          ELSIF TG_TABLE_NAME = 'ledger_payment_links' THEN
            IF EXISTS (SELECT 1 FROM settlements WHERE profile_id=NEW.profile_id
                       AND id=NEW.settlement_id AND expense_transaction_id IS NOT NULL) THEN
              RAISE EXCEPTION 'expense already funds settlement' USING ERRCODE='23514';
            END IF;
          ELSE
            IF NEW.voided_at IS NOT NULL OR NOT EXISTS (
              SELECT 1 FROM ledger_transactions t
              JOIN ledger_postings l ON l.profile_id=t.profile_id AND l.transaction_id=t.id
              JOIN obligations o ON o.profile_id=t.profile_id AND o.id=NEW.obligation_id
              WHERE t.profile_id=NEW.profile_id AND t.id=NEW.expense_transaction_id
                AND t.kind='expense' AND t.occurred_on=NEW.paid_on AND o.direction='expense'
                AND o.deleted_at IS NULL AND l.signed_minor=-NEW.amount_minor
                AND NOT EXISTS (SELECT 1 FROM ledger_transactions r
                    WHERE r.profile_id=t.profile_id AND r.reversed_transaction_id=t.id)
            ) THEN
              RAISE EXCEPTION 'invalid expense settlement' USING ERRCODE='23514';
            END IF;
          END IF;
          RETURN NEW;
        END
        $guard$
    """)
    op.execute("REVOKE ALL ON FUNCTION finance.guard_expense_settlement() FROM PUBLIC")
    op.execute("""
        CREATE TRIGGER check_expense_settlement BEFORE INSERT ON finance.settlements
        FOR EACH ROW WHEN (NEW.expense_transaction_id IS NOT NULL)
        EXECUTE FUNCTION finance.guard_expense_settlement()
    """)
    op.execute("""
        CREATE TRIGGER check_expense_reversal BEFORE INSERT ON finance.ledger_transactions
        FOR EACH ROW WHEN (NEW.reversed_transaction_id IS NOT NULL)
        EXECUTE FUNCTION finance.guard_expense_settlement()
    """)
    op.execute("""
        CREATE TRIGGER check_exclusive_payment BEFORE INSERT ON finance.ledger_payment_links
        FOR EACH ROW WHEN (NEW.settlement_id IS NOT NULL)
        EXECUTE FUNCTION finance.guard_expense_settlement()
    """)
    # Only ordinary payment facts have a payment posting to compensate. The
    # immutable expense reference survives voiding and remains in the audit.
    op.execute("DROP TRIGGER settlement_void_complete ON finance.settlements")
    op.execute("""
        CREATE CONSTRAINT TRIGGER settlement_void_complete
        AFTER UPDATE OF voided_at ON finance.settlements DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW WHEN (NEW.expense_transaction_id IS NULL)
        EXECUTE FUNCTION finance.check_voided_payment_pair()
    """)


def downgrade():
    raise RuntimeError("Retain expense history on application rollback")
