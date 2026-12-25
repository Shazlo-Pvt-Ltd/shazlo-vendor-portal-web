"""a marker per app, so a Redis or outbox setting that differs between apps is caught (#338)

Revision ID: 0014
Revises: 0013
Create Date: 2026-12-04

The seller app and the admin app must run with the same `REDIS_URL` (the admin app ends a
suspended vendor's sessions in the seller app's refresh store) and the same
`OUTBOX_EVENTS_ENABLED`. Each app writes a fingerprint of both into its own row at startup, and
`/ready` compares it with the other app's row. Only the two web apps use the table.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0014"
down_revision: str | None = "0013"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "app_deployment_markers",
        sa.Column("app", sa.String(16), primary_key=True),
        sa.Column("redis_fingerprint", sa.String(64), nullable=False),
        sa.Column("outbox_events_enabled", sa.Boolean(), nullable=False),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.CheckConstraint(
            "app IN ('seller', 'admin')", name=op.f("ck_app_deployment_markers_app_values")
        ),
    )
    op.execute(
        "GRANT SELECT, INSERT, UPDATE ON app_deployment_markers TO vendor_seller, vendor_admin"
    )


def downgrade() -> None:
    op.drop_table("app_deployment_markers")
