"""current stock of a live size, beside the frozen revisions, and its history (#437)

Revision ID: 0025
Revises: 0024
Create Date: 2026-12-30

- `variant_current_values`: one row per size whose value changed while it was live. It counts over
  a revision submitted before the change (`stock_changed_at > submitted_at`), so approving a
  revision submitted later replaces it and nothing has to be deleted. Each value has its own
  "who and when", so price and MRP can be added as more nullable columns.
- `variant_value_changes`: append-only, one row per field changed (`field` is `stock` for now).

The seller login may write them only for a size on sale of its vendor's own live product, as one
of that vendor's users, and a history row only for the value it just wrote. The frozen-revision
triggers and the seller's other limits are untouched. The admin app reads the current values (the
review screen).

The downgrade drops both tables: what was changed live is lost, and the live revision's values
count again.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0025"
down_revision: str | None = "0024"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

CURRENT = "variant_current_values"
CHANGES = "variant_value_changes"

# A size on sale of the vendor's own live product, and the vendor neither suspended nor rejected.
ON_SALE = """
    EXISTS (
        SELECT FROM public.products p
        JOIN public.vendors v ON v.id = p.vendor_id
        JOIN public.product_revision_variants rv
            ON rv.revision_id = p.live_revision_id AND rv.variant_id = NEW.variant_id
        WHERE p.id = NEW.product_id AND p.vendor_id = NEW.vendor_id
            AND p.status = 'approved' AND rv.is_active
            AND v.status IN ('pending', 'approved')
    )
