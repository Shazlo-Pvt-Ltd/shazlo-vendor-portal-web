"""Each app's own database login, with only the table rights it needs (ADR 0011, migration 0012).

Every other test runs the seller app's requests as `vendor_seller`, the admin app's as
`vendor_admin` and the worker's jobs as `vendor_worker` (support.as_role), so a right an app is
missing fails there. These tests pin the rights themselves, check what each role is refused, and
cover the `db-logins` command and the production checks that refuse an all-powerful login.
"""

import json
import re
import secrets
import uuid
from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import asyncpg
import psycopg
import pytest
from factories import (
    saved_asset,
    saved_product,
    saved_profile,
    saved_review,
    saved_revision,
    saved_user,
    saved_vendor,
)
from sqlalchemy import text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
from sqlalchemy.pool import NullPool
from support import ADMIN_ROLE, RECEIVER_ROLE, SELLER_ROLE, WORKER_ROLE, as_role

from vendor_api import cli, worker
from vendor_api.api.health import default_readiness_checks
from vendor_api.core.settings import Settings
from vendor_api.db.base import Base
from vendor_api.db.models import (
    AppDeploymentMarker,
    AssetStatus,
    AuthToken,
    BrandProfile,
    Commission,
    ProductImage,
    ProductRevisionVariant,
    ProductVariant,
    Vendor,
    VendorOrder,
    VendorStatus,
    VendorStatusEvent,
    VendorUser,
    VendorUserRole,
)
from vendor_api.db.roles import GROUP_ROLES, POWER_SQL, PUBLISHED_PASSWORDS, power_problems
from vendor_api.db.session import async_url, libpq_url

ROLES = (SELLER_ROLE, ADMIN_ROLE, WORKER_ROLE, RECEIVER_ROLE)
R, C, U, D = "SELECT", "INSERT", "UPDATE", "DELETE"

# The rights each app has today. A change here is a change to what an app may do: make it in a
# migration too, and say why there.
EXPECTED: dict[str, dict[str, set[str]]] = {
    "vendors": {SELLER_ROLE: {R, C, U}, ADMIN_ROLE: {R, U}, WORKER_ROLE: {R}},
    "vendor_status_events": {SELLER_ROLE: {R, C}, ADMIN_ROLE: {R, C}, WORKER_ROLE: {R}},
    # The admin app reads single columns of vendor_users (below), never password_hash.
    "vendor_users": {SELLER_ROLE: {R, C, U}},
    "auth_tokens": {SELLER_ROLE: {R, C, U}},
    "staff_invites": {SELLER_ROLE: {R, C, U, D}},
    "assets": {SELLER_ROLE: {R, C, U}, ADMIN_ROLE: {R}, WORKER_ROLE: {R}},
    "brand_profiles": {SELLER_ROLE: {R, C, U}, ADMIN_ROLE: {R, U}, WORKER_ROLE: {R}},
    "products": {SELLER_ROLE: {R, C, U, D}, ADMIN_ROLE: {R, U}, WORKER_ROLE: {R}},
    "product_revisions": {SELLER_ROLE: {R, C, U, D}, ADMIN_ROLE: {R, U}, WORKER_ROLE: {R}},
    "product_variants": {SELLER_ROLE: {R, C, D}, ADMIN_ROLE: {R}, WORKER_ROLE: {R}},
    "product_revision_variants": {SELLER_ROLE: {R, C, U, D}, ADMIN_ROLE: {R}, WORKER_ROLE: {R}},
    "product_images": {SELLER_ROLE: {R, C, U, D}, ADMIN_ROLE: {R}, WORKER_ROLE: {R}},
    # The seller app opens reviews; only the admin app decides them (migration 0017).
    "reviews": {SELLER_ROLE: {R, C}, ADMIN_ROLE: {R, U}, WORKER_ROLE: {R}},
    "review_events": {SELLER_ROLE: {R, C}, ADMIN_ROLE: {R, C}},
    "outbox_events": {SELLER_ROLE: {R, C}, ADMIN_ROLE: {R, C, U}, WORKER_ROLE: {R, C, U, D}},
    "outbox_event_log": {ADMIN_ROLE: {R, C}, WORKER_ROLE: {R, C}},
    "store_details": {SELLER_ROLE: {R, C, U}, ADMIN_ROLE: {R}},
    "commissions": {SELLER_ROLE: {R, C, U}, ADMIN_ROLE: {R, C, U}, WORKER_ROLE: {R}},
    # Business's rules for a rate (#351): the web apps read them; only the owner of the tables
    # changes them (cli set-commission-rules). The worker publishes rates already checked.
    "commission_rules": {SELLER_ROLE: {R}, ADMIN_ROLE: {R}},
    "size_charts": {SELLER_ROLE: {R, C, U, D}, ADMIN_ROLE: {R}, WORKER_ROLE: {R}},
    "vendor_change_events": {SELLER_ROLE: {R, C}, ADMIN_ROLE: {R, C}},
    "app_deployment_markers": {SELLER_ROLE: {R, C, U}, ADMIN_ROLE: {R, C, U}},
    # Core's events (migration 0023): the events app writes them. The web apps only read the
    # orders (0024); the admin app reads single columns of vendor_orders (below).
    "inbox_events": {RECEIVER_ROLE: {R, C}},
    "vendor_order_facts": {RECEIVER_ROLE: {R, C}, SELLER_ROLE: {R}},
    "vendor_deleted_customers": {RECEIVER_ROLE: {R, C}},
    "vendor_orders": {RECEIVER_ROLE: {R, C, U}, SELLER_ROLE: {R}},
    "vendor_order_items": {RECEIVER_ROLE: {R, C}, SELLER_ROLE: {R}},
    "vendor_order_actions": {SELLER_ROLE: {R, C}, ADMIN_ROLE: {R, C}},
}

# Rights on single columns (the rest of the table stays out of reach).
EXPECTED_COLUMNS: dict[tuple[str, str], set[tuple[str, str]]] = {
    ("products", WORKER_ROLE): {("version", U), ("updated_at", U)},
    # The order list, without the customer's name, phone and address.
    ("vendor_orders", ADMIN_ROLE): {
        (column.name, R)
        for column in VendorOrder.__table__.columns
        if column.name not in ("customer_name", "customer_phone", "address_snapshot")
    },
    # The lines and the history of an order, for the admin's order page (0027).
    ("vendor_order_items", ADMIN_ROLE): {
        (name, R)
        for name in (
            "order_id",
            "position",
            "title",
            "size",
            "color",
            "image_url",
            "unit_price_paise",
            "quantity",
        )
    },
    ("vendor_order_facts", ADMIN_ROLE): {
        (name, R) for name in ("order_id", "version", "to_status", "occurred_at", "reason")
    },
    # Who to email about an order.
    ("vendors", RECEIVER_ROLE): {("id", R), ("name", R), ("email", R)},
    # Who a vendor's users are, for the vendor detail and the review queue; not their password.
    # A new column of vendor_users stays hidden from admins until a migration grants it.
    ("vendor_users", ADMIN_ROLE): {
        (column.name, R)
        for column in VendorUser.__table__.columns
        if column.name not in ("password_hash", "session_version")
    },
}

