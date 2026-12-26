"""the read copy of Core's orders, its event inbox and the events app's role (ADR 0008, 0011)

Revision ID: 0021
Revises: 0020
Create Date: 2026-12-26

- `vendor_orders` and `vendor_order_items`: the portal's copy of orders, with the commission Core
  stored on each.
- `inbox_events`, `vendor_order_facts`, `vendor_deleted_customers`: what makes repeated and late
  events harmless (services/order_events.py).
- A fourth group role, `vendor_receiver`, for the events app: it writes these tables and reads a
  vendor's id, name and email. The seller and admin apps get no right on them yet: no code of
  theirs reads an order. The migration that adds the first such route grants SELECT.

After upgrading, run `python -m vendor_api.cli db-logins` (with VENDOR_RECEIVER_DB_PASSWORD set)
to make the events app's login.

The downgrade drops the tables with their rows; Core can send the events again.
"""

import uuid
from collections.abc import Sequence
from datetime import datetime

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0021"
down_revision: str | None = "0020"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

RECEIVER = "vendor_receiver"
GRANTS = {
    "inbox_events": "SELECT, INSERT",
    "vendor_order_facts": "SELECT, INSERT",
    "vendor_deleted_customers": "SELECT, INSERT",
    "vendor_orders": "SELECT, INSERT, UPDATE",
    "vendor_order_items": "SELECT, INSERT",
}

STATUSES = (
    "'placed', 'confirmed', 'shipped', 'delivered', 'cancelled', 'return_requested', "
    "'returned', 'refunded'"
)


def _uuid(name: str) -> sa.Column[uuid.UUID]:
    return sa.Column(name, postgresql.UUID(as_uuid=True), nullable=False)


def _time(name: str, *, nullable: bool = True) -> sa.Column[datetime]:
    default = None if nullable else sa.text("now()")
    return sa.Column(name, sa.DateTime(timezone=True), nullable=nullable, server_default=default)


