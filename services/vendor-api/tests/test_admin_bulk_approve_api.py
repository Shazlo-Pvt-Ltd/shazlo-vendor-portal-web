"""Approving several product reviews in one request (#337), and the vendor rule that goes with
it: a suspended or rejected vendor's reviews cannot be approved, one at a time or together.

A refused decision rolls the shared test session back, so each test commits what it sets up,
keeps ids instead of rows, and reads the result again from the database.
"""

import asyncio
import uuid
from collections.abc import AsyncIterator
from typing import Any

import httpx
import pytest
from conftest import Tenant, Tenants
from review_builders import product_review, profile, profile_review, submitted_product
from sqlalchemy import delete, func, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
from sqlalchemy.pool import NullPool
from support import ADMIN_ID

from vendor_api.core.errors import ApiError
from vendor_api.db.models import (
    OutboxEvent,
    Product,
    Review,
    ReviewEvent,
    Vendor,
)
from vendor_api.db.session import async_url
from vendor_api.services.review_decisions import Decision, ReviewDecisionService

BULK = "/v1/admin/reviews/bulk-approve"
NOT_SUSPENDED = "This vendor is suspended. Reactivate it before approving."
NOT_REJECTED = "This vendor was rejected. Reactivate it before approving."


def bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def bulk(tenants: Tenants, reviews: Any, token: str | None = None) -> httpx.Response:
    body = {
        "reviews": [
            {"review_id": str(r[0]), "version": r[1]} if isinstance(r, tuple) else r
            for r in reviews
        ]
        if isinstance(reviews, list)
        else reviews
    }
    return await tenants.api.http.post(
        BULK, json=body, headers=bearer(token or tenants.admin_token)
    )


async def results(tenants: Tenants, reviews: list[tuple[uuid.UUID, int]]) -> list[dict[str, Any]]:
    response = await bulk(tenants, reviews)
    assert response.status_code == 200, response.text
    found: list[dict[str, Any]] = response.json()["results"]
    return found


def outcomes(found: list[dict[str, Any]]) -> list[tuple[str, str | None]]:
    return [(r["outcome"], r["code"]) for r in found]


async def waiting(
    session: AsyncSession, tenant: Tenant, *skus: str
) -> list[tuple[uuid.UUID, uuid.UUID]]:
    """Waiting product reviews, committed: (review id, product id) for each sku."""
    made = []
    for n, sku in enumerate(skus, start=1):
        product, revision = await submitted_product(session, tenant, sku, n)
        product.pending_revision_id = revision.id
        product.status = "pending_review"
        await session.flush()
        review = await product_review(session, tenant, revision, n)
        made.append((review.id, product.id))
    await session.commit()
    return made


async def set_status(session: AsyncSession, vendor_id: uuid.UUID, status: str) -> None:
    await session.execute(update(Vendor).where(Vendor.id == vendor_id).values(status=status))
    await session.commit()


async def review_status(session: AsyncSession, review_id: uuid.UUID) -> str:
    return (await session.scalar(select(Review.status).where(Review.id == review_id))) or ""


async def decisions_of(session: AsyncSession, review_id: uuid.UUID) -> list[ReviewEvent]:
    return list(
        await session.scalars(
            select(ReviewEvent).where(
                ReviewEvent.review_id == review_id,
                ReviewEvent.action.in_(["approved", "rejected"]),
            )
        )
    )


async def outbox_count(session: AsyncSession) -> int:
    return await session.scalar(select(func.count()).select_from(OutboxEvent)) or 0


@pytest.fixture(autouse=True)
async def approved_tenants(tenants: Tenants, session: AsyncSession) -> None:
    for tenant in (tenants.a, tenants.b):
        tenant.vendor.status = "approved"
    await session.commit()


# --- What it does ---------------------------------------------------------------


