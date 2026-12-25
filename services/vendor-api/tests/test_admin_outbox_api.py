"""The outbox for admins: find a stuck event, see why it died, retry it (ADR 0003, section 4).

Events are built straight in the table. A refused request rolls the shared test session back, so
each test commits what it sets up, keeps ids instead of rows, and reads results again.
"""

import asyncio
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx
import pytest
from conftest import Tenants
from factories import saved_product, saved_profile, saved_revision
from sqlalchemy import delete, event, func, select
from sqlalchemy import text as sql
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
from sqlalchemy.pool import NullPool
from test_publisher import Clock, Receiver, build

from vendor_api.db.models import OutboxEvent, OutboxEventLog, Vendor
from vendor_api.db.session import async_url
from vendor_api.services.outbox_admin import OutboxAdminService
from vendor_api.services.publisher import CLAIM, Answer

OUTBOX = "/v1/admin/outbox"


def now() -> datetime:
    return datetime.now(UTC)


def bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def get(tenants: Tenants, path: str = "", token: str | None = None) -> httpx.Response:
    return await tenants.api.http.get(OUTBOX + path, headers=bearer(token or tenants.admin_token))


async def retry(
    tenants: Tenants, event_id: uuid.UUID | str, token: str | None = None
) -> httpx.Response:
    return await tenants.api.http.post(
        f"{OUTBOX}/{event_id}/retry", headers=bearer(token or tenants.admin_token)
    )


async def add(
    session: AsyncSession, vendor_id: uuid.UUID, status: str = "pending", **changes: Any
) -> uuid.UUID:
    values: dict[str, Any] = {
        "vendor_id": vendor_id,
        "aggregate_type": "product",
        "aggregate_id": uuid.uuid4(),
        "event_type": "product.published",
        "version": 1,
        "payload": {"sku": "KURTA-01", "title": "Block-print kurta"},
        "status": status,
        "created_at": now() - timedelta(hours=1),
        "next_attempt_at": now() - timedelta(hours=1),
    }
    if status == "sent":
        values["sent_at"] = now() - timedelta(minutes=30)
    if status == "sending":
        values["locked_at"] = now() - timedelta(seconds=5)
    if status == "dead":
        values.update(attempts=8, last_error="HTTP 503 (after 8 attempts)")
    row = OutboxEvent(**{**values, **changes})
    session.add(row)
    await session.flush()
    event_id: uuid.UUID = row.id
    return event_id


async def row(session: AsyncSession, event_id: uuid.UUID) -> OutboxEvent:
    result = await session.scalars(
        select(OutboxEvent)
        .where(OutboxEvent.id == event_id)
        .execution_options(populate_existing=True)
    )
    return result.one()


async def log_of(session: AsyncSession, event_id: uuid.UUID) -> list[OutboxEventLog]:
    result = await session.scalars(
        select(OutboxEventLog)
        .where(OutboxEventLog.event_id == event_id)
        .order_by(OutboxEventLog.id)
        .execution_options(populate_existing=True)
    )
    return list(result)


# --- Who can ------------------------------------------------------------------------------------


@pytest.mark.parametrize("roles", [[], ["other_role"], ["vendor"]])
async def test_an_admin_without_the_reviewer_role_is_refused(
    tenants: Tenants, session: AsyncSession, roles: list[str]
) -> None:
    dead = await add(session, tenants.a.vendor.id, "dead")
    await session.commit()
    token = tenants.identity.token(roles)
    assert (await get(tenants, token=token)).status_code == 403
    assert (await get(tenants, "/stats", token=token)).status_code == 403
    assert (await get(tenants, f"/{dead}", token=token)).status_code == 403
    assert (await retry(tenants, dead, token=token)).status_code == 403
    assert (await row(session, dead)).status == "dead"  # nothing was changed
    assert await log_of(session, dead) == []


@pytest.mark.parametrize("role", ["vendor_reviewer", "super_admin"])
async def test_reviewers_and_super_admins_can_use_it(tenants: Tenants, role: str) -> None:
    token = tenants.identity.token([role])
    assert (await get(tenants, token=token)).status_code == 200
    assert (await get(tenants, "/stats", token=token)).status_code == 200


