"""A vendor's change of status, or a review decision, against a seller's request and against a
reconciliation or resync: real connections and commits, as in production. Whoever is first, a
suspension goes through and its withdrawal is the last word on every product.
"""

import asyncio
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable, Sequence
from contextlib import asynccontextmanager
from datetime import datetime
from typing import Any

import httpx
import pytest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession
from support import ADMIN_ID, ADMIN_ROLE, WORKER_ROLE
from test_product_content_concurrency import PATH, Shop, api_settings, shop

from vendor_api.db.models import Vendor
from vendor_api.services.central_events import BuiltEvent
from vendor_api.services.outbox import OutboxWriter
from vendor_api.services.reconciliation import Reconciler, Report, Scope
from vendor_api.services.review_decisions import ReviewDecisionService
from vendor_api.services.vendor_accounts import VendorAccountService, VendorAction

__all__ = ["api_settings", "shop"]  # fixtures

# Long enough for the other side to finish, or to be found waiting for a lock past Postgres's
# deadlock_timeout (1 s): the case in which the suspension used to be the one that was refused.
HEAD_START = 1.3


class NoSessions:
    async def end_sessions_of_vendor(self, db: AsyncSession, vendor_id: uuid.UUID) -> int:
        return 0


def sessions(shop: Shop, role: str) -> Callable[[], Any]:
    @asynccontextmanager
    async def open_session() -> AsyncIterator[AsyncSession]:
        async with AsyncSession(shop.engine, expire_on_commit=False) as db:
            await db.execute(text(f"SET ROLE {role}"))
            try:
                yield db
            finally:
                await db.rollback()
                await db.execute(text("RESET ROLE"))

    return open_session


async def change(shop: Shop, action: VendorAction, writer: OutboxWriter | None = None) -> None:
    accounts = VendorAccountService(NoSessions(), events=writer or OutboxWriter(True))
    async with sessions(shop, ADMIN_ROLE)() as db:
        await accounts.change_status(db, shop.vendor_id, ADMIN_ID, action, "Counterfeit goods")


@pytest.fixture
async def live(shop: Shop) -> AsyncIterator[str]:
    """A live product of an approved vendor."""
    await change(shop, VendorAction.APPROVE)
    product_id = str((await shop.create())["id"])
    assert (await shop.submit(product_id)).status_code == 200
    review = await shop.scalar("SELECT id FROM reviews WHERE vendor_id = :v", v=shop.vendor_id)
    decisions = ReviewDecisionService(hooks=[OutboxWriter(True).on_decision])
    async with sessions(shop, ADMIN_ROLE)() as db:
        await decisions.approve(db, review, ADMIN_ID, 1)
    try:
        yield product_id
    finally:
        async with shop.engine.begin() as connection:
            await connection.execute(text("SET LOCAL session_replication_role = replica"))
            for statement in (
                "DELETE FROM outbox_events WHERE vendor_id = :v",
                "DELETE FROM vendor_status_events WHERE vendor_id = :v",
                "DELETE FROM vendor_change_events WHERE vendor_id = :v",
            ):
                await connection.execute(text(statement), {"v": shop.vendor_id})


async def last_event(shop: Shop, product_id: str) -> str | None:
    kind = await shop.scalar(
        "SELECT event_type FROM outbox_events WHERE aggregate_id = CAST(:p AS uuid) "
        "ORDER BY version DESC LIMIT 1",
        p=product_id,
    )
    return None if kind is None else str(kind)


async def status_of(shop: Shop) -> str:
    return str(await shop.scalar("SELECT status FROM vendors WHERE id = :v", v=shop.vendor_id))


async def archive(shop: Shop, product_id: str) -> httpx.Response:
    return await shop.http.delete(f"{PATH}/{product_id}", headers=shop.headers)


# --- Against a seller's request ------------------------------------------------------------------


class SlowFanOut(OutboxWriter):
    """Holds the vendor's lock for a while before it hides anything, as a big catalog does."""

    def __init__(self, seller: Callable[[], Awaitable[httpx.Response]]) -> None:
        super().__init__(True)
        self._seller = seller
        self.request: asyncio.Task[httpx.Response] | None = None

    async def vendor_status_changed(
        self,
        db: AsyncSession,
        vendor: Vendor,
        audit_event_id: int,
        status: str,
        reason: str | None,
        at: datetime,
    ) -> None:
        await super().vendor_status_changed(db, vendor, audit_event_id, status, reason, at)
        self.request = asyncio.ensure_future(self._seller())
        await asyncio.wait([self.request], timeout=HEAD_START)


@pytest.mark.parametrize("request_of", ["submit", "archive", "archive an edited one"])
async def test_a_sellers_request_cannot_stop_a_suspension(
    shop: Shop, live: str, request_of: str
) -> None:
    if request_of != "archive":
        assert (await shop.put(live, **shop.body(title="Edited"))).status_code == 200
    writer = SlowFanOut(
        lambda: shop.submit(live) if request_of == "submit" else archive(shop, live)
    )

    await change(shop, VendorAction.SUSPEND, writer)

    assert writer.request is not None
    assert (await writer.request).status_code in (200, 204)
    assert await status_of(shop) == "suspended"
    assert await last_event(shop, live) == "product.unpublished"


class LateFanOut(OutboxWriter):
    """The seller archives after the fan-out read what is shown, and before it writes."""

    def __init__(self, seller: Callable[[], Awaitable[httpx.Response]]) -> None:
        super().__init__(True)
        self._seller = seller
        self.request: asyncio.Task[httpx.Response] | None = None

    async def _latest_per_aggregate(
        self, db: AsyncSession, vendor_id: uuid.UUID
    ) -> list[tuple[str, uuid.UUID, int, str, str | None]]:
        rows = await super()._latest_per_aggregate(db, vendor_id)
        self.request = asyncio.ensure_future(self._seller())
        await asyncio.wait([self.request], timeout=HEAD_START)
        return rows