async def test_it_approves_each_review_as_approving_it_alone_would(
    tenants: Tenants, session: AsyncSession
) -> None:
    (first, first_product), (second, second_product) = await waiting(
        session, tenants.a, "A-1", "A-2"
    )
    [(third, _)] = await waiting(session, tenants.b, "B-1")
    events = await outbox_count(session)

    response = await bulk(tenants, [(third, 1), (first, 1), (second, 1)])

    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store"
    found = response.json()["results"]
    # In the order sent, each with the moment it was decided.
    assert [r["review_id"] for r in found] == [str(third), str(first), str(second)]
    assert outcomes(found) == [("approved", None)] * 3
    assert all(r["message"] is None and r["at"] for r in found)
    for product_id in (first_product, second_product):
        product = await session.scalar(
            select(Product)
            .where(Product.id == product_id)
            .execution_options(populate_existing=True)
        )
        assert product is not None
        assert (product.status, product.pending_revision_id) == ("approved", None)
    for review_id in (first, second, third):
        [event] = await decisions_of(session, review_id)
        assert (event.action, event.actor_id) == ("approved", ADMIN_ID)
    # The same outbox hooks: one publishing event each.
    assert await outbox_count(session) == events + 3


async def test_one_failure_neither_undoes_nor_stops_the_others(
    tenants: Tenants, session: AsyncSession
) -> None:
    (first, _), (decided, _), (changed, _), (archived, archived_product), (last, _) = await waiting(
        session, tenants.a, "A-1", "A-2", "A-3", "A-4", "A-5"
    )
    await tenants.api.http.post(
        f"/v1/admin/reviews/{decided}/reject",
        json={"version": 1, "reason": "No"},
        headers=bearer(tenants.admin_token),
    )
    await session.execute(
        update(Product).where(Product.id == archived_product).values(status="archived")
    )
    await session.commit()
    missing = uuid.uuid4()

    found = await results(
        tenants,
        [(first, 1), (decided, 1), (changed, 9), (missing, 1), (archived, 1), (last, 1)],
    )

    assert outcomes(found) == [
        ("approved", None),
        ("failed", "review_already_decided"),
        ("failed", "stale_review"),
        ("failed", "review_not_found"),
        ("failed", "stale_review"),
        ("approved", None),
    ]
    assert all(r["message"] and r["at"] is None for r in found if r["outcome"] == "failed")
    assert await review_status(session, first) == "approved"
    assert await review_status(session, last) == "approved"
    assert await review_status(session, decided) == "rejected"
    assert await review_status(session, changed) == "pending"
    assert await review_status(session, archived) == "pending"


async def test_a_hook_that_fails_fails_that_review_only(
    tenants: Tenants, session: AsyncSession
) -> None:
    (first, _), (second, second_product), (third, _) = await waiting(
        session, tenants.a, "A-1", "A-2", "A-3"
    )

    async def breaks_on_the_second(_: AsyncSession, decision: Decision) -> None:
        if decision.review.id == second:
            raise RuntimeError("secret database detail")

    assert tenants.api.admin_app is not None
    tenants.api.admin_app.state.review_decisions.add_hook(breaks_on_the_second)

    response = await bulk(tenants, [(first, 1), (second, 1), (third, 1)])

    found = response.json()["results"]
    assert outcomes(found) == [("approved", None), ("failed", "internal_error"), ("approved", None)]
    assert "secret" not in response.text
    assert await review_status(session, second) == "pending"
    assert await decisions_of(session, second) == []
    product = await session.scalar(select(Product.status).where(Product.id == second_product))
    assert product != "approved"


async def test_a_brand_page_is_not_approved_here(tenants: Tenants, session: AsyncSession) -> None:
    version = await profile(session, tenants.a, 1, "pending_review")
    page_id = (await profile_review(session, tenants.a, version, 1)).id
    [(product, _)] = await waiting(session, tenants.a, "A-1")

    found = await results(tenants, [(page_id, 1), (product, 1)])

    assert outcomes(found) == [("failed", "not_a_product_review"), ("approved", None)]
    assert await review_status(session, page_id) == "pending"


# --- The request ----------------------------------------------------------------


async def test_a_hundred_at_once(tenants: Tenants, session: AsyncSession) -> None:
    made = await waiting(session, tenants.a, *[f"A-{n}" for n in range(100)])
    found = await results(tenants, [(review, 1) for review, _ in made])
    assert outcomes(found) == [("approved", None)] * 100


