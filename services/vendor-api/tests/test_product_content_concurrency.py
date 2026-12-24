"""Two requests on one product at once (#288): real connections and commits on the seller app's
database login, so the requests race in the database as they do in production."""

import asyncio
import uuid
from collections.abc import AsyncIterator, Callable
from datetime import UTC, datetime
from typing import Any

import httpx
import pytest
from factories import make_asset
from fakeredis import FakeAsyncRedis
from import_files import product_csv, product_row
from product_content import REQUIRED_ANGLES, complete_store
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, create_async_engine
from sqlalchemy.pool import NullPool
from support import SELLER_ROLE

from vendor_api.app import create_seller_app
from vendor_api.core.settings import Settings
from vendor_api.db.models import AssetKind, Vendor, VendorUser, VendorUserRole
from vendor_api.db.session import async_url, get_session

PATH = "/v1/vendor/products"


class Shop:
    """One committed vendor with its owner's token, and the API over its own connections."""

    def __init__(
        self,
        engine: AsyncEngine,
        http: httpx.AsyncClient,
        vendor_id: uuid.UUID,
        headers: dict[str, str],
        assets: list[str],
    ) -> None:
        self.engine = engine
        self.http = http
        self.vendor_id = vendor_id
        self.headers = headers
        self.assets = assets

    def body(self, title: str = "Kurta", **changes: Any) -> dict[str, Any]:
        return {
            "title": title,
            "description": "Cotton.",
            "category": "kurtas",
            "gender": "women",
            "fabric": "cotton",
            "main_colour": "Indigo",
            "variants": [{"size": "M", "price_paise": 99_900, "stock": 2}],
            "images": [
                {"asset_id": asset, "angle": angle}
                for asset, angle in zip(self.assets, REQUIRED_ANGLES, strict=True)
            ],
            **changes,
        }

    async def create(self, **changes: Any) -> dict[str, Any]:
        response = await self.http.post(PATH, json=self.body(**changes), headers=self.headers)
        assert response.status_code == 201, response.text
        return dict(response.json())

    async def put(self, product_id: str, **body: Any) -> httpx.Response:
        return await self.http.put(f"{PATH}/{product_id}", json=body, headers=self.headers)

    async def get(self, product_id: str) -> dict[str, Any]:
        response = await self.http.get(f"{PATH}/{product_id}", headers=self.headers)
        assert response.status_code == 200, response.text
        return dict(response.json())

    async def submit(self, product_id: str) -> httpx.Response:
        return await self.http.post(f"{PATH}/{product_id}/submit", headers=self.headers)

    async def scalar(self, query: str, **values: Any) -> Any:
        async with self.engine.connect() as connection:
            return await connection.scalar(text(query), values)


@pytest.fixture
def api_settings(settings: Settings, override: Callable[..., Settings]) -> Settings:
    return override(settings, jwt_issuer="https://vendor-api.test")


@pytest.fixture
async def shop(api_settings: Settings, migrated_db: str) -> AsyncIterator[Shop]:
    engine = create_async_engine(async_url(migrated_db), poolclass=NullPool)
    redis = FakeAsyncRedis()
    app = create_seller_app(api_settings, readiness_checks={}, redis=redis)

    async def own_session() -> AsyncIterator[AsyncSession]:
        async with AsyncSession(engine, expire_on_commit=False) as db:
            await db.execute(text(f"SET ROLE {SELLER_ROLE}"))
            try:
                yield db
            finally:
                await db.rollback()
                await db.execute(text("RESET ROLE"))

    app.dependency_overrides[get_session] = own_session
    tag = uuid.uuid4().hex[:10]
    async with AsyncSession(engine, expire_on_commit=False) as db:
        vendor = Vendor(
            name="Race",
            slug=f"race-{tag}",
            email=f"owner-{tag}@race.test",
            phone="+911234567890",
            contact_name="Owner",
            product_type="apparel",
            price_min_paise=10_000,
            price_max_paise=90_000,
        )
        db.add(vendor)
        await db.flush()
        owner = VendorUser(
            vendor_id=vendor.id,
            email=f"owner-{tag}@race.test",
            password_hash="x",
            role=VendorUserRole.OWNER,
            status="active",
            email_verified_at=datetime.now(UTC),
        )
        db.add(owner)
        await db.flush()
        assets = [
            make_asset(vendor, owner, public_id=f"shazlo/{tag}/{n}", kind=AssetKind.PRODUCT_IMAGE)
            for n in range(len(REQUIRED_ANGLES))
        ]
        db.add_all(assets)
        await db.commit()
        await complete_store(db, vendor.id)
        token = app.state.vendor_tokens.issue(
            user_id=owner.id, vendor_id=vendor.id, role=VendorUserRole.OWNER
        ).token
        vendor_id, asset_ids = vendor.id, [str(a.id) for a in assets]
    try:
        transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
        async with httpx.AsyncClient(transport=transport, base_url="https://vendors.test") as http:
            yield Shop(engine, http, vendor_id, {"Authorization": f"Bearer {token}"}, asset_ids)
    finally:
        async with engine.begin() as connection:
            # Submitted revisions and reviews are protected by trigger.
            await connection.execute(text("SET LOCAL session_replication_role = replica"))
            of_vendor = {"v": vendor_id}
            for statement in (
                "DELETE FROM review_events WHERE review_id IN "
                "(SELECT id FROM reviews WHERE vendor_id = :v)",
                "DELETE FROM reviews WHERE vendor_id = :v",
                "DELETE FROM product_images WHERE vendor_id = :v",
                "DELETE FROM product_revision_variants WHERE product_id IN "
                "(SELECT id FROM products WHERE vendor_id = :v)",
                "DELETE FROM product_revisions WHERE product_id IN "
                "(SELECT id FROM products WHERE vendor_id = :v)",
                "DELETE FROM product_variants WHERE vendor_id = :v",
                "DELETE FROM products WHERE vendor_id = :v",
                "DELETE FROM assets WHERE vendor_id = :v",
                "DELETE FROM store_details WHERE vendor_id = :v",
                "DELETE FROM vendor_users WHERE vendor_id = :v",
                "DELETE FROM vendors WHERE id = :v",
            ):
                await connection.execute(text(statement), of_vendor)
        await engine.dispose()
        await redis.aclose()