async def test_an_archive_after_the_fan_out_looked_waits_for_the_suspension(
    shop: Shop, live: str
) -> None:
    writer = LateFanOut(lambda: archive(shop, live))

    await change(shop, VendorAction.SUSPEND, writer)

    assert writer.request is not None
    assert (await writer.request).status_code == 204
    assert await status_of(shop) == "suspended"
    assert await last_event(shop, live) == "product.unpublished"


# --- Against a reconciliation or resync ----------------------------------------------------------


class InterruptedWriter(OutboxWriter):
    """Somebody else changes something between what the job read and what it writes."""

    def __init__(self, other: Callable[[], Awaitable[Any]]) -> None:
        super().__init__(True)
        self._other = other
        self.task: asyncio.Task[Any] | None = None

    async def write_many(
        self, db: AsyncSession, events: Sequence[BuiltEvent], context: dict[str, str]
    ) -> None:
        if self.task is None:
            self.task = asyncio.ensure_future(self._other())
            await asyncio.wait([self.task], timeout=HEAD_START)
        await super().write_many(db, events, context)


async def resync(shop: Shop, product_id: str, other: Callable[[], Awaitable[Any]]) -> Report:
    writer = InterruptedWriter(other)
    job = Reconciler(sessions(shop, WORKER_ROLE), writer, None, pause=0)
    report = await job.resync(Scope(product_id=uuid.UUID(product_id)))
    assert writer.task is not None
    await writer.task
    return report


async def without_events(shop: Shop, product_id: str) -> None:
    """The product as it was published before the outbox existed."""
    async with shop.engine.begin() as connection:
        await connection.execute(text("SET LOCAL session_replication_role = replica"))
        await connection.execute(
            text("DELETE FROM outbox_events WHERE aggregate_id = CAST(:p AS uuid)"),
            {"p": product_id},
        )


async def delivered(shop: Shop) -> None:
    async with shop.engine.begin() as connection:
        await connection.execute(text("SET LOCAL session_replication_role = replica"))
        await connection.execute(
            text("UPDATE outbox_events SET status = 'sent', sent_at = now() WHERE vendor_id = :v"),
            {"v": shop.vendor_id},
        )


@pytest.mark.parametrize("state", ["in step", "edited since", "never sent"])
async def test_a_resync_does_not_show_what_a_suspension_hid_meanwhile(
    shop: Shop, live: str, state: str
) -> None:
    if state == "edited since":  # each save raises the product's version, past its last event
        for title in ("Second", "Third"):
            assert (await shop.put(live, **shop.body(title=title))).status_code == 200
    if state == "never sent":
        await without_events(shop, live)
    await delivered(shop)

    await resync(shop, live, lambda: change(shop, VendorAction.SUSPEND))

    assert await status_of(shop) == "suspended"
    assert await last_event(shop, live) == "product.unpublished"


async def test_a_resync_does_not_show_a_product_archived_meanwhile(shop: Shop, live: str) -> None:
    await without_events(shop, live)

    report = await resync(shop, live, lambda: archive(shop, live))

    # The first try is thrown away, and the second finds nothing to send.
    assert (report.total, report.conflicts) == (0, 0)
    assert await last_event(shop, live) is None


class HalfWritten(OutboxWriter):
    """An admin decides when the job holds the product's row and has not written its event yet."""

    def __init__(self, decide: Callable[[], Awaitable[None]]) -> None:
        super().__init__(True)
        self._decide = decide
        self.decision: asyncio.Task[None] | None = None

    async def _write(
        self, db: AsyncSession, events: Sequence[BuiltEvent], *, context: dict[str, str]
    ) -> None:
        if self.decision is None:
            self.decision = asyncio.ensure_future(self._decide())
            await asyncio.wait([self.decision], timeout=0.3)
        await super()._write(db, events, context=context)


async def test_a_decision_and_a_resync_do_not_deadlock(shop: Shop, live: str) -> None:
    assert (await shop.put(live, **shop.body(title="Edited"))).status_code == 200
    assert (await shop.submit(live)).status_code == 200
    await delivered(shop)
    waiting = "FROM reviews r JOIN product_revisions p ON p.id = r.product_revision_id "
    waiting += "WHERE r.vendor_id = :v AND r.status = 'pending'"
    review = await shop.scalar(f"SELECT r.id {waiting}", v=shop.vendor_id)
    version = await shop.scalar(f"SELECT p.version {waiting}", v=shop.vendor_id)

    async def approve() -> None:
        decisions = ReviewDecisionService(hooks=[OutboxWriter(True).on_decision])
        async with sessions(shop, ADMIN_ROLE)() as db:
            await decisions.approve(db, review, ADMIN_ID, version)

    writer = HalfWritten(approve)
    job = Reconciler(sessions(shop, WORKER_ROLE), writer, None, pause=0)
    report = await job.resync(Scope(product_id=uuid.UUID(live)))

    assert writer.decision is not None
    await writer.decision
    assert (report.total, report.conflicts) == (1, 0)
    title = await shop.scalar(
        "SELECT payload #>> '{title}' FROM outbox_events WHERE aggregate_id = CAST(:p AS uuid) "
        "ORDER BY version DESC LIMIT 1",
        p=live,
    )
    assert title == "Edited"  # the approved edit is the last word
