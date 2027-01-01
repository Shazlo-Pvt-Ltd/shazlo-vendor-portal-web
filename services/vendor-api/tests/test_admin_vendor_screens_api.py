"""What the admin's vendor list and vendor page read and do (#296): the row fields, filters, sorts
and counts; the products; the checks and histories; approving with a rate; asking for more
information."""

import asyncio
import uuid
from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx
import pytest
from conftest import Tenants
from factories import (
    saved_product,
    saved_profile,
    saved_review,
    saved_revision,
    saved_user,
    saved_vendor,
    submittable_revision,
)
from sqlalchemy import delete, func, select, text, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
from sqlalchemy.pool import NullPool
from support import RecordingSender, record_emails

from vendor_api.core.errors import ApiError
from vendor_api.db.models import (
    Commission,
    StoreDetails,
    Vendor,
    VendorChangeEvent,
    VendorStatus,
    VendorStatusEvent,
    VendorUser,
)
from vendor_api.db.session import async_url
from vendor_api.services.email import EmailTemplate
from vendor_api.services.vendor_accounts import VendorAccountService, VendorAction

VENDORS = "/v1/admin/vendors"
T0 = datetime(2026, 10, 1, 9, 0, tzinfo=UTC)


async def call(
    tenants: Tenants, method: str, path: str = "", body: dict[str, Any] | None = None
) -> httpx.Response:
    return await tenants.api.http.request(
        method,
        VENDORS + path,
        json=body,
        headers={"Authorization": f"Bearer {tenants.admin_token}"},
    )


async def listed(tenants: Tenants, query: str = "status=all") -> dict[str, Any]:
    response = await call(tenants, "GET", f"?{query}")
    assert response.status_code == 200, response.text
    body: dict[str, Any] = response.json()
    return body


def names(body: dict[str, Any]) -> list[str]:
    return [item["name"] for item in body["items"]]


async def applicant(
    session: AsyncSession, slug: str, *, hours: int = 0, **changes: Any
) -> uuid.UUID:
    values: dict[str, Any] = {
        "name": slug.title(),
        "slug": slug,
        "email": f"owner@{slug}.test",
        "phone": f"+9198765{uuid.uuid4().int % 100000:05d}",
        "contact_name": f"Contact {slug}",
        "product_type": "apparel",
        "price_min_paise": 10_000,
        "price_max_paise": 90_000,
        "created_at": T0 + timedelta(hours=hours),
    }
    vendor = Vendor(**{**values, **changes})
    session.add(vendor)
    await session.commit()
    return vendor.id


async def ships_from(session: AsyncSession, vendor_id: uuid.UUID, city: str, **more: Any) -> None:
    session.add(StoreDetails(vendor_id=vendor_id, sells="women", city=city, **more))
    await session.commit()


@pytest.fixture
def emails(tenants: Tenants) -> RecordingSender:
    return record_emails(tenants.api)


async def test_rows_without_store_details_say_so(tenants: Tenants) -> None:
    body = await listed(tenants)
    assert {(v["city"], v["sells"], v["live_products"]) for v in body["items"]} == {(None, None, 0)}
    assert body["cities"] == []


async def test_city_filter_cities_and_search(tenants: Tenants, session: AsyncSession) -> None:
    one = await applicant(session, "indigo", phone="+919812345678")
    two = await applicant(session, "madder")
    await ships_from(session, one, "Jaipur")
    await ships_from(session, two, "Bhuj")

    body = await listed(tenants, "status=all&city=Jaipur")
    assert names(body) == ["Indigo"]
    assert (body["items"][0]["city"], body["items"][0]["sells"]) == ("Jaipur", "women")
    # The choices and the tab counts describe every vendor, whatever is filtered.
    assert body["cities"] == ["Bhuj", "Jaipur"]
    assert body["counts"]["all"] == 4
    assert names(await listed(tenants, "status=all&q=contact+madder")) == ["Madder"]
    assert names(await listed(tenants, "status=all&q=9812345678")) == ["Indigo"]


