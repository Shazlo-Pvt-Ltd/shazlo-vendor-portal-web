"""admins.session_version: ends older access tokens on a password change, reset or deactivation

Revision ID: 0002
Revises: 0001
Create Date: 2026-12-21
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0002"
down_revision: str | None = "0001"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # Existing admins start at 0, the version a token without the claim counts as, so tokens
    # issued before this migration keep working until the admin's next change.
    op.add_column(
        "admins",
        sa.Column("session_version", sa.Integer(), server_default=sa.text("0"), nullable=False),
    )
    op.create_check_constraint(
        op.f("ck_admins_session_version_non_negative"), "admins", "session_version >= 0"
    )


def downgrade() -> None:
    op.drop_constraint(op.f("ck_admins_session_version_non_negative"), "admins", type_="check")
    op.drop_column("admins", "session_version")
