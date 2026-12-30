"""`PATCH /v1/vendor/products/{id}/live-sizes`: stock of a live size applies at once (#437).

The current value is kept beside the frozen revisions, with a history. It counts until a revision
submitted after it is approved.
"""

import uuid
from typing import Any

import httpx
import pytest
from conftest import Tenant, Tenants
from sqlalchemy import select, text, update
from sqlalchemy.ext.asyncio import AsyncSession
from support import as_role
from test_products_api import (
    PATH,
    approved,
    bearer,
    content,
    get,
    listing,
    put,
    submit,
    submittable,
)
from test_review_decisions_api import decide

from vendor_api.db.models import (
    OutboxEvent,
    Product,
    ProductRevisionVariant,
    Review,
    VariantCurrentValue,
    VariantValueChange,
    Vendor,
)

pytestmark = pytest.mark.usefixtures("payouts")


async def live(tenants: Tenants, session: AsyncSession, tenant: Tenant | None = None) -> Any:
    """A live product with one size (stock 0), as its owner reads it."""
    tenant = tenant or tenants.a
    product = await approved(session, tenant, f"LIVE-{uuid.uuid4().hex[:6]}")
    response = await get(tenants, tenant, product.id)
    assert response.status_code == 200, response.text
    return response.json()


async def set_stock(
    tenants: Tenants,
    body: Any,
    stock: int,
    *,
    version: int | None = None,
    variant_id: str | None = None,
    tenant: Tenant | None = None,
) -> httpx.Response:
    return await tenants.api.http.patch(
        f"{PATH}/{body['id']}/live-sizes",
        json={
            "expected_version": version or body["version"],
            "sizes": [
                {"variant_id": variant_id or body["live"]["variants"][0]["id"], "stock": stock}
            ],
        },
        headers=bearer((tenant or tenants.a).owner_token),
    )


def stock_of(revision: Any) -> list[int]:
    return [v["stock"] for v in revision["variants"]]


async def read(tenants: Tenants, body: Any) -> Any:
    return (await get(tenants, tenants.a, body["id"])).json()


def resend(body: Any, **changes: Any) -> dict[str, Any]:
    """The live content as the editor sends it back."""
    revision = body["live"]
    keys = content().keys() | {"main_colour", "other_colours"}
    sent = {key: revision[key] for key in keys if key in revision}
    sent["variants"] = [{k: v for k, v in item.items() if k != "id"} for item in sent["variants"]]
    sent["images"] = [
        {k: i[k] for k in ("asset_id", "alt_text", "angle")} for i in revision["images"]
    ]
    return {**sent, **changes}


async def test_stock_applies_at_once_without_a_review(
    tenants: Tenants, session: AsyncSession
) -> None:
    body = await live(tenants, session)

    response = await set_stock(tenants, body, 7)

    assert response.status_code == 200, response.text
    changed = response.json()
    assert stock_of(changed["live"]) == [7]
    assert changed["version"] == body["version"] + 1
    assert changed["working"] is None and changed["status"] == "approved"
    assert stock_of((await read(tenants, body))["live"]) == [7]
    (row,) = (await listing(tenants, tenants.a))["items"]
    assert row["stock"] == 7
    assert (await listing(tenants, tenants.a, "?in_stock=true"))["total"] == 1
    assert (await listing(tenants, tenants.a, "?in_stock=false"))["total"] == 0
    assert list(await session.scalars(select(Review))) == []
    assert list(await session.scalars(select(OutboxEvent))) == []
    # The approved revision itself is as it was.
    assert list(await session.scalars(select(ProductRevisionVariant.stock))) == [0]


async def test_every_change_is_kept(tenants: Tenants, session: AsyncSession) -> None:
    body = await live(tenants, session)
    first = (await set_stock(tenants, body, 7)).json()
    second = (await set_stock(tenants, first, 3)).json()
    # The same figure again changes nothing.
    same = await set_stock(tenants, second, 3)
    assert same.status_code == 200 and same.json()["version"] == second["version"]

    changes = list(
        await session.scalars(select(VariantValueChange).order_by(VariantValueChange.id))
    )
    assert [(c.field, c.old_value, c.new_value) for c in changes] == [
        ("stock", 0, 7),
        ("stock", 7, 3),
    ]
    assert {c.changed_by for c in changes} == {tenants.a.owner.id}
    (current,) = list(await session.scalars(select(VariantCurrentValue)))
    assert (current.stock, current.stock_changed_by) == (3, tenants.a.owner.id)


async def test_another_sellers_product_or_size_is_a_404(
    tenants: Tenants, session: AsyncSession
) -> None:
    theirs = await live(tenants, session, tenants.b)
    mine = await live(tenants, session)
    their_size = theirs["live"]["variants"][0]["id"]

    for response in (
        await set_stock(tenants, theirs, 5),
        await set_stock(tenants, mine, 5, variant_id=their_size),
        await set_stock(tenants, mine, 5, variant_id=str(uuid.uuid4())),
    ):
        assert response.status_code == 404, response.text
    assert list(await session.scalars(select(VariantCurrentValue))) == []