async def test_sorts_and_live_products_of_approved_vendors_only(
    tenants: Tenants, session: AsyncSession
) -> None:
    for tenant, status in ((tenants.a, "approved"), (tenants.b, "suspended")):
        tenant.vendor.status = status
        session.add(tenant.vendor)
        for n in range(2 if status == "suspended" else 1):
            product, revision = await submittable_revision(
                session, tenant.vendor, tenant.owner, f"{status}-{n}"
            )
            product.live_revision_id = revision.id
            product.status = "approved"
    newest = await applicant(session, "aaa", created_at=datetime.now(UTC) + timedelta(days=1))
    await session.commit()

    by_products = await listed(tenants, "status=all&sort=products")
    assert [(v["name"], v["live_products"]) for v in by_products["items"]] == [
        ("Brand A", 1),
        ("Aaa", 0),
        ("Brand B", 0),
    ]
    assert names(await listed(tenants, "status=all&sort=name")) == ["Aaa", "Brand A", "Brand B"]
    assert (await listed(tenants, "status=all&sort=newest"))["items"][0]["id"] == str(newest)
    assert (await call(tenants, "GET", "?sort=oldest")).status_code == 422


async def test_asking_for_more_information(
    tenants: Tenants, session: AsyncSession, emails: RecordingSender
) -> None:
    vendor = await applicant(session, "indigo")

    response = await call(
        tenants, "POST", f"/{vendor}/request-info", {"message": "  Which do you make?  "}
    )
    assert response.status_code == 200, response.text
    detail = response.json()
    assert detail["status"] == "pending"
    assert detail["info_requested_at"] is not None
    asked = detail["events"][-1]
    assert (asked["from_status"], asked["to_status"], asked["reason"]) == (
        "pending",
        "pending",
        "Which do you make?",
    )
    assert emails.sent == [
        (
            "owner@indigo.test",
            EmailTemplate.VENDOR_INFO_REQUESTED,
            {"vendor_name": "Indigo", "message": "Which do you make?"},
        )
    ]
    assert names(await listed(tenants, "status=under_review")) == ["Indigo"]
    assert "Indigo" not in names(await listed(tenants, "status=applied"))
    assert "Indigo" in names(await listed(tenants, "status=pending"))
    counts = (await listed(tenants))["counts"]
    assert (counts["applied"], counts["under_review"]) == (2, 1)

    # It can still be decided, and is then no longer under review.
    approved = await call(tenants, "POST", f"/{vendor}/approve", {})
    assert approved.json()["info_requested_at"] is None
    again = await call(tenants, "POST", f"/{vendor}/request-info", {"message": "Too late?"})
    assert again.status_code == 409
    assert again.json()["error"]["code"] == "invalid_status_transition"


async def test_request_info_refusals(tenants: Tenants, session: AsyncSession) -> None:
    vendor = await applicant(session, "indigo")
    path = f"/{vendor}/request-info"
    assert (await call(tenants, "POST", path, {"message": "   "})).status_code == 422
    assert (await call(tenants, "POST", path, {"message": "x" * 2001})).status_code == 422
    unknown = await call(tenants, "POST", f"/{uuid.uuid4()}/request-info", {"message": "Hello?"})
    assert unknown.status_code == 404


async def test_approving_agrees_the_commission_in_the_same_change(
    tenants: Tenants, session: AsyncSession
) -> None:
    vendor = await applicant(session, "indigo")
    body = {
        "commission_bps": 1250,
        "agreement_ref": "signed_offline",
        "owner_email": " Owner@Indigo.test ",
        "expected_status": "pending",
    }
    response = await call(tenants, "POST", f"/{vendor}/approve", body)
    assert response.status_code == 200, response.text
    detail = response.json()
    assert detail["status"] == "approved"
    assert detail["commission"]["agreed_bps"] == 1250
    assert [(e["action"], e["agreed_bps"]) for e in detail["commission_events"]] == [("set", 1250)]
    kept = await session.scalar(
        select(VendorChangeEvent.detail).where(VendorChangeEvent.vendor_id == vendor)
    )
    assert kept is not None and kept["agreement_ref"] == "signed_offline"


async def owner_of(
    session: AsyncSession, vendor_id: uuid.UUID, *, invited: bool = False
) -> uuid.UUID:
    """An owner who has not proved the email: signed up, or invited and yet to accept."""
    owner = VendorUser(
        vendor_id=vendor_id,
        email=f"owner@{vendor_id}.test",
        password_hash=None if invited else "x",
        role="owner",
        status="invited" if invited else "active",
    )
    session.add(owner)
    await session.commit()
    return owner.id