# The event logs only ever grow: on top of their triggers, nobody may change or delete a row.
APPEND_ONLY = (
    "vendor_status_events",
    "review_events",
    "vendor_change_events",
    "outbox_event_log",
    "vendor_order_actions",
)


def event(
    aggregate_type: str,
    event_type: str,
    *,
    vendor: str | None = None,
    aggregate: str | None = None,
    columns: dict[str, str] | None = None,
    **payload: str,
) -> str:
    """An outbox INSERT. `vendor` and `aggregate` are ids (new random ones by default), `columns`
    more columns as SQL, `payload` the event's payload."""
    values = {
        "vendor_id": f"'{vendor}'" if vendor else "gen_random_uuid()",
        "aggregate_type": f"'{aggregate_type}'",
        "aggregate_id": f"'{aggregate}'" if aggregate else "gen_random_uuid()",
        "event_type": f"'{event_type}'",
        "version": "2",
        "payload": f"'{json.dumps(payload)}'",
        **(columns or {}),
    }
    names, given = ", ".join(values), ", ".join(values.values())
    return f"INSERT INTO outbox_events ({names}) VALUES ({given})"  # noqa: S608 (test values)


def archived(
    vendor: str, product: str, *, columns: dict[str, str] | None = None, **changes: str
) -> str:
    """The event the seller app writes when it archives a live product."""
    payload = {
        "product_id": product,
        "vendor_id": vendor,
        "reason": "archived",
        "unpublished_at": "2026-12-01T00:00:00Z",
        **changes,
    }
    return event(
        "product",
        "product.unpublished",
        vendor=vendor,
        aggregate=product,
        columns=columns,
        **payload,
    )


async def granted(session: AsyncSession) -> dict[str, dict[str, set[str]]]:
    rows = await session.execute(
        text(
            "SELECT table_name, grantee, privilege_type FROM information_schema.role_table_grants "
            "WHERE table_schema = 'public' AND grantee = ANY(:roles)"
        ),
        {"roles": list(ROLES)},
    )
    found: dict[str, dict[str, set[str]]] = {}
    for table, role, right in rows:
        found.setdefault(table, {}).setdefault(role, set()).add(right)
    return found


async def column_grants(session: AsyncSession) -> dict[tuple[str, str], set[tuple[str, str]]]:
    """Rights granted on single columns (pg_attribute.attacl), not those a table grant implies."""
    rows = await session.execute(
        text(
            "SELECT c.relname, acl.grantee::regrole::text, a.attname, acl.privilege_type "
            "FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid "
            "JOIN pg_namespace n ON n.oid = c.relnamespace, aclexplode(a.attacl) AS acl "
            "WHERE n.nspname = 'public' AND a.attacl IS NOT NULL"
        )
    )
    found: dict[tuple[str, str], set[tuple[str, str]]] = {}
    for table, role, column, right in rows:
        if role in ROLES:
            found.setdefault((table, role), set()).add((column, right))
    return found


async def refused(session: AsyncSession, role: str, statement: str) -> bool:
    """Whether `role` is refused `statement`. Run in a savepoint that is rolled back either way,
    which also undoes the SET ROLE."""
    savepoint = await session.begin_nested()
    try:
        await session.execute(text(f"SET ROLE {role}"))
        await session.execute(text(statement))
    except DBAPIError as error:
        message = str(error.orig)
        denied = "permission denied" in message or "must be owner" in message
    else:
        denied = False
    await savepoint.rollback()
    return denied


async def failure(session: AsyncSession, role: str, statement: str) -> str | None:
    """Why `role` cannot run `statement`, or None when it runs. In a savepoint, like `refused`."""
    savepoint = await session.begin_nested()
    try:
        await session.execute(text(f"SET ROLE {role}"))
        await session.execute(text(statement))
    except DBAPIError as error:
        problem: str | None = str(error.orig)
    else:
        problem = None
    await savepoint.rollback()
    return problem


# --- The rights ------------------------------------------------------------------------------


async def test_every_table_has_a_line_in_the_matrix() -> None:
    assert set(Base.metadata.tables) == set(EXPECTED)


async def test_each_app_has_exactly_its_rights(session: AsyncSession) -> None:
    assert await granted(session) == EXPECTED


async def test_single_column_rights_are_only_these(session: AsyncSession) -> None:
    assert await column_grants(session) == EXPECTED_COLUMNS


async def test_nobody_may_change_or_delete_an_event_log_row(session: AsyncSession) -> None:
    rights = await granted(session)
    for table in APPEND_ONLY:
        for role, allowed in rights.get(table, {}).items():
            assert not allowed & {U, D, "TRUNCATE"}, (table, role)


async def test_the_group_roles_cannot_log_in_or_do_more(session: AsyncSession) -> None:
    rows = await session.execute(
        text(
            "SELECT rolname, rolcanlogin, rolsuper, rolcreaterole, rolcreatedb, rolbypassrls "
            "FROM pg_roles WHERE rolname = ANY(:roles)"
        ),
        {"roles": list(ROLES)},
    )
    found = {name: rest for name, *rest in rows}
    assert set(found) == set(ROLES)
    for role, powers in found.items():
        assert powers == [False] * 5, role


async def test_the_roles_are_the_ones_the_cli_and_checks_use() -> None:
    assert set(GROUP_ROLES.values()) == set(ROLES)


# --- What each app is refused ----------------------------------------------------------------