async def test_a_stale_version_is_a_409_and_nothing_is_saved(
    tenants: Tenants, session: AsyncSession
) -> None:
    body = await live(tenants, session)
    assert (await set_stock(tenants, body, 7)).status_code == 200

    response = await set_stock(tenants, body, 9)

    assert response.status_code == 409
    assert response.json()["error"]["code"] == "version_conflict"
    assert stock_of((await read(tenants, body))["live"]) == [7]


@pytest.mark.parametrize(
    "body",
    [
        {"sizes": [{"variant_id": str(uuid.uuid4()), "stock": 1}]},
        {"expected_version": 1, "sizes": []},
        {"expected_version": 1, "sizes": [{"variant_id": str(uuid.uuid4()), "stock": -1}]},
        {"expected_version": 1, "sizes": [{"variant_id": str(uuid.uuid4()), "stock": "4"}]},
        {"expected_version": 1, "sizes": [{"variant_id": str(uuid.uuid4()), "stock": 1_000_001}]},
        {
            "expected_version": 1,
            "sizes": [{"variant_id": "3f2b8c1e-5a4d-4e7b-9c3a-1d2e3f4a5b6c", "stock": 1}] * 2,
        },
        # Price and MRP are not changed here yet.
        {
            "expected_version": 1,
            "sizes": [{"variant_id": str(uuid.uuid4()), "stock": 1, "price_paise": 100}],
        },
    ],
)
async def test_a_bad_request_is_a_422(tenants: Tenants, body: dict[str, Any]) -> None:
    response = await tenants.api.http.patch(
        f"{PATH}/{uuid.uuid4()}/live-sizes",
        json=body,
        headers=bearer(tenants.a.owner_token),
    )
    assert response.status_code == 422, response.text


async def test_only_a_size_on_sale_of_a_live_product_changes_at_once(
    tenants: Tenants, session: AsyncSession
) -> None:
    draft = (
        await tenants.api.http.post(PATH, json=content(), headers=bearer(tenants.a.owner_token))
    ).json()
    response = await set_stock(tenants, draft, 5, variant_id=draft["working"]["variants"][0]["id"])
    assert (response.status_code, response.json()["error"]["code"]) == (409, "not_live")

    body = await live(tenants, session)
    # A size added by an edit is not on sale until it is approved.
    added = resend(body)
    added["variants"].append(
        {"size": "XXL", "color": "indigo", "price_paise": 100, "mrp_paise": 100}
    )
    edited = (await put(tenants, tenants.a, body["id"], **added)).json()
    new = next(v for v in edited["working"]["variants"] if v["size"] == "XXL")
    response = await set_stock(tenants, edited, 5, variant_id=new["id"])
    assert (response.status_code, response.json()["error"]["code"]) == (409, "not_live")


async def test_a_suspended_vendor_changes_nothing(tenants: Tenants, session: AsyncSession) -> None:
    body = await live(tenants, session)
    await session.execute(
        update(Vendor).where(Vendor.id == tenants.a.vendor.id).values(status="suspended")
    )
    await session.commit()

    response = await set_stock(tenants, body, 5)

    assert response.status_code == 403, response.text
    assert list(await session.scalars(select(VariantCurrentValue))) == []
    assert list(await session.scalars(select(OutboxEvent))) == []


async def test_a_title_change_still_waits_for_review(
    tenants: Tenants, session: AsyncSession
) -> None:
    body = await live(tenants, session)
    changed = (await set_stock(tenants, body, 7)).json()

    edited = await put(tenants, tenants.a, body["id"], **resend(changed, title="New title"))

    assert edited.status_code == 200, edited.text
    assert edited.json()["live"]["title"] == body["live"]["title"]
    assert edited.json()["working"]["title"] == "New title"


async def review_of(tenants: Tenants, session: AsyncSession, product_id: str) -> Review:
    response = await submit(tenants, tenants.a, product_id)
    assert response.status_code == 200, response.text
    revision_id = uuid.UUID(response.json()["working"]["id"])
    review = await session.scalar(select(Review).where(Review.product_revision_id == revision_id))
    assert review is not None
    return review


async def complete_edit(tenants: Tenants, session: AsyncSession, body: Any, **changes: Any) -> None:
    """A saved edit of a live product that can be sent for review."""
    extra = await submittable(session, tenants.a)
    sent = resend(body, description="Soft cotton.", fabric="cotton", **extra)
    response = await put(tenants, tenants.a, body["id"], **{**sent, **changes})
    assert response.status_code == 200, response.text


