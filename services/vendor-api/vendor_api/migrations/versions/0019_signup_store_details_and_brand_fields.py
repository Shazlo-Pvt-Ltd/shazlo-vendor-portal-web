"""sign-up with the store details, and the brand page's new fields (#288)

Revision ID: 0019
Revises: 0018
Create Date: 2026-12-24

- `vendors`: sign-up no longer asks for a product type or a price range, so those columns may be
  null; `price_rule_accepted_at` records when the brand agreed to the price rule (null for the
  vendors from before).
- `brand_profiles.based_in`: where the brand is based. The price columns stay as they are: a page
  without a range holds 0 to 0, which the central app's contract can carry.
- The seller login may date a new vendor's `price_rule_accepted_at` with the transaction's own
  time only (0018 already refuses it any later change to a vendor).

The downgrade needs a value in every column it makes required again: a vendor without a product
type gets `not given`, one without a price range 0 to 0 (or the one price it has). It drops
`price_rule_accepted_at` and `based_in`, and with them what was recorded there.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0019"
down_revision: str | None = "0018"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

OPTIONAL = (
    ("product_type", sa.String(100)),
    ("price_min_paise", sa.BigInteger()),
    ("price_max_paise", sa.BigInteger()),
)
BORN_PENDING = (
    "NEW.status = 'pending' AND NEW.status_reason IS NULL "
    "AND NEW.status_changed_at IS NULL AND NEW.status_changed_by IS NULL"
)


def _seller_vendor_rights(born: str) -> None:
    """0018's function for `vendors`, with `born` as what a new row must be."""
    op.execute(
        f"""
        CREATE OR REPLACE FUNCTION seller_vendor_rights() RETURNS trigger
        LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
        BEGIN
            IF NOT acting_as_seller(TG_RELID) THEN
                RETURN NEW;
            END IF;
            IF (CASE WHEN TG_OP = 'INSERT' THEN {born}
                ELSE NEW IS NOT DISTINCT FROM OLD END) IS NOT TRUE THEN
                RAISE EXCEPTION
                    'permission denied: the seller app signs vendors up and never changes one'
                    USING ERRCODE = 'insufficient_privilege';
            END IF;
            RETURN NEW;
        END;
        $$
        """  # noqa: S608 (constants of this file)
    )


def upgrade() -> None:
    for name, kind in OPTIONAL:
        op.alter_column("vendors", name, existing_type=kind, nullable=True)
    op.add_column("vendors", sa.Column("price_rule_accepted_at", sa.DateTime(timezone=True)))
    op.add_column("brand_profiles", sa.Column("based_in", sa.String(120)))
    _seller_vendor_rights(
        BORN_PENDING
        + " AND (NEW.price_rule_accepted_at IS NULL OR NEW.price_rule_accepted_at = now())"
    )


def downgrade() -> None:
    _seller_vendor_rights(BORN_PENDING)
    # `greatest` and `coalesce` skip nulls: a single price becomes both ends of the range.
    op.execute(
        """
        UPDATE vendors SET
            product_type = coalesce(product_type, 'not given'),
            price_min_paise = coalesce(price_min_paise, price_max_paise, 0),
            price_max_paise = coalesce(price_max_paise, price_min_paise, 0)
        WHERE product_type IS NULL OR price_min_paise IS NULL OR price_max_paise IS NULL
        """
    )
    for name, kind in OPTIONAL:
        op.alter_column("vendors", name, existing_type=kind, nullable=False)
    op.drop_column("brand_profiles", "based_in")
    op.drop_column("vendors", "price_rule_accepted_at")