async def test_an_applicant_is_not_approved_before_the_owner_proved_the_email(
    tenants: Tenants, session: AsyncSession, emails: RecordingSender
) -> None:
    vendor = await applicant(session, "indigo")
    owner = await owner_of(session, vendor)
    path = f"/{vendor}/approve"
    assert (await call(tenants, "GET", f"/{vendor}")).json()["owner_email_verified"] is False

    refused = await call(tenants, "POST", path, {"commission_bps": 1200})

    assert refused.status_code == 409
    assert refused.json()["error"]["code"] == "owner_email_unverified"
    detail = (await call(tenants, "GET", f"/{vendor}")).json()
    assert (detail["status"], detail["events"], detail["commission_events"]) == ("pending", [], [])
    assert emails.sent == []

    await session.execute(
        update(VendorUser).where(VendorUser.id == owner).values(email_verified_at=T0)
    )
    await session.commit()
    approved = await call(tenants, "POST", path, {"commission_bps": 1200})
    assert approved.status_code == 200, approved.text
    assert approved.json()["owner_email_verified"] is True


async def test_a_rejection_does_not_get_an_applicant_past_the_email_rule(
    tenants: Tenants, session: AsyncSession, emails: RecordingSender
) -> None:
    vendor = await applicant(session, "indigo")
    owner = await owner_of(session, vendor)
    rejected = await call(tenants, "POST", f"/{vendor}/reject", {"reason": "Not their own work."})
    assert rejected.status_code == 200
    emails.sent.clear()

    refused = await call(tenants, "POST", f"/{vendor}/approve", {})

    assert refused.status_code == 409
    assert refused.json()["error"]["code"] == "owner_email_unverified"
    assert emails.sent == []
    await session.execute(
        update(VendorUser).where(VendorUser.id == owner).values(email_verified_at=T0)
    )
    await session.commit()
    assert (await call(tenants, "POST", f"/{vendor}/approve", {})).status_code == 200


@pytest.mark.parametrize(
    ("status", "owner", "verified"),
    [
        ("pending", "invited", False),
        ("pending", None, None),
        ("suspended", "active", False),
        ("rejected", "invited", False),
    ],
)
async def test_who_can_be_approved_without_a_proven_email(
    tenants: Tenants, session: AsyncSession, status: str, owner: str | None, verified: bool | None
) -> None:
    vendor = await applicant(session, "indigo", status=status)
    if owner is not None:
        await owner_of(session, vendor, invited=owner == "invited")
    [row] = [v for v in (await listed(tenants))["items"] if v["id"] == str(vendor)]
    assert row["owner_email_verified"] is verified
    response = await call(tenants, "POST", f"/{vendor}/approve", {})
    assert response.status_code == 200, response.text


@pytest.mark.parametrize(
    ("body", "status", "code"),
    [
        ({"commission_bps": 1200, "owner_email": "other@indigo.test"}, 422, None),
        ({"commission_bps": 4001}, 422, None),
        ({"agreement_ref": "signed_offline"}, 422, None),
        (
            {"commission_bps": 1200, "expected_status": "suspended"},
            409,
            "invalid_status_transition",
        ),
    ],
)
async def test_a_refused_approval_changes_nothing(
    tenants: Tenants,
    session: AsyncSession,
    body: dict[str, Any],
    status: int,
    code: str | None,
) -> None:
    vendor = await applicant(session, "indigo")
    response = await call(tenants, "POST", f"/{vendor}/approve", body)
    assert response.status_code == status, response.text
    if code:
        assert response.json()["error"]["code"] == code
    after = (await call(tenants, "GET", f"/{vendor}")).json()
    assert (after["status"], after["commission"]["state"]) == ("pending", "not_set")
    assert await session.get(Commission, vendor) is None
    events = await session.scalars(
        select(VendorStatusEvent).where(VendorStatusEvent.vendor_id == vendor)
    )
    assert list(events) == []


async def test_a_second_admin_cannot_overturn_a_rejection_from_a_stale_page(
    tenants: Tenants, session: AsyncSession
) -> None:
    vendor = await applicant(session, "indigo")
    await call(tenants, "POST", f"/{vendor}/reject", {"reason": "Not their own work."})
    late = await call(
        tenants, "POST", f"/{vendor}/approve", {"commission_bps": 0, "expected_status": "pending"}
    )
    assert late.status_code == 409


