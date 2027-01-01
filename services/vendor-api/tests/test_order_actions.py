"""The seller's and the admin's order routes (issue #458; design 5.5 and 6): they read the copy,
ask Core to change the order (ADR 0008) and record who asked."""

import asyncio
import json
import logging
import uuid
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx
import pytest
from conftest import Tenant, Tenants
from shazlo_security.signing import RequestSigner, SigningKey
from sqlalchemy import select, text, update
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, create_async_engine
from sqlalchemy.pool import NullPool
from support import ADMIN_ROLE, SELLER_ROLE, as_role, without_request_id

from vendor_api.db.models import (
    InboxEvent,
    Vendor,
    VendorOrder,
    VendorOrderAction,
    VendorOrderFact,
    VendorOrderItem,
    VendorStatus,
)
from vendor_api.db.session import async_url, get_session
from vendor_api.services.core_client import CoreClient

PHONE = "+919800000001"
NAME = "Priya Example"
PLACED_AT = datetime(2026, 12, 1, 9, 0, tzinfo=UTC)


# --- A stand-in for Core ---------------------------------------------------------------------


@dataclass
class Command:
    method: str
    path: str
    body: dict[str, Any]
    headers: httpx.Headers


@dataclass
class Core:
    """Answers commands as design 8.2 says: the order's state, or `{message, extra: {code}}`."""

    state: dict[str, Any] = field(default_factory=dict)
    refuse: tuple[int, str] | None = None
    # "down": never reached. "lost": takes the command and the answer is lost.
    broken: str | None = None
    received: list[Command] = field(default_factory=list)

    def __call__(self, request: httpx.Request) -> httpx.Response:
        if self.broken == "down":
            raise httpx.ConnectError("refused", request=request)
        path = request.url.path
        self.received.append(
            Command(request.method, path, json.loads(request.content), request.headers)
        )
        if self.broken == "lost":
            raise httpx.ReadError("lost", request=request)
        if self.refuse:
            status, code = self.refuse
            return httpx.Response(status, json={"message": "secret", "extra": {"code": code}})
        order_id, action = path.split("/")[-2:]
        state = self.state or {
            "status": {"confirm": "confirmed", "ship": "shipped", "cancel": "cancelled"}.get(
                action, "delivered"
            ),
            "payment_status": "pending",
            "version": 2,
        }
        status = 202 if action == "refund" else 200
        return httpx.Response(status, json={"order_id": order_id, **state})


@pytest.fixture
async def core(tenants: Tenants) -> AsyncIterator[Core]:
    stub = Core()
    client = CoreClient(
        "https://core.test",
        RequestSigner(SigningKey("k1", b"0123456789abcdef0123456789abcdef")),
        transport=httpx.MockTransport(stub),
        backoff=(0.0, 0.0),
    )
    assert tenants.api.admin_app is not None
    tenants.api.app.state.core = client
    tenants.api.admin_app.state.core = client
    yield stub
    await client.close()


# --- The read copy ---------------------------------------------------------------------------


@pytest.fixture
def make_order(session: AsyncSession) -> Callable[..., Any]:
    async def make(tenant: Tenant, status: str = "placed", **values: Any) -> uuid.UUID:
        order_id = uuid.uuid4()
        values = {
            "payment_method": "cod",
            "payment_status": "pending",
            "placed_at": PLACED_AT,
            "version": 1,
            **values,
        }
        session.add(
            VendorOrder(
                order_id=order_id,
                number=f"SZ-{order_id.hex[:8]}",
                vendor_id=tenant.vendor.id,
                customer_id=uuid.uuid4(),
                status=status,
                subtotal_paise=100_000,
                delivery_fee_paise=5_000,
                total_paise=105_000,
                commission_bps=1500,
                commission_paise=15_000,
                vendor_net_paise=85_000,
                customer_name=NAME,
                customer_phone=PHONE,
                address_snapshot={"line1": "12 Sample Lane", "city": "Pune"},
                **values,
            )
        )
        await session.flush()
        session.add(
            VendorOrderItem(
                order_id=order_id,
                position=1,
                product_id=uuid.uuid4(),
                variant_id=uuid.uuid4(),
                title="Linen kurta",
                size="M",
                unit_price_paise=100_000,
                quantity=1,
            )
        )
        await session.commit()
        return order_id

    return make


def bearer(token: str, **headers: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}", **headers}


async def recorded(session: AsyncSession) -> list[VendorOrderAction]:
    query = select(VendorOrderAction).order_by(VendorOrderAction.id)
    return list(await session.scalars(query.execution_options(populate_existing=True)))


SELLER_ACTIONS: list[tuple[str, dict[str, Any] | None]] = [
    ("confirm", None),
    ("cancel", {"reason": "Out of stock"}),
    ("ship", {"courier_name": "Delhivery", "tracking_ref": "AB123"}),
]
ADMIN_ACTIONS: list[tuple[str, dict[str, Any]]] = [
    ("deliver", {"note": "Left with the guard"}),
    ("cancel", {"reason": "Customer asked"}),
    ("payment-collected", {"amount_paise": 105_000, "reference": "UPI-1"}),
    ("delivery", {"courier_name": "Delhivery", "tracking_ref": "AB123"}),
    ("refund", {"amount_paise": 105_000, "reason": "Damaged"}),
]
# The state an order must be in for vendor-api to pass a money action on to Core.
ACTION_STATE = {"payment-collected": ("delivered", "pending"), "refund": ("delivered", "paid")}


async def paid_order(
    make_order: Callable[..., Any], tenant: Tenant, status: str = "cancelled"
) -> uuid.UUID:
    order_id: uuid.UUID = await make_order(tenant, status, payment_status="paid")
    return order_id


async def seller_do(
    tenants: Tenants,
    order_id: uuid.UUID,
    action: str,
    body: dict[str, Any] | None = None,
    token: str | None = None,
) -> httpx.Response:
    return await tenants.api.http.post(
        f"/v1/vendor/orders/{order_id}/{action}",
        json=body,
        headers=bearer(token or tenants.a.owner_token),
    )


async def admin_do(
    tenants: Tenants,
    order_id: uuid.UUID,
    action: str,
    body: dict[str, Any],
    key: str | None = None,
) -> httpx.Response:
    headers = {"Idempotency-Key": key or str(uuid.uuid4())} if action in ACTION_STATE else {}
    return await tenants.api.http.post(
        f"/v1/admin/orders/{order_id}/{action}",
        json=body,
        headers=bearer(tenants.admin_token, **headers),
    )


# --- Seller actions --------------------------------------------------------------------------


@pytest.mark.parametrize(("action", "body"), SELLER_ACTIONS)
async def test_a_seller_action_asks_core_and_answers_cores_state(
    tenants: Tenants,
    core: Core,
    make_order: Callable[..., Any],
    session: AsyncSession,
    action: str,
    body: dict[str, Any] | None,
) -> None:
    order_id = await make_order(tenants.a)
    core.state = {"status": "shipped", "payment_status": "paid", "version": 7}
    response = await seller_do(tenants, order_id, action, body, tenants.a.staff_token)
    assert response.status_code == 200, response.text
    assert response.json() == {"id": str(order_id), **core.state}
    assert response.headers["Cache-Control"] == "no-store"
    (command,) = core.received
    assert (command.method, command.path) == ("POST", f"/internal/v1/orders/{order_id}/{action}")
    assert command.body == {"vendor_id": str(tenants.a.vendor.id), **(body or {})}
    assert command.headers["X-Actor"] == f"vendor_user:{tenants.a.staff.id}"
    asked, done = await recorded(session)
    for row in (asked, done):
        assert (row.order_id, row.vendor_id, row.action) == (order_id, tenants.a.vendor.id, action)
        assert (row.actor_type, row.actor_id) == ("vendor", tenants.a.staff.id)
    assert (asked.result, done.result) == ("requested", "done")
    assert asked.command_id == done.command_id
    assert asked.detail == body
    # Only Core changes an order: the copy waits for Core's event.
    order = await session.get(VendorOrder, order_id, populate_existing=True)
    assert order is not None
    assert (order.status, order.version) == ("placed", 1)


async def test_ship_needs_no_courier(
    tenants: Tenants, core: Core, make_order: Callable[..., Any]
) -> None:
    order_id = await make_order(tenants.a, "confirmed")
    assert (await seller_do(tenants, order_id, "ship")).status_code == 200
    assert core.received[0].body == {"vendor_id": str(tenants.a.vendor.id)}


