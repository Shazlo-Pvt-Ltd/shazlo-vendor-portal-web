"""the reviewer's "own work" tick on an approval (#438)

Revision ID: 0025
Revises: 0024
Create Date: 2026-12-30

`vendor_status_events.own_work_confirmed` is true on an admin's approval of an application whose
Instagram or website the reviewer checked, and null on every other event, including every event
written before this.

No grant changes: the roles of 0012 hold their rights on the whole table, so the new column comes
under them. The check keeps the value off every other event, so the seller app, which may insert
only a sign-up's event (0018), cannot write it.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0025"
down_revision: str | None = "0024"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "vendor_status_events", sa.Column("own_work_confirmed", sa.Boolean(), nullable=True)
    )
    op.create_check_constraint(
        op.f("ck_vendor_status_events_own_work_on_approval"),
        "vendor_status_events",
        "own_work_confirmed IS NULL OR (own_work_confirmed AND to_status = 'approved' "
        "AND actor_type = 'admin' AND from_status IS NOT DISTINCT FROM 'pending')",
    )


def downgrade() -> None:
    op.drop_constraint(
        op.f("ck_vendor_status_events_own_work_on_approval"),
        "vendor_status_events",
        type_="check",
    )
    op.drop_column("vendor_status_events", "own_work_confirmed")
