"""the admin's order page reads items and history, and refunds keep their key (#460)

Revision ID: 0027
Revises: 0026
Create Date: 2027-01-01

- The admin app may read what its order page shows of an order's items and history, column by
  column: nothing that names the customer (`vendor_orders` already keeps their name, phone and
  address from it, migration 0024).
- `vendor_order_actions.idempotency_key`: the key a refund was sent to Core with, so a refund that
  may have been made is retried under the same key and no second one is started.

The downgrade takes the rights back and drops the column.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0027"
down_revision: str | None = "0026"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TABLE = "vendor_order_actions"
ADMIN_COLUMNS = {
    "vendor_order_items": (
        "order_id, position, title, size, color, image_url, unit_price_paise, quantity"
    ),
    "vendor_order_facts": "order_id, version, to_status, occurred_at, reason",
}


def upgrade() -> None:
    op.add_column(TABLE, sa.Column("idempotency_key", sa.String(120), nullable=True))
    for table, columns in ADMIN_COLUMNS.items():
        op.execute(f"GRANT SELECT ({columns}) ON {table} TO vendor_admin")


def downgrade() -> None:
    for table, columns in ADMIN_COLUMNS.items():
        op.execute(f"REVOKE SELECT ({columns}) ON {table} FROM vendor_admin")  # noqa: S608
    op.drop_column(TABLE, "idempotency_key")