@pytest.mark.parametrize(("action", "body"), SELLER_ACTIONS)
async def test_another_sellers_order_is_not_found_and_core_is_not_asked(
    tenants: Tenants,
    core: Core,
    make_order: Callable[..., Any],
    session: AsyncSession,
    action: str,
    body: dict[str, Any] | None,
) -> None:
    theirs = await make_order(tenants.b)
    response = await seller_do(tenants, theirs, action, body)
    missing = await seller_do(tenants, uuid.uuid4(), action, body)
    assert response.status_code == missing.status_code == 404
    assert without_request_id(response) == without_request_id(missing)
    assert core.received == []
    assert await recorded(session) == []


@pytest.mark.parametrize("suffix", ["", "/events"])
async def test_another_sellers_order_cannot_be_read(
    tenants: Tenants, make_order: Callable[..., Any], suffix: str
) -> None:
    theirs = await make_order(tenants.b, "confirmed")
    headers = bearer(tenants.a.owner_token)
    response = await tenants.api.http.get(f"/v1/vendor/orders/{theirs}{suffix}", headers=headers)
    assert response.status_code == 404
    assert PHONE not in response.text


async def test_a_seller_sees_the_courier_of_their_own_order_only(
    tenants: Tenants, core: Core, make_order: Callable[..., Any]
) -> None:
    order_id = await make_order(tenants.a, "confirmed")

    async def get(token: str, of: uuid.UUID = order_id) -> httpx.Response:
        return await tenants.api.http.get(f"/v1/vendor/orders/{of}", headers=bearer(token))

    async def courier(token: str) -> tuple[str | None, str | None]:
        response = await get(token)
        assert response.status_code == 200, response.text
        return response.json()["courier_name"], response.json()["tracking_ref"]

    assert await courier(tenants.a.owner_token) == (None, None)
    details = {"courier_name": "Bluedart", "tracking_ref": "BD778"}
    assert (await seller_do(tenants, order_id, "ship", details)).status_code == 200
    # The copy has not moved on: what was sent is already on the record.
    assert await courier(tenants.a.staff_token) == ("Bluedart", "BD778")
    # Our team's correction is what the seller then sees.
    corrected = {"courier_name": "Delhivery", "tracking_ref": "AB123"}
    assert (await admin_do(tenants, order_id, "delivery", corrected)).status_code == 200
    assert await courier(tenants.a.owner_token) == ("Delhivery", "AB123")
    theirs = await get(tenants.b.owner_token)
    missing = await get(tenants.b.owner_token, uuid.uuid4())
    assert theirs.status_code == missing.status_code == 404
    assert without_request_id(theirs) == without_request_id(missing)
    assert "AB123" not in theirs.text


@pytest.mark.parametrize(
    "body", [None, {}, {"reason": "  "}, {"reason": "x" * 1001}, {"reason": "a\u0000b"}]
)
async def test_cancel_needs_a_reason(
    tenants: Tenants, core: Core, make_order: Callable[..., Any], body: dict[str, Any] | None
) -> None:
    order_id = await make_order(tenants.a)
    assert (await seller_do(tenants, order_id, "cancel", body)).status_code == 422
    assert core.received == []


async def test_a_seller_cannot_name_another_vendor_in_the_body(
    tenants: Tenants, core: Core, make_order: Callable[..., Any]
) -> None:
    order_id = await make_order(tenants.a)
    body = {"reason": "x", "vendor_id": str(tenants.b.vendor.id)}
    assert (await seller_do(tenants, order_id, "cancel", body)).status_code == 422
    assert core.received == []


# --- Breaking it -----------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("status", "code"),
    [
        (409, "payment_pending"),
        (409, "invalid_transition"),
        (403, "vendor_not_approved"),
        (404, "not_found"),
    ],
)
async def test_a_refused_action_says_why_and_is_recorded(
    tenants: Tenants,
    core: Core,
    make_order: Callable[..., Any],
    session: AsyncSession,
    status: int,
    code: str,
) -> None:
    """Also the unpaid online order: Core refuses it, vendor-api does not decide."""
    order_id = await make_order(tenants.a, payment_method="online")
    core.refuse = (status, code)
    response = await seller_do(tenants, order_id, "confirm")
    assert response.status_code == status
    error = response.json()["error"]
    assert error["code"] == code
    assert error["message"]
    assert "secret" not in response.text
    asked, refused = await recorded(session)
    assert (asked.result, refused.result, refused.code) == ("requested", "refused", code)


@pytest.mark.parametrize(
    ("broken", "result", "says"),
    [("down", "not_sent", "Nothing was changed"), ("lost", "unconfirmed", "may have been saved")],
)
async def test_core_down_in_the_middle_of_an_action(
    tenants: Tenants,
    core: Core,
    make_order: Callable[..., Any],
    session: AsyncSession,
    broken: str,
    result: str,
    says: str,
) -> None:
    order_id = await make_order(tenants.a)
    core.broken = broken
    response = await seller_do(tenants, order_id, "confirm")
    assert response.status_code == 503
    assert response.json()["error"]["code"] == "service_unavailable"
    assert says in response.json()["error"]["message"]
    assert [row.result for row in await recorded(session)] == ["requested", result]


@pytest.mark.parametrize(
    "answer",
    [
        {},
        {"status": "lost", "payment_status": "paid", "version": 2},
        {"status": "confirmed", "payment_status": "paid", "version": True},
        {"order_id": str(uuid.uuid4()), "status": "confirmed", "payment_status": "paid"},
    ],
)
async def test_an_answer_that_cannot_be_read_is_not_reported_as_done(
    tenants: Tenants,
    core: Core,
    make_order: Callable[..., Any],
    session: AsyncSession,
    answer: dict[str, Any],
) -> None:
    order_id = await make_order(tenants.a)
    core.state = answer or {"nothing": True}
    response = await seller_do(tenants, order_id, "confirm")
    assert response.status_code == 503
    assert (await recorded(session))[-1].result == "unconfirmed"


async def test_without_core_settings_nothing_is_asked_or_recorded(
    tenants: Tenants, make_order: Callable[..., Any], session: AsyncSession
) -> None:
    order_id = await make_order(tenants.a)
    response = await seller_do(tenants, order_id, "confirm")
    assert response.status_code == 503
    assert await recorded(session) == []


async def test_a_double_click_ends_in_the_same_state(
    tenants: Tenants, core: Core, make_order: Callable[..., Any], session: AsyncSession
) -> None:
    order_id = await make_order(tenants.a)
    first = await seller_do(tenants, order_id, "confirm")
    second = await seller_do(tenants, order_id, "confirm")
    assert first.status_code == second.status_code == 200
    assert first.json() == second.json()
    assert len(await recorded(session)) == 4


async def test_two_people_on_one_order_the_second_is_told_why(
    tenants: Tenants, core: Core, make_order: Callable[..., Any], session: AsyncSession
) -> None:
    order_id = await make_order(tenants.a)
    assert (await admin_do(tenants, order_id, "cancel", {"reason": "asked"})).status_code == 200
    core.refuse = (409, "invalid_transition")
    response = await seller_do(tenants, order_id, "confirm")
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "invalid_transition"
    assert [row.actor_type for row in await recorded(session)] == [
        "admin",
        "admin",
        "vendor",
        "vendor",
    ]


async def test_order_writes_are_limited_per_user(
    tenants: Tenants, core: Core, make_order: Callable[..., Any]
) -> None:
    order_id = await make_order(tenants.a)
    settings = tenants.api.app.state.settings
    limit = settings.rate_limit_order_write_vendor.limit
    for _ in range(limit):
        assert (await seller_do(tenants, order_id, "confirm")).status_code == 200
    response = await seller_do(tenants, order_id, "confirm")
    assert response.status_code == 429
    assert len(core.received) == limit


# --- Reading ---------------------------------------------------------------------------------


