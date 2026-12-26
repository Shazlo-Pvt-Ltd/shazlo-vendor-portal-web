"""every function pins search_path; the freeze on submitted content waits for a submit

Revision ID: 0021
Revises: 0020
Create Date: 2026-12-25

- The functions of 0002 to 0009 pin `search_path` with pg_temp last, as those of 0017 to 0020
  already do (0017's docstring says why): what a trigger checks is always the table in `public`,
  whatever the session created or set. A later `CREATE OR REPLACE` must repeat the SET clause, or
  the pin is lost; a test reads the catalog and fails if any function in `public` has none.
- `protect_submitted_revision_content` (0006) locks the revision before it looks at
  `submitted_at`. It used to lock only revisions that were already submitted, so an edit of a
  draft's variants or images and a submit in another transaction did not wait for each other, and
  the edit could commit into content that had been submitted, or even reviewed. It also refuses
  content for a revision it cannot find, which it used to leave to the foreign key.

No table, column or grant changes. The lock needs UPDATE on `product_revisions`, as before, which
every role that writes variants or images has.
"""

from collections.abc import Sequence

from alembic import op

revision: str = "0021"
down_revision: str | None = "0020"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

SEARCH_PATH = "pg_catalog, public, pg_temp"
# Every function made without a pinned search_path, but the one replaced below.
UNPINNED = (
    "vendor_status_events_append_only()",
    "is_clean_text_list(text[], integer)",
    "enforce_version_increases()",
    "enforce_version_never_decreases()",
    "require_variant_and_image_on_submit()",
    "forbid_update_delete_truncate()",
    "protect_brand_profile_history()",
    "protect_submitted_product_revision()",
    "protect_review_record()",
    "protect_outbox_event()",
)


def upgrade() -> None:
    for function in UNPINNED:
        op.execute(f"ALTER FUNCTION {function} SET search_path = {SEARCH_PATH}")

    # Lock first, check second. Either the submit waits for this change (and 0004's trigger then
    # sees it) or this change waits for the submit, reads the row again and sees `submitted_at`.
    # FOR NO KEY UPDATE, the lock an UPDATE of the revision takes, and not FOR SHARE: two
    # transactions that each changed a draft's content and then submit it would both hold the
    # shared lock and wait for each other. It does not block the foreign key checks of rows that
    # point at the revision. By id, so two transactions lock two revisions in the same order.
    # On a DELETE, a revision that is not found is being deleted in this statement, which
    # `protect_submitted_product_revision` allows only for a draft, so the cascade goes ahead.
    # New content must find its revision here. The foreign key is checked only when the statement
    # ends, and by then another transaction may have committed that revision, already submitted.
    op.execute(
        """
        CREATE OR REPLACE FUNCTION protect_submitted_revision_content() RETURNS trigger
        LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
        DECLARE
            revision_ids uuid[];
            revision record;
            new_revision_found boolean := false;
        BEGIN
            IF TG_OP = 'INSERT' THEN
                revision_ids := ARRAY[NEW.revision_id];
            ELSIF TG_OP = 'DELETE' THEN
                revision_ids := ARRAY[OLD.revision_id];
            ELSE
                revision_ids := ARRAY[OLD.revision_id, NEW.revision_id];
            END IF;
            FOR revision IN
                SELECT id, submitted_at FROM product_revisions
                WHERE id = ANY(revision_ids)
                ORDER BY id
                FOR NO KEY UPDATE
            LOOP
                IF revision.submitted_at IS NOT NULL THEN
                    RAISE EXCEPTION '% of a submitted product revision cannot be changed',
                        TG_TABLE_NAME
                        USING ERRCODE = 'integrity_constraint_violation';
                END IF;
                IF TG_OP <> 'DELETE' AND revision.id = NEW.revision_id THEN
                    new_revision_found := true;
                END IF;
            END LOOP;
            IF TG_OP = 'DELETE' THEN
                RETURN OLD;
            END IF;
            IF NOT new_revision_found THEN
                RAISE EXCEPTION '% needs a product revision that exists', TG_TABLE_NAME
                    USING ERRCODE = 'foreign_key_violation';
            END IF;
            RETURN NEW;
        END;
        $$
        """
    )


def downgrade() -> None:
    # 0006's function, word for word; without a SET clause the replacement also drops the pin.
    op.execute(
        """
        CREATE OR REPLACE FUNCTION protect_submitted_revision_content() RETURNS trigger
        LANGUAGE plpgsql AS $$
        DECLARE
            revision_ids uuid[];
        BEGIN
            IF TG_OP = 'INSERT' THEN
                revision_ids := ARRAY[NEW.revision_id];
            ELSIF TG_OP = 'DELETE' THEN
                revision_ids := ARRAY[OLD.revision_id];
            ELSE
                revision_ids := ARRAY[OLD.revision_id, NEW.revision_id];
            END IF;
            PERFORM 1 FROM product_revisions
            WHERE id = ANY(revision_ids) AND submitted_at IS NOT NULL
            FOR SHARE;
            IF FOUND THEN
                RAISE EXCEPTION '% of a submitted product revision cannot be changed',
                    TG_TABLE_NAME
                    USING ERRCODE = 'integrity_constraint_violation';
            END IF;
            IF TG_OP = 'DELETE' THEN
                RETURN OLD;
            END IF;
            RETURN NEW;
        END;
        $$
        """
    )
    for function in UNPINNED:
        op.execute(f"ALTER FUNCTION {function} RESET search_path")
