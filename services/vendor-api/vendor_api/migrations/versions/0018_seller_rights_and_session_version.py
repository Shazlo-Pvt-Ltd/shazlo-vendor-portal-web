"""the seller login cannot approve itself; vendor users get a session version (ADR 0009, 0011)

Revision ID: 0018
Revises: 0017
Create Date: 2026-12-24

0017 stopped the seller login approving products and brand pages. It could still approve its own
*account*, agree its own commission and write an admin's decisions into the histories. Each table
the login may write is now held to what seller code writes:

- `vendors`: born `pending` with no status reason, time or decider, and never changed (seller code
  only locks the row).
- `commissions`: born `not_set`; the only change is a proposal, which leaves the agreed rate alone
  and writes no note.
- `vendor_status_events`: only sign-up's creation event, once, by the vendor's owner.
- `vendor_change_events`: only a vendor user's own saves, clears and proposals.
- `vendor_users`: who a user is (vendor, role, email) never changes, the owner is never disabled,
  only a sign-up (a pending vendor with no user yet) gets an owner, and `session_version` never
  goes down.
- `auth_tokens`: the only change is spending an unused one.
- `assets`: born `pending`, and only a pending upload changes (to `ready` or `deleted`), never one
  that submitted content already shows; and nothing that shows an unfinished upload can be
  submitted. The publisher sends an asset's URL, so changing it would change a reviewed image.
- `products`: the SKU and the vendor never change. `product_variants`: UPDATE is revoked (seller
  code only adds and removes them).
- `app_deployment_markers`: the seller app writes its own row only.

As in 0017, the triggers hold whoever uses vendor_seller's rights and not the owner of the table
(`acting_as_seller`), and refuse with SQLSTATE 42501. Rows of another vendor stay in reach: one
login serves every vendor.

`vendor_users.session_version` is what makes ending a user's sessions hold when Redis misses it:
disabling, enabling again and setting a password move it on, each refresh family carries the value
it started with, and refresh refuses another one. Families from before have version 0, like
existing rows, so nobody is signed out by the deploy. No grant for the admin app (it reads named
columns of `vendor_users` only).
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0018"
down_revision: str | None = "0017"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TRIGGERS = (
    ("vendors_seller_rights", "vendors", "INSERT OR UPDATE", "seller_vendor_rights"),
    ("commissions_seller_rights", "commissions", "INSERT OR UPDATE", "seller_commission_rights"),
    (
        "vendor_status_events_seller_rights",
        "vendor_status_events",
        "INSERT",
        "seller_status_event_rights",
    ),
    (
        "vendor_change_events_seller_rights",
        "vendor_change_events",
        "INSERT",
        "seller_change_event_rights",
    ),
    ("vendor_users_seller_rights", "vendor_users", "INSERT OR UPDATE", "seller_user_rights"),
    ("auth_tokens_seller_rights", "auth_tokens", "UPDATE", "seller_token_rights"),
    ("assets_seller_rights", "assets", "INSERT OR UPDATE", "seller_asset_rights"),
    (
        "product_revisions_seller_uploads",
        "product_revisions",
        "UPDATE",
        "seller_revision_uploads",
    ),
    (
        "brand_profiles_seller_uploads",
        "brand_profiles",
        "UPDATE",
        "seller_brand_profile_uploads",
    ),
    ("products_seller_identity", "products", "UPDATE", "seller_product_identity"),
    (
        "app_deployment_markers_seller_rights",
        "app_deployment_markers",
        "INSERT OR UPDATE",
        "seller_marker_rights",
    ),
)


def _refuse_unless(function: str, condition: str, message: str) -> None:
    """A trigger function that lets everyone but the seller through, and the seller only when
    `condition` is true (null counts as false)."""
    op.execute(
        f"""
        CREATE FUNCTION {function}() RETURNS trigger
        LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
        BEGIN
            IF NOT acting_as_seller(TG_RELID) THEN
                RETURN NEW;
            END IF;
            IF ({condition}) IS NOT TRUE THEN
                RAISE EXCEPTION 'permission denied: {message}'
                    USING ERRCODE = 'insufficient_privilege';
            END IF;
            RETURN NEW;
        END;
        $$
        """  # noqa: S608 (constants of this file)
    )


def upgrade() -> None:
    op.add_column(
        "vendor_users",
        sa.Column("session_version", sa.Integer(), server_default=sa.text("0"), nullable=False),
    )
    op.execute("REVOKE UPDATE ON product_variants FROM vendor_seller")

    # CASE, not OR: OLD does not exist on INSERT, and SQL does not promise to skip it.
    _refuse_unless(
        "seller_vendor_rights",
        """
        CASE WHEN TG_OP = 'INSERT' THEN
            NEW.status = 'pending' AND NEW.status_reason IS NULL
            AND NEW.status_changed_at IS NULL AND NEW.status_changed_by IS NULL
        ELSE NEW IS NOT DISTINCT FROM OLD END
        """,
        "the seller app signs vendors up and never changes one",
    )
    _refuse_unless(
        "seller_commission_rights",
        """
        CASE WHEN TG_OP = 'INSERT' THEN
            NEW.state = 'not_set' AND NEW.agreed_bps IS NULL
            AND NEW.proposed_bps IS NULL AND NEW.note IS NULL
        ELSE
            NEW.state = 'proposed' AND NEW.proposed_bps IS NOT NULL AND NEW.note IS NULL
            AND NEW.agreed_bps IS NOT DISTINCT FROM OLD.agreed_bps
            AND NEW.vendor_id = OLD.vendor_id AND NEW.created_at = OLD.created_at
        END
        """,
        "the seller app only proposes a rate",
    )
    # The count of a vendor's status events is the version of its status in the central app.
    _refuse_unless(
        "seller_status_event_rights",
        """
        NEW.from_status IS NULL AND NEW.to_status = 'pending' AND NEW.reason IS NULL
        AND NEW.actor_type = 'vendor' AND NEW.created_at = now()
        AND EXISTS (SELECT 1 FROM vendors WHERE id = NEW.vendor_id AND status = 'pending')
        AND EXISTS (
            SELECT 1 FROM vendor_users
            WHERE id = NEW.actor_id AND vendor_id = NEW.vendor_id AND role = 'owner'
        )
        AND NOT EXISTS (SELECT 1 FROM vendor_status_events WHERE vendor_id = NEW.vendor_id)
        """,
        "the seller app records sign-ups only",
    )
    # The admins read the commission events (the rates, and an agreement's reference).
    _refuse_unless(
        "seller_change_event_rights",
        """
        NEW.actor_type = 'vendor' AND NEW.created_at = now()
        AND EXISTS (
            SELECT 1 FROM vendor_users WHERE id = NEW.actor_id AND vendor_id = NEW.vendor_id
        )
        AND CASE
            WHEN NEW.subject = 'commission' THEN
                NEW.action = 'proposed'
                AND NEW.detail - ARRAY['from', 'to', 'note'] = '{}'::jsonb
                AND NEW.detail -> 'note' = 'null'::jsonb
                AND NEW.detail -> 'to' ->> 'state' = 'proposed'
                AND NEW.detail -> 'to' -> 'agreed_bps' = NEW.detail -> 'from' -> 'agreed_bps'
                AND NEW.detail -> 'to' -> 'agreed_bps' = coalesce(
                    to_jsonb((SELECT agreed_bps FROM commissions WHERE vendor_id = NEW.vendor_id)),
                    'null'::jsonb
                )
            WHEN NEW.subject = 'size_chart' THEN NEW.action IN ('saved', 'cleared')
            ELSE NEW.action = 'saved'
        END
        """,
        "the seller app records only the changes its users made",
    )
    _refuse_unless(
        "seller_user_rights",
        """
        CASE WHEN TG_OP = 'INSERT' THEN
            NEW.role <> 'owner' OR (
                EXISTS (SELECT 1 FROM vendors WHERE id = NEW.vendor_id AND status = 'pending')
                AND NOT EXISTS (SELECT 1 FROM vendor_users WHERE vendor_id = NEW.vendor_id)
            )
        ELSE
            (NEW.id, NEW.vendor_id, NEW.role, NEW.email, NEW.created_at, NEW.terms_accepted_at)
                IS NOT DISTINCT FROM
            (OLD.id, OLD.vendor_id, OLD.role, OLD.email, OLD.created_at, OLD.terms_accepted_at)
            AND NEW.session_version >= OLD.session_version
            AND NOT (
                OLD.role = 'owner' AND NEW.status = 'disabled' AND OLD.status <> 'disabled'
            )
        END
        """,
        "the seller app cannot change who a user is",
    )
    _refuse_unless(
        "seller_token_rights",
        """
        OLD.used_at IS NULL AND NEW.used_at IS NOT NULL
        AND to_jsonb(NEW) - 'used_at' = to_jsonb(OLD) - 'used_at'
        """,
        "the seller app only spends a token",
    )
    _refuse_unless(
        "seller_asset_rights",
        """
        CASE WHEN TG_OP = 'INSERT' THEN NEW.status = 'pending'
        ELSE
            OLD.status = 'pending'
            AND (NEW.id, NEW.vendor_id, NEW.kind, NEW.provider, NEW.public_id, NEW.created_by,
                 NEW.created_at)
                IS NOT DISTINCT FROM
                (OLD.id, OLD.vendor_id, OLD.kind, OLD.provider, OLD.public_id, OLD.created_by,
                 OLD.created_at)
            AND NOT EXISTS (
                SELECT 1 FROM product_images i
                JOIN product_revisions r ON r.id = i.revision_id
                WHERE i.asset_id = OLD.id AND r.submitted_at IS NOT NULL
            )
            AND NOT EXISTS (
                SELECT 1 FROM brand_profiles
                WHERE (logo_asset_id = OLD.id OR banner_asset_id = OLD.id) AND state <> 'draft'
            )
        END
        """,
        "the seller app only finishes a pending upload",
    )
    # What is submitted shows finished uploads only. A `ready` image never changes (above), so no
    # transaction can repoint one while another submits it.
    _refuse_unless(
        "seller_revision_uploads",
        """
        OLD.submitted_at IS NOT NULL OR NEW.submitted_at IS NULL OR NOT EXISTS (
            SELECT 1 FROM product_images i JOIN assets a ON a.id = i.asset_id
            WHERE i.revision_id = NEW.id AND a.status <> 'ready'
        )
        """,
        "the seller app submits finished uploads only",
    )
    _refuse_unless(
        "seller_brand_profile_uploads",
        """
        NEW.state = 'draft' OR OLD.state <> 'draft' OR NOT EXISTS (
            SELECT 1 FROM assets
            WHERE id IN (NEW.logo_asset_id, NEW.banner_asset_id) AND status <> 'ready'
        )
        """,
        "the seller app submits finished uploads only",
    )
    # `sku_key` is generated from `sku`, so it needs no line of its own.
    _refuse_unless(
        "seller_product_identity",
        """
        (NEW.id, NEW.vendor_id, NEW.sku, NEW.created_at)
            IS NOT DISTINCT FROM (OLD.id, OLD.vendor_id, OLD.sku, OLD.created_at)
        """,
        "the seller app cannot change what a product is",
    )
    _refuse_unless(
        "seller_marker_rights",
        """
        CASE WHEN TG_OP = 'INSERT' THEN NEW.app = 'seller'
        ELSE NEW.app = 'seller' AND OLD.app = 'seller' END
        """,
        "the seller app writes its own marker only",
    )
    for name, table, events, function in TRIGGERS:
        op.execute(
            f"""
            CREATE TRIGGER {name}
            BEFORE {events} ON {table}
            FOR EACH ROW EXECUTE FUNCTION {function}()
            """
        )


def downgrade() -> None:
    for name, table, _, function in TRIGGERS:
        op.execute(f"DROP TRIGGER {name} ON {table}")
        op.execute(f"DROP FUNCTION {function}()")
    op.execute("GRANT UPDATE ON product_variants TO vendor_seller")
    op.drop_column("vendor_users", "session_version")