async def test_a_seller_lists_only_their_own_orders_newest_first(
    tenants: Tenants, make_order: Callable[..., Any]
) -> None:
    old = await make_order(tenants.a)
    new = await make_order(tenants.a, "confirmed", placed_at=PLACED_AT + timedelta(hours=1))
    await make_order(tenants.b)
    headers = bearer(tenants.a.staff_token)
    response = await tenants.api.http.get("/v1/vendor/orders", headers=headers)
    assert response.status_code == 200, response.text
    body = response.json()
    assert [item["id"] for item in body["items"]] == [str(new), str(old)]
    assert body["total"] == 2
    assert PHONE not in response.text
    filtered = await tenants.api.http.get("/v1/vendor/orders?status=placed", headers=headers)
    assert [item["id"] for item in filtered.json()["items"]] == [str(old)]


@pytest.mark.parametrize(
    "query", ["", "?status=placed&limit=1", "?status=shipped", "?limit=1&offset=50"]
)
async def test_the_list_says_when_the_next_new_order_must_be_confirmed(
    tenants: Tenants, make_order: Callable[..., Any], query: str
) -> None:
    """The soonest confirm-by time of the seller's `placed` orders, whatever the list is showing:
    not another seller's, and not an order that has moved on."""
    soonest = PLACED_AT + timedelta(hours=3)
    await make_order(tenants.a, confirmation_due_at=PLACED_AT + timedelta(hours=9))
    await make_order(tenants.a, confirmation_due_at=soonest)
    await make_order(tenants.a, confirmation_due_at=None)
    await make_order(tenants.a, "confirmed", confirmation_due_at=PLACED_AT)
    await make_order(tenants.b, confirmation_due_at=PLACED_AT)
    headers = bearer(tenants.a.staff_token)
    response = await tenants.api.http.get(f"/v1/vendor/orders{query}", headers=headers)
    assert response.status_code == 200, response.text
    assert response.json()["next_confirmation_due_at"] == "2026-12-01T12:00:00Z"


async def test_with_no_new_order_there_is_no_confirm_by_time(
    tenants: Tenants, make_order: Callable[..., Any]
) -> None:
    await make_order(tenants.a, "confirmed", confirmation_due_at=PLACED_AT)
    await make_order(tenants.b, confirmation_due_at=PLACED_AT)
    headers = bearer(tenants.a.owner_token)
    response = await tenants.api.http.get("/v1/vendor/orders", headers=headers)
    assert response.json()["next_confirmation_due_at"] is None


@pytest.mark.parametrize(
    ("status", "shown"),
    [
        ("placed", False),
        ("cancelled", False),
        ("refunded", False),
        ("confirmed", True),
        ("shipped", True),
        ("delivered", True),
        ("return_requested", True),
        ("returned", True),
    ],
)
async def test_the_phone_is_shown_only_after_confirming(
    tenants: Tenants, make_order: Callable[..., Any], status: str, shown: bool
) -> None:
    order_id = await make_order(tenants.a, status)
    headers = bearer(tenants.a.owner_token)
    response = await tenants.api.http.get(f"/v1/vendor/orders/{order_id}", headers=headers)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["customer_phone"] == (PHONE if shown else None)
    assert (PHONE in response.text) is shown
    assert body["customer_name"] == NAME
    assert body["address"]["line1"] == "12 Sample Lane"
    assert body["items"][0]["title"] == "Linen kurta"
    assert response.headers["Cache-Control"] == "no-store"


async def test_the_history_comes_from_cores_events(
    tenants: Tenants, make_order: Callable[..., Any], session: AsyncSession
) -> None:
    order_id = await make_order(tenants.a, "cancelled", version=3)
    later = PLACED_AT + timedelta(hours=2)
    # Placed (sent twice), then cancelled, then confirmed: the order of arrival does not matter.
    for version, status, at, reason in [
        (1, "placed", None, None),
        (3, "cancelled", later, "Customer asked"),
        (1, "placed", None, None),
        (2, "confirmed", PLACED_AT + timedelta(hours=1), None),
    ]:
        event_id = uuid.uuid4()
        session.add(InboxEvent(event_id=event_id, type="x", aggregate_id=order_id, version=version))
        await session.flush()
        session.add(
            VendorOrderFact(
                order_id=order_id,
                event_id=event_id,
                version=version,
                to_status=status,
                occurred_at=at,
                reason=reason,
            )
        )
    await session.commit()
    headers = bearer(tenants.a.owner_token)
    response = await tenants.api.http.get(f"/v1/vendor/orders/{order_id}/events", headers=headers)
    assert response.status_code == 200, response.text
    events = response.json()["events"]
    assert [(e["status"], e["reason"]) for e in events] == [
        ("placed", None),
        ("confirmed", None),
        ("cancelled", "Customer asked"),
    ]
    assert events[0]["at"] == "2026-12-01T09:00:00Z"


# --- Admin -----------------------------------------------------------------------------------


@pytest.mark.parametrize(("action", "body"), ADMIN_ACTIONS)
async def test_an_admin_action_asks_core_and_records_the_admin(
    tenants: Tenants,
    core: Core,
    make_order: Callable[..., Any],
    session: AsyncSession,
    action: str,
    body: dict[str, Any],
) -> None:
    status, payment = ACTION_STATE.get(action, ("shipped", "pending"))
    order_id = await make_order(tenants.b, status, payment_status=payment)
    response = await admin_do(tenants, order_id, action, body)
    expected = 202 if action == "refund" else 200
    assert response.status_code == expected, response.text
    assert response.json()["id"] == str(order_id)
    (command,) = core.received
    assert command.path == f"/internal/v1/orders/{order_id}/{action}"
    assert command.body == body
    actor = command.headers["X-Actor"].removeprefix("admin_user:")
    asked, done = await recorded(session)
    assert (asked.actor_type, str(asked.actor_id)) == ("admin", actor)
    assert (asked.vendor_id, asked.action, asked.detail) == (tenants.b.vendor.id, action, body)
    assert done.result == "done"


@pytest.mark.parametrize(("action", "body"), ADMIN_ACTIONS)
async def test_an_admin_action_on_an_unknown_order_is_not_found(
    tenants: Tenants, core: Core, action: str, body: dict[str, Any]
) -> None:
    assert (await admin_do(tenants, uuid.uuid4(), action, body)).status_code == 404
    assert core.received == []


async def test_an_accepted_refund_asked_for_again_is_not_sent_to_core_again(
    tenants: Tenants, core: Core, make_order: Callable[..., Any], session: AsyncSession
) -> None:
    """The record says Core took it, so no repeat depends on Core knowing the key."""
    order_id = await paid_order(make_order, tenants.a)
    body = {"amount_paise": 100, "reason": "Damaged"}
    key = str(uuid.uuid4())
    for _ in range(2):
        response = await admin_do(tenants, order_id, "refund", body, key)
        assert response.status_code == 202, response.text
    assert response.json() == {"id": str(order_id), "order": None}
    keys = [command.headers["Idempotency-Key"] for command in core.received]
    assert keys == [f"refund:{order_id}:{key}"]
    assert [row.result for row in await recorded(session)] == ["requested", "done"]
    changed = await admin_do(tenants, order_id, "refund", {**body, "amount_paise": 200}, key)
    assert (changed.status_code, error_code(changed)) == (409, "idempotency_conflict")


async def test_a_refund_without_a_key_is_refused(
    tenants: Tenants, core: Core, make_order: Callable[..., Any]
) -> None:
    order_id = await make_order(tenants.a, "cancelled")
    response = await tenants.api.http.post(
        f"/v1/admin/orders/{order_id}/refund",
        json={"amount_paise": 100, "reason": "x"},
        headers=bearer(tenants.admin_token),
    )
    assert response.status_code == 422
    assert core.received == []


async def test_a_refund_core_only_accepted_has_no_state(
    tenants: Tenants, core: Core, make_order: Callable[..., Any]
) -> None:
    order_id = await paid_order(make_order, tenants.a)
    core.state = {"refund_id": "r1"}
    response = await admin_do(tenants, order_id, "refund", {"amount_paise": 1, "reason": "x"})
    assert response.status_code == 202
    assert response.json() == {"id": str(order_id), "order": None}


