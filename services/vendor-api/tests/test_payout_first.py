"""Payouts come before the catalogue: no product is added until the owner saved a payout (#426)."""

import httpx
import pytest
from conftest import Tenants
from product_content import complete_store
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from vendor_api.db.models import Product, StoreDetails

PRODUCTS = "/v1/vendor/products"
IMPORT = f"{PRODUCTS}/import"


def bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def refused(response: httpx.Response) -> bool:
    return (response.status_code, response.json()["error"]["code"]) == (409, "payout_required")


async def template(tenants: Tenants, token: str) -> bytes:
    response = await tenants.api.http.get(f"{IMPORT}/template?format=csv", headers=bearer(token))
    assert response.status_code == 200, response.text  # the template never needs a payout
    return response.content


async def total(session: AsyncSession) -> int:
    return await session.scalar(select(func.count()).select_from(Product)) or 0


@pytest.mark.parametrize("who", ["owner_token", "staff_token"])
async def test_nothing_is_added_without_a_payout(
    tenants: Tenants, session: AsyncSession, who: str
) -> None:
    http, token = tenants.api.http, getattr(tenants.a, who)
    sheet = await template(tenants, token)
    assert refused(await http.post(PRODUCTS, json={"title": "Kurta"}, headers=bearer(token)))
    for mode in ("validate", "import", "all_or_nothing"):
        answer = await http.post(
            f"{IMPORT}?mode={mode}",
            content=sheet,
            headers={**bearer(token), "Content-Type": "text/csv"},
        )
        assert refused(answer), mode
    assert await total(session) == 0


async def test_other_store_details_are_not_a_payout_and_neither_is_another_vendors(
    tenants: Tenants, session: AsyncSession
) -> None:
    await complete_store(session, tenants.a.vendor.id)
    await complete_store(session, tenants.b.vendor.id)
    await session.execute(
        update(StoreDetails)
        .where(StoreDetails.vendor_id == tenants.a.vendor.id)
        .values(payout_method=None, payout_upi_masked=None, payout_secret=None, payout_key_id=None)
    )
    await session.commit()
    body = {"title": "Kurta"}
    http = tenants.api.http
    assert refused(await http.post(PRODUCTS, json=body, headers=bearer(tenants.a.owner_token)))
    other = await http.post(PRODUCTS, json=body, headers=bearer(tenants.b.owner_token))
    assert other.status_code == 201, other.text


async def test_saving_the_payout_opens_it_and_old_products_never_needed_one(
    tenants: Tenants, session: AsyncSession
) -> None:
    http, headers = tenants.api.http, bearer(tenants.a.staff_token)
    await complete_store(session, tenants.a.vendor.id)
    made = await http.post(PRODUCTS, json={"title": "Kurta"}, headers=headers)
    assert made.status_code == 201, made.text
    sheet = await template(tenants, tenants.a.staff_token)
    imported = await http.post(
        IMPORT, content=sheet, headers={**headers, "Content-Type": "text/csv"}
    )
    assert imported.status_code == 200, imported.text

    # A vendor from before the rule: products, no payout. Editing them still works.
    await session.execute(
        update(StoreDetails)
        .where(StoreDetails.vendor_id == tenants.a.vendor.id)
        .values(payout_method=None, payout_upi_masked=None, payout_secret=None, payout_key_id=None)
    )
    await session.commit()
    path = f"{PRODUCTS}/{made.json()['id']}"
    edited = await http.put(path, json={"title": "Kurta, long"}, headers=headers)
    assert edited.status_code == 200, edited.text
    assert refused(await http.post(PRODUCTS, json={"title": "Another"}, headers=headers))


async def test_the_refusal_comes_after_sign_in_and_the_bodys_own_rules(tenants: Tenants) -> None:
    http = tenants.api.http
    assert (await http.post(PRODUCTS, json={"title": "Kurta"})).status_code == 401
    bad = await http.post(PRODUCTS, json={}, headers=bearer(tenants.a.owner_token))
    assert bad.status_code == 422