@pytest.mark.parametrize(
    ("role", "statement"),
    [
        # The admin app never sees a seller's password or sign-in tokens, nor sets them.
        (ADMIN_ROLE, "SELECT token_hash FROM auth_tokens"),
        (ADMIN_ROLE, "SELECT password_hash FROM vendor_users"),
        (ADMIN_ROLE, "SELECT * FROM vendor_users"),
        (ADMIN_ROLE, "UPDATE vendor_users SET password_hash = 'x'"),
        (ADMIN_ROLE, "INSERT INTO vendors (name) VALUES ('x')"),
        (ADMIN_ROLE, "DELETE FROM products"),
        # The seller app never marks an event sent or writes the delivery log.
        (SELLER_ROLE, "UPDATE outbox_events SET status = 'sent'"),
        (SELLER_ROLE, "DELETE FROM outbox_events"),
        (SELLER_ROLE, "SELECT * FROM outbox_event_log"),
        # It opens a review but never decides one, and writes no event but an archive's.
        (SELLER_ROLE, "UPDATE reviews SET status = 'approved'"),
        (SELLER_ROLE, event("vendor", "vendor.status_changed", status="approved")),
        (SELLER_ROLE, event("product", "product.published", title="Anything")),
        # It makes drafts only: approving and publishing are the admin app's.
        (
            SELLER_ROLE,
            "INSERT INTO products (vendor_id, sku, status) "
            "VALUES (gen_random_uuid(), 'X', 'approved')",
        ),
        (
            SELLER_ROLE,
            "INSERT INTO brand_profiles (vendor_id, version, brand_name, price_min_paise, "
            "price_max_paise, state, categories, submitted_at, published_at) VALUES "
            "(gen_random_uuid(), 1, 'Acme', 0, 0, 'published', '{kurtas}', now(), now())",
        ),
        # The worker only reads the catalog; it writes nothing but the outbox.
        # The worker may raise a product's version (reconciliation), and change nothing else.
        (WORKER_ROLE, "UPDATE products SET status = 'approved'"),
        (WORKER_ROLE, "UPDATE products SET live_revision_id = NULL"),
        (WORKER_ROLE, "INSERT INTO reviews (subject) VALUES ('product')"),
        (WORKER_ROLE, "SELECT password_hash FROM vendor_users"),
        (WORKER_ROLE, "SELECT * FROM auth_tokens"),
        # Nobody changes the schema or empties a table.
        (SELLER_ROLE, "TRUNCATE review_events"),
        (ADMIN_ROLE, "TRUNCATE vendors"),
        (WORKER_ROLE, "TRUNCATE outbox_events"),
        (SELLER_ROLE, "CREATE TABLE stolen (id int)"),
        (ADMIN_ROLE, "ALTER TABLE reviews DISABLE TRIGGER ALL"),
        (WORKER_ROLE, "DROP TABLE outbox_event_log"),
        # The web apps cannot forge or change an order; the events app touches nothing else.
        (SELLER_ROLE, "UPDATE vendor_orders SET status = 'delivered'"),
        (ADMIN_ROLE, "DELETE FROM inbox_events"),
        (WORKER_ROLE, "SELECT * FROM vendor_orders"),
        (RECEIVER_ROLE, "SELECT phone FROM vendors"),
        (RECEIVER_ROLE, "UPDATE vendors SET email = 'x'"),
        (RECEIVER_ROLE, "SELECT * FROM vendor_users"),
        (RECEIVER_ROLE, "SELECT * FROM store_details"),
        (RECEIVER_ROLE, "DELETE FROM vendor_orders"),
        (RECEIVER_ROLE, "DELETE FROM inbox_events"),
    ],
)
async def test_an_app_is_refused_what_is_not_its_job(
    session: AsyncSession, role: str, statement: str
) -> None:
    assert await refused(session, role, statement)


async def test_the_refusals_are_real_and_not_a_broken_test(session: AsyncSession) -> None:
    # The same machinery lets a role do what it may.
    assert not await refused(session, SELLER_ROLE, "SELECT count(*) FROM vendor_users")
    assert not await refused(session, ADMIN_ROLE, "SELECT count(*) FROM reviews")
    assert not await refused(session, WORKER_ROLE, "SELECT count(*) FROM outbox_events")
    current = await session.execute(text("SELECT current_user"))
    assert current.scalar_one() not in ROLES  # back to the test's owner


async def test_the_admin_app_reads_who_a_vendors_users_are(session: AsyncSession) -> None:
    columns = ", ".join(sorted(name for name, _ in EXPECTED_COLUMNS[("vendor_users", ADMIN_ROLE)]))
    every_column_but_the_hash = f"SELECT {columns} FROM vendor_users"  # noqa: S608 (model names)
    assert not await refused(session, ADMIN_ROLE, every_column_but_the_hash)
    assert not await refused(session, ADMIN_ROLE, "SELECT count(*) FROM vendor_users")


# --- What the seller app may write, row by row (migration 0017) -------------------------------


@pytest.fixture
async def rows(session: AsyncSession) -> dict[str, str]:
    """Made by the owner: a vendor with a draft product (and its draft revision), an archived
    product and a draft brand page, and another vendor's archived product."""
    vendor = await saved_vendor(session)
    user = await saved_user(session, vendor)
    other = await saved_vendor(session, slug="other", email="owner@other.test")
    draft = await saved_product(session, vendor, "DRAFT-1")
    revision = await saved_revision(session, draft, user)
    gone = await saved_product(session, vendor, "GONE-1", status="archived")
    theirs = await saved_product(session, other, "THEIRS-1", status="archived")
    profile = await saved_profile(session, vendor)
    review = await saved_review(session, vendor, user, profile=profile)
    await session.commit()
    ids = {
        "vendor": vendor.id,
        "user": user.id,
        "other": other.id,
        "draft": draft.id,
        "revision": revision.id,
        "gone": gone.id,
        "theirs": theirs.id,
        "profile": profile.id,
        "review": review.id,
    }
    return {name: str(value) for name, value in ids.items()}


# What ProductService.submit and BrandProfileService.submit write: a pending review and the
# vendor's `submitted` event.
OPEN_REVIEW = (
    "INSERT INTO reviews (vendor_id, subject, product_revision_id, submitted_by) "
    "VALUES ('{vendor}', 'product', '{revision}', '{user}')"
)
SUBMITTED_EVENT = (
    "INSERT INTO review_events (review_id, action, actor_type, actor_id) "
    "VALUES ('{review}', 'submitted', 'vendor', '{user}')"
)
# Decisions are the admin app's.
DECIDED_REVIEWS = [
    "INSERT INTO reviews (vendor_id, subject, product_revision_id, submitted_by, status, "
    "reviewer_id, decided_at) VALUES ('{vendor}', 'product', '{revision}', '{user}', "
    "'approved', gen_random_uuid(), now() + interval '1 second')",
    "INSERT INTO reviews (vendor_id, subject, product_revision_id, submitted_by, status, "
    "reviewer_id, decided_at, reason) VALUES ('{vendor}', 'product', '{revision}', '{user}', "
    "'rejected', gen_random_uuid(), now() + interval '1 second', 'Blurry photos')",
    "INSERT INTO review_events (review_id, action, actor_type, actor_id) "
    "VALUES ('{review}', 'approved', 'admin', gen_random_uuid())",
    "INSERT INTO review_events (review_id, action, actor_type, actor_id, reason) "
    "VALUES ('{review}', 'rejected', 'admin', gen_random_uuid(), 'Blurry photos')",
    # A vendor event about another user's submission, or with a reason, is not one either.
    "INSERT INTO review_events (review_id, action, actor_type, actor_id) "
    "VALUES ('{review}', 'submitted', 'vendor', gen_random_uuid())",
    "INSERT INTO review_events (review_id, action, actor_type, actor_id, reason) "
    "VALUES ('{review}', 'submitted', 'vendor', '{user}', 'Approved by me')",
]


@pytest.mark.parametrize(
    "statement",
    [
        # Approving is the admin app's: no live revision, no approved or rejected status.
        "UPDATE products SET status = 'approved', live_revision_id = '{revision}' "
        "WHERE id = '{draft}'",
        "UPDATE products SET live_revision_id = '{revision}' WHERE id = '{draft}'",
        "UPDATE products SET status = 'rejected' WHERE id = '{draft}'",
        # An archived product stays archived.
        "UPDATE products SET status = 'draft' WHERE id = '{gone}'",
        # A brand page goes from draft to review, never further.
        "UPDATE brand_profiles SET state = 'published', published_at = now(), "
        "submitted_at = now(), categories = '{{kurtas}}' WHERE id = '{profile}'",
        "UPDATE brand_profiles SET state = 'rejected', submitted_at = now(), "
        "categories = '{{kurtas}}' WHERE id = '{profile}'",
        "UPDATE brand_profiles SET published_at = now() WHERE id = '{profile}'",
    ],
)
async def test_the_seller_app_cannot_approve_or_publish(
    session: AsyncSession, rows: dict[str, str], statement: str
) -> None:
    assert await refused(session, SELLER_ROLE, statement.format(**rows))


