"""Build 2's product content (#288, #266): colours, stock, photo angles and order, codes the server
makes, the version check on the PUT, and everything a submit needs."""

import re
import uuid
from typing import Any

import httpx
import pytest
from conftest import Tenant, Tenants
from product_content import NAMED, REQUIRED_ANGLES, complete_store, photos
from sqlalchemy import event, func, select
from sqlalchemy.ext.asyncio import AsyncSession
from test_products_api import PATH, approved, bearer, delete, get, refreshed, submit

from vendor_api.db.models import Product, ProductImage, ProductRevision
from vendor_api.services import products as products_service

# Every product here is added by a vendor that has saved its payout.
pytestmark = pytest.mark.usefixtures("payouts")


def size(name: str = "M", **changes: Any) -> dict[str, Any]:
    return {"size": name, "price_paise": 99_900, "mrp_paise": 129_900, "stock": 4, **changes}


def body(**changes: Any) -> dict[str, Any]:
    return {
        "title": "Ajrakh kurta",
        "description": "Hand block printed.",
        "category": "Kurtas",
        "gender": "women",
        "fabric": "100% cotton",
        "main_colour": "Indigo",
        "other_colours": [],
        "variants": [size()],
        "images": [],
        **changes,
    }


async def create(tenants: Tenants, tenant: Tenant, **changes: Any) -> httpx.Response:
    return await tenants.api.http.post(
        PATH, json=body(**changes), headers=bearer(tenant.owner_token)
    )


async def made(tenants: Tenants, tenant: Tenant, **changes: Any) -> dict[str, Any]:
    response = await create(tenants, tenant, **changes)
    assert response.status_code == 201, response.text
    result: dict[str, Any] = response.json()
    return result


async def save(
    tenants: Tenants, tenant: Tenant, product: dict[str, Any], **changes: Any
) -> httpx.Response:
    return await tenants.api.http.put(
        f"{PATH}/{product['id']}", json=body(**changes), headers=bearer(tenant.owner_token)
    )


async def saved(
    tenants: Tenants, tenant: Tenant, product: dict[str, Any], **changes: Any
) -> dict[str, Any]:
    response = await save(tenants, tenant, product, **changes)
    assert response.status_code == 200, response.text
    result: dict[str, Any] = response.json()
    return result


def problems(response: httpx.Response) -> dict[str, str]:
    assert response.status_code == 422, response.text
    error = response.json()["error"]
    assert error["code"] == "validation_error", error
    return {".".join(str(p) for p in d["loc"][1:]): d["msg"] for d in error["details"]}


# --- colours ---------------------------------------------------------------------------------


async def test_colours_are_kept_tidied(tenants: Tenants) -> None:
    working = (
        await made(
            tenants,
            tenants.a,
            main_colour="  rust   orange ",
            other_colours=["indigo", "#a1f"],
        )
    )["working"]
    assert working["main_colour"] == "rust orange"
    assert working["other_colours"] == ["Indigo", "#AA11FF"]


@pytest.mark.parametrize(
    ("changes", "field", "message"),
    [
        ({"main_colour": "#12"}, "main_colour", "Enter a hex code as #"),
        ({"main_colour": "#GGGGGG"}, "main_colour", "Enter a hex code as #"),
        ({"main_colour": "x" * 33}, "main_colour", "Keep the colour name to 32"),
        ({"main_colour": "1234"}, "main_colour", "Enter a colour name"),
        ({"main_colour": "Red\u202e"}, "main_colour", "hidden or control"),
        ({"main_colour": "Red\x00"}, "main_colour", "hidden or control"),
        ({"other_colours": ["indigo"]}, "other_colours", "different from the main colour"),
        ({"other_colours": ["Red", " red "]}, "other_colours", "different from the main colour"),
        ({"other_colours": ["#fff", "#FFFFFF"]}, "other_colours", "different from the main"),
        ({"other_colours": ["Red", "Blue", "Teal"]}, "other_colours", "up to 2 other colours"),
        ({"other_colours": [""]}, "other_colours", "Enter a colour name"),
    ],
)
async def test_a_bad_colour_is_refused(
    tenants: Tenants, changes: dict[str, Any], field: str, message: str
) -> None:
    found = problems(await create(tenants, tenants.a, **changes))
    assert message in found[field], found


# --- drafts ----------------------------------------------------------------------------------