@pytest.mark.parametrize(
    "answer",
    [
        {"refund_id": "r1", "status": "processed"},
        {"id": "rfnd_1", "status": "pending", "version": 1},
    ],
)
async def test_an_accepted_refund_with_a_status_of_its_own_is_not_a_failure(
    tenants: Tenants,
    core: Core,
    make_order: Callable[..., Any],
    session: AsyncSession,
    answer: dict[str, Any],
) -> None:
    """Core's `202` may be any object: only one with all of an order's state is read as it."""
    order_id = await paid_order(make_order, tenants.a)
    core.state = answer
    response = await admin_do(tenants, order_id, "refund", {"amount_paise": 100, "reason": "x"})
    assert response.status_code == 202, response.text
    assert response.json() == {"id": str(order_id), "order": None}
    assert [row.result for row in await recorded(session)] == ["requested", "done"]


async def test_a_refund_answered_with_another_orders_state_is_not_reported_as_done(
    tenants: Tenants, core: Core, make_order: Callable[..., Any], session: AsyncSession
) -> None:
    order_id = await paid_order(make_order, tenants.a)
    core.state = {
        "order_id": str(uuid.uuid4()),
        "status": "refunded",
        "payment_status": "refunded",
        "version": 3,
    }
    response = await admin_do(tenants, order_id, "refund", {"amount_paise": 100, "reason": "x"})
    assert response.status_code == 503
    assert (await recorded(session))[-1].result == "unconfirmed"


@pytest.mark.parametrize(
    ("action", "body"),
    [
        ("refund", {"amount_paise": 0, "reason": "x"}),
        ("refund", {"amount_paise": 1.5, "reason": "x"}),
        ("refund", {"amount_paise": 100}),
        ("payment-collected", {"amount_paise": -1, "reference": "r"}),
        ("cancel", {"reason": ""}),
        ("delivery", {"courier_name": "x"}),
        ("deliver", {"note": "x", "status": "delivered"}),
        ("refund", {"amount_paise": "100", "reason": "x"}),
        ("refund", {"amount_paise": True, "reason": "x"}),
        ("refund", {"amount_paise": 10**30, "reason": "x"}),
        ("refund", {"amount_paise": 100, "reason": "x" * 1001}),
        ("refund", {"amount_paise": 100, "reason": "x", "currency": "USD"}),
        ("payment-collected", {"amount_paise": 1, "reference": "UPI\u202e1"}),
        ("payment-collected", {"amount_paise": 1, "reference": "r" * 201}),
        ("delivery", {"courier_name": "a\nb", "tracking_ref": "1"}),
    ],
)
async def test_bad_admin_input_never_reaches_core(
    tenants: Tenants,
    core: Core,
    make_order: Callable[..., Any],
    action: str,
    body: dict[str, Any],
) -> None:
    order_id = await make_order(tenants.a, "shipped")
    assert (await admin_do(tenants, order_id, action, body)).status_code == 422
    assert core.received == []


async def test_an_admin_lists_every_order_without_the_customers_details(
    tenants: Tenants, make_order: Callable[..., Any]
) -> None:
    first = await make_order(tenants.a)
    second = await make_order(tenants.b, "shipped", placed_at=PLACED_AT + timedelta(hours=1))
    headers = bearer(tenants.admin_token)
    response = await tenants.api.http.get("/v1/admin/orders", headers=headers)
    assert response.status_code == 200, response.text
    body = response.json()
    assert [item["id"] for item in body["items"]] == [str(second), str(first)]
    assert body["items"][0]["vendor_id"] == str(tenants.b.vendor.id)
    assert body["total"] == 2
    for private in (PHONE, NAME, "Sample Lane"):
        assert private not in response.text
    filtered = await tenants.api.http.get("/v1/admin/orders?status=shipped", headers=headers)
    assert filtered.json()["total"] == 1


async def test_sellers_and_admins_cannot_use_each_others_routes(
    tenants: Tenants, core: Core, make_order: Callable[..., Any]
) -> None:
    order_id = await make_order(tenants.a)
    seller = bearer(tenants.a.owner_token)
    response = await tenants.api.http.post(
        f"/v1/admin/orders/{order_id}/deliver", json={}, headers=seller
    )
    assert response.status_code == 401
    admin = bearer(tenants.admin_token)
    response = await tenants.api.http.post(f"/v1/vendor/orders/{order_id}/confirm", headers=admin)
    assert response.status_code == 401
    assert core.received == []


# --- The database itself ---------------------------------------------------------------------


@pytest.mark.parametrize(
    ("role", "statement"),
    [
        (SELLER_ROLE, "UPDATE vendor_orders SET status = 'confirmed'"),
        (ADMIN_ROLE, "UPDATE vendor_orders SET status = 'delivered'"),
        (ADMIN_ROLE, "SELECT customer_phone FROM vendor_orders"),
        (ADMIN_ROLE, "SELECT address_snapshot FROM vendor_orders"),
        (SELLER_ROLE, "DELETE FROM vendor_order_actions"),
        (ADMIN_ROLE, "UPDATE vendor_order_actions SET actor_id = NULL"),
    ],
)
async def test_the_web_apps_logins_are_refused(
    session: AsyncSession, tenants: Tenants, role: str, statement: str
) -> None:
    async with as_role(session, role):
        with pytest.raises(DBAPIError, match="permission denied"):
            await session.execute(text(statement))


@pytest.mark.parametrize("forgery", ["admin", "another_user", "another_order"])
async def test_the_seller_login_records_only_its_own_actions(
    session: AsyncSession,
    tenants: Tenants,
    make_order: Callable[..., Any],
    forgery: str,
) -> None:
    mine = await make_order(tenants.a)
    theirs = await make_order(tenants.b)
    row = {
        "command_id": uuid.uuid4(),
        "order_id": theirs if forgery == "another_order" else mine,
        "vendor_id": tenants.a.vendor.id,
        "action": "confirm",
        "actor_type": "admin" if forgery == "admin" else "vendor",
        "actor_id": (tenants.b if forgery == "another_user" else tenants.a).owner.id,
        "result": "requested",
    }
    async with as_role(session, SELLER_ROLE):
        savepoint = await session.begin_nested()
        session.add(VendorOrderAction(**row))
        with pytest.raises(DBAPIError, match="permission denied"):
            await session.flush()
        await savepoint.rollback()


async def test_the_record_cannot_be_rewritten(
    session: AsyncSession, tenants: Tenants, make_order: Callable[..., Any]
) -> None:
    order_id = await make_order(tenants.a)
    session.add(
        VendorOrderAction(
            command_id=uuid.uuid4(),
            order_id=order_id,
            vendor_id=tenants.a.vendor.id,
            action="confirm",
            actor_type="vendor",
            actor_id=tenants.a.owner.id,
            result="requested",
        )
    )
    await session.commit()
    with pytest.raises(DBAPIError, match="append-only|not allowed|cannot"):
        await session.execute(text("UPDATE vendor_order_actions SET action = 'ship'"))


@pytest.mark.parametrize(
    "statement",
    ["DELETE FROM vendor_order_actions", "TRUNCATE vendor_order_actions"],
)
async def test_the_record_cannot_be_emptied_even_by_its_owner(
    session: AsyncSession, tenants: Tenants, make_order: Callable[..., Any], statement: str
) -> None:
    order_id = await make_order(tenants.a)
    session.add(
        VendorOrderAction(
            command_id=uuid.uuid4(),
            order_id=order_id,
            vendor_id=tenants.a.vendor.id,
            action="confirm",
            actor_type="vendor",
            actor_id=tenants.a.owner.id,
            result="requested",
        )
    )
    await session.commit()
    with pytest.raises(DBAPIError, match="append-only"):
        await session.execute(text(statement))


# --- When our own side fails ------------------------------------------------------------------


@pytest.mark.parametrize(("refuse", "status"), [(None, 200), ((409, "payment_pending"), 409)])
async def test_a_database_lost_after_core_answered_still_gives_cores_answer(
    tenants: Tenants,
    core: Core,
    make_order: Callable[..., Any],
    session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    refuse: tuple[int, str] | None,
    status: int,
) -> None:
    """A database that cannot be reached raises `OSError`, not an `SQLAlchemyError`. The log
    names the command by the id we made for it, never by what the caller sent."""
    order_id = await make_order(tenants.a)
    core.refuse = refuse
    commit = session.commit

    async def lost_after_core() -> None:
        if core.received:
            raise ConnectionRefusedError("the database went away")
        await commit()

    monkeypatch.setattr(session, "commit", lost_after_core)
    with caplog.at_level(logging.ERROR, logger="vendor_api.services.order_actions"):
        response = await admin_do(tenants, order_id, "cancel", {"reason": "asked"})
    assert response.status_code == status, response.text
    monkeypatch.undo()
    (asked,) = await recorded(session)
    assert asked.result == "requested"
    (log,) = [r for r in caplog.records if r.name == "vendor_api.services.order_actions"]
    assert log.__dict__["command_id"] == str(asked.command_id)
    assert log.__dict__["result"] == ("refused" if refuse else "done")
    assert str(order_id) not in str(log.__dict__)