async def test_checks(tenants: Tenants, session: AsyncSession) -> None:
    one = await applicant(session, "indigo", phone="+91 98765 00001")
    detail = (await call(tenants, "GET", f"/{one}")).json()
    assert detail["checks"] == [
        {"code": "duplicate_contact", "ok": True, "compared": 2, "value": None}
    ]

    # The same number typed another way, and a GST number with the wrong check character.
    await applicant(session, "madder", phone="9876500001")
    await ships_from(session, one, "Jaipur", gstin="24AAQFK3912M1Z1")
    detail = (await call(tenants, "GET", f"/{one}")).json()
    assert [(c["code"], c["ok"], c["value"]) for c in detail["checks"]] == [
        ("duplicate_contact", False, None),
        ("gst_format", False, "24AAQFK3912M1Z1"),
    ]


async def test_brand_live_only_for_an_approved_vendor_with_a_published_page(
    tenants: Tenants, session: AsyncSession
) -> None:
    vendor = tenants.a.vendor
    path = f"/{vendor.id}"
    vendor.status = "approved"
    session.add(vendor)
    await session.commit()
    assert (await call(tenants, "GET", path)).json()["brand_live"] is False
    now = datetime.now(UTC)
    await saved_profile(
        session,
        vendor,
        state="published",
        categories=["kurtas"],
        submitted_at=now,
        published_at=now,
    )
    await session.commit()
    assert (await call(tenants, "GET", path)).json()["brand_live"] is True
    await call(tenants, "POST", f"{path}/suspend", {"reason": "Wrong products shipped."})
    assert (await call(tenants, "GET", path)).json()["brand_live"] is False


async def test_products(tenants: Tenants, session: AsyncSession) -> None:
    vendor, owner = tenants.a.vendor, tenants.a.owner
    path = f"/{vendor.id}/products"
    assert (await call(tenants, "GET", path)).json()["items"] == []

    live, live_revision = await submittable_revision(session, vendor, owner, "LIVE")
    live.live_revision_id = live_revision.id
    live.status = "approved"
    waiting, revision = await submittable_revision(session, vendor, owner, "WAIT")
    revision.title = "W" * 200
    revision.submitted_at = T0
    waiting.pending_revision_id = revision.id
    waiting.status = "pending_review"
    await session.flush()
    await saved_review(session, vendor, owner, revision=revision, submitted_at=T0)
    # A draft nobody submitted is the brand's own business.
    draft = await saved_product(session, vendor, "DRAFT")
    await saved_revision(session, draft, owner)
    await session.commit()

    body = (await call(tenants, "GET", path)).json()
    assert body["total"] == 2
    assert [(p["id"], p["status"], p["price_paise"]) for p in body["items"]] == [
        (str(waiting.id), "pending_review", 99_900),
        (str(live.id), "approved", 99_900),
    ]
    assert body["items"][0]["title"] == "W" * 200
    assert body["items"][0]["thumbnail_url"].startswith("https://")
    assert datetime.fromisoformat(body["items"][0]["submitted_at"]) == T0

    second = (await call(tenants, "GET", f"{path}?limit=1&offset=1")).json()
    assert [p["id"] for p in second["items"]] == [str(live.id)]
    assert (await call(tenants, "GET", f"/{uuid.uuid4()}/products")).status_code == 404
    assert (await call(tenants, "GET", f"{path}?limit=101")).status_code == 422


async def test_a_vendor_with_500_products_is_read_a_page_at_a_time(
    tenants: Tenants, session: AsyncSession
) -> None:
    vendor, owner = tenants.a.vendor, tenants.a.owner
    for n in range(500):
        product = await saved_product(session, vendor, f"SKU-{n}")
        revision = await saved_revision(session, product, owner)
        product.live_revision_id = revision.id
        product.status = "approved"
    await session.commit()

    seen: list[str] = []
    for offset in range(0, 500, 100):
        body = (
            await call(tenants, "GET", f"/{vendor.id}/products?limit=100&offset={offset}")
        ).json()
        assert body["total"] == 500
        seen += [p["id"] for p in body["items"]]
    assert len(set(seen)) == 500