def upgrade() -> None:
    op.create_table(
        "inbox_events",
        _uuid("event_id"),
        sa.Column("type", sa.String(64), nullable=False),
        _uuid("aggregate_id"),
        sa.Column("version", sa.Integer(), nullable=False),
        _time("received_at", nullable=False),
        _time("processed_at", nullable=False),
        sa.PrimaryKeyConstraint("event_id", name=op.f("pk_inbox_events")),
    )
    op.create_index("ix_inbox_events_aggregate_id", "inbox_events", ["aggregate_id"])
    op.create_table(
        "vendor_order_facts",
        _uuid("order_id"),
        _uuid("event_id"),
        sa.Column("version", sa.Integer(), nullable=True),
        sa.Column("to_status", sa.String(24), nullable=True),
        sa.Column("payment_status", sa.String(16), nullable=True),
        sa.Column("reason", sa.Text(), nullable=True),
        _time("occurred_at"),
        _time("overdue_due_at"),
        sa.PrimaryKeyConstraint("order_id", "event_id", name=op.f("pk_vendor_order_facts")),
        sa.ForeignKeyConstraint(
            ["event_id"],
            ["inbox_events.event_id"],
            name=op.f("fk_vendor_order_facts_event_id_inbox_events"),
            ondelete="RESTRICT",
        ),
    )
    op.create_table(
        "vendor_deleted_customers",
        _uuid("customer_id"),
        _time("received_at", nullable=False),
        sa.PrimaryKeyConstraint("customer_id", name=op.f("pk_vendor_deleted_customers")),
    )
    money = ("subtotal_paise", "delivery_fee_paise", "total_paise")
    op.create_table(
        "vendor_orders",
        _uuid("order_id"),
        sa.Column("number", sa.String(40), nullable=False),
        _uuid("vendor_id"),
        _uuid("customer_id"),
        sa.Column("status", sa.String(24), nullable=False),
        sa.Column("payment_method", sa.String(16), nullable=False),
        sa.Column("payment_status", sa.String(16), nullable=False),
        *(sa.Column(name, sa.BigInteger(), nullable=False) for name in money),
        sa.Column("commission_bps", sa.Integer(), nullable=False),
        sa.Column("commission_paise", sa.BigInteger(), nullable=False),
        sa.Column("vendor_net_paise", sa.BigInteger(), nullable=False),
        sa.Column("customer_name", sa.String(200), nullable=True),
        sa.Column("customer_phone", sa.String(32), nullable=True),
        sa.Column("address_snapshot", postgresql.JSONB(), nullable=True),
        sa.Column("placed_at", sa.DateTime(timezone=True), nullable=False),
        _time("confirmation_due_at"),
        _time("confirmed_at"),
        _time("shipped_at"),
        _time("delivered_at"),
        _time("cancelled_at"),
        sa.Column("cancel_reason", sa.Text(), nullable=True),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.PrimaryKeyConstraint("order_id", name=op.f("pk_vendor_orders")),
        sa.UniqueConstraint("number", name=op.f("uq_vendor_orders_number")),
        sa.ForeignKeyConstraint(
            ["vendor_id"],
            ["vendors.id"],
            name=op.f("fk_vendor_orders_vendor_id_vendors"),
            ondelete="RESTRICT",
        ),
        sa.CheckConstraint(f"status IN ({STATUSES})", name=op.f("ck_vendor_orders_status_values")),
        sa.CheckConstraint(
            "payment_status IN ('pending', 'paid', 'failed', 'refunded')",
            name=op.f("ck_vendor_orders_payment_status_values"),
        ),
        sa.CheckConstraint(
            "payment_method IN ('cod', 'upi_on_delivery', 'online')",
            name=op.f("ck_vendor_orders_payment_method_values"),
        ),
        sa.CheckConstraint(
            "subtotal_paise >= 0 AND delivery_fee_paise >= 0 AND total_paise >= 0 "
            "AND commission_paise >= 0 AND vendor_net_paise >= 0",
            name=op.f("ck_vendor_orders_money_not_negative"),
        ),
        sa.CheckConstraint(
            "commission_bps BETWEEN 0 AND 10000",
            name=op.f("ck_vendor_orders_commission_bps_range"),
        ),
    )
    op.create_index(
        "ix_vendor_orders_vendor_id_status_placed_at",
        "vendor_orders",
        ["vendor_id", "status", "placed_at"],
    )
    op.create_index("ix_vendor_orders_customer_id", "vendor_orders", ["customer_id"])
    op.create_table(
        "vendor_order_items",
        _uuid("order_id"),
        sa.Column("position", sa.Integer(), autoincrement=False, nullable=False),
        _uuid("product_id"),
        _uuid("variant_id"),
        sa.Column("title", sa.String(300), nullable=False),
        sa.Column("size", sa.String(40), nullable=True),
        sa.Column("color", sa.String(60), nullable=True),
        sa.Column("image_url", sa.String(2000), nullable=True),
        sa.Column("unit_price_paise", sa.BigInteger(), nullable=False),
        sa.Column("quantity", sa.Integer(), nullable=False),
        sa.PrimaryKeyConstraint("order_id", "position", name=op.f("pk_vendor_order_items")),
        sa.ForeignKeyConstraint(
            ["order_id"],
            ["vendor_orders.order_id"],
            name=op.f("fk_vendor_order_items_order_id_vendor_orders"),
            ondelete="RESTRICT",
        ),
    )

    op.execute(
        f"""
        DO $$
        BEGIN
            IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '{RECEIVER}') THEN
                CREATE ROLE {RECEIVER} NOLOGIN;
            END IF;
        END
        $$
        """
    )
    op.execute(f"GRANT USAGE ON SCHEMA public TO {RECEIVER}")
    for table, rights in GRANTS.items():
        op.execute(f"GRANT {rights} ON {table} TO {RECEIVER}")
    op.execute(f"GRANT SELECT (id, name, email) ON vendors TO {RECEIVER}")


def downgrade() -> None:
    op.execute(f"REVOKE SELECT (id, name, email) ON vendors FROM {RECEIVER}")  # noqa: S608
    for table in (
        "vendor_order_items",
        "vendor_orders",
        "vendor_deleted_customers",
        "vendor_order_facts",
        "inbox_events",
    ):
        op.drop_table(table)
    # The role stays: it belongs to the whole server and may hold rights in another database.
    op.execute(f"REVOKE USAGE ON SCHEMA public FROM {RECEIVER}")
