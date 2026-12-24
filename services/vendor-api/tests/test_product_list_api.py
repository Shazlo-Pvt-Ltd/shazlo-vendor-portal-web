"""`GET /v1/vendor/products`: what a list row shows, the filters and the sorts (#288)."""

from typing import Any

import httpx
import pytest
from conftest import Tenant, Tenants
from product_content import photos
from review_builders import decision, product_review, two_revisions
from sqlalchemy import event, update
from sqlalchemy.engine import Engine
from sqlalchemy.ext.asyncio import AsyncSession

from vendor_api.db.models import Product

# Every product here is added by a vendor that has saved its payout.
pytestmark = pytest.mark.usefixtures("payouts")

PATH = "/v1/vendor/products"


def bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def add(
    tenants: Tenants,
    title: str,
    *,
    price: int | None = 50_000,
    stock: tuple[int, ...] | None = (1,),
    gender: str | None = "women",
    tenant: Tenant | None = None,
    **changes: Any,
) -> str:
    """A draft with one variant per stock figure (None: no sizes at all)."""
    tenant = tenant or tenants.a
    sizes = ["S", "M", "L", "XL"]
    variants = [
        {"size": sizes[i], "price_paise": price, "stock": units}
        for i, units in enumerate(stock or ())
    ]
    response = await tenants.api.http.post(
        PATH,
        json={"title": title, "gender": gender, "variants": variants, **changes},
        headers=bearer(tenant.owner_token),
    )
    assert response.status_code == 201, response.text
    return str(response.json()["id"])


async def fetch(tenants: Tenants, query: str = "") -> httpx.Response:
    return await tenants.api.http.get(PATH + query, headers=bearer(tenants.a.owner_token))


async def titles(tenants: Tenants, query: str = "") -> list[str]:
    response = await fetch(tenants, query)
    assert response.status_code == 200, response.text
    return [item["title"] for item in response.json()["items"]]


async def test_a_row_shows_price_stock_photo_colour_gender_and_working_state(
    tenants: Tenants, session: AsyncSession
) -> None:
    images = await photos(session, tenants.a, ["back", "front"])
    await add(
        tenants,
        "Kurta",
        price=99_900,
        stock=(2, 3, 0),
        main_colour="Indigo",
        images=images,
        category="kurtas",
    )

    (row,) = (await fetch(tenants)).json()["items"]

    detail = (
        await tenants.api.http.get(f"{PATH}/{row['id']}", headers=bearer(tenants.a.owner_token))
    ).json()
    front = next(i["url"] for i in detail["working"]["images"] if i["angle"] == "front")
    assert (row["price_paise"], row["mrp_paise"], row["stock"]) == (99_900, None, 5)
    assert (row["thumbnail_url"], row["main_colour"], row["gender"], row["working_state"]) == (
        front,
        "Indigo",
        "women",
        "editing",
    )


async def test_the_first_photo_stands_in_for_a_missing_front(
    tenants: Tenants, session: AsyncSession
) -> None:
    images = await photos(session, tenants.a, ["worn", "back"])
    product_id = await add(tenants, "Kurta", images=images)
    (row,) = (await fetch(tenants)).json()["items"]
    detail = (
        await tenants.api.http.get(f"{PATH}/{product_id}", headers=bearer(tenants.a.owner_token))
    ).json()
    assert row["thumbnail_url"] == detail["working"]["images"][0]["url"]


async def test_a_bare_draft_has_empty_fields(tenants: Tenants) -> None:
    await add(tenants, "Bare", stock=None, gender=None)
    (row,) = (await fetch(tenants)).json()["items"]
    for field in ("price_paise", "mrp_paise", "stock", "thumbnail_url", "main_colour", "gender"):
        assert row[field] is None, field


async def test_only_active_sizes_count(tenants: Tenants) -> None:
    await add(
        tenants,
        "Kurta",
        stock=None,
        variants=[
            {"size": "S", "price_paise": 100, "stock": 9, "is_active": False},
            {"size": "M", "price_paise": 200, "mrp_paise": 300, "stock": 4},
        ],
    )
    (row,) = (await fetch(tenants)).json()["items"]
    assert (row["price_paise"], row["mrp_paise"], row["stock"]) == (200, 300, 4)


async def test_the_working_state_follows_the_revision_being_worked_on(
    tenants: Tenants, session: AsyncSession
) -> None:
    product, _, second = await two_revisions(session, tenants.a)
    second_id, product_id = second.id, product.id
    await session.commit()
    (row,) = (await fetch(tenants)).json()["items"]
    # A live product whose second revision was submitted: in review.
    assert (row["status"], row["working_state"]) == ("approved", "in_review")
    assert row["id"] == str(product_id)

    await session.execute(
        update(Product).where(Product.id == product_id).values(live_revision_id=second_id)
    )
    await session.commit()
    (row,) = (await fetch(tenants)).json()["items"]
    assert row["working_state"] is None  # nothing but the live version