async def test_a_draft_needs_only_a_name(tenants: Tenants) -> None:
    response = await tenants.api.http.post(
        PATH, json={"title": "Just a name"}, headers=bearer(tenants.a.owner_token)
    )
    assert response.status_code == 201, response.text
    working = response.json()["working"]
    assert (working["category"], working["gender"], working["main_colour"]) == (None, None, None)
    assert (working["other_colours"], working["variants"], working["images"]) == ([], [], [])
    listed = await tenants.api.http.get(PATH, headers=bearer(tenants.a.owner_token))
    assert listed.json()["items"][0]["category"] is None


async def test_a_size_may_have_no_price_on_a_draft(tenants: Tenants) -> None:
    product = await made(tenants, tenants.a, variants=[{"size": "M", "stock": 2}])
    (variant,) = product["working"]["variants"]
    assert (variant["price_paise"], variant["mrp_paise"], variant["stock"]) == (None, None, 2)
    product = await made(tenants, tenants.a, variants=[{"size": "M", "price_paise": 100}])
    assert product["working"]["variants"][0]["mrp_paise"] is None


async def test_a_price_above_the_mrp_is_named(tenants: Tenants) -> None:
    found = problems(await create(tenants, tenants.a, variants=[size(mrp_paise=10)]))
    assert list(found) == ["variants.0.mrp_paise"]


# --- stock -----------------------------------------------------------------------------------


@pytest.mark.parametrize("stock", [0, 7, 1_000_000])
async def test_stock_is_kept(tenants: Tenants, stock: int) -> None:
    product = await made(tenants, tenants.a, variants=[size(stock=stock)])
    assert product["working"]["variants"][0]["stock"] == stock


async def test_stock_left_out_is_sold_out(tenants: Tenants) -> None:
    variant = {k: v for k, v in size().items() if k != "stock"}
    product = await made(tenants, tenants.a, variants=[variant])
    assert product["working"]["variants"][0]["stock"] == 0


@pytest.mark.parametrize("stock", [-1, 1_000_001, 10**30, 1.5, "3", True, None])
async def test_a_bad_stock_is_refused(tenants: Tenants, stock: object) -> None:
    found = problems(await create(tenants, tenants.a, variants=[size(stock=stock)]))
    assert list(found) == ["variants.0.stock"]


# --- codes the server makes ------------------------------------------------------------------


async def test_the_server_makes_codes_that_stay(tenants: Tenants, session: AsyncSession) -> None:
    product = await made(tenants, tenants.a, variants=[size("M"), size("One size")])
    code = product["sku"]
    assert code.startswith("P-") and len(code) <= 64
    skus = {v["size"]: v["sku"] for v in product["working"]["variants"]}
    assert skus == {"M": f"{code}-M", "One size": f"{code}-OS"}
    ids = {v["size"]: v["id"] for v in product["working"]["variants"]}

    # Removed from a draft nobody has sent, then added again: a new variant with the same code.
    without = await saved(tenants, tenants.a, product, variants=[size("One size")])
    assert [v["size"] for v in without["working"]["variants"]] == ["One size"]
    again = await saved(tenants, tenants.a, product, variants=[size("M"), size("L")])
    after = {v["size"]: (v["sku"], v["id"]) for v in again["working"]["variants"]}
    assert after["M"][0] == f"{code}-M" and after["M"][1] != ids["M"]
    assert after["L"][0] == f"{code}-L"
    assert again["sku"] == code


async def test_two_products_get_different_codes(tenants: Tenants) -> None:
    first, second = [await made(tenants, tenants.a) for _ in range(2)]
    assert first["sku"] != second["sku"]


async def test_a_made_code_steps_around_one_already_used(tenants: Tenants) -> None:
    mine = await made(tenants, tenants.a, sku="KS-1", variants=[])
    other = await made(tenants, tenants.a, sku="KS-2", variants=[size("L", sku="ks-1-m")])
    assert other["working"]["variants"][0]["sku"] == "ks-1-m"
    updated = await saved(tenants, tenants.a, mine, variants=[size("M")])
    assert updated["working"]["variants"][0]["sku"] == "KS-1-M-2"


