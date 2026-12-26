"""What waits (a slow upload, an import waiting for its turn, a silent Redis) on the app's own
connection pool: the other tests share one session, which would hide the connections it holds."""

import asyncio
import uuid
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass

import httpx
import pytest
from fakeredis import FakeAsyncRedis
from fastapi import FastAPI
from import_files import product_csv, product_row
from redis.asyncio import Redis
from shazlo_security.asgi import STREAMED_BODY_SECONDS
from shazlo_security.rate_limit import RateLimitGuard, RedisRateLimiter
from sqlalchemy import delete, insert, text, update
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker
from sqlalchemy.pool import QueuePool
from support import make_account

from vendor_api.api import deps, product_import
from vendor_api.app import create_seller_app
from vendor_api.core.errors import ApiError
from vendor_api.core.security import RATE_LIMIT_KEY_PREFIX, rate_limit_config
from vendor_api.core.settings import Settings
from vendor_api.db.models import (
    Product,
    ProductRevision,
    ProductVariant,
    StoreDetails,
    Vendor,
    VendorStatus,
    VendorUser,
    VendorUserRole,
)
from vendor_api.db.session import create_engine, create_sessionmaker
from vendor_api.services import product_import as importing

URL = "/v1/vendor/products/import?mode=validate"
FILE = product_csv([product_row()])


@dataclass
class Seller:
    """A committed vendor and its owner, and the API on a real pool."""

    app: FastAPI
    http: httpx.AsyncClient
    engine: AsyncEngine
    sessions: async_sessionmaker[AsyncSession]
    vendor_id: uuid.UUID
    user_id: uuid.UUID
    token: str

    @property
    def held(self) -> int:
        pool = self.engine.pool
        assert isinstance(pool, QueuePool)
        return pool.checkedout()

    async def me(self) -> httpx.Response:
        return await self.http.get("/v1/vendor/me", headers=self.headers)

    @property
    def headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.token}"}


class SlowFile:
    """The file in two parts: the second waits until `send` is set."""

    def __init__(self) -> None:
        self.waiting, self.send = asyncio.Event(), asyncio.Event()

    async def __aiter__(self) -> AsyncIterator[bytes]:
        yield FILE[:10]
        self.waiting.set()
        await self.send.wait()
        yield FILE[10:]

    def upload(self, seller: Seller) -> asyncio.Task[httpx.Response]:
        headers = {**seller.headers, "Content-Type": "text/csv"}
        return asyncio.create_task(seller.http.post(URL, content=aiter(self), headers=headers))


@pytest.fixture
async def seller(
    migrated_db: str, settings: Settings, override: Callable[..., Settings]
) -> AsyncIterator[Seller]:
    app = create_seller_app(
        override(settings, rate_limit_bulk_import_vendor="100/60"),
        readiness_checks={},
        redis=FakeAsyncRedis(),
    )
    engine = create_engine(migrated_db)
    sessions = app.state.sessionmaker = create_sessionmaker(engine)
    async with sessions() as db:
        account = await make_account(
            db, app.state.passwords, email=f"{uuid.uuid4().hex}@slow.test", password_hash="x"
        )
        vendor_id, user_id = account.vendor.id, account.user.id
        await db.execute(
            insert(StoreDetails).values(
                vendor_id=vendor_id,
                payout_method="upi",
                payout_upi_masked="me•••@okaxis",
                payout_secret=b"x" * 40,
                payout_key_id="k1",
            )
        )
        await db.commit()
    token = app.state.vendor_tokens.issue(
        user_id=user_id, vendor_id=vendor_id, role=VendorUserRole.OWNER
    ).token
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="https://vendor-api.test"
        ) as http:
            yield Seller(app, http, engine, sessions, vendor_id, user_id, token)
    finally:
        async with sessions() as db:
            # The products an import made; a product and its revision point at each other.
            await db.execute(
                update(Product)
                .values(pending_revision_id=None)
                .where(Product.vendor_id == vendor_id)
            )
            for model in (ProductRevision, ProductVariant, Product):
                await db.execute(delete(model).where(model.vendor_id == vendor_id))
            await db.execute(delete(StoreDetails).where(StoreDetails.vendor_id == vendor_id))
            await db.execute(delete(VendorUser).where(VendorUser.id == user_id))
            await db.execute(delete(Vendor).where(Vendor.id == vendor_id))
            await db.commit()
        await engine.dispose()