async def test_vendor_tokens_and_no_token_never_reach_it(
    tenants: Tenants, session: AsyncSession
) -> None:
    dead = await add(session, tenants.a.vendor.id, "dead")
    await session.commit()
    http = tenants.api.http
    for method, path in (
        ("get", ""),
        ("get", "/stats"),
        ("get", f"/{dead}"),
        ("post", f"/{dead}/retry"),
    ):
        assert (await http.request(method, OUTBOX + path)).status_code == 401
        for token in (tenants.a.owner_token, tenants.a.staff_token, tenants.b.owner_token):
            response = await http.request(method, OUTBOX + path, headers=bearer(token))
            assert response.status_code == 401, (method, path)
    assert (await row(session, dead)).status == "dead"


# --- Finding events -----------------------------------------------------------------------------


async def test_dead_events_come_first_and_the_list_has_no_bodies(
    tenants: Tenants, session: AsyncSession
) -> None:
    vendor = tenants.a.vendor.id
    sent = await add(session, vendor, "sent", created_at=now() - timedelta(minutes=1))
    pending = await add(session, vendor, "pending", created_at=now() - timedelta(minutes=2))
    dead = await add(session, vendor, "dead", created_at=now() - timedelta(days=2))
    await session.commit()

    body = (await get(tenants)).json()
    assert [item["id"] for item in body["items"]] == [str(dead), str(sent), str(pending)]
    assert (body["total"], body["limit"], body["offset"]) == (3, 25, 0)
    first = body["items"][0]
    assert first["status"] == "dead"
    assert first["attempts"] == 8
    assert first["last_error"] == "HTTP 503 (after 8 attempts)"
    assert {"next_attempt_at", "locked_at", "created_at", "sent_at", "version"} <= set(first)
    assert all("payload" not in item for item in body["items"])


async def test_the_list_can_be_filtered(tenants: Tenants, session: AsyncSession) -> None:
    a, b = tenants.a.vendor.id, tenants.b.vendor.id
    a_dead = await add(session, a, "dead")
    a_brand = await add(
        session,
        a,
        "pending",
        aggregate_type="brand_profile",
        aggregate_id=a,
        event_type="brand_profile.published",
    )
    b_dead = await add(session, b, "dead")
    await add(session, b, "sent")
    await session.commit()

    async def ids(query: str) -> set[str]:
        response = await get(tenants, query)
        assert response.status_code == 200, response.text
        return {item["id"] for item in response.json()["items"]}

    assert await ids("?status=dead") == {str(a_dead), str(b_dead)}
    assert await ids(f"?vendor_id={a}") == {str(a_dead), str(a_brand)}
    assert await ids("?aggregate_type=brand_profile") == {str(a_brand)}
    assert await ids(f"?status=dead&vendor_id={b}") == {str(b_dead)}
    assert await ids(f"?status=sent&vendor_id={a}") == set()
    assert len(await ids("")) == 4


async def test_the_list_is_paged(tenants: Tenants, session: AsyncSession) -> None:
    vendor = tenants.a.vendor.id
    for minutes in range(5):
        await add(session, vendor, "pending", created_at=now() - timedelta(minutes=minutes))
    await session.commit()
    pages = [(await get(tenants, f"?limit=2&offset={offset}")).json() for offset in (0, 2, 4)]
    assert [len(p["items"]) for p in pages] == [2, 2, 1]
    assert {p["total"] for p in pages} == {5}
    seen = [item["id"] for p in pages for item in p["items"]]
    assert len(set(seen)) == 5  # no event twice, none missing


@pytest.mark.parametrize(
    "query",
    [
        "?status=lost",
        "?aggregate_type=order",
        "?vendor_id=nope",
        "?limit=0",
        "?limit=101",
        "?offset=-1",
    ],
)
async def test_a_bad_filter_is_a_422(tenants: Tenants, query: str) -> None:
    assert (await get(tenants, query)).status_code == 422


