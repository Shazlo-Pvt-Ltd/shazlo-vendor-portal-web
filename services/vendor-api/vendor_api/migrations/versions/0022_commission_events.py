"""the outbox takes `vendor.commission_changed` (#455)

Revision ID: 0022
Revises: 0021
Create Date: 2026-12-26

A new aggregate, `commission` (its id is the vendor's), with one event type. Its versions are its
own, so a late status change is never taken for stale because a rate changed after it.

The worker may now read `commissions`: reconciliation and `resync` send the agreed rate.

`commissions.agreed_at` is when the rate in force was agreed, which the event carries as
`effective_from`: `updated_at` moves on every new proposal. A trigger keeps it, so no writer can
set it or forget it; rates agreed before take it from the audit trail.

The downgrade deletes the commission events: the old rules have no place for them.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0022"
down_revision: str | None = "0021"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_EVENTS = (
    "'brand_profile.published', 'brand_profile.unpublished', 'product.published', "
    "'product.unpublished', 'vendor.status_changed'"
)
_PAIRS = (
    "(aggregate_type = 'brand_profile' AND event_type IN "
    "('brand_profile.published', 'brand_profile.unpublished')) "
    "OR (aggregate_type = 'product' AND event_type IN "
    "('product.published', 'product.unpublished')) "
    "OR (aggregate_type = 'vendor' AND event_type = 'vendor.status_changed')"
)


def _replace(name: str, condition: str) -> None:
    full = op.f(f"ck_outbox_events_{name}")
    op.drop_constraint(full, "outbox_events", type_="check")
    op.create_check_constraint(full, "outbox_events", condition)


def upgrade() -> None:
    _replace(
        "aggregate_type_values",
        "aggregate_type IN ('brand_profile', 'product', 'vendor', 'commission')",
    )
    _replace("event_type_values", f"event_type IN ({_EVENTS}, 'vendor.commission_changed')")
    _replace(
        "event_type_matches_aggregate",
        f"{_PAIRS} OR (aggregate_type = 'commission' AND event_type = 'vendor.commission_changed')",
    )
    _replace(
        "vendor_event_is_about_the_vendor",
        "aggregate_type NOT IN ('vendor', 'commission') OR aggregate_id = vendor_id",
    )
    op.execute("GRANT SELECT ON commissions TO vendor_worker")
    _keep_agreed_at()


def _keep_agreed_at() -> None:
    op.add_column("commissions", sa.Column("agreed_at", sa.DateTime(timezone=True)))
    # The latest audit entry that changed the rate; a row without one keeps its last change.
    op.execute(
        """
        UPDATE commissions AS c SET agreed_at = coalesce(
            (SELECT max(e.created_at) FROM vendor_change_events AS e
             WHERE e.vendor_id = c.vendor_id AND e.subject = 'commission'
             AND e.detail -> 'from' -> 'agreed_bps'
                 IS DISTINCT FROM e.detail -> 'to' -> 'agreed_bps'),
            c.updated_at)
        WHERE c.agreed_bps IS NOT NULL
        """
    )
    # clock_timestamp(), not now(): the row is locked by then, so two changes are dated in the
    # order they are made.
    op.execute(
        """
        CREATE FUNCTION set_commission_agreed_at() RETURNS trigger
        LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
        BEGIN
            IF NEW.agreed_bps IS NULL THEN
                NEW.agreed_at := NULL;
            ELSIF TG_OP = 'INSERT' THEN
                NEW.agreed_at := clock_timestamp();
            ELSIF NEW.agreed_bps IS DISTINCT FROM OLD.agreed_bps THEN
                NEW.agreed_at := clock_timestamp();
            ELSE
                NEW.agreed_at := OLD.agreed_at;
            END IF;
            RETURN NEW;
        END
        $$
        """
    )
    op.execute(
        "CREATE TRIGGER commissions_agreed_at BEFORE INSERT OR UPDATE ON commissions "
        "FOR EACH ROW EXECUTE FUNCTION set_commission_agreed_at()"
    )


def downgrade() -> None:
    op.execute("DROP TRIGGER commissions_agreed_at ON commissions")
    op.execute("DROP FUNCTION set_commission_agreed_at()")
    op.drop_column("commissions", "agreed_at")
    op.execute("REVOKE SELECT ON commissions FROM vendor_worker")
    op.execute("DELETE FROM outbox_events WHERE aggregate_type = 'commission'")
    _replace("aggregate_type_values", "aggregate_type IN ('brand_profile', 'product', 'vendor')")
    _replace("event_type_values", f"event_type IN ({_EVENTS})")
    _replace("event_type_matches_aggregate", _PAIRS)
    _replace(
        "vendor_event_is_about_the_vendor",
        "aggregate_type <> 'vendor' OR aggregate_id = vendor_id",
    )