async def test_the_seller_app_writes_the_event_of_an_archived_product_only(
    session: AsyncSession, rows: dict[str, str]
) -> None:
    vendor, gone = rows["vendor"], rows["gone"]
    refusals = [
        archived(vendor, rows["draft"]),  # not archived
        archived(vendor, rows["theirs"]),  # another vendor's product
        archived(vendor, gone, reason="vendor_suspended"),  # the admin app's reason
        archived(vendor, gone, product_id=rows["draft"]),  # a payload about another product
        archived(vendor, gone, vendor_id=rows["other"]),
        # Written as sent or retried, it would never be sent.
        archived(vendor, gone, columns={"status": "'sent'", "sent_at": "now()"}),
        archived(vendor, gone, columns={"attempts": "3"}),
    ]
    for statement in refusals:
        assert await refused(session, SELLER_ROLE, statement), statement
    # What ProductService.delete writes for a live product it archived.
    assert not await refused(session, SELLER_ROLE, archived(vendor, gone))
    # The owner (the CLI, the tests) and the other apps are not held to the seller's rules.
    assert not await refused(session, ADMIN_ROLE, archived(vendor, rows["draft"]))


async def test_a_temporary_table_cannot_stand_in_for_the_one_the_check_reads(
    session: AsyncSession, rows: dict[str, str]
) -> None:
    # Any login may create temporary tables, and pg_temp is searched before public unless a
    # search_path says otherwise: a `products` of the seller's own, full of archived rows, would
    # pass the outbox check if the check read whatever `products` came first.
    savepoint = await session.begin_nested()
    try:
        await session.execute(text(f"SET ROLE {SELLER_ROLE}"))
        await session.execute(
            text("CREATE TEMP TABLE products (id uuid, vendor_id uuid, status text)")
        )
        await session.execute(
            text("INSERT INTO products VALUES (:id, :vendor, 'archived')"),
            {"id": rows["draft"], "vendor": rows["vendor"]},
        )
        with pytest.raises(DBAPIError, match="permission denied"):
            await session.execute(text(archived(rows["vendor"], rows["draft"])))
    finally:
        await savepoint.rollback()


async def test_the_seller_app_opens_reviews_but_never_decides_one(
    session: AsyncSession, rows: dict[str, str]
) -> None:
    for statement in DECIDED_REVIEWS:
        assert await refused(session, SELLER_ROLE, statement.format(**rows)), statement
    for statement in (OPEN_REVIEW, SUBMITTED_EVENT):
        assert await failure(session, SELLER_ROLE, statement.format(**rows)) is None, statement


def owner_writes(rows: dict[str, str]) -> list[str]:
    """What the owner of the tables may still do: the resync command's outbox events, an
    approval fixed by hand, a decision recorded by hand."""
    by_hand = [
        "UPDATE products SET status = 'approved', live_revision_id = '{revision}' "
        "WHERE id = '{draft}'",
        "UPDATE brand_profiles SET state = 'published', published_at = now(), "
        "submitted_at = now(), categories = '{{kurtas}}' WHERE id = '{profile}'",
        *DECIDED_REVIEWS[:3],
    ]
    resync = event(
        "product", "product.published", vendor=rows["vendor"], aggregate=rows["draft"], title="K"
    )
    return [resync, *(statement.format(**rows) for statement in by_hand)]


OWNED_TABLES = ("products", "brand_profiles", "outbox_events", "reviews", "review_events")


@pytest.mark.parametrize(
    "creator_grant",
    [
        # What CREATE ROLE gives its non-superuser creator on Postgres 16 and later: it
        # administers the role (0012's vendor_seller) without its rights.
        "ADMIN TRUE, INHERIT FALSE, SET FALSE",
        # A provider that sets createrole_self_grant = 'set, inherit' gives it the rights too.
        "ADMIN TRUE, INHERIT TRUE, SET TRUE",
    ],
    ids=["postgres-16-default", "self-grant-inherit"],
)
async def test_an_owner_with_createrole_is_not_held_to_the_sellers_rules(
    session: AsyncSession, rows: dict[str, str], creator_grant: str
) -> None:
    # Production's owner is not a superuser: it has CREATEROLE, made vendor_seller (0012) and
    # the seller's login (db-logins), and owns the tables. All of it is rolled back after the test.
    tag = uuid.uuid4().hex[:8]
    owner, login = f"t_owner_{tag}", f"t_seller_{tag}"
    await session.execute(text(f"CREATE ROLE {owner} NOLOGIN CREATEROLE"))
    await session.execute(text(f"GRANT {SELLER_ROLE} TO {owner} WITH {creator_grant}"))
    for table in OWNED_TABLES:
        await session.execute(text(f"ALTER TABLE {table} OWNER TO {owner}"))
    await session.execute(text(f"SET ROLE {owner}"))
    await session.execute(text(f"CREATE ROLE {login} LOGIN IN ROLE {SELLER_ROLE}"))
    await session.execute(text("RESET ROLE"))
    for statement in owner_writes(rows):
        assert await failure(session, owner, statement) is None, statement
        assert await refused(session, login, statement), statement


async def test_the_seller_app_still_edits_submits_and_archives(
    session: AsyncSession, rows: dict[str, str]
) -> None:
    allowed = [
        "UPDATE brand_profiles SET brand_name = 'Acme Studio' WHERE id = '{profile}'",
        "UPDATE brand_profiles SET state = 'pending_review', submitted_at = now(), "
        "categories = '{{kurtas}}' WHERE id = '{profile}'",
        "UPDATE products SET pending_revision_id = '{revision}' WHERE id = '{draft}'",
        "UPDATE products SET status = 'archived', version = version + 1 WHERE id = '{draft}'",
    ]
    for statement in allowed:
        assert not await refused(session, SELLER_ROLE, statement.format(**rows)), statement


# --- What else the seller login must not write (migration 0018) ------------------------------


