"""indexes behind the admins' summary (#335)

Revision ID: 0015
Revises: 0014
Create Date: 2026-12-04

`GET /v1/admin/summary` is polled every 60 s by each open Home page. Four of the columns it
filters or sorts on had no index, so each poll read whole tables, and the cost grew with history:
`reviews.decided_at`, `vendor_status_events.created_at`, `vendor_change_events (subject,
created_at)` and `outbox_events.sent_at`.
"""

from collections.abc import Sequence

from alembic import op

revision: str = "0015"
down_revision: str | None = "0014"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

INDEXES = (
    ("ix_reviews_decided_at", "reviews", ["decided_at"]),
    ("ix_vendor_status_events_created_at", "vendor_status_events", ["created_at"]),
    (
        "ix_vendor_change_events_subject_created_at",
        "vendor_change_events",
        ["subject", "created_at"],
    ),
    ("ix_outbox_events_sent_at", "outbox_events", ["sent_at"]),
)


def upgrade() -> None:
    for name, table, columns in INDEXES:
        op.create_index(name, table, columns)


def downgrade() -> None:
    for name, table, _ in reversed(INDEXES):
        op.drop_index(name, table_name=table)
