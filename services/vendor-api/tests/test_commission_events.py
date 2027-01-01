"""`vendor.commission_changed` (#455): every agreed rate reaches the outbox, and can be repaired."""

import asyncio
import uuid
from collections.abc import AsyncIterator, Callable
from datetime import datetime
from typing import Any

import pytest
from conftest import Tenants
from sqlalchemy import select, text, update
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
from sqlalchemy.pool import NullPool
from support import ADMIN_ID, set_vendor_status
from test_commission_api import NOTE, admin, propose
from test_reconciliation import FakeCentral, deliver, reconciler

from vendor_api.cli import _print_resync
from vendor_api.db.models import ActorType, Commission, OutboxEvent, Vendor
from vendor_api.db.session import async_url
from vendor_api.services.central_events import iso, load_commission
from vendor_api.services.commission import CommissionService, Rules, Terms, set_rate
from vendor_api.services.outbox import OutboxWriter
from vendor_api.services.reconciliation import Report, Scope

EVENT = "vendor.commission_changed"


@pytest.fixture
async def tenants(tenants: Tenants, session: AsyncSession) -> Tenants:
    """Vendor A approved: nothing is published for one that is not."""
    await set_vendor_status(session, tenants.a.vendor, "approved")
    return tenants


async def events(session: AsyncSession) -> list[OutboxEvent]:
    rows = await session.scalars(
        select(OutboxEvent)
        .where(OutboxEvent.event_type == EVENT)
        .order_by(OutboxEvent.version)
        .execution_options(populate_existing=True)
    )
    return list(rows)


def rates(rows: list[OutboxEvent]) -> list[tuple[int, int]]:
    return [(row.version, row.payload["commission_bps"]) for row in rows]


async def set_status(tenants: Tenants, action: str, **body: Any) -> None:
    response = await tenants.api.http.post(
        f"/v1/admin/vendors/{tenants.a.vendor.id}/{action}",
        json=body,
        headers={"Authorization": f"Bearer {tenants.admin_token}"},
    )
    assert response.status_code == 200, response.text


async def set_to(tenants: Tenants, rate: int) -> None:
    response = await admin(tenants, tenants.a, "set", {"commission_bps": rate})
    assert response.status_code == 200, response.text


async def test_approving_a_proposal_puts_one_event_in_the_outbox(
    tenants: Tenants, session: AsyncSession
) -> None:
    vendor_id = tenants.a.vendor.id
    await propose(tenants, tenants.a, 1200)
    assert await events(session) == []  # a proposal is not a rate

    response = await admin(tenants, tenants.a, "approve", {"proposed_bps": 1200})
    assert response.status_code == 200, response.text

    (event,) = await events(session)
    assert (event.aggregate_type, event.aggregate_id, event.vendor_id) == (
        "commission",
        vendor_id,
        vendor_id,
    )
    assert (event.version, event.status) == (1, "pending")
    assert event.payload == {
        "vendor_id": str(vendor_id),
        "commission_bps": 1200,
        "effective_from": event.payload["effective_from"],
    }
    assert event.payload["effective_from"].endswith("Z")


async def test_sending_a_proposal_back_writes_nothing(
    tenants: Tenants, session: AsyncSession
) -> None:
    await set_to(tenants, 1000)
    await propose(tenants, tenants.a, 1200)
    await admin(tenants, tenants.a, "send-back", {"note": NOTE})
    assert rates(await events(session)) == [(1, 1000)]


async def test_the_same_rate_twice_is_one_event(tenants: Tenants, session: AsyncSession) -> None:
    await set_to(tenants, 1000)
    await set_to(tenants, 1000)
    assert rates(await events(session)) == [(1, 1000)]
    await set_to(tenants, 1100)
    await set_to(tenants, 1000)
    assert rates(await events(session)) == [(1, 1000), (2, 1100), (3, 1000)]


async def test_the_same_rate_is_sent_again_when_its_event_died(
    tenants: Tenants, session: AsyncSession
) -> None:
    await set_to(tenants, 1000)
    for values in (
        {"status": "sending", "locked_at": text("now()")},
        {"status": "dead", "locked_at": None, "last_error": "422"},
    ):
        await session.execute(update(OutboxEvent).values(**values))
    await session.commit()
    await set_to(tenants, 1000)
    assert rates(await events(session)) == [(1, 1000), (2, 1000)]


