"""pending staff invites in their own table (#378)

Revision ID: 0016
Revises: 0015
Create Date: 2026-12-11

An invite used to insert a `vendor_users` row at once. Its `email` is unique across all vendors
and rows are never deleted, so an invite reserved the address (the invitee's own signup got
"account exists" and forgot-password sent nothing), and the owner's user list showed which
addresses were already registered (no row, no invite). Now a pending invite is a `staff_invites`
row, with no uniqueness across vendors; the `vendor_users` row is made when it is accepted.

Existing `invited` staff rows are moved here (they keep their id and their unused link) and then
deleted from `vendor_users`. Owners invited by the CLI (`invite-owner`) stay as they are.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0016"
down_revision: str | None = "0015"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "staff_invites",
        sa.Column(
            "id",
            postgresql.UUID(as_uuid=True),
            server_default=sa.text("gen_random_uuid()"),
            nullable=False,
        ),
        sa.Column("vendor_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("email", sa.String(320), nullable=False),
        sa.Column("token_hash", sa.String(64), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("disabled_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.CheckConstraint(
            "email = lower(btrim(email))", name=op.f("ck_staff_invites_email_lower")
        ),
        sa.CheckConstraint(
            "token_hash ~ '^[0-9a-f]{64}$'", name=op.f("ck_staff_invites_token_hash_sha256_hex")
        ),
        sa.ForeignKeyConstraint(
            ["vendor_id"],
            ["vendors.id"],
            name=op.f("fk_staff_invites_vendor_id_vendors"),
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_staff_invites")),
        sa.UniqueConstraint("token_hash", name=op.f("uq_staff_invites_token_hash")),
        sa.UniqueConstraint("vendor_id", "email", name=op.f("uq_staff_invites_vendor_id_email")),
    )
    op.create_index(op.f("ix_staff_invites_vendor_id"), "staff_invites", ["vendor_id"])
    op.execute("GRANT SELECT, INSERT, UPDATE, DELETE ON staff_invites TO vendor_seller")

    # Move the staff users who never set a password. Their newest unused invite link goes with
    # them; one without a live link gets an unknown hash (they need a resend).
    op.execute(
        """
        INSERT INTO staff_invites (id, vendor_id, email, token_hash, expires_at, disabled_at,
                                   created_at)
        SELECT u.id, u.vendor_id, u.email,
               COALESCE(t.token_hash, encode(sha256(gen_random_uuid()::text::bytea), 'hex')),
               COALESCE(t.expires_at, now()),
               CASE WHEN u.status = 'disabled' THEN now() END,
               u.created_at
        FROM vendor_users u
        LEFT JOIN LATERAL (
            SELECT token_hash, expires_at FROM auth_tokens
            WHERE vendor_user_id = u.id AND purpose = 'invite' AND used_at IS NULL
            ORDER BY created_at DESC LIMIT 1
        ) t ON true
        WHERE u.role = 'staff' AND u.password_hash IS NULL
        """
    )
    op.execute(
        "DELETE FROM vendor_users WHERE role = 'staff' AND password_hash IS NULL "
        "AND id IN (SELECT id FROM staff_invites)"
    )


def downgrade() -> None:
    # Pending invites go back to `invited` users with their link (an address already in use is
    # skipped; of two vendors' invites for one address, the older one is kept).
    op.execute(
        """
        INSERT INTO vendor_users (id, vendor_id, email, role, status, created_at)
        SELECT i.id, i.vendor_id, i.email, 'staff',
               CASE WHEN i.disabled_at IS NULL THEN 'invited' ELSE 'disabled' END, i.created_at
        FROM staff_invites i
        WHERE NOT EXISTS (SELECT 1 FROM vendor_users u WHERE u.email = i.email)
        ORDER BY i.created_at, i.id
        ON CONFLICT DO NOTHING
        """
    )
    op.execute(
        """
        INSERT INTO auth_tokens (vendor_user_id, purpose, token_hash, expires_at)
        SELECT i.id, 'invite', i.token_hash, i.expires_at
        FROM staff_invites i
        JOIN vendor_users u ON u.id = i.id
        WHERE i.disabled_at IS NULL
        """
    )
    op.drop_table("staff_invites")