# --- One event ----------------------------------------------------------------------------------


async def test_an_event_shows_its_body_and_what_happened_to_it(
    tenants: Tenants, session: AsyncSession
) -> None:
    dead = await add(session, tenants.a.vendor.id, "dead")
    for minutes, outcome in (
        (5, "failed, will try again in 30 s: HTTP 503"),
        (1, "failed for good: HTTP 422: schema_invalid"),
    ):
        session.add(
            OutboxEventLog(
                event_id=dead,
                kind="attempt",
                outcome=outcome,
                created_at=now() - timedelta(minutes=minutes),
            )
        )
    await session.commit()

    response = await get(tenants, f"/{dead}")
    assert response.status_code == 200
    body = response.json()
    assert body["payload"] == {"sku": "KURTA-01", "title": "Block-print kurta"}
    assert body["status"] == "dead" and body["last_error"]
    assert [(h["kind"], h["outcome"]) for h in body["history"]] == [
        ("attempt", "failed, will try again in 30 s: HTTP 503"),
        ("attempt", "failed for good: HTTP 422: schema_invalid"),
    ]
    assert all(h["actor_id"] is None for h in body["history"])


async def test_an_unknown_event_is_a_404(tenants: Tenants) -> None:
    missing = uuid.uuid4()
    for response in (await get(tenants, f"/{missing}"), await retry(tenants, missing)):
        assert response.status_code == 404
        assert response.json()["error"]["code"] == "outbox_event_not_found"
    assert (await get(tenants, "/not-a-uuid")).status_code == 422


# --- Retrying -----------------------------------------------------------------------------------


async def test_retrying_a_dead_event_puts_it_back_and_records_the_admin(
    tenants: Tenants, session: AsyncSession
) -> None:
    dead = await add(session, tenants.a.vendor.id, "dead")
    await session.commit()
    admin = uuid.uuid4()
    token = tenants.identity.token(["vendor_reviewer"], subject=admin)

    response = await retry(tenants, dead, token=token)
    assert response.status_code == 200, response.text
    body = response.json()
    assert (body["status"], body["attempts"]) == ("pending", 0)
    assert body["last_error"] == "HTTP 503 (after 8 attempts)"  # why it died stays on record
    assert body["history"][-1]["kind"] == "retry"
    assert body["history"][-1]["actor_id"] == str(admin)

    after = await row(session, dead)
    assert (after.status, after.attempts, after.locked_at) == ("pending", 0, None)
    assert after.next_attempt_at <= datetime.now(UTC) + timedelta(seconds=5)  # due now
    (entry,) = await log_of(session, dead)
    assert (entry.kind, entry.actor_id) == ("retry", admin)
    # The body of the event is what it always was.
    assert after.payload == {"sku": "KURTA-01", "title": "Block-print kurta"}


async def test_the_admin_comes_from_the_token_and_nothing_else(
    tenants: Tenants, session: AsyncSession
) -> None:
    dead = await add(session, tenants.a.vendor.id, "dead")
    await session.commit()
    pretender = uuid.uuid4()
    response = await tenants.api.http.post(
        f"{OUTBOX}/{dead}/retry?actor_id={pretender}",
        headers={**bearer(tenants.admin_token), "X-Actor-Id": str(pretender)},
    )
    assert response.status_code == 200
    (entry,) = await log_of(session, dead)
    assert entry.actor_id != pretender


@pytest.mark.parametrize("status", ["sending", "sent"])
async def test_an_event_being_sent_or_already_sent_cannot_be_retried(
    tenants: Tenants, session: AsyncSession, status: str
) -> None:
    event = await add(session, tenants.a.vendor.id, status)
    await session.commit()
    response = await retry(tenants, event)
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "invalid_outbox_status"
    said = {"sending": "being sent", "sent": "already delivered"}[status]
    assert said in response.json()["error"]["message"]
    after = await row(session, event)
    assert after.status == status
    assert await log_of(session, event) == []