# --- Who else may not ------------------------------------------------------------------------


@pytest.mark.parametrize("ended", ["disabled", "suspended"])
async def test_a_disabled_member_or_a_suspended_vendor_cannot_act(
    tenants: Tenants,
    core: Core,
    make_order: Callable[..., Any],
    session: AsyncSession,
    ended: str,
) -> None:
    """Their access token is still in date."""
    order_id = await make_order(tenants.a)
    if ended == "disabled":
        tenants.a.staff.status = "disabled"
    else:
        tenants.a.vendor.status = VendorStatus.SUSPENDED
    await session.commit()
    response = await seller_do(tenants, order_id, "confirm", token=tenants.a.staff_token)
    assert response.status_code == (401 if ended == "disabled" else 403)
    assert core.received == []
    assert await recorded(session) == []


async def test_a_browser_may_send_the_refunds_idempotency_key(tenants: Tenants) -> None:
    origin = tenants.api.admin.state.settings.admin_cors_allowed_origins[0]
    response = await tenants.api.http.options(
        f"/v1/admin/orders/{uuid.uuid4()}/refund",
        headers={
            "Origin": origin,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "authorization,content-type,idempotency-key",
        },
    )
    assert response.status_code == 200, response.text
    assert "idempotency-key" in response.headers["Access-Control-Allow-Headers"].lower()


async def test_text_that_cannot_be_stored_never_reaches_core(
    tenants: Tenants, core: Core, make_order: Callable[..., Any]
) -> None:
    """A lone surrogate, which only an escape in the raw body can carry."""
    order_id = await make_order(tenants.a)
    for path, token in (
        (f"/v1/vendor/orders/{order_id}/cancel", tenants.a.owner_token),
        (f"/v1/admin/orders/{order_id}/cancel", tenants.admin_token),
    ):
        response = await tenants.api.http.post(
            path,
            content=rb'{"reason": "\ud800"}',
            headers=bearer(token, **{"Content-Type": "application/json"}),
        )
        assert response.status_code == 422, path
    assert core.received == []


@pytest.mark.parametrize(
    "query", ["limit=0", "limit=101", "offset=-1", "offset=100001", "status=anything"]
)
async def test_list_bounds(tenants: Tenants, query: str) -> None:
    for path, token in (
        ("/v1/vendor/orders", tenants.a.owner_token),
        ("/v1/admin/orders", tenants.admin_token),
    ):
        response = await tenants.api.http.get(f"{path}?{query}", headers=bearer(token))
        assert response.status_code == 422, path


# --- The admin's order page (#460) ------------------------------------------------------------


def admin_headers(tenants: Tenants, admin: uuid.UUID | None = None) -> dict[str, str]:
    """The tests' admin, or another one (a second person at another desk)."""
    if admin is None:
        return bearer(tenants.admin_token)
    return bearer(tenants.identity.token(["vendor_reviewer"], subject=admin))


async def read_order(tenants: Tenants, order_id: object, suffix: str = "") -> httpx.Response:
    return await tenants.api.http.get(
        f"/v1/admin/orders/{order_id}{suffix}", headers=admin_headers(tenants)
    )


async def refund(
    tenants: Tenants,
    order_id: uuid.UUID,
    key: str,
    amount: int = 105_000,
    reason: str = "Damaged",
    admin: uuid.UUID | None = None,
) -> httpx.Response:
    return await tenants.api.http.post(
        f"/v1/admin/orders/{order_id}/refund",
        json={"amount_paise": amount, "reason": reason},
        headers={**admin_headers(tenants, admin), "Idempotency-Key": key},
    )


def error_code(response: httpx.Response) -> str:
    return str(response.json()["error"]["code"])


PRIVATE = (NAME, PHONE, "Sample Lane", "customer_name", "customer_phone", "address")


async def test_an_admin_reads_an_order_without_the_customers_details(
    tenants: Tenants, make_order: Callable[..., Any]
) -> None:
    order_id = await make_order(tenants.b, "placed")
    response = await read_order(tenants, order_id)
    assert response.status_code == 200, response.text
    assert response.headers["Cache-Control"] == "no-store"
    body = response.json()
    assert body["id"] == str(order_id)
    assert (body["vendor_id"], body["vendor_name"]) == (str(tenants.b.vendor.id), "Brand B")
    assert (body["subtotal_paise"], body["delivery_fee_paise"], body["total_paise"]) == (
        100_000,
        5_000,
        105_000,
    )
    assert (body["commission_bps"], body["commission_paise"], body["vendor_net_paise"]) == (
        1500,
        15_000,
        85_000,
    )
    assert body["items"] == [
        {
            "title": "Linen kurta",
            "size": "M",
            "color": None,
            "image_url": None,
            "unit_price_paise": 100_000,
            "quantity": 1,
        }
    ]
    assert (body["courier_name"], body["tracking_ref"], body["refund"]) == (None, None, None)
    assert body["collection"] is None
    for private in (*PRIVATE, "customer"):
        assert private not in response.text
    listed = await tenants.api.http.get("/v1/admin/orders", headers=admin_headers(tenants))
    assert listed.json()["items"][0]["vendor_name"] == "Brand B"


async def test_an_admin_reads_the_history_without_the_customers_details(
    tenants: Tenants, make_order: Callable[..., Any], session: AsyncSession
) -> None:
    order_id = await make_order(tenants.a, "cancelled", version=2)
    for version, status, reason in [(2, "cancelled", "Customer asked"), (1, "placed", None)]:
        event_id = uuid.uuid4()
        session.add(InboxEvent(event_id=event_id, type="x", aggregate_id=order_id, version=version))
        await session.flush()
        session.add(
            VendorOrderFact(
                order_id=order_id,
                event_id=event_id,
                version=version,
                to_status=status,
                reason=reason,
            )
        )
    await session.commit()
    response = await read_order(tenants, order_id, "/events")
    assert response.status_code == 200, response.text
    assert response.headers["Cache-Control"] == "no-store"
    assert response.json() == {
        "events": [
            {"status": "placed", "at": "2026-12-01T09:00:00Z", "reason": None},
            {"status": "cancelled", "at": None, "reason": "Customer asked"},
        ]
    }


@pytest.mark.parametrize("suffix", ["", "/events"])
async def test_an_unknown_order_page_is_not_found(
    tenants: Tenants, make_order: Callable[..., Any], suffix: str
) -> None:
    order_id = await make_order(tenants.a)
    assert (await read_order(tenants, uuid.uuid4(), suffix)).status_code == 404
    assert (await read_order(tenants, "not-an-id", suffix)).status_code == 422
    for headers in ({}, bearer(tenants.a.owner_token)):
        response = await tenants.api.http.get(
            f"/v1/admin/orders/{order_id}{suffix}", headers=headers
        )
        assert response.status_code == 401


async def test_the_courier_shown_is_the_one_core_last_took(
    tenants: Tenants, core: Core, make_order: Callable[..., Any]
) -> None:
    order_id = await make_order(tenants.a, "confirmed")

    async def courier() -> tuple[str | None, str | None]:
        body = (await read_order(tenants, order_id)).json()
        return body["courier_name"], body["tracking_ref"]

    shipped = await seller_do(tenants, order_id, "ship", {"courier_name": "Bluedart"})
    assert shipped.status_code == 200
    assert await courier() == ("Bluedart", None)
    details = {"courier_name": "Delhivery", "tracking_ref": "AB123"}
    assert (await admin_do(tenants, order_id, "delivery", details)).status_code == 200
    assert await courier() == ("Delhivery", "AB123")
    core.refuse = (409, "invalid_transition")
    other = {"courier_name": "DTDC", "tracking_ref": "ZZ9"}
    assert (await admin_do(tenants, order_id, "delivery", other)).status_code == 409
    assert await courier() == ("Delhivery", "AB123")
    # A ship with no courier details leaves what is known.
    core.refuse = None
    assert (await seller_do(tenants, order_id, "ship")).status_code == 200
    assert await courier() == ("Delhivery", "AB123")


