"""`GET /v1/vendor/submissions` and the `review` of a brand profile version.

Reviews are built straight in the database (see `review_builders.py`); the requests then read
them back the way the portal does. A refused request rolls the shared test session back, so each
test commits what it sets up first.
"""

import json
from typing import Any

import httpx
import pytest
from conftest import Tenant, Tenants
from factories import saved_asset, saved_image, saved_revision, saved_revision_variant
from review_builders import (
    at,
    decision,
    product_review,
    profile,
    profile_review,
    submitted_product,
    two_revisions,
)
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from vendor_api.db.models import ProductVariant, Vendor

# Every product here is added by a vendor that has saved its payout.
pytestmark = pytest.mark.usefixtures("payouts")

PATH = "/v1/vendor/submissions"
BRAND = "/v1/vendor/brand-profile"


def bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def listing(
    tenants: Tenants, tenant: Tenant, query: str = "", token: str | None = None
) -> httpx.Response:
    return await tenants.api.http.get(PATH + query, headers=bearer(token or tenant.owner_token))


async def build(session: AsyncSession, tenants: Tenants) -> dict[str, Any]:
    """Vendor A: brand v1 approved, brand v2 rejected with a reason, a product in review."""
    a = tenants.a
    approved = await profile(session, a, 1, "published")
    rejected = await profile(session, a, 2, "rejected")
    await profile_review(session, a, approved, 1, **decision("approved", 2))
    rejected_review = await profile_review(
        session,
        a,
        rejected,
        3,
        **decision("rejected", 4, reason="The banner is blurry", reason_code="brand_images"),
    )
    product, revision = await submitted_product(session, a, "KURTA-01", 5)
    await product_review(session, a, revision, 5)
    await session.commit()
    return {
        "approved": approved,
        "rejected": rejected,
        "rejected_review": rejected_review,
        "product": product,
    }


async def test_one_call_lists_everything_submitted_newest_first(
    tenants: Tenants, session: AsyncSession
) -> None:
    built = await build(session, tenants)

    response = await listing(tenants, tenants.a)

    assert response.status_code == 200
    body = response.json()
    assert (body["total"], body["limit"], body["offset"]) == (3, 25, 0)
    assert [(i["subject"], i["version"], i["status"]) for i in body["items"]] == [
        ("product", 1, "pending"),
        ("brand_profile", 2, "rejected"),
        ("brand_profile", 1, "approved"),
    ]
    product, rejected, approved = body["items"]
    assert product["id"] == str(built["product"].id)
    assert product["sku"] == "KURTA-01" and product["title"]
    assert product["decided_at"] is None and product["reason"] is None
    assert rejected["id"] == str(built["rejected"].id)
    assert rejected["reason"] == "The banner is blurry"
    assert rejected["reason_code"] == "brand_images" and product["reason_code"] is None
    assert rejected["sku"] is None and rejected["title"] is None
    assert approved["decided_at"] is not None


async def test_filters_by_status_and_subject(tenants: Tenants, session: AsyncSession) -> None:
    await build(session, tenants)

    async def shown(query: str) -> list[tuple[str, int]]:
        response = await listing(tenants, tenants.a, query)
        assert response.status_code == 200
        return [(i["subject"], i["version"]) for i in response.json()["items"]]

    assert await shown("?status=rejected") == [("brand_profile", 2)]
    assert await shown("?status=pending") == [("product", 1)]
    assert await shown("?status=withdrawn") == []
    assert len(await shown("?status=all")) == 3
    assert await shown("?subject=brand_profile") == [("brand_profile", 2), ("brand_profile", 1)]
    assert await shown("?subject=product&status=pending") == [("product", 1)]
    assert await shown("?subject=product&status=approved") == []


async def test_pages_with_a_total(tenants: Tenants, session: AsyncSession) -> None:
    await build(session, tenants)

    first = (await listing(tenants, tenants.a, "?limit=2")).json()
    second = (await listing(tenants, tenants.a, "?limit=2&offset=2")).json()

    assert first["total"] == second["total"] == 3
    assert (first["limit"], first["offset"]) == (2, 0)
    assert (second["limit"], second["offset"]) == (2, 2)
    assert len(first["items"]) == 2 and len(second["items"]) == 1
    seen = [i["version"] for i in first["items"] + second["items"]]
    assert seen == [1, 2, 1]


async def test_a_vendor_never_sees_another_vendors_reviews(
    tenants: Tenants, session: AsyncSession
) -> None:
    await build(session, tenants)
    other = await profile(session, tenants.b, 1, "rejected")
    await profile_review(
        session, tenants.b, other, 6, **decision("rejected", 7, reason="Not for B's eyes")
    )
    await session.commit()

    mine = (await listing(tenants, tenants.b)).json()
    theirs = (await listing(tenants, tenants.a)).json()

    assert mine["total"] == 1 and mine["items"][0]["reason"] == "Not for B's eyes"
    assert theirs["total"] == 3
    assert "Not for B's eyes" not in json.dumps(theirs)
    assert str(other.id) not in json.dumps(theirs)


async def test_no_reviewer_appears_anywhere(tenants: Tenants, session: AsyncSession) -> None:
    built = await build(session, tenants)
    reviewer = str(built["rejected_review"].reviewer_id)
    assert reviewer != "None"

    listed = (await listing(tenants, tenants.a)).text
    draft = (await tenants.api.http.get(BRAND, headers=bearer(tenants.a.owner_token))).text
    published = (
        await tenants.api.http.get(BRAND + "/published", headers=bearer(tenants.a.owner_token))
    ).text

    for text in (listed, draft, published):
        assert reviewer not in text
        assert "reviewer" not in text