@pytest.fixture
async def ground(session: AsyncSession, rows: dict[str, str]) -> dict[str, str]:
    """`rows`, plus what the checks of 0018 need. `vendor` is pending, with its creation event,
    its owner (`boss`), a staff user (`user`) and a proposed rate. `other` is approved, has an
    agreed rate and one staff user (`hand`), no owner. `fresh` is a sign-up
    half done: pending, with its owner (`newbie`)
    and nothing else. Also a submitted revision with an image, an image still being uploaded on
    another submitted one, a spent token and an admin app's marker."""
    ids = dict(rows)
    ids_of = {name: uuid.UUID(value) for name, value in rows.items()}
    vendor = await session.get_one(Vendor, uuid.UUID(ids["vendor"]))
    other = await session.get_one(Vendor, uuid.UUID(ids["other"]))
    user = await session.get_one(VendorUser, uuid.UUID(ids["user"]))
    other.status = VendorStatus.APPROVED
    boss = await saved_user(session, vendor, email="boss@acme.test", role=VendorUserRole.OWNER)
    fresh = await saved_vendor(session, slug="fresh", email="owner@fresh.test")
    newbie = await saved_user(session, fresh, email="newbie@fresh.test", role=VendorUserRole.OWNER)
    session.add(
        VendorStatusEvent(
            vendor_id=vendor.id, to_status="pending", actor_type="vendor", actor_id=boss.id
        )
    )
    session.add(Commission(vendor_id=vendor.id, state="proposed", proposed_bps=1500))
    session.add(Commission(vendor_id=other.id, state="agreed", agreed_bps=1200))

    live = await saved_asset(session, vendor, user, public_id="shazlo/live")
    half = await saved_asset(
        session, vendor, user, public_id="shazlo/half", status=AssetStatus.PENDING
    )
    loose = await saved_asset(
        session, vendor, user, public_id="shazlo/loose", status=AssetStatus.PENDING
    )
    product = await saved_product(session, vendor, "SENT-1")
    revision = await saved_revision(session, product, user)
    variant = ProductVariant(product_id=product.id, vendor_id=vendor.id, sku="SENT-1-M", size="M")
    session.add(variant)
    await session.flush()
    session.add(
        ProductRevisionVariant(
            revision_id=revision.id,
            variant_id=variant.id,
            product_id=product.id,
            price_paise=100,
            mrp_paise=100,
        )
    )
    for position, asset in enumerate((live, half), start=1):
        session.add(
            ProductImage(
                revision_id=revision.id, vendor_id=vendor.id, asset_id=asset.id, position=position
            )
        )
    # The draft of `rows` and its brand page hold the upload that is still under way.
    session.add(
        ProductImage(
            revision_id=ids_of["revision"], vendor_id=vendor.id, asset_id=loose.id, position=1
        )
    )
    draft_variant = ProductVariant(product_id=ids_of["draft"], vendor_id=vendor.id, sku="DRAFT-1-M")
    session.add(draft_variant)
    await session.flush()
    session.add(
        ProductRevisionVariant(
            revision_id=ids_of["revision"],
            variant_id=draft_variant.id,
            product_id=ids_of["draft"],
            price_paise=100,
            mrp_paise=100,
        )
    )
    profile = await session.get_one(BrandProfile, ids_of["profile"])
    profile.logo_asset_id = loose.id
    await session.flush()
    revision.submitted_at = datetime.now(UTC)
    token = AuthToken(
        vendor_user_id=user.id,
        purpose="reset_password",
        token_hash="a" * 64,
        expires_at=datetime.now(UTC) + timedelta(hours=1),
        used_at=datetime.now(UTC),
    )
    session.add(token)
    session.add(
        AppDeploymentMarker(app="admin", redis_fingerprint="f" * 64, outbox_events_enabled=False)
    )
    hand = await saved_user(session, other, email="hand@other.test")
    await session.commit()
    more = {
        "hand": hand.id,
        "boss": boss.id,
        "fresh": fresh.id,
        "newbie": newbie.id,
        "live": live.id,
        "half": half.id,
        "loose": loose.id,
        "variant": variant.id,
        "sent": product.id,
        "token": token.id,
    }
    return {**ids, **{name: str(value) for name, value in more.items()}}


def new_vendor(columns: str = "", values: str = "", tail: str = "", slug: str = "acme-two") -> str:
    return (
        "INSERT INTO vendors (name, slug, email, phone, contact_name, product_type, "  # noqa: S608
        f"price_min_paise, price_max_paise{columns}) VALUES ('X', '{slug}', "
        f"'two@acme.test', '1', 'c', 'p', 0, 0{values}){tail}"
    )


def status_event(**changes: str) -> str:
    """The event sign-up writes, for the half-done vendor, with some values changed (as SQL)."""
    values = {
        "vendor_id": "'{fresh}'",
        "to_status": "'pending'",
        "actor_type": "'vendor'",
        "actor_id": "'{newbie}'",
        **changes,
    }
    names, given = ", ".join(values), ", ".join(values.values())
    return f"INSERT INTO vendor_status_events ({names}) VALUES ({given})"  # noqa: S608


def change_event(subject: str = "brand", action: str = "saved", **changes: str) -> str:
    values = {
        "vendor_id": "'{vendor}'",
        "subject": f"'{subject}'",
        "action": f"'{action}'",
        "actor_type": "'vendor'",
        "actor_id": "'{user}'",
        **changes,
    }
    names, given = ", ".join(values), ", ".join(values.values())
    return f"INSERT INTO vendor_change_events ({names}) VALUES ({given})"  # noqa: S608


def proposal(
    state: str = "proposed",
    agreed: int | None = None,
    note: str | None = None,
    before: int | None = None,
    **extra: str,
) -> str:
    """The `detail` of a proposal as SQL, its braces doubled: the statement is `.format`ted."""
    detail = {
        "from": {"state": "not_set", "agreed_bps": before, "proposed_bps": None},
        "to": {"state": state, "agreed_bps": agreed, "proposed_bps": 900},
        "note": note,
        **extra,
    }
    return "'" + json.dumps(detail).replace("{", "{{").replace("}", "}}") + "'"


def new_user(vendor: str, role: str, email: str = "intruder@acme.test", tail: str = "") -> str:
    return (
        "INSERT INTO vendor_users (vendor_id, email, password_hash, role, status) "  # noqa: S608
        f"VALUES ('{vendor}', '{email}', 'h', '{role}', 'active'){tail}"
    )


def marker(app: str) -> str:
    return (
        "INSERT INTO app_deployment_markers (app, redis_fingerprint, outbox_events_enabled) "  # noqa: S608
        f"VALUES ('{app}', 'mine', true) "
        "ON CONFLICT (app) DO UPDATE SET redis_fingerprint = 'mine'"
    )


def change_of(table: str, assignments: str, key: str, column: str = "id") -> str:
    return f"UPDATE {table} SET {assignments} WHERE {column} = '{{{key}}}'"  # noqa: S608