@pytest.mark.parametrize(
    "statement",
    [
        "SELECT * FROM vendor_orders",
        "SELECT customer_name FROM vendor_orders",
        "SELECT * FROM vendor_order_items",
        "SELECT * FROM vendor_order_facts",
        "SELECT * FROM vendor_deleted_customers",
        "SELECT * FROM inbox_events",
        "UPDATE vendor_order_items SET quantity = 2",
    ],
)
async def test_the_admin_login_reads_only_what_the_order_page_shows(
    session: AsyncSession, tenants: Tenants, statement: str
) -> None:
    async with as_role(session, ADMIN_ROLE):
        with pytest.raises(DBAPIError, match="permission denied"):
            await session.execute(text(statement))


# --- Money: the limits hold on the server --------------------------------------------------------


@pytest.mark.parametrize(
    ("status", "payment"),
    [
        ("placed", "paid"),
        ("shipped", "paid"),
        ("delivered", "pending"),
        ("cancelled", "failed"),
        ("refunded", "refunded"),
    ],
)
async def test_only_money_received_on_a_finished_order_is_refunded(
    tenants: Tenants,
    core: Core,
    make_order: Callable[..., Any],
    session: AsyncSession,
    status: str,
    payment: str,
) -> None:
    order_id = await make_order(tenants.a, status, payment_status=payment)
    response = await refund(tenants, order_id, str(uuid.uuid4()))
    assert response.status_code == 409, response.text
    assert error_code(response) == "invalid_transition"
    assert core.received == []
    assert await recorded(session) == []


@pytest.mark.parametrize("status", ["delivered", "returned", "cancelled"])
async def test_a_paid_finished_order_can_be_refunded_up_to_its_total(
    tenants: Tenants,
    core: Core,
    make_order: Callable[..., Any],
    session: AsyncSession,
    status: str,
) -> None:
    order_id = await paid_order(make_order, tenants.a, status)
    above = await refund(tenants, order_id, str(uuid.uuid4()), 105_001)
    assert above.status_code == 422
    assert above.json()["error"]["details"][0]["loc"] == ["body", "amount_paise"]
    assert core.received == []
    assert await recorded(session) == []
    assert (await refund(tenants, order_id, str(uuid.uuid4()))).status_code == 202


@pytest.mark.parametrize(
    ("status", "payment", "method"),
    [
        ("confirmed", "pending", "cod"),
        ("delivered", "paid", "cod"),
        ("delivered", "failed", "cod"),
        ("delivered", "pending", "online"),
        ("cancelled", "pending", "cod"),
    ],
)
async def test_money_is_recorded_only_for_an_order_that_waits_for_it(
    tenants: Tenants,
    core: Core,
    make_order: Callable[..., Any],
    status: str,
    payment: str,
    method: str,
) -> None:
    order_id = await make_order(tenants.a, status, payment_status=payment, payment_method=method)
    body = {"amount_paise": 105_000, "reference": "UTR 1"}
    response = await admin_do(tenants, order_id, "payment-collected", body)
    assert response.status_code == 409, response.text
    assert error_code(response) == "invalid_transition"
    assert core.received == []


async def test_a_delivery_the_copy_does_not_show_yet_is_for_core_to_judge(
    tenants: Tenants, core: Core, make_order: Callable[..., Any]
) -> None:
    order_id = await make_order(tenants.a, "shipped")
    core.refuse = (409, "invalid_transition")
    body = {"amount_paise": 105_000, "reference": "UTR 1"}
    response = await admin_do(tenants, order_id, "payment-collected", body)
    assert response.status_code == 409
    assert len(core.received) == 1


@pytest.mark.parametrize("amount", [104_999, 105_001])
async def test_a_short_or_over_amount_is_not_recorded(
    tenants: Tenants, core: Core, make_order: Callable[..., Any], amount: int
) -> None:
    order_id = await make_order(tenants.a, "delivered", payment_method="upi_on_delivery")
    body = {"amount_paise": amount, "reference": "UTR 1"}
    response = await admin_do(tenants, order_id, "payment-collected", body)
    assert response.status_code == 422
    assert response.json()["error"]["details"][0]["loc"] == ["body", "amount_paise"]
    assert core.received == []


async def test_a_second_admin_does_not_repeat_a_refund(
    tenants: Tenants, core: Core, make_order: Callable[..., Any], session: AsyncSession
) -> None:
    """The copy still says `paid` until Core's event arrives: the record of actions says no."""
    order_id = await paid_order(make_order, tenants.a)
    first = str(uuid.uuid4())
    assert (await refund(tenants, order_id, first, 500)).status_code == 202
    for other in (None, uuid.uuid4()):
        response = await refund(tenants, order_id, str(uuid.uuid4()), 500, admin=other)
        assert response.status_code == 409, response.text
        assert error_code(response) == "refund_already_sent"
    assert len(core.received) == 1
    shown = (await read_order(tenants, order_id)).json()["refund"]
    assert (shown["state"], shown["amount_paise"], shown["reason"]) == ("accepted", 500, "Damaged")
    assert shown["idempotency_key"] is None
    # The same refund asked for again is answered from the record.
    assert (await refund(tenants, order_id, first, 500)).status_code == 202
    assert len(core.received) == 1


async def test_a_refund_that_may_have_been_made_can_only_be_sent_again_as_it_was(
    tenants: Tenants, core: Core, make_order: Callable[..., Any]
) -> None:
    order_id = await paid_order(make_order, tenants.a)
    key = str(uuid.uuid4())
    core.broken = "lost"
    assert (await refund(tenants, order_id, key, 500)).status_code == 503
    shown = (await read_order(tenants, order_id)).json()["refund"]
    assert shown == {
        "state": "unconfirmed",
        "amount_paise": 500,
        "reason": "Damaged",
        "idempotency_key": key,
        "requested_at": shown["requested_at"],
    }
    sent = len(core.received)
    new = await refund(tenants, order_id, str(uuid.uuid4()), 500, admin=uuid.uuid4())
    assert (new.status_code, error_code(new)) == (409, "refund_unconfirmed")
    changed = await refund(tenants, order_id, key, 600)
    assert (changed.status_code, error_code(changed)) == (409, "idempotency_conflict")
    assert len(core.received) == sent
    # Core unreachable on the retry: it still may have been made the first time.
    core.broken = "down"
    assert (await refund(tenants, order_id, key, 500)).status_code == 503
    assert (await read_order(tenants, order_id)).json()["refund"]["state"] == "unconfirmed"
    # Another admin may retry it: one refund, under one key.
    core.broken = None
    assert (await refund(tenants, order_id, key, 500, admin=uuid.uuid4())).status_code == 202
    assert {c.headers["Idempotency-Key"] for c in core.received} == {f"refund:{order_id}:{key}"}
    assert (await read_order(tenants, order_id)).json()["refund"]["state"] == "accepted"


@pytest.mark.parametrize("failure", ["refused", "down"])
async def test_a_refund_that_was_not_made_leaves_the_order_refundable(
    tenants: Tenants, core: Core, make_order: Callable[..., Any], failure: str
) -> None:
    order_id = await paid_order(make_order, tenants.a)
    key = str(uuid.uuid4())
    if failure == "refused":
        core.refuse = (422, "validation_error")
    else:
        core.broken = "down"
    assert (await refund(tenants, order_id, key, 500)).status_code in (422, 503)
    assert (await read_order(tenants, order_id)).json()["refund"] is None
    core.refuse, core.broken = None, None
    # The same dialog, the amount corrected; or a new dialog.
    assert (await refund(tenants, order_id, key, 400)).status_code == 202


async def test_core_saying_no_to_the_retry_frees_the_order(
    tenants: Tenants, core: Core, make_order: Callable[..., Any]
) -> None:
    order_id = await paid_order(make_order, tenants.a)
    key = str(uuid.uuid4())
    core.broken = "lost"
    assert (await refund(tenants, order_id, key, 500)).status_code == 503
    core.broken, core.refuse = None, (422, "validation_error")
    assert (await refund(tenants, order_id, key, 500)).status_code == 422
    assert (await read_order(tenants, order_id)).json()["refund"] is None
    # But a key Core knows with another body was taken by it.
    order_id = await paid_order(make_order, tenants.a)
    core.broken, core.refuse = "lost", None
    assert (await refund(tenants, order_id, key, 500)).status_code == 503
    core.broken, core.refuse = None, (409, "idempotency_conflict")
    assert (await refund(tenants, order_id, key, 500)).status_code == 409
    assert (await read_order(tenants, order_id)).json()["refund"]["state"] == "unconfirmed"