@pytest.mark.parametrize(
    "reviews",
    [
        [],
        [(uuid.uuid4(), 1) for _ in range(101)],
        [{"review_id": "not-a-uuid", "version": 1}],
        [{"review_id": str(uuid.uuid4())}],
        [{"review_id": str(uuid.uuid4()), "version": 0}],
        [{"review_id": str(uuid.uuid4()), "version": 1, "reviewer_id": str(uuid.uuid4())}],
        "all",
    ],
    ids=["empty", "101", "bad id", "no version", "version 0", "extra field", "not a list"],
)
async def test_a_bad_request_is_a_422(tenants: Tenants, reviews: Any) -> None:
    body = reviews
    response = await bulk(tenants, body)
    assert response.status_code == 422, response.text


async def test_the_same_review_twice_is_a_422_and_nothing_is_approved(
    tenants: Tenants, session: AsyncSession
) -> None:
    [(review, _)] = await waiting(session, tenants.a, "A-1")
    for second_version in (1, 2):
        response = await bulk(tenants, [(review, 1), (review, second_version)])
        assert response.status_code == 422
    # Written another way it is still the same review.
    response = await bulk(tenants, [(review, 1), (str(review).upper(), 1)])
    assert response.status_code == 422
    assert await review_status(session, review) == "pending"


async def test_only_reviewers_may_call_it(tenants: Tenants, session: AsyncSession) -> None:
    [(review, _)] = await waiting(session, tenants.a, "A-1")
    anonymous = await tenants.api.http.post(
        BULK, json={"reviews": [{"review_id": str(review), "version": 1}]}
    )
    vendor = await bulk(tenants, [(review, 1)], token=tenants.a.owner_token)
    other = await bulk(tenants, [(review, 1)], token=tenants.identity.token(["employee"]))
    assert (anonymous.status_code, vendor.status_code, other.status_code) == (401, 401, 403)
    assert await review_status(session, review) == "pending"


# --- A suspended or rejected vendor ----------------------------------------------


@pytest.mark.parametrize(
    ("status", "message"), [("suspended", NOT_SUSPENDED), ("rejected", NOT_REJECTED)]
)
async def test_an_inactive_vendors_reviews_cannot_be_approved(
    tenants: Tenants, session: AsyncSession, status: str, message: str
) -> None:
    [(mine, _)] = await waiting(session, tenants.a, "A-1")
    [(other, _)] = await waiting(session, tenants.b, "B-1")
    version = await profile(session, tenants.a, 1, "pending_review")
    page_id = (await profile_review(session, tenants.a, version, 1)).id
    await set_status(session, tenants.a.vendor.id, status)

    for review_id in (mine, page_id):
        single = await tenants.api.http.post(
            f"/v1/admin/reviews/{review_id}/approve",
            json={"version": 1},
            headers=bearer(tenants.admin_token),
        )
        assert single.status_code == 409, single.text
        assert single.json()["error"]["code"] == "vendor_not_active"
        assert single.json()["error"]["message"] == message

    found = await results(tenants, [(mine, 1), (other, 1)])

    assert outcomes(found) == [("failed", "vendor_not_active"), ("approved", None)]
    assert found[0]["message"] == message
    assert await review_status(session, mine) == "pending"
    assert await review_status(session, page_id) == "pending"
    assert await decisions_of(session, mine) == []


async def test_an_inactive_vendors_review_can_still_be_sent_back(
    tenants: Tenants, session: AsyncSession
) -> None:
    [(review, _)] = await waiting(session, tenants.a, "A-1")
    await set_status(session, tenants.a.vendor.id, "suspended")
    response = await tenants.api.http.post(
        f"/v1/admin/reviews/{review}/reject",
        json={"version": 1, "reason": "No"},
        headers=bearer(tenants.admin_token),
    )
    assert response.status_code == 200, response.text


async def test_a_pending_vendors_review_can_be_approved(
    tenants: Tenants, session: AsyncSession
) -> None:
    [(review, _)] = await waiting(session, tenants.a, "A-1")
    await set_status(session, tenants.a.vendor.id, "pending")
    assert outcomes(await results(tenants, [(review, 1)])) == [("approved", None)]


# --- Real transactions: two reviewers, and a suspension racing an approval -------


