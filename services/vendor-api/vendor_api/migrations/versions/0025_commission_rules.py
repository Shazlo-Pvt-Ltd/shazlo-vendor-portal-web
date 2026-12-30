"""commission rates follow rules kept in the database (#351)

Revision ID: 0025
Revises: 0024
Create Date: 2026-12-30

The owner decided (#351) that the highest commission rate and its precision are business's to
set, not the code's: the rate is shown and published, payouts are made elsewhere.

- `commission_rules`: one row (a boolean key that can only be true), `max_bps` (above 0, at most
  4000: ADR 0003's `vendor.commission_changed` takes `commission_bps` up to 4000) and `step_bps`
  (1, 10 or 100: two, one or no decimals of a percent; `max_bps` a multiple of it). Seeded with
  what the code allowed until now: 40%, two decimals. A trigger dates every change, so an UPDATE
  in SQL is dated too.
- The seller app and the admin app may only read it; nobody else is granted anything. The worker
  needs no rule: it publishes rates that were checked when they were agreed.
- `commissions` no longer holds the 40% limit itself: a stored rate is 0 to 100% (10000). The rules
  narrow what may be proposed or agreed, and only new rates are checked against them.

The downgrade drops the rules and puts the 40% limit back on `commissions`; it fails if a rate
above 40% was stored meanwhile (only SQL could have stored one).
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0025"
down_revision: str | None = "0024"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TABLE = "commission_rules"
READERS = ("vendor_seller", "vendor_admin")


def _rate_range(limit: int) -> None:
    for column in ("agreed", "proposed"):
        name = op.f(f"ck_commissions_{column}_range")
        op.drop_constraint(name, "commissions", type_="check")
        op.create_check_constraint(
            name,
            "commissions",
            f"{column}_bps IS NULL OR {column}_bps BETWEEN 0 AND {limit}",
        )


def upgrade() -> None:
    op.create_table(
        TABLE,
        sa.Column("id", sa.Boolean(), server_default=sa.text("true"), nullable=False),
        sa.Column("max_bps", sa.Integer(), nullable=False),
        sa.Column("step_bps", sa.Integer(), nullable=False),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_commission_rules")),
        sa.CheckConstraint("id", name=op.f("ck_commission_rules_one_row")),
        sa.CheckConstraint(
            "max_bps > 0 AND max_bps <= 4000", name=op.f("ck_commission_rules_max_range")
        ),
        sa.CheckConstraint(
            "step_bps IN (1, 10, 100)", name=op.f("ck_commission_rules_step_values")
        ),
        sa.CheckConstraint("max_bps % step_bps = 0", name=op.f("ck_commission_rules_max_on_step")),
    )
    # What the code allowed until now: 40%, two decimals.
    op.execute("INSERT INTO commission_rules (id, max_bps, step_bps) VALUES (true, 4000, 1)")
    op.execute(
        """
        CREATE FUNCTION date_commission_rules() RETURNS trigger
        LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
        BEGIN
            NEW.updated_at := clock_timestamp();
            RETURN NEW;
        END
        $$
        """
    )
    op.execute(
        f"CREATE TRIGGER {TABLE}_dated BEFORE UPDATE ON {TABLE} "
        "FOR EACH ROW EXECUTE FUNCTION date_commission_rules()"
    )
    for role in READERS:
        op.execute(f"GRANT SELECT ON {TABLE} TO {role}")
    _rate_range(10000)


def downgrade() -> None:
    _rate_range(4000)
    op.drop_table(TABLE)
    op.execute("DROP FUNCTION date_commission_rules()")