def code_of(response: httpx.Response) -> str:
    return str(response.json()["error"]["code"])


async def test_two_saves_of_one_version_store_one_and_refuse_the_other(shop: Shop) -> None:
    for round_number in range(5):
        created = await shop.create(title=f"Start {round_number}")
        first = shop.body("First tab", version=1, main_colour="Red", images=shop.body()["images"])
        second = shop.body(
            "Second tab",
            version=1,
            main_colour="Blue",
            images=list(reversed(shop.body()["images"]))[:3],
            variants=[{"size": "L", "price_paise": 50_000, "stock": 7}],
        )
        answers = await asyncio.gather(
            shop.put(created["id"], **first), shop.put(created["id"], **second)
        )
        assert sorted(a.status_code for a in answers) == [200, 409], [a.text for a in answers]
        won, lost = sorted(answers, key=lambda a: a.status_code)
        assert code_of(lost) == "version_conflict"
        stored = await shop.get(created["id"])
        assert stored == won.json()  # all of the winner's, none of the other's
        assert stored["version"] == 2


async def test_saves_without_a_version_still_leave_one_whole_product(shop: Shop) -> None:
    created = await shop.create()
    bodies = [
        shop.body(f"Tab {size}", variants=[{"size": size, "price_paise": 1000}])
        for size in ("S", "L", "XL", "XXL")
    ]
    answers = await asyncio.gather(*(shop.put(created["id"], **body) for body in bodies))
    assert [a.status_code for a in answers] == [200] * 4, [a.text for a in answers]
    stored = await shop.get(created["id"])
    assert stored["version"] == 5
    (item,) = stored["working"]["variants"]
    assert stored["working"]["title"] == f"Tab {item['size']}"
    assert len(stored["working"]["images"]) == 9


async def test_a_save_replayed_after_a_timeout_changes_nothing(shop: Shop) -> None:
    created = await shop.create()
    body = shop.body("Saved once", version=1, variants=[{"size": "L", "price_paise": 1000}])
    saved = await shop.put(created["id"], **body)
    replayed = await shop.put(created["id"], **body)
    assert (saved.status_code, replayed.status_code) == (200, 409)
    assert await shop.get(created["id"]) == saved.json()
    # Without a version the replay is applied again, and the made codes stay the same.
    del body["version"]
    again = (await shop.put(created["id"], **body)).json()
    assert [v["sku"] for v in again["working"]["variants"]] == [
        v["sku"] for v in saved.json()["working"]["variants"]
    ]


async def test_a_submit_while_another_tab_saves_sends_one_whole_version(shop: Shop) -> None:
    for round_number in range(6):
        created = await shop.create(title=f"Start {round_number}")
        save = shop.put(created["id"], **shop.body("Edited", version=1))
        send = shop.submit(created["id"])
        pair = [save, send] if round_number % 2 else [send, save]
        answers = await asyncio.gather(*pair)
        saved, sent = answers if round_number % 2 else answers[::-1]
        assert sent.status_code == 200, sent.text
        stored = await shop.get(created["id"])
        assert stored["status"] == "pending_review"
        assert len(stored["working"]["images"]) == 9
        if saved.status_code == 200:  # saved first: that is what went to review
            assert (stored["working"]["title"], stored["version"]) == ("Edited", 3)
        else:  # sent first: nothing was saved over what the reviewer sees
            assert code_of(saved) in ("product_in_review", "version_conflict")
            assert stored["working"]["title"] == f"Start {round_number}"
        assert (
            await shop.scalar(
                "SELECT count(*) FROM reviews WHERE product_revision_id = :r",
                r=uuid.UUID(stored["working"]["id"]),
            )
            == 1
        )