async def test_approving_a_later_revision_keeps_a_newer_stock(
    tenants: Tenants, session: AsyncSession
) -> None:
    body = await live(tenants, session)
    await complete_edit(tenants, session, body, title="New title")
    review = await review_of(tenants, session, body["id"])
    review_id, version = review.id, (await read(tenants, body))["working"]["version"]

    # While it waits for review, the stock still changes at once.
    changed = await set_stock(tenants, await read(tenants, body), 9)
    assert changed.status_code == 200, changed.text
    assert stock_of(changed.json()["live"]) == [9]
    assert stock_of(changed.json()["working"]) == [9]

    # The reviewer sees no stock change: approving will not make one.
    detail = await tenants.api.http.get(
        f"/v1/admin/reviews/{review_id}", headers=bearer(tenants.admin_token)
    )
    assert detail.status_code == 200, detail.text
    assert stock_of(detail.json()["content"]["content"]) == [9]
    assert stock_of(detail.json()["base"]["content"]) == [9]
    assert not [c for c in detail.json()["changes"] if c["field"].endswith(".stock")]

    response = await decide(tenants, review_id, "approve", {"version": version})
    assert response.status_code == 200, response.text

    after = await read(tenants, body)
    assert (after["live"]["title"], stock_of(after["live"])) == ("New title", [9])
    (row,) = (await listing(tenants, tenants.a))["items"]
    assert row["stock"] == 9


async def test_an_edit_saved_before_a_stock_change_does_not_undo_it(
    tenants: Tenants, session: AsyncSession
) -> None:
    body = await live(tenants, session)
    await complete_edit(tenants, session, body, title="New title")

    changed = await set_stock(tenants, await read(tenants, body), 9)

    assert stock_of(changed.json()["working"]) == [9]
    review = await review_of(tenants, session, body["id"])
    version = (await read(tenants, body))["working"]["version"]
    assert (await decide(tenants, review.id, "approve", {"version": version})).status_code == 200
    assert stock_of((await read(tenants, body))["live"]) == [9]


async def test_a_revision_submitted_after_the_change_replaces_it(
    tenants: Tenants, session: AsyncSession
) -> None:
    body = await live(tenants, session)
    changed = (await set_stock(tenants, body, 9)).json()
    sent = resend(changed)
    sent["variants"][0]["stock"] = 2
    await complete_edit(tenants, session, changed, variants=sent["variants"])
    assert stock_of((await read(tenants, body))["live"]) == [9]
    review = await review_of(tenants, session, body["id"])
    version = (await read(tenants, body))["working"]["version"]

    assert (await decide(tenants, review.id, "approve", {"version": version})).status_code == 200

    assert stock_of((await read(tenants, body))["live"]) == [2]
    (row,) = (await listing(tenants, tenants.a))["items"]
    assert row["stock"] == 2


async def test_it_is_rate_limited(tenants: Tenants, session: AsyncSession) -> None:
    body = await live(tenants, session)
    app = tenants.api.app
    rule = app.state.settings.rate_limit_product_write_vendor
    for _ in range(rule.limit):
        await set_stock(tenants, body, 1, variant_id=str(uuid.uuid4()))

    response = await set_stock(tenants, body, 1)

    assert response.status_code == 429
    assert response.json()["error"]["code"] == "rate_limited"


# --- The seller login in the database ------------------------------------------------------


async def test_the_seller_login_writes_only_its_own_live_sizes(
    tenants: Tenants, session: AsyncSession
) -> None:
    mine = await live(tenants, session)
    theirs = await live(tenants, session, tenants.b)
    product = await session.get(Product, uuid.UUID(mine["id"]))
    assert product is not None

    def insert(body: Any, user: uuid.UUID, vendor: uuid.UUID) -> str:
        return (
            "INSERT INTO variant_current_values (variant_id, product_id, vendor_id, stock, "  # noqa: S608
            f"stock_changed_at, stock_changed_by) VALUES ('{body['live']['variants'][0]['id']}', "
            f"'{body['id']}', '{vendor}', 5, now(), '{user}')"
        )

    a, b = tenants.a, tenants.b
    other_vendor = b.vendor.id  # read now: a refused statement rolls back and expires the rows
    refused = [
        insert(mine, b.owner.id, a.vendor.id),  # someone else's user
        insert(theirs, a.owner.id, a.vendor.id),  # not this vendor's size
        "UPDATE product_revision_variants SET stock = 5",  # the frozen revision
        "UPDATE products SET live_revision_id = NULL",
    ]
    allowed = insert(mine, a.owner.id, a.vendor.id)

    async def fails(statement: str) -> bool:
        savepoint = await session.begin_nested()
        try:
            async with as_role(session, "vendor_seller"):
                await session.execute(text(statement))
        except Exception:
            return True
        finally:
            if savepoint.is_active:
                await savepoint.rollback()
        return False

    for statement in refused:
        assert await fails(statement), statement
    assert not await fails(allowed)
    await session.execute(text(allowed))  # as the owner, to have rows to try
    await session.execute(
        text(
            "INSERT INTO variant_value_changes (variant_id, product_id, vendor_id, field, "
            "old_value, new_value, changed_by, changed_at) SELECT variant_id, product_id, "
            "vendor_id, 'stock', 0, 5, stock_changed_by, now() FROM variant_current_values"
        )
    )
    await session.commit()  # a refused statement rolls the session back to here
    for statement in (
        "DELETE FROM variant_current_values",
        f"UPDATE variant_current_values SET vendor_id = '{other_vendor}'",  # noqa: S608
        "UPDATE variant_value_changes SET new_value = 6",
        "DELETE FROM variant_value_changes",
    ):
        assert await fails(statement), statement