async def test_a_double_click_brings_it_back_once(tenants: Tenants, session: AsyncSession) -> None:
    dead = await add(session, tenants.a.vendor.id, "dead")
    await session.commit()
    assert (await retry(tenants, dead)).status_code == 200
    assert (
        await retry(tenants, dead)
    ).status_code == 200  # it is waiting now: only brought forward
    after = await row(session, dead)
    assert (after.status, after.attempts) == ("pending", 0)
    assert [e.outcome for e in await log_of(session, dead)] == [
        "put back by an admin",
        "brought forward by an admin",
    ]


async def test_a_retried_event_does_not_jump_an_earlier_version(
    tenants: Tenants, session: AsyncSession
) -> None:
    vendor, aggregate = tenants.a.vendor.id, uuid.uuid4()
    first = await add(session, vendor, "pending", aggregate_id=aggregate, version=1)
    second = await add(session, vendor, "dead", aggregate_id=aggregate, version=2)
    await session.commit()
    assert (await retry(tenants, second)).status_code == 200

    soon = datetime.now(UTC) + timedelta(minutes=1)
    claimed = {r[0] for r in await session.execute(CLAIM, {"now": soon, "limit": 10})}
    assert claimed == {first}  # version 1 still goes first; version 2 waits behind it


# --- What the worker records ----------------------------------------------------------------------


async def test_the_worker_leaves_a_log_of_every_attempt(
    tenants: Tenants, session: AsyncSession
) -> None:
    event = await add(
        session,
        tenants.a.vendor.id,
        "pending",
        next_attempt_at=datetime(2026, 11, 11, 11, 0, tzinfo=UTC),
    )
    clock = Clock()
    receiver = Receiver(503, 200)
    publisher = build(session, receiver, clock)
    await publisher.run_once()
    clock.advance(hours=1)
    await publisher.run_once()
    entries = await log_of(session, event)
    assert [e.kind for e in entries] == ["attempt", "attempt"]
    assert entries[0].outcome.startswith("failed, will try again in ")
    assert "HTTP 503" in entries[0].outcome
    assert entries[1].outcome == "sent (HTTP 200)"


async def test_a_permanent_failure_is_logged_with_its_reason(
    tenants: Tenants, session: AsyncSession
) -> None:
    event = await add(
        session,
        tenants.a.vendor.id,
        "pending",
        next_attempt_at=datetime(2026, 11, 11, 11, 0, tzinfo=UTC),
    )
    receiver = Receiver((422, {}, {"message": "no", "extra": {"code": "schema_invalid"}}))
    await build(session, receiver, Clock()).run_once()
    (entry,) = await log_of(session, event)
    assert entry.outcome == "failed for good: HTTP 422: schema_invalid"
    assert (await row(session, event)).status == "dead"


async def test_a_worker_that_lost_its_claim_leaves_no_log_entry(
    tenants: Tenants, session: AsyncSession
) -> None:
    """Worker A's request outlives the sweeper and worker B claims the row: A's late result neither
    changes the row nor writes an attempt into its history."""
    event = await add(
        session,
        tenants.a.vendor.id,
        "pending",
        next_attempt_at=datetime(2026, 11, 11, 11, 0, tzinfo=UTC),
    )
    clock = Clock()
    worker_a = build(session, Receiver(), clock)
    worker_b = build(session, Receiver(), clock)
    (held_by_a,) = await worker_a._claim(clock.now, 20)
    clock.advance(minutes=3)
    assert await worker_b.maintain() == (1, 0)
    (held_by_b,) = await worker_b._claim(clock.now, 20)

    await worker_a._record(held_by_a, Answer(503, "HTTP 503"))
    assert await log_of(session, event) == []
    assert (await row(session, event)).claim_token == held_by_b.claim_token

    await worker_b._record(held_by_b, Answer(200, "HTTP 200"))
    (entry,) = await log_of(session, event)
    assert entry.outcome == "sent (HTTP 200)"


# --- Monitoring -----------------------------------------------------------------------------------