async def test_a_suspended_vendors_rate_waits_for_the_reinstatement(
    tenants: Tenants, session: AsyncSession
) -> None:
    await set_to(tenants, 1000)
    await set_status(tenants, "suspend", reason="Quality complaints")
    await set_to(tenants, 900)
    assert rates(await events(session)) == [(1, 1000)]
    await deliver(session, FakeCentral())
    await session.commit()
    nightly = await reconciler(session, FakeCentral()).reconcile()
    assert nightly.written["commission"] == 0

    await set_status(tenants, "approve", reason="Resolved")
    assert rates(await events(session)) == [(1, 1000), (2, 900)]


async def test_a_rate_agreed_before_approval_is_sent_with_the_approval(
    tenants: Tenants, session: AsyncSession
) -> None:
    await set_vendor_status(session, tenants.a.vendor, "pending")
    await set_to(tenants, 1100)
    assert await events(session) == []  # nothing is published for a vendor that is not approved
    await set_status(tenants, "approve")
    assert rates(await events(session)) == [(1, 1100)]


async def test_approving_an_application_with_a_rate_sends_it(
    tenants: Tenants, session: AsyncSession
) -> None:
    await set_vendor_status(session, tenants.a.vendor, "pending")
    await set_status(tenants, "approve", commission_bps=1500)
    assert rates(await events(session)) == [(1, 1500)]


async def test_a_rate_whose_event_cannot_be_written_is_not_saved(
    tenants: Tenants, session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def crash(*_: Any, **__: Any) -> None:
        raise RuntimeError("the process died before the commit")

    vendor_id = tenants.a.vendor.id
    with monkeypatch.context() as patch:
        patch.setattr(OutboxWriter, "commission_changed", crash)
        with pytest.raises(RuntimeError):
            await admin(tenants, tenants.a, "set", {"commission_bps": 1000})
    await session.rollback()
    assert await session.get(Commission, vendor_id) is None
    # The retry then writes both.
    await session.refresh(tenants.a.vendor)
    await set_to(tenants, 1000)
    assert rates(await events(session)) == [(1, 1000)]


async def test_reconciliation_sends_a_rate_agreed_before_there_were_events(
    tenants: Tenants, session: AsyncSession
) -> None:
    vendor_id = tenants.a.vendor.id
    await CommissionService(OutboxWriter(False)).apply(
        session,
        vendor_id,
        "set",
        ActorType.ADMIN,
        ADMIN_ID,
        lambda terms, rules: set_rate(terms, 1300, None, rules),
    )
    await session.commit()
    assert await events(session) == []
    central = FakeCentral()

    report = await reconciler(session, central).reconcile()
    assert report.written["commission"] == 1
    (event,) = await events(session)
    assert rates([event]) == [(1, 1300)]

    await deliver(session, central)
    again = await reconciler(session, central).reconcile()
    assert again.written["commission"] == 0

    central.held["commission"].clear()  # the central app lost it
    repaired = await reconciler(session, central).reconcile()
    assert repaired.written["commission"] == 1
    first, second = await events(session)
    assert second.payload == first.payload  # the same rate, in force since the same moment


async def test_resync_of_a_vendor_includes_its_rate(
    tenants: Tenants, session: AsyncSession
) -> None:
    await set_to(tenants, 1000)
    await deliver(session, FakeCentral())
    await session.commit()

    report = await reconciler(session).resync(Scope(vendor_id=tenants.a.vendor.id))
    assert report.written["commission"] == 1
    assert rates(await events(session)) == [(1, 1000), (2, 1000)]
    # A vendor with no agreed rate has nothing to send.
    other = await reconciler(session).resync(Scope(vendor_id=tenants.b.vendor.id))
    assert other.written["commission"] == 0


# --- Two changes at once: real connections and commits -------------------------------------------


@pytest.fixture
async def committed(migrated_db: str) -> AsyncIterator[tuple[Any, uuid.UUID]]:
    engine = create_async_engine(async_url(migrated_db), poolclass=NullPool)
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
            status="approved",
        )
        db.add(vendor)
        await db.commit()
        vendor_id = vendor.id
    try:
        yield engine, vendor_id
    finally:
        async with engine.begin() as connection:
            # The audit trail refuses deletes by trigger.
            await connection.execute(text("SET LOCAL session_replication_role = replica"))
            for table in ("outbox_events", "vendor_change_events", "commissions"):
                await connection.execute(
                    text(f"DELETE FROM {table} WHERE vendor_id = :v"),  # noqa: S608
                    {"v": vendor_id},
                )
            await connection.execute(text("DELETE FROM vendors WHERE id = :v"), {"v": vendor_id})
        await engine.dispose()