async def test_a_refund_with_no_recorded_result_counts_as_maybe_made(
    tenants: Tenants, core: Core, make_order: Callable[..., Any], session: AsyncSession
) -> None:
    """The process died, or the database was lost, after Core was asked."""
    order_id = await paid_order(make_order, tenants.a)
    key = uuid.uuid4()
    session.add(
        VendorOrderAction(
            created_at=datetime.now(UTC) - timedelta(minutes=5),
            command_id=uuid.uuid4(),
            order_id=order_id,
            vendor_id=tenants.a.vendor.id,
            action="refund",
            actor_type="admin",
            actor_id=uuid.uuid4(),
            result="requested",
            detail={"amount_paise": 500, "reason": "Damaged"},
            idempotency_key=f"refund:{order_id}:{key}",
        )
    )
    await session.commit()
    response = await refund(tenants, order_id, str(uuid.uuid4()), 500)
    assert (response.status_code, error_code(response)) == (409, "refund_unconfirmed")
    shown = (await read_order(tenants, order_id)).json()["refund"]
    assert (shown["state"], shown["idempotency_key"]) == ("unconfirmed", str(key))
    assert (await refund(tenants, order_id, str(key), 500)).status_code == 202


async def test_a_shipped_cash_order_is_delivered_collected_and_refunded(
    tenants: Tenants, core: Core, make_order: Callable[..., Any], session: AsyncSession
) -> None:
    """The whole path of #460 against the stand-in Core, whose events move the copy."""
    order_id = await make_order(tenants.a, "shipped")

    async def core_reports(**values: Any) -> None:
        await session.execute(
            update(VendorOrder).where(VendorOrder.order_id == order_id).values(**values)
        )
        await session.commit()

    assert (await admin_do(tenants, order_id, "deliver", {})).status_code == 200
    await core_reports(status="delivered", version=2)
    core.state = {"status": "delivered", "payment_status": "paid", "version": 3}
    money = {"amount_paise": 105_000, "reference": "UTR 4021"}
    assert (await admin_do(tenants, order_id, "payment-collected", money)).status_code == 200
    await core_reports(payment_status="paid", version=3)
    assert (await refund(tenants, order_id, str(uuid.uuid4()), 50_000)).status_code == 202
    again = await refund(tenants, order_id, str(uuid.uuid4()), 50_000)
    assert (again.status_code, error_code(again)) == (409, "refund_already_sent")
    shown = (await read_order(tenants, order_id)).json()
    assert (shown["status"], shown["payment_status"]) == ("delivered", "paid")
    assert (shown["refund"]["state"], shown["refund"]["amount_paise"]) == ("accepted", 50_000)
    sent = [command.path.rsplit("/", 1)[-1] for command in core.received]
    assert sent == ["deliver", "payment-collected", "refund"]


async def test_refunds_recorded_before_the_key_was_kept_still_read(
    tenants: Tenants, core: Core, make_order: Callable[..., Any], session: AsyncSession
) -> None:
    """Rows written before 0027 have no key, so such a refund cannot be sent again, and one of
    them that Core refused says nothing about the others."""
    order_id = await paid_order(make_order, tenants.a)
    asked, refused = uuid.uuid4(), uuid.uuid4()
    for command_id, result in (
        (asked, "requested"),
        (refused, "requested"),
        (refused, "refused"),
    ):
        session.add(
            VendorOrderAction(
                command_id=command_id,
                order_id=order_id,
                vendor_id=tenants.a.vendor.id,
                action="refund",
                actor_type="admin",
                actor_id=uuid.uuid4(),
                result=result,
                detail={"amount_paise": 500, "reason": "Damaged"},
            )
        )
        await session.flush()
    await session.commit()
    response = await read_order(tenants, order_id)
    assert response.status_code == 200
    shown = response.json()["refund"]
    assert (shown["state"], shown["idempotency_key"]) == ("unconfirmed", None)
    again = await refund(tenants, order_id, str(uuid.uuid4()), 500)
    assert (again.status_code, error_code(again)) == (409, "refund_unconfirmed")
    assert core.received == []


async def test_the_seller_login_cannot_settle_an_admins_refund(
    tenants: Tenants, core: Core, make_order: Callable[..., Any], session: AsyncSession
) -> None:
    order_id = await paid_order(make_order, tenants.a)
    core.broken = "lost"
    assert (await refund(tenants, order_id, str(uuid.uuid4()), 500)).status_code == 503
    command_id = await session.scalar(
        select(VendorOrderAction.command_id).where(VendorOrderAction.order_id == order_id).limit(1)
    )
    async with as_role(session, SELLER_ROLE):
        session.add(
            VendorOrderAction(
                command_id=command_id,
                order_id=order_id,
                vendor_id=tenants.a.vendor.id,
                action="refund",
                actor_type="vendor",
                actor_id=tenants.a.owner.id,
                result="refused",
            )
        )
        await session.commit()
    core.broken = None
    response = await refund(tenants, order_id, str(uuid.uuid4()), 500)
    assert (response.status_code, error_code(response)) == (409, "refund_unconfirmed")


async def test_a_refund_still_waiting_for_core_is_not_sent_a_second_time(
    tenants: Tenants, core: Core, make_order: Callable[..., Any], session: AsyncSession
) -> None:
    """Asked moments ago with no result yet: a retry now would be a second request in flight."""
    order_id = await paid_order(make_order, tenants.a)
    key = uuid.uuid4()
    session.add(
        VendorOrderAction(
            command_id=uuid.uuid4(),
            order_id=order_id,
            vendor_id=tenants.a.vendor.id,
            action="refund",
            actor_type="admin",
            actor_id=uuid.uuid4(),
            result="requested",
            detail={"amount_paise": 500, "reason": "Damaged"},
            idempotency_key=f"refund:{order_id}:{key}",
        )
    )
    await session.commit()
    response = await refund(tenants, order_id, str(key), 500, admin=uuid.uuid4())
    assert (response.status_code, error_code(response)) == (409, "refund_in_progress")
    assert core.received == []
    assert len(await recorded(session)) == 1


# --- Money collected: recorded once -------------------------------------------------------------

COLLECTED = {"amount_paise": 105_000, "reference": "UTR 4021"}
PAID_STATE = {"status": "delivered", "payment_status": "paid", "version": 2}


async def collect(
    tenants: Tenants,
    order_id: uuid.UUID,
    key: str,
    reference: str = "UTR 4021",
    admin: uuid.UUID | None = None,
) -> httpx.Response:
    return await tenants.api.http.post(
        f"/v1/admin/orders/{order_id}/payment-collected",
        json={**COLLECTED, "reference": reference},
        headers={**admin_headers(tenants, admin), "Idempotency-Key": key},
    )


async def collection_of(tenants: Tenants, order_id: uuid.UUID) -> dict[str, Any] | None:
    shown: dict[str, Any] | None = (await read_order(tenants, order_id)).json()["collection"]
    if shown is not None:
        shown.pop("requested_at")
    return shown


async def test_a_second_payment_is_not_recorded_while_the_copy_still_says_pending(
    tenants: Tenants, core: Core, make_order: Callable[..., Any], session: AsyncSession
) -> None:
    order_id = await make_order(tenants.a, "delivered")
    core.state = PAID_STATE
    first = str(uuid.uuid4())
    assert (await collect(tenants, order_id, first)).status_code == 200
    for other in (None, uuid.uuid4()):
        response = await collect(tenants, order_id, str(uuid.uuid4()), "UTR 9", admin=other)
        assert response.status_code == 409, response.text
        assert error_code(response) == "payment_already_recorded"
    assert [c.headers["Idempotency-Key"] for c in core.received] == [
        f"collected:{order_id}:{first}"
    ]
    assert await collection_of(tenants, order_id) == {
        "state": "accepted",
        "amount_paise": 105_000,
        "reference": "UTR 4021",
        "idempotency_key": None,
    }


