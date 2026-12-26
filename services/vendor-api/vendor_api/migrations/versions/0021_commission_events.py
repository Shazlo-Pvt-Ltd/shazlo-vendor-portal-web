"""the outbox takes `vendor.commission_changed` (#455)

Revision ID: 0021
Revises: 0020
Create Date: 2026-12-26

A new aggregate, `commission` (its id is the vendor's), with one event type. Its versions are its
own, so a late status change is never taken for stale because a rate changed after it.

The worker may now read `commissions`: reconciliation and `resync` send the agreed rate.

The downgrade deletes the commission events: the old rules have no place for them.
"""

from collections.abc import Sequence

from alembic import op

revision: str = "0021"
down_revision: str | None = "0020"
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


def downgrade() -> None:
    op.execute("REVOKE SELECT ON commissions FROM vendor_worker")
    op.execute("DELETE FROM outbox_events WHERE aggregate_type = 'commission'")
    _replace("aggregate_type_values", "aggregate_type IN ('brand_profile', 'product', 'vendor')")
    _replace("event_type_values", f"event_type IN ({_EVENTS})")
    _replace("event_type_matches_aggregate", _PAIRS)
    _replace(
        "vendor_event_is_about_the_vendor",
        "aggregate_type <> 'vendor' OR aggregate_id = vendor_id",
    )