async def test_two_changes_at_once_get_two_versions(committed: tuple[Any, uuid.UUID]) -> None:
    engine, vendor_id = committed
    service = CommissionService()

    async def change(rate: int) -> None:
        async with AsyncSession(engine, expire_on_commit=False) as db:
            await service.decide(
                db,
                vendor_id,
                ADMIN_ID,
                "set",
                lambda terms, rules: set_rate(terms, rate, None, rules),
            )

    await asyncio.gather(change(1000), change(2000))

    async with AsyncSession(engine) as db:
        rows = await events(db)
        row = await db.get(Commission, vendor_id)
    assert [e.version for e in rows] == [1, 2]
    assert row is not None
    assert rows[-1].payload["commission_bps"] == row.agreed_bps  # the newest version is the truth


# --- Since when the rate is in force ------------------------------------------------------------


def to_rate(rate: int) -> Callable[[Terms, Rules], Terms]:
    return lambda terms, rules: set_rate(terms, rate, None, rules)


async def in_force_since(engine: Any, vendor_id: uuid.UUID) -> tuple[int, datetime]:
    async with AsyncSession(engine) as db:
        agreed = await load_commission(db, vendor_id)
    assert agreed is not None
    return agreed


async def test_a_later_proposal_does_not_move_when_the_rate_came_into_force(
    committed: tuple[Any, uuid.UUID],
) -> None:
    engine, vendor_id = committed
    silent = CommissionService(OutboxWriter(False))  # a rate with no event yet
    async with AsyncSession(engine, expire_on_commit=False) as db:
        await silent.decide(db, vendor_id, ADMIN_ID, "set", to_rate(1000))
    rate, since = await in_force_since(engine, vendor_id)

    async with AsyncSession(engine, expire_on_commit=False) as db:
        await silent.propose(db, vendor_id, uuid.uuid4(), 1200)
    async with AsyncSession(engine, expire_on_commit=False) as db:
        await silent.decide(db, vendor_id, ADMIN_ID, "set", to_rate(1000))  # the same rate again
    assert await in_force_since(engine, vendor_id) == (rate, since)

    async with AsyncSession(engine) as db:
        await OutboxWriter(True).commission_changed(db, vendor_id)
        await db.commit()
        (event,) = await events(db)
    assert event.payload["effective_from"] == iso(since)


async def test_a_rate_that_comes_back_is_in_force_from_when_it_came_back(
    committed: tuple[Any, uuid.UUID],
) -> None:
    engine, vendor_id = committed
    service = CommissionService()
    times = []
    for rate in (1000, 900, 1000):
        async with AsyncSession(engine, expire_on_commit=False) as db:
            await service.decide(db, vendor_id, ADMIN_ID, "set", to_rate(rate))
        times.append((await in_force_since(engine, vendor_id))[1])
        if rate == 1000 and len(times) == 1:  # the later changes are made with no event
            service = CommissionService(OutboxWriter(False))

    assert times[0] < times[1] < times[2]


async def test_a_rate_set_while_a_suspension_commits_is_not_published(
    committed: tuple[Any, uuid.UUID],
) -> None:
    engine, vendor_id = committed

    async def change() -> None:
        async with AsyncSession(engine, expire_on_commit=False) as db:
            await CommissionService().decide(db, vendor_id, ADMIN_ID, "set", to_rate(1000))

    async with engine.connect() as suspension:
        await suspension.execute(
            text("UPDATE vendors SET status = 'suspended' WHERE id = :v"), {"v": vendor_id}
        )
        task = asyncio.create_task(change())
        done, _ = await asyncio.wait({task}, timeout=1)
        assert not done  # the decision waits for the status
        await suspension.commit()
        await asyncio.wait_for(task, 30)

    async with AsyncSession(engine) as db:
        assert await events(db) == []


async def test_no_writer_can_date_a_rate_itself(committed: tuple[Any, uuid.UUID]) -> None:
    engine, vendor_id = committed
    async with AsyncSession(engine, expire_on_commit=False) as db:
        await CommissionService().decide(db, vendor_id, ADMIN_ID, "set", to_rate(1000))
    _, since = await in_force_since(engine, vendor_id)

    async with engine.begin() as connection:
        await connection.execute(
            text("UPDATE commissions SET agreed_at = '2000-01-01Z' WHERE vendor_id = :v"),
            {"v": vendor_id},
        )
    assert (await in_force_since(engine, vendor_id))[1] == since


def test_resync_says_how_many_rates_it_wrote(capsys: pytest.CaptureFixture[str]) -> None:
    report = Report()
    report.written.update({"vendor": 1, "commission": 2})
    _print_resync(report)
    assert "Wrote 3 event(s) (1 vendor status, 2 commission rate)." in capsys.readouterr().out