async def test_uploads_on_their_way_hold_no_database_connection(seller: Seller) -> None:
    pool = seller.engine.pool
    assert isinstance(pool, QueuePool)
    files = [SlowFile() for _ in range(pool.size() + 11)]  # more than the pool and its overflow
    uploads = [file.upload(seller) for file in files]
    try:
        async with asyncio.timeout(20):
            await asyncio.gather(*(file.waiting.wait() for file in files))
            assert seller.held == 0
            assert (await seller.me()).status_code == 200
    finally:
        for file in files:
            file.send.set()
        answers = await asyncio.gather(*uploads, return_exceptions=True)
    for answer in answers:
        assert isinstance(answer, httpx.Response)
        assert (answer.status_code, answer.json()["summary"]["valid"]) == (200, 1), answer.text


async def test_reading_the_file_holds_no_database_connection(
    seller: Seller, monkeypatch: pytest.MonkeyPatch
) -> None:
    held: list[int] = []

    async def run(*_: object, **__: object) -> None:
        held.append(seller.held)
        raise ApiError(422, "invalid_file", "stop here")

    monkeypatch.setattr("vendor_api.services.product_import.ProductImportService.run", run)
    file = SlowFile()
    file.send.set()
    assert (await file.upload(seller)).status_code == 422
    assert held == [0]