async def test_the_counts_for_monitoring(tenants: Tenants, session: AsyncSession) -> None:
    empty = (await get(tenants, "/stats")).json()
    assert empty == {"pending": 0, "sending": 0, "dead": 0, "oldest_due_age_seconds": None}

    vendor = tenants.a.vendor.id
    await add(session, vendor, "pending", next_attempt_at=now() - timedelta(minutes=10))
    await add(session, vendor, "pending", next_attempt_at=now() - timedelta(minutes=2))
    await add(session, vendor, "pending", next_attempt_at=now() + timedelta(hours=2))  # not due
    await add(session, vendor, "sending")
    await add(session, vendor, "dead")
    await add(session, vendor, "dead")
    await add(session, vendor, "sent")
    await session.commit()

    stats = (await get(tenants, "/stats")).json()
    assert (stats["pending"], stats["sending"], stats["dead"]) == (3, 1, 2)
    assert 590 <= stats["oldest_due_age_seconds"] <= 700  # the one due ten minutes ago


async def test_the_readiness_probe_carries_the_counts_without_changing_its_verdict(
    tenants: Tenants,
) -> None:
    response = await tenants.api.http.get("/ready")
    body = response.json()
    assert set(body) == {"status", "checks", "outbox"}
    assert body["outbox"] is None or set(body["outbox"]) == {
        "pending",
        "sending",
        "dead",
        "oldest_due_age_seconds",
    }


async def test_no_answer_carries_a_signature_or_a_secret(
    tenants: Tenants, session: AsyncSession
) -> None:
    dead = await add(session, tenants.a.vendor.id, "dead")
    session.add(OutboxEventLog(event_id=dead, kind="attempt", outcome="failed for good: HTTP 401"))
    await session.commit()
    texts = [
        (await get(tenants)).text,
        (await get(tenants, f"/{dead}")).text,
        (await get(tenants, "/stats")).text,
        (await retry(tenants, dead)).text,
    ]
    secret = tenants.api.app.state.settings.central_signing_secret
    for text in texts:
        lowered = text.lower()
        for forbidden in (
            "x-shazlo-signature",
            "x-shazlo-key-id",
            "v1=",
            "v2=",
            "secret",
            "authorization",
        ):
            assert forbidden not in lowered, forbidden
        if secret is not None:
            assert secret.get_secret_value() not in text


async def test_the_log_goes_with_its_event(tenants: Tenants, session: AsyncSession) -> None:
    event = await add(session, tenants.a.vendor.id, "sent")
    session.add(OutboxEventLog(event_id=event, kind="attempt", outcome="sent (HTTP 200)"))
    await session.flush()
    await session.execute(delete(OutboxEvent).where(OutboxEvent.id == event))
    assert await session.scalar(select(func.count()).select_from(OutboxEventLog)) == 0


# --- What the Publishing page reads (#298) -------------------------------------------------------


def brand_event(vendor_id: uuid.UUID, **changes: Any) -> dict[str, Any]:
    return {
        "aggregate_type": "brand_profile",
        "aggregate_id": vendor_id,
        "event_type": "brand_profile.published",
        "payload": {"brand_name": "Kalki Studio"},
        **changes,
    }


def vendor_event(vendor_id: uuid.UUID, **changes: Any) -> dict[str, Any]:
    return {
        "aggregate_type": "vendor",
        "aggregate_id": vendor_id,
        "event_type": "vendor.status_changed",
        "payload": {"vendor_id": str(vendor_id), "status": "suspended"},
        **changes,
    }


async def listed(tenants: Tenants, query: str = "") -> dict[uuid.UUID, dict[str, Any]]:
    response = await get(tenants, query)
    assert response.status_code == 200, response.text
    return {uuid.UUID(item["id"]): item for item in response.json()["items"]}