@pytest.mark.parametrize(
    ("action", "body"),
    [
        ("request-info", {"message": "Which\x00 pieces?"}),
        ("request-info", {"message": "Which \u202epieces?"}),
        ("request-info", {"message": "\u200b\u200b"}),
        ("approve", {"commission_bps": 1200, "agreement_ref": "signed\x00offline"}),
        ("approve", {"reason": "Checked\x00"}),
        ("reject", {"reason": "Not their\x00 own work."}),
    ],
)
async def test_action_text_that_cannot_be_kept_is_refused(
    tenants: Tenants,
    session: AsyncSession,
    emails: RecordingSender,
    action: str,
    body: dict[str, Any],
) -> None:
    vendor = await applicant(session, "indigo")
    response = await call(tenants, "POST", f"/{vendor}/{action}", body)
    assert response.status_code == 422, response.text
    assert (await call(tenants, "GET", f"/{vendor}")).json()["status"] == "pending"
    assert emails.sent == []


async def test_a_question_keeps_its_lines(
    tenants: Tenants, session: AsyncSession, emails: RecordingSender
) -> None:
    vendor = await applicant(session, "indigo")
    question = "Two things:\n1. Which do you make?\n2. Your GST number?"
    response = await call(tenants, "POST", f"/{vendor}/request-info", {"message": question})
    assert response.status_code == 200, response.text
    assert response.json()["events"][-1]["reason"] == question


@pytest.mark.parametrize("query", ["city=%00", "q=%00", "q=in%00digo"])
async def test_a_list_search_with_a_nul_is_refused(tenants: Tenants, query: str) -> None:
    response = await call(tenants, "GET", f"?status=all&{query}")
    assert response.status_code == 422, response.text


async def test_a_vendor_without_a_product_type_or_prices_reads_as_null(
    tenants: Tenants, session: AsyncSession
) -> None:
    accepted = T0 + timedelta(hours=1)
    bare = await applicant(
        session,
        "bare",
        product_type=None,
        price_min_paise=None,
        price_max_paise=None,
        price_rule_accepted_at=accepted,
    )
    detail = (await call(tenants, "GET", f"/{bare}")).json()
    assert detail["product_type"] is None
    assert (detail["price_min_paise"], detail["price_max_paise"]) == (None, None)
    assert datetime.fromisoformat(detail["price_rule_accepted_at"]) == accepted
    assert [c["ok"] for c in detail["checks"]] == [True] * len(detail["checks"])
    row = next(v for v in (await listed(tenants))["items"] if v["id"] == str(bare))
    assert row["product_type"] is None

    old = await applicant(session, "old")
    assert (await call(tenants, "GET", f"/{old}")).json()["price_rule_accepted_at"] is None


# --- Real transactions: two admins on one vendor at the same moment ---------------------


class NoSessions:
    async def end_sessions_of_vendor(self, db: AsyncSession, vendor_id: uuid.UUID) -> int:
        return 0


@pytest.fixture
async def applicants(migrated_db: str) -> AsyncIterator[Any]:
    """An engine whose sessions really commit, and ten applicants, removed again afterwards."""
    engine = create_async_engine(async_url(migrated_db), poolclass=NullPool)
    ids: list[uuid.UUID] = []
    async with AsyncSession(engine, expire_on_commit=False) as db:
        for _ in range(10):
            slug = f"race-{uuid.uuid4().hex[:8]}"
            vendor = await saved_vendor(db, slug=slug, email=f"{slug}@race.test")
            await saved_user(db, vendor, email=f"u-{slug}@race.test", email_verified_at=T0)
            ids.append(vendor.id)
        await db.commit()
    try:
        yield engine, ids
    finally:
        async with engine.begin() as connection:
            # Audit rows are append-only by trigger: the test's own go with triggers off.
            await connection.execute(text("SET LOCAL session_replication_role = replica"))
            for model in (VendorStatusEvent, VendorUser):
                await connection.execute(delete(model).where(model.vendor_id.in_(ids)))
            await connection.execute(delete(Vendor).where(Vendor.id.in_(ids)))
        await engine.dispose()


async def act_as_an_admin(engine: Any, vendor_id: uuid.UUID, action: VendorAction) -> str:
    service = VendorAccountService(NoSessions())
    async with AsyncSession(engine, expire_on_commit=False) as db:
        await db.execute(text("SET ROLE vendor_admin"))
        await db.commit()
        try:
            await service.change_status(
                db,
                vendor_id,
                uuid.uuid4(),
                action,
                "Not their own work.",
                # What the vendor page sends: the status it showed.
                expected=VendorStatus.PENDING,
            )
        except ApiError as error:
            return error.code
    return "done"