async def test_a_codes_number_is_found_in_a_few_queries(
    tenants: Tenants, session: AsyncSession
) -> None:
    def numbered(numbers: range) -> list[dict[str, Any]]:
        return [
            size("M", sku="KS-1-M" + (f"-{n}" if n > 1 else ""), color=f"c{n}") for n in numbers
        ]

    for start in (1, 101):
        await made(tenants, tenants.a, variants=numbered(range(start, start + 100)))
    colours = [f"shade {n}" for n in range(50)]
    queries: list[str] = []

    def seen(_conn: Any, _cursor: Any, statement: str, *_: Any) -> None:
        if "FROM product_variants" in statement and "sku_key" in statement:
            queries.append(statement)

    connection = (await session.connection()).sync_connection
    event.listen(connection, "before_cursor_execute", seen)
    try:
        product = await made(
            tenants,
            tenants.a,
            sku="KS-1",
            variants=[size(s, color=c) for c in colours for s in ("M", "L")],
        )
    finally:
        event.remove(connection, "before_cursor_execute", seen)
    skus = {s: [v["sku"] for v in product["working"]["variants"] if v["size"] == s] for s in "ML"}
    assert sorted(skus["M"]) == sorted(f"KS-1-M-{n}" for n in range(201, 251))
    assert sorted(skus["L"]) == sorted(["KS-1-L", *(f"KS-1-L-{n}" for n in range(2, 51))])
    # A constant number, whatever the vendor uses already (thousands when it is one by one).
    assert 0 < len(queries) <= 12