async def test_each_event_says_what_it_is_about_and_whose_it_is(
    tenants: Tenants, session: AsyncSession
) -> None:
    vendor = tenants.a.vendor
    product = await saved_product(session, vendor, "KURTA-09")
    first = await saved_revision(session, product, tenants.a.owner, title="Old title")
    second = await saved_revision(session, product, tenants.a.owner, 2, title="New title")
    product.live_revision_id = first.id
    product.pending_revision_id = second.id
    product.status = "approved"
    await session.flush()

    published = await add(session, vendor.id, "sent", aggregate_id=product.id)
    taken_down = await add(
        session,
        vendor.id,
        "sent",
        aggregate_id=product.id,
        version=2,
        event_type="product.unpublished",
        payload={"product_id": str(product.id), "reason": "archived"},
    )
    gone = await add(
        session,
        vendor.id,
        "dead",
        event_type="product.unpublished",
        payload={"reason": "archived"},
    )
    brand = await add(session, vendor.id, **brand_event(vendor.id))
    status = await add(session, vendor.id, **vendor_event(vendor.id))
    await session.commit()

    items = await listed(tenants)
    # The title that was sent, even when the product has been renamed since.
    assert items[published]["subject"] == "Block-print kurta"
    # An unpublish carries no title: the live one.
    assert items[taken_down]["subject"] == "Old title"
    # A product that is no longer there: the vendor's name, never nothing.
    assert items[gone]["subject"] == "Brand A"
    assert items[brand]["subject"] == "Kalki Studio"
    assert items[status]["subject"] == "Brand A"
    assert {item["vendor_name"] for item in items.values()} == {"Brand A"}

    one = (await get(tenants, f"/{taken_down}")).json()
    assert (one["subject"], one["vendor_name"], one["last_attempt_at"]) == (
        "Old title",
        "Brand A",
        None,
    )


async def test_a_blank_title_in_a_payload_never_gives_a_blank_subject(
    tenants: Tenants, session: AsyncSession
) -> None:
    vendor = tenants.a.vendor.id
    blank = await add(session, vendor, payload={"title": "   "})
    brand = await add(session, vendor, **brand_event(vendor, payload={}))
    await session.commit()
    items = await listed(tenants)
    assert items[blank]["subject"] == items[brand]["subject"] == "Brand A"


async def test_an_unpublished_brand_page_takes_the_name_on_its_latest_version(
    tenants: Tenants, session: AsyncSession
) -> None:
    vendor = tenants.a.vendor
    await saved_profile(session, vendor, brand_name="Nila Handloom", categories=["kurtas"])
    gone = await add(
        session,
        vendor.id,
        **brand_event(vendor.id, event_type="brand_profile.unpublished", payload={"reason": "x"}),
    )
    await session.commit()
    assert (await listed(tenants))[gone]["subject"] == "Nila Handloom"


async def test_last_attempt_is_the_newest_attempt_and_not_a_retry(
    tenants: Tenants, session: AsyncSession
) -> None:
    tried = await add(session, tenants.a.vendor.id, "dead")
    untried = await add(session, tenants.a.vendor.id, "pending")
    early, late = now() - timedelta(hours=3), now() - timedelta(hours=2)
    for kind, when in (("attempt", late), ("attempt", early), ("retry", now())):
        session.add(
            OutboxEventLog(
                event_id=tried,
                kind=kind,
                outcome="x",
                created_at=when,
                actor_id=uuid.uuid4() if kind == "retry" else None,
            )
        )
    await session.commit()
    items = await listed(tenants)
    assert datetime.fromisoformat(items[tried]["last_attempt_at"]) == late
    assert items[untried]["last_attempt_at"] is None
    detail = (await get(tenants, f"/{tried}")).json()
    assert datetime.fromisoformat(detail["last_attempt_at"]) == late


async def test_the_list_reads_names_and_attempts_without_a_query_per_row(
    tenants: Tenants, session: AsyncSession
) -> None:
    vendor = tenants.a.vendor.id
    await add(session, vendor)
    await session.commit()

    async def statements() -> int:
        seen: list[str] = []
        connection = (await session.connection()).sync_connection
        assert connection is not None

        def record(*args: Any) -> None:
            seen.append(args[2])

        event.listen(connection, "before_cursor_execute", record)
        try:
            assert (await get(tenants)).status_code == 200
        finally:
            event.remove(connection, "before_cursor_execute", record)
        return len(seen)

    one = await statements()
    for _ in range(12):
        await add(session, vendor)
    await session.commit()
    assert await statements() == one