async def test_a_file_that_does_not_arrive_in_time_is_a_408(
    seller: Seller, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(product_import, "READ_SECONDS", 0.2)
    async with asyncio.timeout(20):
        response = await SlowFile().upload(seller)
    assert response.status_code == 408
    assert response.json()["error"]["code"] == "upload_timeout"
    assert seller.held == 0


def test_the_routes_own_time_limit_ends_before_the_middlewares() -> None:
    # The middleware's clock starts first, before the caller is checked: with equal limits its
    # request_timeout always won, and upload_timeout (which the portal explains) was never sent.
    assert product_import.READ_SECONDS <= STREAMED_BODY_SECONDS - 10


@pytest.mark.parametrize("change", ["user", "vendor"])
async def test_access_that_ends_while_the_file_arrives_ends_the_import(
    seller: Seller, change: str
) -> None:
    file = SlowFile()
    upload = file.upload(seller)
    async with asyncio.timeout(20):
        await file.waiting.wait()
        async with seller.sessions() as db:
            if change == "user":
                await db.execute(
                    update(VendorUser)
                    .where(VendorUser.id == seller.user_id)
                    .values(status="disabled")
                )
            else:
                await db.execute(
                    update(Vendor)
                    .where(Vendor.id == seller.vendor_id)
                    .values(status=VendorStatus.SUSPENDED)
                )
            await db.commit()
        file.send.set()
        response = await upload
    assert response.status_code == (401 if change == "user" else 403)


@asynccontextmanager
async def another_import(seller: Seller) -> AsyncIterator[None]:
    """An import of the same vendor that is still being saved, on another process."""
    async with seller.sessions() as db:
        await db.execute(
            text("SELECT pg_advisory_xact_lock(hashtextextended(:key, 0))"),
            {"key": f"product-import:{seller.vendor_id}"},
        )
        yield


def import_now(seller: Seller) -> asyncio.Task[httpx.Response]:
    headers = {**seller.headers, "Content-Type": "text/csv"}
    url = "/v1/vendor/products/import?mode=import"
    return asyncio.create_task(seller.http.post(url, content=FILE, headers=headers))


async def test_imports_waiting_for_their_turn_leave_the_pool_free(seller: Seller) -> None:
    pool = seller.engine.pool
    assert isinstance(pool, QueuePool)
    held: list[int] = []
    async with asyncio.timeout(60):
        async with another_import(seller):  # holds one connection itself
            uploads = [import_now(seller) for _ in range(pool.size() + 11)]
            for _ in range(40):
                await asyncio.sleep(0.05)
                held.append(seller.held - 1)
            assert (await seller.me()).status_code == 200
            assert not any(upload.done() for upload in uploads)
        answers = await asyncio.gather(*uploads)
    # The requests' own first checks also use the pool for a moment, before the queue forms.
    assert max(held[-20:]) <= importing.WRITERS
    assert [answer.status_code for answer in answers] == [200] * len(uploads)
    # One after the other: the first made the product, and the rest saw it.
    assert sum(answer.json()["summary"]["created"] for answer in answers) == 1
    assert sum(answer.json()["summary"]["unchanged"] for answer in answers) == len(uploads) - 1
    assert seller.held == 0


async def test_an_import_whose_turn_does_not_come_is_a_409(
    seller: Seller, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(importing, "TURN_SECONDS", 0.3)
    async with asyncio.timeout(20), another_import(seller):
        response = await import_now(seller)
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "import_in_progress"
    assert (await import_now(seller)).json()["summary"]["created"] == 1


async def test_only_a_few_imports_write_at_once(
    seller: Seller, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(importing, "TURN_SECONDS", 0.3)
    writers = seller.app.state.product_import._writers
    for _ in range(importing.WRITERS):  # other vendors' imports
        await asyncio.wait_for(writers.acquire(), 1)
    async with asyncio.timeout(20):
        assert (await import_now(seller)).status_code == 409
        for _ in range(importing.WRITERS):
            writers.release()
        assert (await import_now(seller)).status_code == 200
    assert not writers.locked()


async def test_access_that_ends_while_an_import_waits_for_its_turn_ends_it(seller: Seller) -> None:
    async with asyncio.timeout(20):
        async with another_import(seller):
            upload = import_now(seller)
            await asyncio.sleep(1)
            async with seller.sessions() as db:
                await db.execute(
                    update(Vendor)
                    .where(Vendor.id == seller.vendor_id)
                    .values(status=VendorStatus.SUSPENDED)
                )
                await db.commit()
            assert not upload.done()
        assert (await upload).status_code == 403


@pytest.fixture
async def silent_redis(seller: Seller) -> AsyncIterator[None]:
    """A Redis that takes connections and never answers."""
    stop = asyncio.Event()

    async def ignore(_: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        await stop.wait()
        writer.close()

    server = await asyncio.start_server(ignore, "127.0.0.1", 0)
    client = Redis.from_url(f"redis://127.0.0.1:{server.sockets[0].getsockname()[1]}")
    seller.app.state.rate_limits = RateLimitGuard(
        RedisRateLimiter(client, RATE_LIMIT_KEY_PREFIX),
        rate_limit_config(seller.app.state.settings),
    )
    try:
        yield
    finally:
        stop.set()
        server.close()
        await client.aclose()


@pytest.mark.usefixtures("silent_redis")
async def test_saves_go_on_and_hold_no_connection_while_redis_does_not_answer(
    seller: Seller, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(deps, "WRITE_LIMIT_SECONDS", 3.0)  # long enough to look at the pool

    async def save() -> int:
        url = "/v1/vendor/size-charts/tops"
        return (
            await seller.http.put(url, json={"measurements": {}}, headers=seller.headers)
        ).status_code

    async with asyncio.timeout(30):
        saves = [asyncio.create_task(save()) for _ in range(30)]
        await asyncio.sleep(1)
        assert seller.held == 0
        assert (await seller.me()).status_code == 200
        assert not any(task.done() for task in saves)
        assert set(await asyncio.gather(*saves)) == {200}


@pytest.mark.usefixtures("silent_redis")
async def test_a_write_limit_that_must_hold_refuses_when_redis_does_not_answer(
    seller: Seller, override: Callable[..., Settings]
) -> None:
    seller.app.state.settings = override(
        seller.app.state.settings, rate_limit_fail_closed=["product_write"]
    )
    response = await seller.http.post(
        "/v1/vendor/products", json={"title": "Kurta"}, headers=seller.headers
    )
    assert response.status_code == 503
    assert response.json()["error"]["code"] == "rate_limiter_unavailable"