async def test_a_submit_never_sends_a_save_that_removed_what_it_needs(shop: Shop) -> None:
    for _ in range(6):
        created = await shop.create()
        sent, saved = await asyncio.gather(
            shop.submit(created["id"]),
            shop.put(created["id"], **shop.body("Stripped", images=[])),
        )
        stored = await shop.get(created["id"])
        if sent.status_code == 200:
            assert code_of(saved) == "product_in_review"
            assert len(stored["working"]["images"]) == 9
        else:
            assert (saved.status_code, code_of(sent)) == (200, "product_incomplete")
            assert stored["status"] == "draft"


async def test_an_archive_during_a_save_ends_archived(shop: Shop) -> None:
    for round_number in range(6):
        created = await shop.create()
        assert (await shop.submit(created["id"])).status_code == 200
        async with shop.engine.begin() as connection:  # a rejection, so it can be edited
            await connection.execute(text("SET LOCAL session_replication_role = replica"))
            await connection.execute(
                text(
                    "UPDATE reviews SET status = 'rejected', reviewer_id = gen_random_uuid(), "
                    "decided_at = now(), reason = 'no' WHERE vendor_id = :v AND "
                    "status = 'pending'"
                ),
                {"v": shop.vendor_id},
            )
            await connection.execute(
                text("UPDATE products SET status = 'rejected' WHERE id = :p"),
                {"p": uuid.UUID(created["id"])},
            )
        save = shop.put(created["id"], **shop.body("Edited"))
        archive = shop.http.delete(f"{PATH}/{created['id']}", headers=shop.headers)
        pair = [save, archive] if round_number % 2 else [archive, save]
        answers = await asyncio.gather(*pair)
        saved, archived = answers if round_number % 2 else answers[::-1]
        assert archived.status_code == 204, archived.text
        assert saved.status_code == 200 or code_of(saved) == "product_archived", saved.text
        assert (await shop.get(created["id"]))["status"] == "archived"


async def test_products_created_at_once_get_different_codes(shop: Shop) -> None:
    answers = await asyncio.gather(*(shop.create() for _ in range(8)))
    codes = [a["sku"] for a in answers] + [
        v["sku"] for a in answers for v in a["working"]["variants"]
    ]
    assert len({c.lower() for c in codes}) == 16


async def test_a_made_code_that_is_already_used_is_made_again(
    shop: Shop, monkeypatch: pytest.MonkeyPatch
) -> None:
    hexes = iter(["aaaaaaaa", "aaaaaaaa", "bbbbbbbb"])
    monkeypatch.setattr("vendor_api.services.products.secrets.token_hex", lambda _: next(hexes))
    assert (await shop.create())["sku"] == "P-AAAAAAAA"
    assert (await shop.create())["sku"] == "P-BBBBBBBB"
    assert (
        await shop.scalar("SELECT count(*) FROM products WHERE vendor_id = :v", v=shop.vendor_id)
        == 2
    )


async def test_two_saves_of_a_live_product_make_one_pending_revision(shop: Shop) -> None:
    created = await shop.create()
    async with shop.engine.begin() as connection:  # an approval
        await connection.execute(text("SET LOCAL session_replication_role = replica"))
        await connection.execute(
            text("UPDATE product_revisions SET submitted_at = now() WHERE product_id = :p"),
            {"p": uuid.UUID(created["id"])},
        )
        await connection.execute(
            text(
                "UPDATE products SET status = 'approved', live_revision_id = pending_revision_id, "
                "pending_revision_id = NULL WHERE id = :p"
            ),
            {"p": uuid.UUID(created["id"])},
        )
    answers = await asyncio.gather(
        shop.put(created["id"], **shop.body("One", version=1)),
        shop.put(created["id"], **shop.body("Two", version=1)),
    )
    assert sorted(a.status_code for a in answers) == [200, 409], [a.text for a in answers]
    assert (
        await shop.scalar(
            "SELECT count(*) FROM product_revisions WHERE product_id = :p",
            p=uuid.UUID(created["id"]),
        )
        == 2
    )


# --- Imports (#288) -------------------------------------------------------------------------


async def import_file(shop: Shop, data: bytes) -> dict[str, Any]:
    response = await shop.http.post(
        f"{PATH}/import", content=data, headers={**shop.headers, "Content-Type": "text/csv"}
    )
    assert response.status_code == 200, response.text
    return dict(response.json())


async def test_two_imports_of_one_file_at_once_make_each_product_once(shop: Shop) -> None:
    data = product_csv([product_row(product_name=f"Shirt {i}") for i in range(30)])
    both = await asyncio.gather(import_file(shop, data), import_file(shop, data))
    assert sorted(r["summary"]["created"] for r in both) == [0, 30]
    assert sorted(r["summary"]["unchanged"] for r in both) == [0, 30]
    count = "SELECT count(*) FROM products WHERE vendor_id = :v"
    assert await shop.scalar(count, v=shop.vendor_id) == 30