async def states(tenants: Tenants, session: AsyncSession) -> dict[str, set[uuid.UUID]]:
    vendor = tenants.a.vendor.id
    found = {
        "waiting": {await add(session, vendor, "pending")},
        "retrying": {
            await add(session, vendor, "pending", attempts=2, last_error="HTTP 503"),
            await add(session, vendor, "sending", attempts=1),
        },
        "failed": {await add(session, vendor, "dead")},
        "delivered": {
            await add(session, vendor, "sent", attempts=1),
            await add(session, vendor, "sent", attempts=3, sent_at=now() - timedelta(days=20)),
        },
    }
    await session.commit()
    return found


async def test_each_state_lists_its_events_and_the_counts_match(
    tenants: Tenants, session: AsyncSession
) -> None:
    found = await states(tenants, session)
    counts = {"all": 6, "waiting": 1, "retrying": 2, "failed": 1, "delivered": 2}
    for state, ids in found.items():
        body = (await get(tenants, f"?state={state}")).json()
        assert {uuid.UUID(i["id"]) for i in body["items"]} == ids, state
        assert body["total"] == len(ids)
        assert body["counts"] == counts  # the whole outbox, whatever tab is open
    body = (await get(tenants)).json()
    assert (body["total"], body["counts"]) == (6, counts)


async def test_state_and_status_are_both_applied(tenants: Tenants, session: AsyncSession) -> None:
    found = await states(tenants, session)
    pending = await listed(tenants, "?state=retrying&status=pending")
    assert set(pending) < found["retrying"] and len(pending) == 1
    body = (await get(tenants, "?state=failed&status=sent")).json()
    assert (body["items"], body["total"]) == ([], 0)


async def test_the_counts_follow_the_vendor_and_kind_filters(
    tenants: Tenants, session: AsyncSession
) -> None:
    await states(tenants, session)
    b = tenants.b.vendor.id
    await add(session, b, "dead", **brand_event(b))
    await session.commit()
    body = (await get(tenants, f"?vendor_id={b}&state=delivered")).json()
    assert body["counts"] == {"all": 1, "waiting": 0, "retrying": 0, "failed": 1, "delivered": 0}
    assert body["total"] == 0
    body = (await get(tenants, "?aggregate_type=brand_profile&status=sent")).json()
    assert body["counts"]["all"] == body["counts"]["failed"] == 1


async def test_an_unknown_state_is_a_422(tenants: Tenants) -> None:
    for query in ("?state=dead", "?state=", "?state=Failed"):
        assert (await get(tenants, query)).status_code == 422, query


async def test_the_summary_counts_the_same_four(tenants: Tenants, session: AsyncSession) -> None:
    await states(tenants, session)
    listed_counts = (await get(tenants)).json()["counts"]
    summary = (
        await tenants.api.http.get("/v1/admin/summary", headers=bearer(tenants.admin_token))
    ).json()["publishing"]
    for state in ("waiting", "retrying", "failed"):
        assert summary[state] == listed_counts[state], state


# --- Retrying what is waiting, and everything that failed ------------------------------------


async def test_retrying_a_waiting_event_brings_it_forward_and_keeps_its_attempts(
    tenants: Tenants, session: AsyncSession
) -> None:
    later = now() + timedelta(hours=6)
    waiting = await add(
        session,
        tenants.a.vendor.id,
        "pending",
        attempts=7,
        next_attempt_at=later,
        last_error="HTTP 503",
    )
    await session.commit()
    admin = uuid.uuid4()
    token = tenants.identity.token(["vendor_reviewer"], subject=admin)

    response = await retry(tenants, waiting, token=token)
    assert response.status_code == 200, response.text
    assert (response.json()["status"], response.json()["attempts"]) == ("pending", 7)

    after = await row(session, waiting)
    assert (after.status, after.attempts, after.last_error) == ("pending", 7, "HTTP 503")
    assert after.next_attempt_at <= now() + timedelta(seconds=5)
    (entry,) = await log_of(session, waiting)
    assert (entry.kind, entry.actor_id) == ("retry", admin)


