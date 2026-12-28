"""the web apps read the order copy, and a record of order actions (#458)

Revision ID: 0024
Revises: 0023
Create Date: 2026-12-27

- The first routes that read orders: the seller app may SELECT the orders, their items and their
  facts (the history); the admin app may SELECT the orders but not the customer's name, phone or
  address. Neither may change the copy: Core changes orders (ADR 0008).
- `vendor_order_actions`: append-only, who asked Core to do what. Both web apps add to it. The
  seller login may only record a user of the vendor acting on that vendor's own order.

The downgrade drops the record with its rows; Core's audit log still names the actors.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0024"
down_revision: str | None = "0023"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TABLE = "vendor_order_actions"
SELLER_READS = ("vendor_orders", "vendor_order_items", "vendor_order_facts")
# Every column of vendor_orders at this revision but the customer's name, phone and address.
ADMIN_ORDER_COLUMNS = (
    "order_id, number, vendor_id, customer_id, status, payment_method, payment_status, "
    "subtotal_paise, delivery_fee_paise, total_paise, commission_bps, commission_paise, "
    "vendor_net_paise, placed_at, confirmation_due_at, confirmed_at, shipped_at, delivered_at, "
    "cancelled_at, cancel_reason, version"
)


def upgrade() -> None:
    op.create_table(
        TABLE,
        sa.Column("id", sa.BigInteger(), sa.Identity(), nullable=False),
        sa.Column("command_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("order_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("vendor_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("action", sa.String(32), nullable=False),
        sa.Column("actor_type", sa.String(16), nullable=False),
        sa.Column("actor_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("result", sa.String(16), nullable=False),
        sa.Column("code", sa.String(64), nullable=True),
        sa.Column("detail", postgresql.JSONB(), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_vendor_order_actions")),
        sa.ForeignKeyConstraint(
            ["vendor_id"],
            ["vendors.id"],
            name=op.f("fk_vendor_order_actions_vendor_id_vendors"),
            ondelete="RESTRICT",
        ),
        sa.CheckConstraint(
            "actor_type IN ('admin', 'vendor')",
            name=op.f("ck_vendor_order_actions_actor_type_values"),
        ),
        sa.CheckConstraint(
            "result IN ('requested', 'done', 'refused', 'unconfirmed', 'not_sent')",
            name=op.f("ck_vendor_order_actions_result_values"),
        ),
    )
    op.create_index("ix_vendor_order_actions_vendor_id_order_id", TABLE, ["vendor_id", "order_id"])
    op.create_index("ix_vendor_order_actions_order_id", TABLE, ["order_id"])
    op.execute(
        f"""
        CREATE TRIGGER {TABLE}_append_only
        BEFORE UPDATE OR DELETE ON {TABLE}
        FOR EACH ROW EXECUTE FUNCTION forbid_update_delete_truncate()
        """
    )
    op.execute(
        f"""
        CREATE TRIGGER {TABLE}_no_truncate
        BEFORE TRUNCATE ON {TABLE}
        FOR EACH STATEMENT EXECUTE FUNCTION forbid_update_delete_truncate()
        """
    )
    op.execute(
        """
        CREATE FUNCTION seller_order_action_rights() RETURNS trigger
        LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
        BEGIN
            IF NOT acting_as_seller(TG_RELID) THEN
                RETURN NEW;
            END IF;
            IF (
                NEW.actor_type = 'vendor'
                AND EXISTS (
                    SELECT FROM public.vendor_users u
                    WHERE u.id = NEW.actor_id AND u.vendor_id = NEW.vendor_id
                )
                AND EXISTS (
                    SELECT FROM public.vendor_orders o
                    WHERE o.order_id = NEW.order_id AND o.vendor_id = NEW.vendor_id
                )
            ) IS NOT TRUE THEN
                RAISE EXCEPTION
                    'permission denied: the seller app records its own users on their own orders'
                    USING ERRCODE = 'insufficient_privilege';
            END IF;
            RETURN NEW;
        END;
        $$
        """
    )
    op.execute(
        f"""
        CREATE TRIGGER {TABLE}_seller_rights
        BEFORE INSERT ON {TABLE}
        FOR EACH ROW EXECUTE FUNCTION seller_order_action_rights()
        """
    )
    for table in SELLER_READS:
        op.execute(f"GRANT SELECT ON {table} TO vendor_seller")
    op.execute(f"GRANT SELECT ({ADMIN_ORDER_COLUMNS}) ON vendor_orders TO vendor_admin")
    op.execute(f"GRANT SELECT, INSERT ON {TABLE} TO vendor_seller, vendor_admin")


def downgrade() -> None:
    op.execute(f"REVOKE SELECT ({ADMIN_ORDER_COLUMNS}) ON vendor_orders FROM vendor_admin")  # noqa: S608
    for table in SELLER_READS:
        op.execute(f"REVOKE SELECT ON {table} FROM vendor_seller")  # noqa: S608
    op.drop_table(TABLE)
    op.execute("DROP FUNCTION seller_order_action_rights()")