FORBIDDEN_TO_THE_SELLER = {
    # A vendor is born pending, and only admins move it.
    "born approved": new_vendor(", status", ", 'approved'"),
    "born with a reason": new_vendor(", status_reason", ", 'Verified'"),
    "born with a decider": new_vendor(", status_changed_by", ", gen_random_uuid()"),
    "born with a decision time": new_vendor(", status_changed_at", ", now()"),
    "approves itself": change_of("vendors", "status = 'approved'", "vendor"),
    "writes its own reason": change_of("vendors", "status_reason = 'Fine'", "vendor"),
    "dates a decision": change_of("vendors", "status_changed_at = now()", "vendor"),
    "names a decider": change_of("vendors", "status_changed_by = gen_random_uuid()", "vendor"),
    "upserts itself approved": new_vendor(
        slug="acme", tail=" ON CONFLICT (slug) DO UPDATE SET status = 'approved'"
    ),
    "approves through a join": (
        "UPDATE vendors v SET status = 'approved' FROM vendor_users u "
        "WHERE u.vendor_id = v.id AND u.id = '{user}'"
    ),
    # Seller code never changes a vendor at all.
    "takes another's mail": change_of("vendors", "email = 'me@evil.test'", "other"),
    "renames another": change_of("vendors", "name = 'Me', slug = 'me'", "other"),
    # A rate is agreed by admins.
    "born agreed": (
        "INSERT INTO commissions (vendor_id, state, agreed_bps) VALUES ('{fresh}', 'agreed', 0)"
    ),
    "born proposed": (
        "INSERT INTO commissions (vendor_id, state, proposed_bps) "
        "VALUES ('{fresh}', 'proposed', 100)"
    ),
    "agrees its rate": change_of(
        "commissions",
        "state = 'agreed', agreed_bps = 0, proposed_bps = NULL",
        "vendor",
        "vendor_id",
    ),
    "sends back": change_of(
        "commissions", "state = 'sent_back', note = 'no, that is too high'", "vendor", "vendor_id"
    ),
    "lowers the agreed rate": change_of("commissions", "agreed_bps = 0", "other", "vendor_id"),
    "proposes and lowers": change_of(
        "commissions", "state = 'proposed', proposed_bps = 5, agreed_bps = 0", "other", "vendor_id"
    ),
    "upserts an agreed rate": (
        "INSERT INTO commissions (vendor_id, state) VALUES ('{vendor}', 'not_set') "
        "ON CONFLICT (vendor_id) DO UPDATE SET state = 'agreed', agreed_bps = 0, "
        "proposed_bps = NULL"
    ),
    "moves an agreement": change_of("commissions", "vendor_id = '{fresh}'", "other", "vendor_id"),
    # The status history records sign-up only.
    "records an admin's approval": status_event(
        from_status="'pending'",
        to_status="'approved'",
        actor_type="'admin'",
        actor_id="gen_random_uuid()",
    ),
    "records its own approval": status_event(from_status="'pending'", to_status="'approved'"),
    "records a question": status_event(from_status="'pending'", reason="'Send your GST'"),
    "born approved in history": status_event(to_status="'approved'"),
    "a second creation": status_event(vendor_id="'{vendor}'", actor_id="'{boss}'"),
    "a stranger's creation": status_event(actor_id="'{boss}'"),
    "a system event": status_event(actor_type="'system'", actor_id="NULL"),
    "a backdated event": status_event(created_at="now() - interval '1 day'"),
    "a reason on creation": status_event(reason="'Approved'"),
    # The change history records what sellers do.
    "an admin's rate": change_event(
        "commission", "set", actor_type="'admin'", actor_id="gen_random_uuid()"
    ),
    "a vendor's approval": change_event("commission", "approved", detail=proposal()),
    "a proposal claiming agreed": change_event(
        "commission", "proposed", detail=proposal(state="agreed")
    ),
    "a proposal changing the rate": change_event(
        "commission", "proposed", detail=proposal(agreed=0)
    ),
    "a proposal inventing an agreed rate": change_event(
        "commission", "proposed", detail=proposal(agreed=500, before=500)
    ),
    "a proposal with a note": change_event("commission", "proposed", detail=proposal(note="ok")),
    "a proposal with a contract": change_event(
        "commission", "proposed", detail=proposal(agreement_ref="A-1")
    ),
    "a proposal with no detail": change_event("commission", "proposed"),
    "another vendor's actor": change_event(actor_id="'{newbie}'"),
    "a system change": change_event(actor_type="'system'", actor_id="NULL"),
    "a backdated change": change_event(created_at="now() - interval '1 day'"),
    "a store section cleared": change_event("brand", "cleared"),
    # A user stays who and what it is.
    "promotes itself": change_of("vendor_users", "role = 'owner'", "hand"),
    "demotes the owner": change_of("vendor_users", "role = 'staff'", "boss"),
    "moves vendor": change_of("vendor_users", "vendor_id = '{other}'", "user"),
    "takes an address": change_of("vendor_users", "email = 'a@evil.test'", "boss"),
    "disables the owner": change_of("vendor_users", "status = 'disabled'", "boss"),
    "claims an ownerless vendor": new_user("{other}", "owner"),
    "upserts a vendor move": new_user(
        "{vendor}",
        "staff",
        "asha@acme.test",
        " ON CONFLICT (email) DO UPDATE SET vendor_id = '{other}'",
    ),
    # A vendor agreed to the price rule when it signed up, not before.
    "backdates the price rule": new_vendor(
        ", price_rule_accepted_at", ", now() - interval '1 year'"
    ),
    # A spent token stays spent, and stays whose and what it was.
    "unspends a token": change_of("auth_tokens", "used_at = NULL", "token"),
    "extends a token": change_of("auth_tokens", "expires_at = now() + interval '1 year'", "token"),
    "repurposes a token": change_of("auth_tokens", "purpose = 'invite'", "token"),
    "moves a token": change_of("auth_tokens", "vendor_user_id = '{boss}'", "token"),
    # An image that was reviewed stays the image that was reviewed.
    "swaps a live image": change_of("assets", "url = 'https://evil.test/x.png'", "live"),
    "swaps a submitted upload": change_of(
        "assets", "url = 'https://evil.test/x.png', status = 'ready'", "half"
    ),
    "renames an image": change_of("assets", "public_id = 'shazlo/x'", "loose"),
    "hides a live image": change_of("assets", "status = 'deleted'", "live"),
    "reopens an image": change_of("assets", "status = 'pending'", "live"),
    "born ready": (
        "INSERT INTO assets (vendor_id, kind, public_id, url, format, bytes, width, height, "
        "status, created_by) VALUES ('{vendor}', 'product_image', 'shazlo/y', "
        "'https://evil.test/y.png', 'png', 1, 1, 1, 'ready', '{user}')"
    ),
    "submits a product with an unfinished upload": change_of(
        "product_revisions", "submitted_at = now()", "revision"
    ),
    "submits a brand page with an unfinished upload": change_of(
        "brand_profiles",
        "state = 'pending_review', submitted_at = now(), categories = '{{kurtas}}'",
        "profile",
    ),
    # A variant's identity and a product's SKU are what shoppers were shown.
    "renames a variant": change_of("product_variants", "size = 'XXL'", "variant"),
    "renames a variant's sku": change_of("product_variants", "sku = 'Z'", "variant"),
    "renames a product": change_of("products", "sku = 'Z-9'", "sent"),
    "gives a product away": change_of("products", "vendor_id = '{other}'", "gone"),
    # Each app writes its own marker.
    "rewrites the admin's marker": marker("admin"),
    "updates the admin's marker": (
        "UPDATE app_deployment_markers SET redis_fingerprint = 'x' WHERE app = 'admin'"
    ),
    "takes over the admin's marker": (
        "UPDATE app_deployment_markers SET app = 'seller' WHERE app = 'admin'"
    ),
}