@pytest.mark.parametrize("copied", ["pending", "paid"])
async def test_a_recorded_payment_asked_for_again_is_answered_from_the_record(
    tenants: Tenants,
    core: Core,
    make_order: Callable[..., Any],
    session: AsyncSession,
    copied: str,
) -> None:
    order_id = await make_order(tenants.a, "delivered")
    core.state = PAID_STATE
    key = str(uuid.uuid4())
    assert (await collect(tenants, order_id, key)).status_code == 200
    await session.execute(
        update(VendorOrder).where(VendorOrder.order_id == order_id).values(payment_status=copied)
    )
    await session.commit()
    again = await collect(tenants, order_id, key)
    assert again.status_code == 200, again.text
    assert again.json() == {
        "id": str(order_id),
        "status": "delivered",
        "payment_status": "paid",
        "version": 1,
    }
    assert len(core.received) == 1
    changed = await collect(tenants, order_id, key, "UTR 9")
    assert (changed.status_code, error_code(changed)) == (409, "idempotency_conflict")


async def test_a_payment_that_may_have_been_recorded_can_only_be_sent_again_as_it_was(
    tenants: Tenants, core: Core, make_order: Callable[..., Any]
) -> None:
    order_id = await make_order(tenants.a, "delivered")
    key = str(uuid.uuid4())
    core.broken = "lost"
    assert (await collect(tenants, order_id, key)).status_code == 503
    assert await collection_of(tenants, order_id) == {
        "state": "unconfirmed",
        "amount_paise": 105_000,
        "reference": "UTR 4021",
        "idempotency_key": key,
    }
    sent = len(core.received)
    new = await collect(tenants, order_id, str(uuid.uuid4()), admin=uuid.uuid4())
    assert (new.status_code, error_code(new)) == (409, "payment_unconfirmed")
    changed = await collect(tenants, order_id, key, "UTR 9")
    assert (changed.status_code, error_code(changed)) == (409, "idempotency_conflict")
    assert len(core.received) == sent
    core.broken, core.state = None, PAID_STATE
    assert (await collect(tenants, order_id, key, admin=uuid.uuid4())).status_code == 200
    assert {c.headers["Idempotency-Key"] for c in core.received} == {f"collected:{order_id}:{key}"}
    assert (await collection_of(tenants, order_id) or {})["state"] == "accepted"


@pytest.mark.parametrize("failure", ["refused", "down"])
async def test_a_payment_that_was_not_recorded_can_be_recorded_anew(
    tenants: Tenants, core: Core, make_order: Callable[..., Any], failure: str
) -> None:
    order_id = await make_order(tenants.a, "shipped")
    if failure == "refused":
        core.refuse = (409, "invalid_transition")
    else:
        core.broken = "down"
    assert (await collect(tenants, order_id, str(uuid.uuid4()))).status_code in (409, 503)
    assert await collection_of(tenants, order_id) is None
    core.refuse, core.broken, core.state = None, None, PAID_STATE
    assert (await collect(tenants, order_id, str(uuid.uuid4()), "UTR 9")).status_code == 200


async def test_a_payment_without_a_key_is_refused(
    tenants: Tenants, core: Core, make_order: Callable[..., Any]
) -> None:
    order_id = await make_order(tenants.a, "delivered")
    response = await tenants.api.http.post(
        f"/v1/admin/orders/{order_id}/payment-collected",
        json=COLLECTED,
        headers=admin_headers(tenants),
    )
    assert response.status_code == 422, response.text
    assert core.received == []


@pytest.mark.parametrize(
    ("method", "suffix"),
    [
        ("GET", ""),
        ("GET", "/{id}"),
        ("GET", "/{id}/events"),
        ("POST", "/{id}/deliver"),
        ("POST", "/{id}/cancel"),
        ("POST", "/{id}/payment-collected"),
        ("POST", "/{id}/delivery"),
        ("POST", "/{id}/refund"),
    ],
)
async def test_an_admin_without_the_role_is_refused_on_every_order_route(
    tenants: Tenants, core: Core, make_order: Callable[..., Any], method: str, suffix: str
) -> None:
    order_id = await paid_order(make_order, tenants.a)
    response = await tenants.api.http.request(
        method,
        "/v1/admin/orders" + suffix.format(id=order_id),
        json={} if method == "POST" else None,
        headers=bearer(tenants.identity.token([]), **{"Idempotency-Key": str(uuid.uuid4())}),
    )
    assert response.status_code == 403, response.text
    assert core.received == []


@pytest.fixture
async def committed_order(migrated_db: str) -> AsyncIterator[tuple[AsyncEngine, uuid.UUID]]:
    """A paid, cancelled order that is really committed, for requests on their own connections."""
    engine = create_async_engine(async_url(migrated_db), poolclass=NullPool)
    tag, order_id = uuid.uuid4().hex[:10], uuid.uuid4()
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
        db.add(
            VendorOrder(
                order_id=order_id,
                number=f"SZ-{tag}",
                vendor_id=vendor.id,
                customer_id=uuid.uuid4(),
                status="cancelled",
                payment_method="online",
                payment_status="paid",
                subtotal_paise=100_000,
                delivery_fee_paise=5_000,
                total_paise=105_000,
                commission_bps=1500,
                commission_paise=15_000,
                vendor_net_paise=85_000,
                placed_at=PLACED_AT,
                version=1,
            )
        )
        await db.commit()
    try:
        yield engine, order_id
    finally:
        async with engine.begin() as connection:
            # The record of actions is append-only; this database is the tests' own.
            await connection.execute(text("SET LOCAL session_replication_role = replica"))
            for statement in (
                "DELETE FROM vendor_order_actions WHERE vendor_id = :v",
                "DELETE FROM vendor_orders WHERE vendor_id = :v",
                "DELETE FROM vendors WHERE id = :v",
            ):
                await connection.execute(text(statement), {"v": vendor.id})
        await engine.dispose()


@pytest.mark.parametrize("one_key", [False, True], ids=["four-dialogs", "one-key"])
@pytest.mark.parametrize("action", ["refund", "payment-collected"])
async def test_two_admins_moving_money_at_the_same_moment_reach_core_once(
    tenants: Tenants,
    committed_order: tuple[AsyncEngine, uuid.UUID],
    one_key: bool,
    action: str,
) -> None:
    """Real connections and commits on the admin app's database role, as in production. One key
    is a retry pressed while the first request is still with Core."""
    engine, order_id = committed_order
    accepted = 202
    if action == "payment-collected":
        accepted = 200
        async with engine.begin() as connection:
            await connection.execute(
                text(
                    "UPDATE vendor_orders SET status = 'delivered', payment_status = 'pending', "
                    "payment_method = 'cod' WHERE order_id = :o"
                ),
                {"o": order_id},
            )
    received: list[str] = []

    async def slow_core(request: httpx.Request) -> httpx.Response:
        received.append(request.headers["Idempotency-Key"])
        await asyncio.sleep(0.2)
        if action == "refund":
            return httpx.Response(202, json={})
        return httpx.Response(200, json={"order_id": str(order_id), **PAID_STATE})

    client = CoreClient(
        "https://core.test",
        RequestSigner(SigningKey("k1", b"0123456789abcdef0123456789abcdef")),
        transport=httpx.MockTransport(slow_core),
    )

    async def own_session() -> AsyncIterator[AsyncSession]:
        async with AsyncSession(engine, expire_on_commit=False) as db:
            await db.execute(text(f"SET ROLE {ADMIN_ROLE}"))
            try:
                yield db
            finally:
                await db.rollback()
                await db.execute(text("RESET ROLE"))

    admin_app = tenants.api.admin_app
    assert admin_app is not None
    admin_app.state.core = client
    admin_app.dependency_overrides[get_session] = own_session
    try:
        shared = str(uuid.uuid4())
        keys = [shared if one_key else str(uuid.uuid4()) for _ in range(4)]
        send = refund if action == "refund" else collect
        answers = await asyncio.gather(
            *(send(tenants, order_id, key, admin=uuid.uuid4()) for key in keys)
        )
    finally:
        await client.close()
    assert len(received) == 1
    statuses = sorted(a.status_code for a in answers)
    if one_key:
        # A retry that arrives after Core's answer is answered from the record.
        assert set(statuses) <= {accepted, 409} and accepted in statuses, statuses
    else:
        assert statuses == [accepted, 409, 409, 409]
