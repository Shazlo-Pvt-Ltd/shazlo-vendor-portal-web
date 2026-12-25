"""A bulk import whose file arrives slowly, on the app's own connection pool (the other tests share
one session, which would hide what a waiting upload holds)."""

import asyncio
import uuid
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass

import httpx
import pytest
from fakeredis import FakeAsyncRedis
from import_files import product_csv, product_row
from sqlalchemy import delete, insert, update
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker
from sqlalchemy.pool import QueuePool
from support import make_account

from vendor_api.api import product_import
from vendor_api.app import create_seller_app
from vendor_api.core.errors import ApiError
from vendor_api.core.settings import Settings
from vendor_api.db.models import StoreDetails, Vendor, VendorStatus, VendorUser, VendorUserRole
from vendor_api.db.session import create_engine, create_sessionmaker

URL = "/v1/vendor/products/import?mode=validate"
FILE = product_csv([product_row()])


@dataclass
class Seller:
    """A committed vendor and its owner, and the API on a real pool."""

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
            yield Seller(http, engine, sessions, vendor_id, user_id, token)
    finally:
        async with sessions() as db:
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

    async def run(*_: object) -> None:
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