@pytest.mark.parametrize("name", FORBIDDEN_TO_THE_SELLER)
async def test_the_seller_login_cannot(
    session: AsyncSession, ground: dict[str, str], name: str
) -> None:
    statement = FORBIDDEN_TO_THE_SELLER[name].format(**ground)
    assert await refused(session, SELLER_ROLE, statement), statement


# What seller code does write, as SQL; the services' own tests run these paths as this role too.
ALLOWED_TO_THE_SELLER = [
    new_vendor(),
    status_event(),
    "INSERT INTO commissions (vendor_id, state) VALUES ('{fresh}', 'not_set') "
    "ON CONFLICT DO NOTHING",
    "INSERT INTO commissions (vendor_id, state) VALUES ('{vendor}', 'not_set') "
    "ON CONFLICT DO NOTHING",
    "SELECT * FROM commissions WHERE vendor_id = '{vendor}' FOR UPDATE",
    "SELECT id FROM vendors WHERE id = '{vendor}' FOR UPDATE",
    change_of("commissions", "proposed_bps = 1400, updated_at = now()", "vendor", "vendor_id"),
    change_of(
        "commissions", "state = 'proposed', proposed_bps = 900, note = NULL", "other", "vendor_id"
    ),
    change_event("commission", "proposed", detail=proposal()),
    change_event("brand"),
    change_event("payout", detail='\'{{"method": "upi"}}\''),
    change_event("size_chart", "saved"),
    change_event("size_chart", "cleared"),
    new_user("{vendor}", "staff"),
    new_user("{other}", "staff", "intruder2@acme.test"),
    change_of("vendor_users", "last_login_at = now(), password_hash = 'h2'", "boss"),
    "SELECT * FROM vendor_users WHERE id = '{user}' FOR NO KEY UPDATE",
    change_of("vendor_users", "email_verified_at = now()", "boss"),
    change_of("vendor_users", "status = 'disabled'", "user"),
    "UPDATE auth_tokens SET used_at = now() WHERE used_at IS NULL",
    change_of(
        "assets",
        "url = 'https://res.test/v1/loose.png', format = 'png', bytes = 2, width = 2, "
        "height = 2, status = 'ready', updated_at = now()",
        "loose",
    ),
    change_of("products", "version = version + 1, updated_at = now()", "sent"),
    marker("seller"),
]


async def test_the_seller_login_still_writes_what_seller_code_writes(
    session: AsyncSession, ground: dict[str, str]
) -> None:
    for statement in ALLOWED_TO_THE_SELLER:
        statement = statement.format(**ground)
        assert await failure(session, SELLER_ROLE, statement) is None, statement


async def test_the_owner_is_not_held_to_the_sellers_rules_of_0018(
    session: AsyncSession, ground: dict[str, str]
) -> None:
    # The CLI (invite-owner sets a status), data fixes and the tests write as the owner.
    owner = (await session.execute(text("SELECT current_user"))).scalar_one()
    for name in ("approves itself", "agrees its rate", "records an admin's approval"):
        statement = FORBIDDEN_TO_THE_SELLER[name].format(**ground)
        assert await failure(session, owner, statement) is None, statement


async def test_a_session_version_only_goes_up_for_the_seller_login(
    session: AsyncSession, ground: dict[str, str]
) -> None:
    move = change_of("vendor_users", "session_version = {to}", "user")
    await session.execute(text(move.replace("{to}", "3").format(**ground)))
    assert await refused(session, SELLER_ROLE, move.replace("{to}", "2").format(**ground))
    higher = move.replace("{to}", "4").format(**ground)
    assert await failure(session, SELLER_ROLE, higher) is None
    assert await refused(session, ADMIN_ROLE, "SELECT session_version FROM vendor_users")


# --- Refusing an all-powerful login ----------------------------------------------------------


async def power(session: AsyncSession) -> list[str]:
    row = (await session.execute(text(POWER_SQL))).mappings().one()
    return power_problems(row)


async def test_the_owner_of_the_tables_is_too_powerful_for_an_app(session: AsyncSession) -> None:
    problems = await power(session)
    assert "owns the tables (or is a member of their owner)" in problems


@pytest.mark.parametrize("role", ROLES)
async def test_an_app_role_has_no_power_beyond_its_rows(session: AsyncSession, role: str) -> None:
    async with as_role(session, role):
        assert await power(session) == []


def test_production_readiness_checks_the_login_and_dev_does_not(settings: Settings) -> None:
    dev = default_readiness_checks(settings)
    # model_copy skips validation, which is fine here: the checks read only env and the URLs.
    prod = default_readiness_checks(settings.model_copy(update={"env": "prod"}))
    assert set(dev) == {"postgres", "redis"}
    assert set(prod) == {"postgres", "redis", "database_role"}


async def test_the_readiness_check_fails_for_the_owner(
    migrated_db: str, settings: Settings
) -> None:
    check = default_readiness_checks(
        settings.model_copy(update={"env": "prod", "database_url": migrated_db})
    )["database_role"]
    with pytest.raises(PermissionError, match="owns the tables"):
        await check()


async def test_the_worker_refuses_to_start_as_the_owner(migrated_db: str) -> None:
    engine = create_async_engine(async_url(migrated_db), poolclass=NullPool)
    try:
        with pytest.raises(RuntimeError, match="vendor_worker login"):
            await worker.refuse_a_powerful_login(engine)
    finally:
        await engine.dispose()


# --- db-logins -------------------------------------------------------------------------------


@pytest.fixture
async def logins(
    migrated_db: str, monkeypatch: pytest.MonkeyPatch
) -> AsyncIterator[dict[str, str]]:
    """Three throwaway login names and passwords for db-logins. Roles belong to the whole server,
    so they are dropped after the test."""
    tag = uuid.uuid4().hex[:8]
    names = {app: f"t_{app}_{tag}" for app in ("seller", "admin", "worker", "receiver")}
    passwords = {app: secrets.token_urlsafe(24) for app in names}
    monkeypatch.setenv("DATABASE_URL", migrated_db)
    for app in names:
        monkeypatch.setenv(f"VENDOR_{app.upper()}_DB_USER", names[app])
        monkeypatch.setenv(f"VENDOR_{app.upper()}_DB_PASSWORD", passwords[app])
    yield {**{f"{app}_user": name for app, name in names.items()}, **passwords}
    connection = await asyncpg.connect(libpq_url(migrated_db))
    try:
        for name in names.values():
            await connection.execute(f'DROP ROLE IF EXISTS "{name}"')
    finally:
        await connection.close()


async def connect_as(migrated_db: str, user: str, password: str) -> asyncpg.Connection:
    url = make_url(libpq_url(migrated_db)).set(username=user, password=password)
    return await asyncpg.connect(url.render_as_string(hide_password=False))


