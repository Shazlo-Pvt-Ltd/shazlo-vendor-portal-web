"""The seller's and the admin's order routes (issue #458; design 5.5 and 6): they read the copy,
ask Core to change the order (ADR 0008) and record who asked."""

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
from sqlalchemy import select, text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession
from support import ADMIN_ROLE, SELLER_ROLE, as_role, without_request_id

from vendor_api.db.models import (
    InboxEvent,
    VendorOrder,
    VendorOrderAction,
    VendorOrderFact,
    VendorOrderItem,
    VendorStatus,
)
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
    headers = {"Idempotency-Key": key or str(uuid.uuid4())} if action == "refund" else {}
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
    order_id = await make_order(tenants.b, "shipped")
    response = await admin_do(tenants, order_id, action, body)
    status = 202 if action == "refund" else 200
    assert response.status_code == status, response.text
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


async def test_a_double_clicked_refund_reaches_core_under_one_key(
    tenants: Tenants, core: Core, make_order: Callable[..., Any]
) -> None:
    order_id = await make_order(tenants.a, "cancelled")
    body = {"amount_paise": 100, "reason": "Damaged"}
    key = str(uuid.uuid4())
    for used in (key, key, str(uuid.uuid4())):
        assert (await admin_do(tenants, order_id, "refund", body, used)).status_code == 202
    keys = [command.headers["Idempotency-Key"] for command in core.received]
    assert keys[0] == keys[1] != keys[2]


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
    order_id = await make_order(tenants.a, "cancelled")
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
    order_id = await make_order(tenants.a, "cancelled")
    core.state = answer
    response = await admin_do(tenants, order_id, "refund", {"amount_paise": 100, "reason": "x"})
    assert response.status_code == 202, response.text
    assert response.json() == {"id": str(order_id), "order": None}
    assert [row.result for row in await recorded(session)] == ["requested", "done"]


async def test_a_refund_answered_with_another_orders_state_is_not_reported_as_done(
    tenants: Tenants, core: Core, make_order: Callable[..., Any], session: AsyncSession
) -> None:
    order_id = await make_order(tenants.a, "cancelled")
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