async def test_a_reviewer_without_the_role_cannot_retry_everything(
    tenants: Tenants, session: AsyncSession
) -> None:
    dead = await add(session, tenants.a.vendor.id, "dead")
    await session.commit()
    http = tenants.api.http
    url = f"{OUTBOX}/retry-dead"
    assert (await http.post(url)).status_code == 401
    assert (await http.post(url, headers=bearer(tenants.a.owner_token))).status_code == 401
    token = tenants.identity.token(["vendor"])
    assert (await http.post(url, headers=bearer(token))).status_code == 403
    assert (await row(session, dead)).status == "dead"


async def retry_dead(tenants: Tenants, token: str | None = None) -> httpx.Response:
    return await tenants.api.http.post(
        f"{OUTBOX}/retry-dead", headers=bearer(token or tenants.admin_token)
    )


async def test_retrying_everything_that_failed(tenants: Tenants, session: AsyncSession) -> None:
    found = await states(tenants, session)
    b = tenants.b.vendor.id
    other = await add(session, b, "dead")
    await session.commit()
    admin = uuid.uuid4()
    token = tenants.identity.token(["vendor_reviewer"], subject=admin)

    response = await retry_dead(tenants, token)
    assert response.status_code == 200, response.text
    assert response.json() == {"retried": 2}

    for event_id in (*found["failed"], other):
        after = await row(session, event_id)
        assert (after.status, after.attempts) == ("pending", 0)
        assert after.next_attempt_at <= now() + timedelta(seconds=5)
        assert after.last_error  # why it died stays on record
        (entry,) = await log_of(session, event_id)
        assert (entry.kind, entry.actor_id) == ("retry", admin)
    for event_id in (*found["retrying"], *found["delivered"], *found["waiting"]):
        assert await log_of(session, event_id) == []

    assert (await retry_dead(tenants, token)).json() == {"retried": 0}


async def test_nothing_failed_is_nothing_retried(tenants: Tenants) -> None:
    response = await retry_dead(tenants)
    assert (response.status_code, response.json()) == (200, {"retried": 0})


async def test_two_admins_retrying_everything_at_once_count_and_log_each_event_once(
    migrated_db: str,
) -> None:
    engine = create_async_engine(async_url(migrated_db), poolclass=NullPool)
    service = OutboxAdminService()
    async with AsyncSession(engine, expire_on_commit=False) as db:
        vendor = Vendor(
            name="Race",
            slug=f"race-{uuid.uuid4().hex[:8]}",
            email=f"{uuid.uuid4().hex[:8]}@race.test",
            phone="+911234567890",
            contact_name="R",
            product_type="apparel",
            price_min_paise=1,
            price_max_paise=2,
        )
        db.add(vendor)
        await db.flush()
        vendor_id = vendor.id
        ids = [await add(db, vendor_id, "dead") for _ in range(200)]
        await db.commit()
    try:

        async def one() -> int:
            async with AsyncSession(engine) as db:
                await db.execute(sql("SET ROLE vendor_admin"))
                return await service.retry_dead(db, uuid.uuid4())

        counts = await asyncio.gather(one(), one(), one())
        async with AsyncSession(engine) as db:
            logged = await db.scalar(
                select(func.count())
                .select_from(OutboxEventLog)
                .where(OutboxEventLog.event_id.in_(ids))
            )
        # Other committed dead rows would be counted too, so the floor is these.
        assert sum(counts) == 200
        assert logged == 200
    finally:
        async with engine.begin() as connection:
            await connection.execute(sql("SET LOCAL session_replication_role = replica"))
            await connection.execute(delete(OutboxEventLog).where(OutboxEventLog.event_id.in_(ids)))
            await connection.execute(delete(OutboxEvent).where(OutboxEvent.vendor_id == vendor_id))
            await connection.execute(delete(Vendor).where(Vendor.id == vendor_id))
        await engine.dispose()