async def test_gender_and_stock_filters_alone_and_together(tenants: Tenants) -> None:
    await add(tenants, "w-in", gender="women", stock=(0, 2))
    await add(tenants, "w-out", gender="women", stock=(0, 0))
    await add(tenants, "m-in", gender="men", stock=(1,))
    await add(tenants, "u-none", gender="unisex", stock=None)

    assert sorted(await titles(tenants, "?gender=women")) == ["w-in", "w-out"]
    assert sorted(await titles(tenants, "?in_stock=true")) == ["m-in", "w-in"]
    assert await titles(tenants, "?in_stock=false") == ["w-out"]  # no sizes: neither
    assert await titles(tenants, "?gender=women&in_stock=true") == ["w-in"]
    assert await titles(tenants, "?gender=men&in_stock=false") == []
    assert await titles(tenants, "?gender=women&q=out&sort=stock_asc&status=draft") == ["w-out"]
    body = (await fetch(tenants, "?in_stock=true&limit=1")).json()
    assert body["total"] == 2 and len(body["items"]) == 1


async def test_sorts_by_price_with_unpriced_products_last(tenants: Tenants) -> None:
    await add(tenants, "mid", price=500)
    await add(tenants, "none", price=None)
    await add(tenants, "high", price=900)
    await add(tenants, "low", price=100)
    await add(tenants, "sizeless", stock=None)

    ascending = await titles(tenants, "?sort=price_asc")
    descending = await titles(tenants, "?sort=price_desc")
    assert ascending[:3] == ["low", "mid", "high"] and set(ascending[3:]) == {"none", "sizeless"}
    assert descending[:3] == ["high", "mid", "low"]
    assert set(descending[3:]) == {"none", "sizeless"}


async def test_sorts_by_stock_and_by_change(tenants: Tenants) -> None:
    await add(tenants, "five", stock=(2, 3))
    await add(tenants, "sizeless", stock=None)
    await add(tenants, "one", stock=(1,))

    by_stock = await titles(tenants, "?sort=stock_asc")
    assert by_stock == ["sizeless", "one", "five"]  # no sizes counts as none
    assert await titles(tenants, "?sort=updated_desc") == await titles(tenants)


@pytest.mark.parametrize("sort", ["updated_desc", "price_asc", "price_desc", "stock_asc"])
async def test_pages_of_equal_rows_neither_repeat_nor_skip(tenants: Tenants, sort: str) -> None:
    for n in range(7):
        await add(tenants, f"same {n}", price=None if n % 3 == 0 else 700, stock=(2,))
    whole = await titles(tenants, f"?sort={sort}")
    paged: list[str] = []
    for offset in range(0, 7, 2):
        paged += await titles(tenants, f"?sort={sort}&limit=2&offset={offset}")
    assert paged == whole and len(set(paged)) == 7


@pytest.mark.parametrize(
    "query", ["?gender=kids", "?in_stock=maybe", "?sort=title", "?sort=price_asc;drop"]
)
async def test_bad_filters_are_a_422(tenants: Tenants, query: str) -> None:
    response = await fetch(tenants, query)
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "validation_error"


async def test_another_vendors_products_never_show_through_a_filter(tenants: Tenants) -> None:
    await add(tenants, "mine")
    await add(tenants, "theirs", tenant=tenants.b)
    for query in ("?gender=women", "?in_stock=true", "?sort=price_asc", "?sort=stock_asc"):
        assert await titles(tenants, query) == ["mine"]


async def test_the_list_takes_as_many_queries_for_ten_rows_as_for_one(
    tenants: Tenants, session: AsyncSession
) -> None:
    async def queries() -> int:
        seen: list[str] = []

        def note(*args: Any) -> None:
            seen.append(str(args[2]))

        event.listen(Engine, "before_cursor_execute", note)
        try:
            assert (await fetch(tenants, "?sort=price_asc")).status_code == 200
        finally:
            event.remove(Engine, "before_cursor_execute", note)
        return len(seen)

    images = await photos(session, tenants.a, ["front"])
    await add(tenants, "first", images=images)
    one = await queries()
    for n in range(9):
        await add(tenants, f"more {n}", images=await photos(session, tenants.a, ["front"]))
    assert await queries() == one


async def test_a_sent_back_change_and_an_archived_product_say_the_right_state(
    tenants: Tenants, session: AsyncSession
) -> None:
    product, first, second = await two_revisions(session, tenants.a)
    await product_review(session, tenants.a, first, 1, **decision("approved", 2))
    await product_review(session, tenants.a, second, 3, **decision("rejected", 4))
    product_id = product.id
    await session.commit()

    (row,) = (await fetch(tenants)).json()["items"]
    assert (row["status"], row["working_state"]) == ("approved", "rejected")

    archived = await tenants.api.http.delete(
        f"{PATH}/{product_id}", headers=bearer(tenants.a.owner_token)
    )
    assert archived.status_code in (200, 204), archived.text
    (row,) = (await fetch(tenants, "?status=archived")).json()["items"]
    assert row["working_state"] != "approved"