"""


def _uuid(name: str) -> sa.Column[object]:
    return sa.Column(name, postgresql.UUID(as_uuid=True), nullable=False)


def _keys(table: str) -> list[sa.ForeignKeyConstraint]:
    return [
        sa.ForeignKeyConstraint(
            ["variant_id", "product_id"],
            ["product_variants.id", "product_variants.product_id"],
            name=op.f(f"fk_{table}_variant_id_product_variants"),
            ondelete="RESTRICT",
        ),
        sa.ForeignKeyConstraint(
            ["product_id", "vendor_id"],
            ["products.id", "products.vendor_id"],
            name=op.f(f"fk_{table}_product_id_products"),
            ondelete="RESTRICT",
        ),
    ]


def _seller_only_when(function: str, table: str, events: str, condition: str) -> None:
    op.execute(
        f"""
        CREATE FUNCTION {function}() RETURNS trigger
        LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
        BEGIN
            IF NOT acting_as_seller(TG_RELID) THEN
                RETURN NEW;
            END IF;
            IF ({condition}) IS NOT TRUE THEN
                RAISE EXCEPTION
                    'permission denied: the seller app changes its own live sizes only'
                    USING ERRCODE = 'insufficient_privilege';
            END IF;
            RETURN NEW;
        END;
        $$
        """  # noqa: S608 (constants of this file)
    )
    op.execute(
        f"""
        CREATE TRIGGER {table}_seller_rights
        BEFORE {events} ON {table}
        FOR EACH ROW EXECUTE FUNCTION {function}()
        """
    )


def upgrade() -> None:
    op.create_table(
        CURRENT,
        _uuid("variant_id"),
        _uuid("product_id"),
        _uuid("vendor_id"),
        sa.Column("stock", sa.Integer(), nullable=True),
        sa.Column("stock_changed_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("stock_changed_by", postgresql.UUID(as_uuid=True), nullable=True),
        sa.PrimaryKeyConstraint("variant_id", name=op.f(f"pk_{CURRENT}")),
        *_keys(CURRENT),
        sa.ForeignKeyConstraint(
            ["stock_changed_by"],
            ["vendor_users.id"],
            name=op.f(f"fk_{CURRENT}_stock_changed_by_vendor_users"),
            ondelete="RESTRICT",
        ),
        sa.CheckConstraint("stock BETWEEN 0 AND 1000000", name=op.f(f"ck_{CURRENT}_stock_range")),
        sa.CheckConstraint(
            "num_nulls(stock, stock_changed_at, stock_changed_by) IN (0, 3)",
            name=op.f(f"ck_{CURRENT}_stock_complete"),
        ),
    )
    op.create_index(f"ix_{CURRENT}_product_id", CURRENT, ["product_id"])
    op.create_index(f"ix_{CURRENT}_vendor_id", CURRENT, ["vendor_id"])
    op.create_table(
        CHANGES,
        sa.Column("id", sa.BigInteger(), sa.Identity(), nullable=False),
        _uuid("variant_id"),
        _uuid("product_id"),
        _uuid("vendor_id"),
        sa.Column("field", sa.String(16), nullable=False),
        sa.Column("old_value", sa.BigInteger(), nullable=True),
        sa.Column("new_value", sa.BigInteger(), nullable=True),
        _uuid("changed_by"),
        sa.Column("changed_at", sa.DateTime(timezone=True), nullable=False),
        sa.PrimaryKeyConstraint("id", name=op.f(f"pk_{CHANGES}")),
        *_keys(CHANGES),
        sa.ForeignKeyConstraint(
            ["changed_by"],
            ["vendor_users.id"],
            name=op.f(f"fk_{CHANGES}_changed_by_vendor_users"),
            ondelete="RESTRICT",
        ),
        sa.CheckConstraint("field IN ('stock')", name=op.f(f"ck_{CHANGES}_field_values")),
    )
    op.create_index(f"ix_{CHANGES}_vendor_id_variant_id", CHANGES, ["vendor_id", "variant_id"])
    op.execute(
        f"""
        CREATE TRIGGER {CHANGES}_append_only
        BEFORE UPDATE OR DELETE ON {CHANGES}
        FOR EACH ROW EXECUTE FUNCTION forbid_update_delete_truncate()
        """
    )
    op.execute(
        f"""
        CREATE TRIGGER {CHANGES}_no_truncate
        BEFORE TRUNCATE ON {CHANGES}
        FOR EACH STATEMENT EXECUTE FUNCTION forbid_update_delete_truncate()
        """
    )
    # CASE, not OR: OLD does not exist on INSERT, and SQL does not promise to skip it.
    _seller_only_when(
        "seller_current_value_rights",
        CURRENT,
        "INSERT OR UPDATE",
        f"""
        {ON_SALE}
        AND EXISTS (
            SELECT FROM public.vendor_users u
            WHERE u.id = NEW.stock_changed_by AND u.vendor_id = NEW.vendor_id
        )
        AND CASE WHEN TG_OP = 'INSERT' THEN true ELSE
            (NEW.variant_id, NEW.product_id, NEW.vendor_id)
                IS NOT DISTINCT FROM (OLD.variant_id, OLD.product_id, OLD.vendor_id)
        END
        """,  # noqa: S608 (constants of this file)
    )
    _seller_only_when(
        "seller_value_change_rights",
        CHANGES,
        "INSERT",
        f"""
        NEW.field = 'stock' AND EXISTS (
            SELECT FROM public.{CURRENT} c
            WHERE c.variant_id = NEW.variant_id AND c.product_id = NEW.product_id
                AND c.vendor_id = NEW.vendor_id AND c.stock = NEW.new_value
                AND c.stock_changed_by = NEW.changed_by AND c.stock_changed_at = NEW.changed_at
        )
        """,  # noqa: S608 (constants of this file)
    )
    op.execute(f"GRANT SELECT, INSERT, UPDATE ON {CURRENT} TO vendor_seller")
    op.execute(f"GRANT SELECT, INSERT ON {CHANGES} TO vendor_seller")
    op.execute(f"GRANT SELECT ON {CURRENT} TO vendor_admin")


def downgrade() -> None:
    op.drop_table(CHANGES)
    op.drop_table(CURRENT)
    op.execute("DROP FUNCTION seller_value_change_rights()")
    op.execute("DROP FUNCTION seller_current_value_rights()")
