"""narrower rights for the seller and admin logins (ADR 0011)

Revision ID: 0016
Revises: 0015
Create Date: 2026-12-09

0012 gave each app whole-table rights. A review found the seller login could do more than seller
code ever does, and the admin login could read what the admin app must never see:

- `reviews` and `review_events`: the seller app opens a review and writes its `submitted` event,
  and never changes or decides one; its UPDATE on reviews is revoked, and a trigger refuses it a
  review that is not a fresh pending one (a status, reviewer, decision time, reason or code), and
  any event but the vendor's own `submitted` one for a pending review its user submitted.
- `outbox_events`: the seller app writes one event, `product.unpublished` for a live product it
  archived (`OutboxWriter.product_archived`), yet could insert any event for any aggregate. A
  trigger now refuses every other INSERT by the seller login: another type, reason or aggregate,
  a payload about something else, a product that is not archived or not the event's vendor's, or a
  row that is not a fresh `pending` one.
- `products` and `brand_profiles`: the seller app creates drafts, edits them, submits them and
  archives products, but its UPDATE let it approve and publish without a review. A trigger now
  refuses, for the seller login: a product inserted other than as a draft, a status of `approved`
  or `rejected`, leaving `archived`, and any change of `live_revision_id`; a brand profile inserted
  other than as a draft, any state change but draft to `pending_review`, and any `published_at`.
- `vendor_users`: the admin app read every column, `password_hash` included. It now reads every
  column but that one (it uses the email, in the review queue). A column added later stays hidden
  from it until a migration grants it.

The triggers apply to whoever uses vendor_seller's rights (its login, or `SET ROLE vendor_seller`)
and is not the owner of the table: the owner, the CLI (`resync`, data fixes) and the tests'
fixtures write what they need. "Uses the rights" is `pg_has_role(..., 'USAGE')`, not `'MEMBER'`:
from Postgres 16 a non-superuser owner with CREATEROLE administers the roles it created (0012's
groups, db-logins' logins), and 'MEMBER' counts that. Excluding the table's owner also covers a
provider whose createrole_self_grant gives the creator the rights too, and every superuser. The
refusals say "permission denied" (SQLSTATE 42501) like a missing grant. The functions pin
`search_path` with pg_temp last: any login may create temporary tables, which are otherwise
searched first, so a temporary `products` of the seller's own could answer the outbox check.
"""

from collections.abc import Sequence

from alembic import op

revision: str = "0016"
down_revision: str | None = "0015"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

# Frozen copy of vendor_users' columns at this revision, but `password_hash`.
ADMIN_USER_COLUMNS = (
    "id, vendor_id, email, role, status, email_verified_at, terms_accepted_at, last_login_at, "
    "created_at, updated_at"
)
TRIGGERS = (
    ("reviews_seller_rights", "reviews", "INSERT", "seller_review_rights"),
    ("review_events_seller_rights", "review_events", "INSERT", "seller_review_event_rights"),
    ("outbox_events_seller_rights", "outbox_events", "INSERT", "seller_outbox_rights"),
    ("products_seller_rights", "products", "INSERT OR UPDATE", "seller_product_rights"),
    (
        "brand_profiles_seller_rights",
        "brand_profiles",
        "INSERT OR UPDATE",
        "seller_brand_profile_rights",
    ),
)