async def test_staff_and_a_pending_vendor_can_read_it(
    tenants: Tenants, session: AsyncSession
) -> None:
    await build(session, tenants)

    as_staff = await listing(tenants, tenants.a, token=tenants.a.staff_token)

    assert as_staff.status_code == 200 and as_staff.json()["total"] == 3
    # The test vendors have not been approved by an admin yet.
    vendor = await session.get(Vendor, tenants.a.vendor.id)
    assert vendor is not None and vendor.status == "pending"


async def test_a_rejected_or_suspended_vendor_cannot_read_it(
    tenants: Tenants, session: AsyncSession
) -> None:
    for status in ("rejected", "suspended"):
        await session.execute(
            update(Vendor).where(Vendor.id == tenants.a.vendor.id).values(status=status)
        )
        await session.commit()

        response = await listing(tenants, tenants.a)

        assert (response.status_code, response.json()["error"]["code"]) == (
            403,
            "vendor_not_allowed",
        )


async def test_it_needs_a_token(tenants: Tenants) -> None:
    response = await tenants.api.http.get(PATH)

    assert response.status_code == 401


async def test_bad_queries_are_refused(tenants: Tenants) -> None:
    for query in ("?limit=0", "?limit=101", "?offset=-1", "?status=bogus", "?subject=bogus"):
        assert (await listing(tenants, tenants.a, query)).status_code == 422


async def test_a_brand_version_carries_the_review_of_that_version(
    tenants: Tenants, session: AsyncSession
) -> None:
    built = await build(session, tenants)

    published = (
        await tenants.api.http.get(BRAND + "/published", headers=bearer(tenants.a.owner_token))
    ).json()
    # The draft is made from the latest version; it has not been submitted, so no review yet.
    draft = (await tenants.api.http.get(BRAND, headers=bearer(tenants.a.owner_token))).json()

    assert published["id"] == str(built["approved"].id)
    assert published["review"]["status"] == "approved"
    assert published["review"]["reason"] is None
    assert set(published["review"]) == {
        "status",
        "reason",
        "reason_code",
        "decided_at",
        "submitted_at",
    }  # never who decided
    assert draft["review"] is None


async def test_submitting_returns_the_new_pending_review(
    tenants: Tenants, session: AsyncSession
) -> None:
    """The submit response is the version just sent: its review is pending, with no reason."""
    await profile(session, tenants.a, 1, "published", brand_name="Live")
    await session.commit()
    saved = await tenants.api.http.put(
        BRAND,
        json={
            "brand_name": "Atelier Rao",
            "categories": ["kurtas"],
            "price_min_paise": 100,
            "price_max_paise": 200,
        },
        headers=bearer(tenants.a.owner_token),
    )
    assert saved.status_code == 200

    sent = await tenants.api.http.post(BRAND + "/submit", headers=bearer(tenants.a.owner_token))

    assert sent.status_code == 200
    assert sent.json()["review"]["status"] == "pending"
    assert sent.json()["review"]["reason"] is None
    listed = (await listing(tenants, tenants.a, "?status=pending")).json()
    assert [(i["subject"], i["version"]) for i in listed["items"]] == [("brand_profile", 2)]


# --- Which product, and whether it was live (#288) ----------------------------------------


async def test_each_submission_names_its_product(tenants: Tenants, session: AsyncSession) -> None:
    built = await build(session, tenants)

    product, rejected, approved = (await listing(tenants, tenants.a)).json()["items"]

    assert product["product_id"] == str(built["product"].id) and product["was_live"] is False
    for brand in (rejected, approved):
        assert brand["product_id"] is None and brand["was_live"] is False


async def test_a_change_to_a_live_product_is_told_from_a_product_that_never_went_live(
    tenants: Tenants, session: AsyncSession
) -> None:
    product, first, second = await two_revisions(session, tenants.a)
    await product_review(session, tenants.a, first, 1, **decision("approved", 2))
    await product_review(session, tenants.a, second, 3)
    # Another product, rejected once and sent again: never live.
    other, rejected = await submitted_product(session, tenants.a, "SCARF-01", 4)
    await product_review(session, tenants.a, rejected, 4, **decision("rejected", 5))
    again = await saved_revision(session, other, tenants.a.owner, version=2, title="Scarf")
    size = await session.scalar(select(ProductVariant).where(ProductVariant.product_id == other.id))
    assert size
    await saved_revision_variant(session, again, size)
    asset = await saved_asset(
        session, tenants.a.vendor, tenants.a.owner, public_id="shazlo/a/scarf", kind="product_image"
    )
    await saved_image(session, again, asset)
    again.submitted_at = at(6)
    await session.flush()
    await product_review(session, tenants.a, again, 6)
    await session.commit()

    items = (await listing(tenants, tenants.a)).json()["items"]

    assert [(i["sku"], i["version"], i["was_live"]) for i in items] == [
        ("SCARF-01", 2, False),
        ("SCARF-01", 1, False),
        ("KURTA-01", 2, True),
        ("KURTA-01", 1, False),
    ]
    assert {i["product_id"] for i in items} == {str(product.id), str(other.id)}