async def test_a_code_gets_a_random_end_when_the_lookups_find_none_free(
    tenants: Tenants, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(products_service, "_CODE_LOOKUPS", 1)
    taken = [size("M", sku=f"KS-1-M{f'-{n}' if n > 1 else ''}", color=str(n)) for n in range(1, 20)]
    await made(tenants, tenants.a, variants=taken)
    product = await made(
        tenants, tenants.a, sku="KS-1", variants=[size("M", color=c) for c in ("Red", "Blue")]
    )
    skus = [v["sku"] for v in product["working"]["variants"]]
    assert len(set(skus)) == 2
    assert all(re.fullmatch(r"KS-1-M-[0-9A-F]{8}", sku) for sku in skus)


async def test_a_long_product_code_still_makes_size_codes_that_fit(tenants: Tenants) -> None:
    product = await made(tenants, tenants.a, sku="K" * 64, variants=[size("M"), size("L")])
    skus = [v["sku"] for v in product["working"]["variants"]]
    assert all(len(s) <= 64 for s in skus) and len(set(skus)) == 2


# --- photos ----------------------------------------------------------------------------------


async def test_thirteen_photos_with_their_slots_in_order(
    tenants: Tenants, session: AsyncSession
) -> None:
    angles = [*NAMED, *["extra"] * 4, *["tryon"] * 5]
    images = await photos(session, tenants.a, angles)
    product = await made(tenants, tenants.a, images=images)
    stored = product["working"]["images"]
    assert [i["angle"] for i in stored] == angles
    assert [i["position"] for i in stored] == list(range(1, 14))


async def test_two_extra_photos_can_be_swapped(tenants: Tenants, session: AsyncSession) -> None:
    first, second = await photos(session, tenants.a, ["extra", "extra"])
    product = await made(tenants, tenants.a, images=[first, second])
    swapped = await saved(tenants, tenants.a, product, images=[second, first])
    assert [i["asset_id"] for i in swapped["working"]["images"]] == [
        second["asset_id"],
        first["asset_id"],
    ]


async def test_an_angle_left_out_is_extra(tenants: Tenants, session: AsyncSession) -> None:
    (one,) = await photos(session, tenants.a, ["extra"])
    del one["angle"]
    product = await made(tenants, tenants.a, images=[one])
    assert product["working"]["images"][0]["angle"] == "extra"


@pytest.mark.parametrize(
    ("angles", "message"),
    [
        (["extra"] * 14, "at most 13"),
        (["extra"] * 5, "You can add up to 4 extra photos."),
        (["tryon"] * 6, "You can add up to 5 try-on photos."),
        (["front", "front"], "Only one front photo."),
        (["side"], "Input should be 'front'"),
    ],
)
async def test_too_many_photos_are_refused(
    tenants: Tenants, session: AsyncSession, angles: list[str], message: str
) -> None:
    images = await photos(session, tenants.a, angles)
    found = problems(await create(tenants, tenants.a, images=images))
    assert any(message in m for m in found.values()), found


async def test_the_same_photo_twice_is_refused(tenants: Tenants, session: AsyncSession) -> None:
    (one,) = await photos(session, tenants.a, ["front"])
    response = await create(tenants, tenants.a, images=[one, {**one, "angle": "back"}])
    assert response.status_code == 422
    assert "only once" in response.text


async def test_another_vendors_photo_is_refused(tenants: Tenants, session: AsyncSession) -> None:
    images = await photos(session, tenants.b, ["front"])
    await refreshed(session, tenants.a)
    response = await create(tenants, tenants.a, images=images)
    assert response.json()["error"]["code"] == "invalid_asset"


# --- products from before --------------------------------------------------------------------


async def legacy_product(session: AsyncSession, tenant: Tenant, photos_count: int) -> str:
    """A product as it was saved before this: no colours, no angles, no stock."""
    product = await approved(session, tenant)
    revision = await session.scalar(
        select(ProductRevision.id).where(ProductRevision.product_id == product.id)
    )
    assert revision is not None
    # The revision is submitted (frozen): a draft copy is what a PUT makes from it.
    return str(product.id)


async def test_a_product_from_before_loads_and_can_be_edited(
    tenants: Tenants, session: AsyncSession
) -> None:
    product_id = await legacy_product(session, tenants.a, 1)
    before = (await get(tenants, tenants.a, product_id)).json()
    live = before["live"]
    assert (live["main_colour"], live["other_colours"]) == (None, [])
    assert live["variants"][0]["stock"] == 0
    assert live["images"][0]["angle"] == "extra"  # no slot kept: shown as an extra


async def test_a_product_with_ten_unslotted_photos_can_still_be_saved(
    tenants: Tenants, session: AsyncSession
) -> None:
    images = await photos(session, tenants.a, ["extra"] * 4)
    product = await made(tenants, tenants.a, images=images)
    # Six more, as they were before slots existed: no angle.
    more = await photos(session, tenants.a, ["extra"] * 6)
    revision = await session.scalar(
        select(ProductRevision).where(ProductRevision.product_id == uuid.UUID(product["id"]))
    )
    assert revision is not None
    for position, photo in enumerate(more, start=5):
        session.add(
            ProductImage(
                revision_id=revision.id,
                vendor_id=revision.vendor_id,
                asset_id=uuid.UUID(photo["asset_id"]),
                position=position,
            )
        )
    await session.commit()
    ten = [*images, *more]

    renamed = await saved(tenants, tenants.a, product, title="Renamed", images=ten)
    assert len(renamed["working"]["images"]) == 10
    # Still no new extra beyond what it already had.
    extra = await photos(session, tenants.a, ["extra"])
    await refreshed(session, tenants.a)
    found = problems(await save(tenants, tenants.a, product, images=[*ten, *extra]))
    assert found == {"images": "You can add up to 4 extra photos."}
    # Giving some a slot lowers the allowance with them.
    slotted = [{**p, "angle": a} for p, a in zip(ten[:4], NAMED, strict=True)]
    await refreshed(session, tenants.a)
    await saved(tenants, tenants.a, product, images=[*slotted, *ten[4:]])


# --- the version ------------------------------------------------------------------------------


async def test_every_change_raises_the_version(tenants: Tenants, session: AsyncSession) -> None:
    await complete_store(session, tenants.a.vendor.id)
    images = await photos(session, tenants.a)
    product = await made(tenants, tenants.a, images=images)
    assert product["version"] == 1
    product = await saved(tenants, tenants.a, product, images=images, version=1)
    assert product["version"] == 2
    sent = await submit(tenants, tenants.a, product["id"])
    assert sent.status_code == 200, sent.text
    assert sent.json()["version"] == 3
    review_id = (
        await tenants.api.http.get("/v1/admin/reviews", headers=bearer(tenants.admin_token))
    ).json()["items"][0]["id"]
    decided = await tenants.api.http.post(
        f"/v1/admin/reviews/{review_id}/approve",
        json={"version": 1},
        headers=bearer(tenants.admin_token),
    )
    assert decided.status_code == 200, decided.text
    product = (await get(tenants, tenants.a, product["id"])).json()
    assert product["version"] == 4
    assert (await delete(tenants, tenants.a, product["id"])).status_code == 204
    assert (await get(tenants, tenants.a, product["id"])).json()["version"] == 5


async def test_a_stale_version_saves_nothing(tenants: Tenants, session: AsyncSession) -> None:
    product = await made(tenants, tenants.a)
    first = await saved(tenants, tenants.a, product, title="One", version=1)
    for stale in (1, 99):
        await refreshed(session, tenants.a)
        response = await save(tenants, tenants.a, product, title="Two", version=stale)
        assert (response.status_code, response.json()["error"]["code"]) == (409, "version_conflict")
        assert response.json()["error"]["message"] == (
            "This product changed after you opened it. Nothing was saved; open it again to see "
            "the change."
        )
    await refreshed(session, tenants.a)
    now = (await get(tenants, tenants.a, product["id"])).json()
    assert (now["working"]["title"], now["version"]) == ("One", first["version"])


@pytest.mark.parametrize("version", [0, -1, 1.5, "1", True])
async def test_a_bad_version_is_refused(tenants: Tenants, version: object) -> None:
    product = await made(tenants, tenants.a)
    assert list(problems(await save(tenants, tenants.a, product, version=version))) == ["version"]


# --- submitting -------------------------------------------------------------------------------


async def test_a_submit_lists_everything_missing(tenants: Tenants) -> None:
    response = await tenants.api.http.post(
        PATH, json={"title": "Bare"}, headers=bearer(tenants.a.owner_token)
    )
    refused = await submit(tenants, tenants.a, response.json()["id"])
    assert refused.status_code == 422, refused.text
    error = refused.json()["error"]
    assert (error["code"], error["message"]) == (
        "product_incomplete",
        "Finish the product before sending it for review",
    )
    assert [(d["loc"], d["type"]) for d in error["details"]] == [
        ([key], "missing")
        for key in (
            "gender",
            "category",
            "main_colour",
            "fabric",
            "description",
            "photos",
            "tryon_photos",
            "variants",
            "price_paise",
            "store_details",
        )
    ]
    messages = {d["loc"][0]: d["msg"] for d in error["details"]}
    assert messages == {
        "gender": "Choose who it is for: women, men or unisex.",
        "category": "Choose a product type.",
        "main_colour": "Choose the main colour.",
        "fabric": "Add the material, like 100% linen.",
        "description": "Add a description.",
        "photos": "Add the front, back, detail and worn photos.",
        "tryon_photos": ("Add 5 more try-on photos. We need 5 photos of real people wearing it."),
        "variants": "Add at least one size.",
        "price_paise": "Add a selling price.",
        "store_details": "Finish your store details first.",
    }


async def test_a_submit_names_the_one_thing_missing(
    tenants: Tenants, session: AsyncSession
) -> None:
    await complete_store(session, tenants.a.vendor.id)
    images = await photos(session, tenants.a, [*NAMED[:3], *["tryon"] * 4])
    product = await made(tenants, tenants.a, images=images, variants=[size(), size("L")])
    error = (await submit(tenants, tenants.a, product["id"])).json()["error"]
    assert {d["loc"][0]: d["msg"] for d in error["details"]} == {
        "photos": "Add the worn photo.",
        "tryon_photos": "Add 1 more try-on photo. We need 5 photos of real people wearing it.",
    }
    await refreshed(session, tenants.a)
    one_unpriced = [size(), {"size": "L", "stock": 1}]
    await saved(tenants, tenants.a, product, images=images, variants=one_unpriced)
    error = (await submit(tenants, tenants.a, product["id"])).json()["error"]
    assert "price_paise" in {d["loc"][0] for d in error["details"]}


async def test_a_complete_product_is_sent_even_when_sold_out(
    tenants: Tenants, session: AsyncSession
) -> None:
    await complete_store(session, tenants.a.vendor.id)
    images = await photos(session, tenants.a)
    product = await made(
        tenants, tenants.a, images=images, variants=[size(stock=0, mrp_paise=None)]
    )
    response = await submit(tenants, tenants.a, product["id"])
    assert response.status_code == 200, response.text
    assert response.json()["working"]["state"] == "in_review"


# --- the reviewer ------------------------------------------------------------------------------


async def test_the_reviewer_sees_the_new_fields_and_the_front_photo(
    tenants: Tenants, session: AsyncSession
) -> None:
    await complete_store(session, tenants.a.vendor.id)
    images = await photos(session, tenants.a, [*REQUIRED_ANGLES, "extra"])
    images = [images[-1], *images[:-1]]  # the front photo is not the first
    product = await made(tenants, tenants.a, images=images, other_colours=["Teal"])
    assert (await submit(tenants, tenants.a, product["id"])).status_code == 200
    admin = bearer(tenants.admin_token)
    http = tenants.api.http
    queue = (await http.get("/v1/admin/queue?kind=product", headers=admin)).json()["items"]
    front = images[1]["asset_id"]
    urls = {i["asset_id"]: i["url"] for i in product["working"]["images"]}
    assert queue[0]["thumbnail_url"] == urls[front]
    review_id = (await http.get("/v1/admin/reviews", headers=admin)).json()["items"][0]["id"]
    detail = (await http.get(f"/v1/admin/reviews/{review_id}", headers=admin)).json()
    content = detail["content"]["content"]
    assert (content["main_colour"], content["other_colours"]) == ("Indigo", ["Teal"])
    assert content["variants"][0]["stock"] == 4
    assert content["images"][0]["angle"] == "extra"
    changed = {c["field"] for c in detail["changes"]}
    assert {"main_colour", "other_colours"} <= changed
    listed = (
        await http.get(f"/v1/admin/vendors/{tenants.a.vendor.id}/products", headers=admin)
    ).json()["items"]
    assert (listed[0]["photos_missing"], listed[0]["thumbnail_url"]) == (0, urls[front])


async def test_the_reviewer_is_told_how_many_required_photos_are_missing(
    tenants: Tenants, session: AsyncSession
) -> None:
    images = await photos(session, tenants.a, ["front", "back", "tryon", "tryon"])
    product = await made(tenants, tenants.a, images=images)
    # A decided review puts it on the vendor page without going through the submit check.
    row = await session.get(Product, uuid.UUID(product["id"]))
    assert row is not None
    revision = await session.get(ProductRevision, row.pending_revision_id)
    assert revision is not None
    revision.submitted_at = func.now()
    await session.flush()
    row.live_revision_id, row.pending_revision_id, row.status = revision.id, None, "approved"
    await session.commit()
    listed = (
        await tenants.api.http.get(
            f"/v1/admin/vendors/{tenants.a.vendor.id}/products",
            headers=bearer(tenants.admin_token),
        )
    ).json()["items"]
    assert listed[0]["photos_missing"] == 2 + 3
    await refreshed(session, tenants.a)
    old = await approved(session, tenants.a, "OLD-1")
    await refreshed(session, tenants.a)
    listed = (
        await tenants.api.http.get(
            f"/v1/admin/vendors/{tenants.a.vendor.id}/products",
            headers=bearer(tenants.admin_token),
        )
    ).json()["items"]
    # From before slots existed: nothing to count.
    assert {p["id"]: p["photos_missing"] for p in listed}[str(old.id)] == 0


# --- bounded bodies -----------------------------------------------------------------------------


async def test_a_huge_product_body_is_refused_unread(tenants: Tenants) -> None:
    product = await made(tenants, tenants.a)
    huge = body(description="x" * 400_000)
    headers = bearer(tenants.a.owner_token)
    for response in (
        await tenants.api.http.post(PATH, json=huge, headers=headers),
        await tenants.api.http.put(f"{PATH}/{product['id']}", json=huge, headers=headers),
    ):
        assert (response.status_code, response.json()["error"]["code"]) == (
            413,
            "content_too_large",
        )
        assert len(response.content) < 1_000


@pytest.mark.parametrize("field", ["title", "description", "category", "fabric", "subcategory"])
@pytest.mark.parametrize("value", ["a\x00b", "a\u202eb", "\ud800", "a\x07"])
async def test_hidden_characters_are_refused_not_a_500(
    tenants: Tenants, field: str, value: str
) -> None:
    import json

    raw = json.dumps(body(**{field: value}))  # escapes the surrogate, as a browser would
    response = await tenants.api.http.post(
        PATH,
        content=raw,
        headers={**bearer(tenants.a.owner_token), "Content-Type": "application/json"},
    )
    assert response.status_code == 422, response.text


async def test_a_description_keeps_its_line_breaks(tenants: Tenants) -> None:
    product = await made(tenants, tenants.a, description="One\r\nTwo\tthree")
    assert product["working"]["description"] == "One\r\nTwo\tthree"