async def test_two_admins_deciding_one_applicant_at_once_decide_it_once(applicants: Any) -> None:
    engine, ids = applicants
    for vendor_id in ids:
        found = await asyncio.gather(
            act_as_an_admin(engine, vendor_id, VendorAction.APPROVE),
            act_as_an_admin(engine, vendor_id, VendorAction.REJECT),
        )
        assert sorted(found) == ["done", "invalid_status_transition"]
    async with AsyncSession(engine) as db:
        decided = await db.scalar(
            select(func.count())
            .select_from(VendorStatusEvent)
            .where(VendorStatusEvent.vendor_id.in_(ids))
        )
    assert decided == len(ids)


# --- The reviewer's "own work" tick (#438) ------------------------------------------------------


async def own_work_stored(session: AsyncSession, vendor_id: uuid.UUID) -> list[bool | None]:
    events = await session.scalars(
        select(VendorStatusEvent.own_work_confirmed)
        .where(VendorStatusEvent.vendor_id == vendor_id)
        .order_by(VendorStatusEvent.id)
    )
    return list(events)


@pytest.mark.parametrize("given_in", ["sign_up", "store_details"])
@pytest.mark.parametrize("unticked", [{}, {"own_work_confirmed": False}])
async def test_an_application_with_a_link_is_approved_only_with_the_own_work_tick(
    tenants: Tenants,
    session: AsyncSession,
    emails: RecordingSender,
    given_in: str,
    unticked: dict[str, Any],
) -> None:
    if given_in == "sign_up":
        vendor = await applicant(session, "indigo", website_or_instagram="@indigo")
    else:
        vendor = await applicant(session, "indigo")
        await ships_from(session, vendor, "Jaipur", instagram_or_website="indigo.example")

    refused = await call(
        tenants, "POST", f"/{vendor}/approve", {"commission_bps": 1200, **unticked}
    )

    assert refused.status_code == 422, refused.text
    assert refused.json()["error"]["code"] == "validation_error"
    assert [(d["loc"], d["type"]) for d in refused.json()["error"]["details"]] == [
        (["body", "own_work_confirmed"], "own_work_unconfirmed")
    ]
    after = (await call(tenants, "GET", f"/{vendor}")).json()
    assert (after["status"], after["commission"]["state"]) == ("pending", "not_set")
    assert await own_work_stored(session, vendor) == []
    assert emails.sent == []

    approved = await call(tenants, "POST", f"/{vendor}/approve", {"own_work_confirmed": True})

    assert approved.status_code == 200, approved.text
    assert await own_work_stored(session, vendor) == [True]


@pytest.mark.parametrize(
    ("status", "link"),
    [("pending", None), ("rejected", "@indigo"), ("suspended", "@indigo")],
)
@pytest.mark.parametrize("sent", [{}, {"own_work_confirmed": True}])
async def test_the_own_work_tick_is_asked_of_nothing_else_and_not_stored(
    tenants: Tenants,
    session: AsyncSession,
    status: str,
    link: str | None,
    sent: dict[str, Any],
) -> None:
    vendor = await applicant(session, "indigo", status=status, website_or_instagram=link)

    response = await call(tenants, "POST", f"/{vendor}/approve", sent)

    assert response.status_code == 200, response.text
    assert await own_work_stored(session, vendor) == [None]


@pytest.mark.parametrize(
    "changes",
    [
        {"to_status": "pending"},
        {"from_status": "suspended"},
        {"actor_type": "vendor"},
        {"own_work_confirmed": False},
    ],
)
async def test_the_database_keeps_the_tick_on_an_admins_approval_of_an_application(
    tenants: Tenants, session: AsyncSession, changes: dict[str, Any]
) -> None:
    event: dict[str, Any] = {
        "vendor_id": tenants.a.vendor.id,
        "from_status": "pending",
        "to_status": "approved",
        "actor_type": "admin",
        "actor_id": uuid.uuid4(),
        "own_work_confirmed": True,
    }
    session.add(VendorStatusEvent(**{**event, **changes}))
    with pytest.raises(IntegrityError, match="own_work_on_approval"):
        await session.commit()
    await session.rollback()
