"""colours, stock and photo slots on products; drafts may be unfinished (#288, #266)

Revision ID: 0020
Revises: 0019
Create Date: 2026-12-24

- `product_revisions`: `main_colour`, `other_colours` (up to 2); `category` and `gender` may be
  empty on a draft.
- `product_revision_variants`: `stock` (0 for existing rows: sold out until the seller says);
  `price_paise` and `mrp_paise` may be empty on a draft.
- `product_images`: `angle` (the photo's slot), left empty on existing rows; up to 13 photos, and
  one each of front, back, detail and worn.
- A revision is submitted only with its category, gender and a price on every active size, so
  nothing unfinished reaches a reviewer or the central app, whatever writes it.

No grants change: the columns are on tables each app already has rights on, and the triggers of
0006, 0017 and 0018 cover them (a submitted revision, its sizes and photos are frozen whole; the
seller login cannot approve). `products.version` still never goes down (0004).

The downgrade cannot keep what the old schema has no place for: colours, stock and slots are
dropped; unfinished drafts get a category and gender and lose their unpriced sizes; photos past
the tenth are removed, from submitted revisions too.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0020"
down_revision: str | None = "0019"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

ANGLES = "'front', 'back', 'detail', 'worn', 'extra', 'tryon'"


def upgrade() -> None:
    op.add_column("product_revisions", sa.Column("main_colour", sa.String(32), nullable=True))
    op.add_column(
        "product_revisions",
        sa.Column(
            "other_colours",
            postgresql.ARRAY(sa.String(32)),
            server_default=sa.text("'{}'"),
            nullable=False,
        ),
    )
    op.create_check_constraint(
        op.f("ck_product_revisions_other_colours_max"),
        "product_revisions",
        "cardinality(other_colours) <= 2",
    )
    op.alter_column("product_revisions", "category", nullable=True)
    op.alter_column("product_revisions", "gender", nullable=True)

    op.add_column(
        "product_revision_variants",
        sa.Column("stock", sa.Integer(), server_default=sa.text("0"), nullable=False),
    )
    op.create_check_constraint(
        op.f("ck_product_revision_variants_stock_range"),
        "product_revision_variants",
        "stock BETWEEN 0 AND 1000000",
    )
    op.alter_column("product_revision_variants", "price_paise", nullable=True)
    op.alter_column("product_revision_variants", "mrp_paise", nullable=True)

    op.add_column("product_images", sa.Column("angle", sa.String(8), nullable=True))
    op.create_check_constraint(
        op.f("ck_product_images_angle_values"), "product_images", f"angle IN ({ANGLES})"
    )
    op.drop_constraint(op.f("ck_product_images_position_range"), "product_images", type_="check")
    op.create_check_constraint(
        op.f("ck_product_images_position_range"), "product_images", "position BETWEEN 1 AND 13"
    )
    op.create_index(
        "uq_product_images_named_angle",
        "product_images",
        ["revision_id", "angle"],
        unique=True,
        postgresql_where=sa.text("angle IN ('front', 'back', 'detail', 'worn')"),
    )

    op.execute(
        """
        CREATE FUNCTION require_finished_details_on_submit() RETURNS trigger
        LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
        BEGIN
            IF NEW.submitted_at IS NOT NULL
               AND (TG_OP = 'INSERT' OR OLD.submitted_at IS NULL)
               AND (NEW.category IS NULL OR NEW.gender IS NULL OR EXISTS (
                   SELECT 1 FROM product_revision_variants
                   WHERE revision_id = NEW.id AND is_active
                     AND (price_paise IS NULL)
               ))
            THEN
                RAISE EXCEPTION 'a revision needs a category, a gender and prices to be submitted'
                    USING ERRCODE = 'integrity_constraint_violation';
            END IF;
            RETURN NEW;
        END;
        $$
        """
    )
    op.execute(
        """
        CREATE TRIGGER product_revisions_need_finished_details
        BEFORE INSERT OR UPDATE OF submitted_at ON product_revisions
        FOR EACH ROW EXECUTE FUNCTION require_finished_details_on_submit()
        """
    )


def downgrade() -> None:
    op.execute("DROP TRIGGER product_revisions_need_finished_details ON product_revisions")
    op.execute("DROP FUNCTION require_finished_details_on_submit()")
    # Submitted content is frozen by 0006's triggers; a downgrade has to change some of it.
    op.execute("ALTER TABLE product_images DISABLE TRIGGER product_images_protect_submitted")
    op.execute("DELETE FROM product_images WHERE position > 10")
    op.execute("ALTER TABLE product_images ENABLE TRIGGER product_images_protect_submitted")
    op.execute("DELETE FROM product_revision_variants WHERE price_paise IS NULL")
    op.execute(
        "ALTER TABLE product_revision_variants "
        "DISABLE TRIGGER product_revision_variants_protect_submitted"
    )
    op.execute(
        "UPDATE product_revision_variants SET mrp_paise = price_paise WHERE mrp_paise IS NULL"
    )
    op.execute(
        "ALTER TABLE product_revision_variants "
        "ENABLE TRIGGER product_revision_variants_protect_submitted"
    )
    op.execute(
        "UPDATE product_revisions SET category = coalesce(category, 'uncategorised'), "
        "gender = coalesce(gender, 'unisex') WHERE category IS NULL OR gender IS NULL"
    )

    op.drop_index("uq_product_images_named_angle", table_name="product_images")
    op.drop_constraint(op.f("ck_product_images_position_range"), "product_images", type_="check")
    op.create_check_constraint(
        op.f("ck_product_images_position_range"), "product_images", "position BETWEEN 1 AND 10"
    )
    op.drop_constraint(op.f("ck_product_images_angle_values"), "product_images", type_="check")
    op.drop_column("product_images", "angle")
    op.alter_column("product_revision_variants", "mrp_paise", nullable=False)
    op.alter_column("product_revision_variants", "price_paise", nullable=False)
    op.drop_constraint(
        op.f("ck_product_revision_variants_stock_range"),
        "product_revision_variants",
        type_="check",
    )
    op.drop_column("product_revision_variants", "stock")
    op.alter_column("product_revisions", "gender", nullable=False)
    op.alter_column("product_revisions", "category", nullable=False)
    op.drop_constraint(
        op.f("ck_product_revisions_other_colours_max"), "product_revisions", type_="check"
    )
    op.drop_column("product_revisions", "other_colours")
    op.drop_column("product_revisions", "main_colour")