def upgrade() -> None:
    op.execute("REVOKE UPDATE ON reviews FROM vendor_seller")
    op.execute("REVOKE SELECT ON vendor_users FROM vendor_admin")
    op.execute("GRANT SELECT (" + ADMIN_USER_COLUMNS + ") ON vendor_users TO vendor_admin")

    # Whether the statement uses the seller app's rights on `target` (see the docstring): its
    # login or `SET ROLE vendor_seller`, but never the table's owner nor a superuser, who holds
    # the rights of every role.
    op.execute(
        """
        CREATE FUNCTION acting_as_seller(target oid) RETURNS boolean
        LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
            SELECT pg_has_role(current_user, 'vendor_seller', 'USAGE')
                AND NOT pg_has_role(
                    current_user, (SELECT relowner FROM pg_class WHERE oid = target), 'USAGE'
                )
        $$
        """
    )
    op.execute(
        """
        CREATE FUNCTION seller_review_rights() RETURNS trigger
        LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
        BEGIN
            IF NOT acting_as_seller(TG_RELID) THEN
                RETURN NEW;
            END IF;
            IF NEW.status IS DISTINCT FROM 'pending'
               OR NEW.reviewer_id IS NOT NULL OR NEW.decided_at IS NOT NULL
               OR NEW.reason IS NOT NULL OR NEW.reason_code IS NOT NULL
               OR NOT EXISTS (
                   SELECT 1 FROM vendor_users
                   WHERE id = NEW.submitted_by AND vendor_id = NEW.vendor_id
               )
            THEN
                RAISE EXCEPTION 'permission denied: the seller app opens pending reviews only'
                    USING ERRCODE = 'insufficient_privilege';
            END IF;
            RETURN NEW;
        END;
        $$
        """
    )
    op.execute(
        """
        CREATE FUNCTION seller_review_event_rights() RETURNS trigger
        LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
        BEGIN
            IF NOT acting_as_seller(TG_RELID) THEN
                RETURN NEW;
            END IF;
            IF NEW.action IS DISTINCT FROM 'submitted'
               OR NEW.actor_type IS DISTINCT FROM 'vendor'
               OR NEW.reason IS NOT NULL OR NEW.detail IS NOT NULL
               OR NOT EXISTS (
                   SELECT 1 FROM reviews
                   WHERE id = NEW.review_id AND status = 'pending'
                     AND submitted_by = NEW.actor_id
               )
            THEN
                RAISE EXCEPTION 'permission denied: the seller app records submissions only'
                    USING ERRCODE = 'insufficient_privilege';
            END IF;
            RETURN NEW;
        END;
        $$
        """
    )
    op.execute(
        """
        CREATE FUNCTION seller_outbox_rights() RETURNS trigger
        LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
        BEGIN
            IF NOT acting_as_seller(TG_RELID) THEN
                RETURN NEW;
            END IF;
            IF NEW.event_type IS DISTINCT FROM 'product.unpublished'
               OR NEW.payload ->> 'reason' IS DISTINCT FROM 'archived'
               OR NEW.payload ->> 'product_id' IS DISTINCT FROM NEW.aggregate_id::text
               OR NEW.payload ->> 'vendor_id' IS DISTINCT FROM NEW.vendor_id::text
               OR NEW.status IS DISTINCT FROM 'pending'
               OR NEW.attempts IS DISTINCT FROM 0
               OR NOT EXISTS (
                   SELECT 1 FROM products
                   WHERE id = NEW.aggregate_id AND vendor_id = NEW.vendor_id
                     AND status = 'archived'
               )
            THEN
                RAISE EXCEPTION 'permission denied: the seller app writes only archive events'
                    USING ERRCODE = 'insufficient_privilege';
            END IF;
            RETURN NEW;
        END;
        $$
        """
    )
    op.execute(
        """
        CREATE FUNCTION seller_product_rights() RETURNS trigger
        LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
        BEGIN
            IF NOT acting_as_seller(TG_RELID) THEN
                RETURN NEW;
            END IF;
            IF TG_OP = 'INSERT' THEN
                IF NEW.status IS DISTINCT FROM 'draft' OR NEW.live_revision_id IS NOT NULL THEN
                    RAISE EXCEPTION 'permission denied: the seller app creates draft products'
                        USING ERRCODE = 'insufficient_privilege';
                END IF;
                RETURN NEW;
            END IF;
            IF NEW.live_revision_id IS DISTINCT FROM OLD.live_revision_id
               OR (NEW.status IS DISTINCT FROM OLD.status
                   AND (OLD.status = 'archived'
                        OR NEW.status NOT IN ('draft', 'pending_review', 'archived')))
            THEN
                RAISE EXCEPTION 'permission denied: the seller app cannot move a product to %',
                    NEW.status
                    USING ERRCODE = 'insufficient_privilege';
            END IF;
            RETURN NEW;
        END;
        $$
        """
    )
    op.execute(
        """
        CREATE FUNCTION seller_brand_profile_rights() RETURNS trigger
        LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
        BEGIN
            IF NOT acting_as_seller(TG_RELID) THEN
                RETURN NEW;
            END IF;
            IF TG_OP = 'INSERT' THEN
                IF NEW.state IS DISTINCT FROM 'draft' OR NEW.published_at IS NOT NULL THEN
                    RAISE EXCEPTION 'permission denied: the seller app creates draft brand pages'
                        USING ERRCODE = 'insufficient_privilege';
                END IF;
                RETURN NEW;
            END IF;
            IF NEW.published_at IS DISTINCT FROM OLD.published_at
               OR (NEW.state IS DISTINCT FROM OLD.state
                   AND NOT (OLD.state = 'draft' AND NEW.state = 'pending_review'))
            THEN
                RAISE EXCEPTION 'permission denied: the seller app cannot publish a brand page'
                    USING ERRCODE = 'insufficient_privilege';
            END IF;
            RETURN NEW;
        END;
        $$
        """
    )
    for name, table, events, function in TRIGGERS:
        op.execute(
            f"""
            CREATE TRIGGER {name}
            BEFORE {events} ON {table}
            FOR EACH ROW EXECUTE FUNCTION {function}()
            """
        )


def downgrade() -> None:
    for name, table, _, function in TRIGGERS:
        op.execute(f"DROP TRIGGER {name} ON {table}")
        op.execute(f"DROP FUNCTION {function}()")
    op.execute("DROP FUNCTION acting_as_seller(oid)")
    # Revoking a table's privilege revokes the same privilege on each of its columns too.
    op.execute("REVOKE SELECT ON vendor_users FROM vendor_admin")
    op.execute("GRANT SELECT ON vendor_users TO vendor_admin")
    op.execute("GRANT UPDATE ON reviews TO vendor_seller")