@pytest.fixture
async def committed(migrated_db: str) -> AsyncIterator[Any]:
    """An engine whose sessions really commit, and a vendor with 20 waiting reviews made
    through it, removed again afterwards."""
    engine = create_async_engine(async_url(migrated_db), poolclass=NullPool)
    async with AsyncSession(engine, expire_on_commit=False) as db:
        from factories import saved_user, saved_vendor

        slug = f"race-{uuid.uuid4().hex[:8]}"
        vendor = await saved_vendor(db, slug=slug, email=f"{slug}@race.test", status="approved")
        user = await saved_user(db, vendor, email=f"u-{slug}@race.test")
        tenant = Tenant(vendor, user, user, user, "", "")
        ids = [
            review for review, _ in await waiting(db, tenant, *[f"{slug}-{n}" for n in range(20)])
        ]
    try:
        yield engine, vendor.id, ids
    finally:
        async with engine.begin() as connection:
            # Audit rows are append-only by trigger: the test's own go with triggers off.
            await connection.execute(text("SET LOCAL session_replication_role = replica"))
            await connection.execute(delete(ReviewEvent).where(ReviewEvent.review_id.in_(ids)))
            revisions = "SELECT id FROM product_revisions WHERE vendor_id = :id"
            for statement in (
                "DELETE FROM outbox_events WHERE vendor_id = :id",
                "DELETE FROM reviews WHERE vendor_id = :id",
                f"DELETE FROM product_images WHERE revision_id IN ({revisions})",  # noqa: S608
                f"DELETE FROM product_revision_variants WHERE revision_id IN ({revisions})",  # noqa: S608
                "DELETE FROM product_variants WHERE vendor_id = :id",
                "DELETE FROM product_revisions WHERE vendor_id = :id",
                "DELETE FROM products WHERE vendor_id = :id",
                "DELETE FROM assets WHERE vendor_id = :id",
                "DELETE FROM vendor_users WHERE vendor_id = :id",
            ):
                await connection.execute(text(statement), {"id": vendor.id})
            await connection.execute(delete(Vendor).where(Vendor.id == vendor.id))
        await engine.dispose()


async def approve_all(engine: Any, ids: list[uuid.UUID]) -> list[str]:
    service = ReviewDecisionService()
    async with AsyncSession(engine, expire_on_commit=False) as db:
        await db.execute(text("SET ROLE vendor_admin"))
        await db.commit()
        found = await service.approve_many(db, [(i, 1) for i in ids], uuid.uuid4())
    return [r.code or "approved" for r in found]


async def test_two_reviewers_approving_the_same_set_decide_each_once(committed: Any) -> None:
    engine, _, ids = committed
    first, second = await asyncio.gather(
        approve_all(engine, ids), approve_all(engine, list(reversed(ids)))
    )
    pairs = [sorted(pair) for pair in zip(first, reversed(second), strict=True)]
    assert pairs == [["approved", "review_already_decided"]] * 20
    async with AsyncSession(engine) as db:
        decided = await db.scalar(
            select(func.count())
            .select_from(ReviewEvent)
            .where(ReviewEvent.review_id.in_(ids), ReviewEvent.action == "approved")
        )
    assert decided == 20


async def test_a_suspension_that_holds_the_vendor_stops_the_approval(committed: Any) -> None:
    """The suspension has locked the vendor but not committed yet: the approval must wait for it
    and then see the vendor suspended, never the status from before."""
    engine, vendor_id, ids = committed
    async with AsyncSession(engine, expire_on_commit=False) as suspending:
        await suspending.execute(
            update(Vendor).where(Vendor.id == vendor_id).values(status="suspended")
        )

        async def approve() -> str:
            async with AsyncSession(engine, expire_on_commit=False) as db:
                try:
                    await ReviewDecisionService().approve(db, ids[0], uuid.uuid4(), 1)
                except ApiError as error:
                    return error.code
                return "approved"

        task = asyncio.create_task(approve())
        await asyncio.sleep(0.5)
        assert not task.done(), "the approval did not wait for the vendor's lock"
        await suspending.commit()
        assert await task == "vendor_not_active"