async def test_db_logins_makes_one_login_per_app_with_only_its_group(
    logins: dict[str, str], migrated_db: str, capsys: pytest.CaptureFixture[str]
) -> None:
    assert cli.main(["db-logins"]) == 0
    out = capsys.readouterr().out
    assert f"Created {logins['admin_user']} (member of vendor_admin)." in out
    for secret in (logins["seller"], logins["admin"], logins["worker"]):
        assert secret not in out

    admin = await connect_as(migrated_db, logins["admin_user"], logins["admin"])
    try:
        row = await admin.fetchrow(POWER_SQL)
        assert row is not None and power_problems(row) == []
        await admin.fetchval("SELECT count(*) FROM reviews")
        with pytest.raises(asyncpg.InsufficientPrivilegeError):
            await admin.fetchval("SELECT count(*) FROM auth_tokens")
    finally:
        await admin.close()
    seller = await connect_as(migrated_db, logins["seller_user"], logins["seller"])
    try:
        with pytest.raises(asyncpg.InsufficientPrivilegeError):
            await seller.fetchval("SELECT count(*) FROM outbox_event_log")
    finally:
        await seller.close()


async def test_db_logins_again_changes_the_password(
    logins: dict[str, str],
    migrated_db: str,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    assert cli.main(["db-logins", "--app", "worker"]) == 0
    monkeypatch.setenv("VENDOR_WORKER_DB_PASSWORD", "a-brand-new-password-0123")
    assert cli.main(["db-logins", "--app", "worker"]) == 0
    assert f"Updated the password of {logins['worker_user']}" in capsys.readouterr().out
    with pytest.raises(asyncpg.InvalidPasswordError):
        await connect_as(migrated_db, logins["worker_user"], logins["worker"])
    fresh = await connect_as(migrated_db, logins["worker_user"], "a-brand-new-password-0123")
    await fresh.close()


def test_db_logins_refuses_a_password_that_breaks_a_url(
    logins: dict[str, str], monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("VENDOR_SELLER_DB_PASSWORD", "has/a:slash-and-at@sign-1234")
    assert cli.main(["db-logins"]) == 1
    assert "VENDOR_SELLER_DB_PASSWORD may only hold letters, digits" in capsys.readouterr().err


def test_db_logins_refuses_a_short_or_missing_password(
    logins: dict[str, str], monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("VENDOR_SELLER_DB_PASSWORD", "short")
    monkeypatch.delenv("VENDOR_ADMIN_DB_PASSWORD")
    assert cli.main(["db-logins"]) == 1
    err = capsys.readouterr().err
    assert "set VENDOR_SELLER_DB_PASSWORD to at least 16 characters" in err
    assert "set VENDOR_ADMIN_DB_PASSWORD to at least 16 characters" in err


def test_db_logins_refuses_one_name_for_two_apps(
    logins: dict[str, str], monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("VENDOR_ADMIN_DB_USER", logins["seller_user"])
    assert cli.main(["db-logins"]) == 1
    assert "each app needs its own login name" in capsys.readouterr().err


async def test_db_logins_refuses_a_login_that_holds_another_apps_rights(
    logins: dict[str, str], migrated_db: str, capsys: pytest.CaptureFixture[str]
) -> None:
    assert cli.main(["db-logins", "--app", "seller"]) == 0
    connection = await asyncpg.connect(libpq_url(migrated_db))
    try:
        await connection.execute(f'GRANT vendor_admin TO "{logins["seller_user"]}"')
    finally:
        await connection.close()
    assert cli.main(["db-logins", "--app", "seller"]) == 1
    assert "is also a member of vendor_admin" in capsys.readouterr().err


@pytest.fixture
def statements(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """The text of every statement psycopg sends, as the server's log would have it."""
    sent: list[str] = []
    execute = psycopg.Cursor.execute

    def recording(self: Any, query: Any, *args: Any, **kwargs: Any) -> Any:
        sent.append(query.as_string(self) if hasattr(query, "as_string") else str(query))
        return execute(self, query, *args, **kwargs)

    monkeypatch.setattr(psycopg.Cursor, "execute", recording)
    return sent


async def test_db_logins_never_sends_a_password(
    logins: dict[str, str], migrated_db: str, statements: list[str]
) -> None:
    assert cli.main(["db-logins"]) == 0  # CREATE ROLE
    assert cli.main(["db-logins"]) == 0  # ALTER ROLE
    with_password = [statement for statement in statements if " PASSWORD " in statement]
    assert len(with_password) == 8
    assert all("PASSWORD 'SCRAM-SHA-256$" in statement for statement in with_password)
    for app in ("seller", "admin", "worker", "receiver"):
        assert not [statement for statement in statements if logins[app] in statement]
        await (await connect_as(migrated_db, logins[f"{app}_user"], logins[app])).close()


async def test_db_logins_that_postgres_refuses_says_why_and_no_more(
    logins: dict[str, str],
    migrated_db: str,
    statements: list[str],
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    # A login that may not create roles: Postgres logs a statement it refuses, whole.
    powerless, password = f"t_powerless_{uuid.uuid4().hex[:8]}", secrets.token_urlsafe(24)
    owner = await asyncpg.connect(libpq_url(migrated_db))
    try:
        await owner.execute(f"CREATE ROLE {powerless} LOGIN PASSWORD '{password}'")
        await owner.execute(f"GRANT SELECT ON alembic_version TO {powerless}")
        url = make_url(libpq_url(migrated_db)).set(username=powerless, password=password)
        monkeypatch.setenv("DATABASE_URL", url.render_as_string(hide_password=False))
        assert cli.main(["db-logins", "--app", "seller"]) == 1
    finally:
        await owner.execute(f"DROP OWNED BY {powerless}")
        await owner.execute(f"DROP ROLE {powerless}")
        await owner.close()
    err = capsys.readouterr().err
    assert f"Postgres refused to set up {logins['seller_user']}: permission denied" in err
    assert "SCRAM" not in err
    assert not [text for text in (err, *statements) if logins["seller"] in text]


def example_passwords() -> dict[str, str]:
    example = Path(__file__).resolve().parents[3] / ".env.example"
    return dict(
        re.findall(
            r"^(VENDOR_\w+_DB_PASSWORD)=(\S+)$", example.read_text(encoding="utf-8"), re.MULTILINE
        )
    )


def test_the_example_passwords_are_the_published_ones() -> None:
    assert len(example_passwords()) == 4
    assert set(example_passwords().values()) == PUBLISHED_PASSWORDS


@pytest.mark.parametrize("env", [None, "", "prod", "staging"])
def test_db_logins_refuses_the_example_passwords_unless_local(
    logins: dict[str, str],
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    env: str | None,
) -> None:
    # The go-live command passes no ENV, so none at all counts as production.
    monkeypatch.delenv("ENV", raising=False)
    if env is not None:
        monkeypatch.setenv("ENV", env)
    for name, value in example_passwords().items():
        monkeypatch.setenv(name, value)
    assert cli.main(["db-logins"]) == 1
    err = capsys.readouterr().err
    for name, value in example_passwords().items():
        assert f"{name} is the example password" in err
        assert value not in err


@pytest.mark.parametrize("env", ["dev", "test"])
def test_db_logins_takes_the_example_passwords_locally(
    logins: dict[str, str], monkeypatch: pytest.MonkeyPatch, env: str
) -> None:
    monkeypatch.setenv("ENV", env)
    for name, value in example_passwords().items():
        monkeypatch.setenv(name, value)
    assert cli.main(["db-logins"]) == 0
