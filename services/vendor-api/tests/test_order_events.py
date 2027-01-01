"""`POST /internal/v1/events` (issue #457): who may send, and what an event changes."""

import hashlib
import hmac
import itertools
import json
import logging
import random
import time
import uuid
from collections.abc import AsyncIterator, Callable
from typing import Any

import httpx
import pytest
from order_events_support import (
    CUSTOMER_ID,
    ORDER_ID,
    PATH,
    PERSONAL,
    SECRET,
    Receiver,
    changed,
    example,
    examples,
    headers,
    make_receiver,
    tables,
)
from shazlo_security.asgi import security_headers
from shazlo_security.signing import sign_v1
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from vendor_api.admin_app import create_admin_app
from vendor_api.app import create_seller_app
from vendor_api.core.logging import JsonFormatter
from vendor_api.core.settings import Settings
from vendor_api.db.models import Vendor, VendorOrder, VendorOrderItem
from vendor_api.events_app import create_events_app
from vendor_api.services.email import EmailTemplate


@pytest.fixture
async def receiver(
    settings: Settings, override: Callable[..., Settings], session: AsyncSession
) -> AsyncIterator[Receiver]:
    async for made in make_receiver(settings, override, session):
        yield made


async def the_order(session: AsyncSession) -> VendorOrder:
    query = select(VendorOrder).where(VendorOrder.order_id == ORDER_ID)
    return (await session.scalars(query.execution_options(populate_existing=True))).one()


async def forget(session: AsyncSession) -> None:
    """Empties what events write, so a test can replay them from nothing."""
    await session.execute(
        text(
            "TRUNCATE inbox_events, vendor_order_facts, vendor_deleted_customers, "
            "vendor_order_items, vendor_orders"
        )
    )
    await session.commit()


async def nothing_stored(session: AsyncSession) -> bool:
    return not any((await tables(session)).values())


# --- Who may send ----------------------------------------------------------------------------


def body_of(event: dict[str, Any]) -> bytes:
    return json.dumps(event).encode()


def without(sent: dict[str, str], name: str) -> dict[str, str]:
    assert name in sent
    return {key: value for key, value in sent.items() if key != name}


@pytest.mark.parametrize(
    "tamper",
    [
        lambda body: (body, headers(body, secret="x" * 40)),
        lambda body: (body + b" ", headers(body)),
        lambda body: (body, headers(body, timestamp=int(time.time()) - 62)),
        lambda body: (body, headers(body, timestamp=int(time.time()) + 62)),
        lambda body: (body, headers(body, service="vendor")),
        lambda body: (body, headers(body, key_id="k9")),
        lambda body: (body, {**headers(body), "X-Shazlo-Signature": "v2=" + "0" * 64}),
        lambda body: (body, {**headers(body), "X-Shazlo-Signature": b"v2=" + b"\xe9" * 64}),
        lambda body: (body, {**headers(body), "X-Shazlo-Timestamp": "soon"}),
        lambda body: (body, {**headers(body), "X-Shazlo-Timestamp": str(int(time.time()) - 1)}),
        lambda body: (body, without(headers(body), "X-Shazlo-Signature")),
        lambda body: (body, without(headers(body), "X-Shazlo-Timestamp")),
        lambda body: (body, without(headers(body), "X-Shazlo-Key-Id")),
        lambda body: (body, without(headers(body), "X-Service")),
        lambda body: (body, {}),
    ],
    ids=[
        "wrong-secret",
        "body-changed",
        "old",
        "future",
        "wrong-sender",
        "unknown-key",
        "wrong-signature",
        "not-ascii",
        "bad-timestamp",
        "timestamp-changed",
        "no-signature",
        "no-timestamp",
        "no-key-id",
        "no-sender",
        "bare",
    ],
)
async def test_an_unsigned_or_old_request_is_refused_and_stores_nothing(
    receiver: Receiver, session: AsyncSession, tamper: Callable[[bytes], Any]
) -> None:
    body, sent = tamper(body_of(example("order-placed")))
    response = await receiver.post(body, sent)
    assert response.status_code == 401
    assert response.json()["error"]["code"] == "unauthenticated"
    assert await nothing_stored(session)
    assert receiver.emails.sent == []


def unsigned_path_headers(body: bytes) -> dict[str, str]:
    """The form design 8.1 had: a hex HMAC over `timestamp.body`, with no method or path."""
    stamp = str(int(time.time()))
    signature = hmac.new(SECRET.encode(), f"{stamp}.".encode() + body, hashlib.sha256)
    return {"X-Service": "core", "X-Timestamp": stamp, "X-Signature": signature.hexdigest()}


def v1_headers(body: bytes) -> dict[str, str]:
    """ADR 0003's old `v1=`, in the new headers: it does not cover the path either."""
    sent = headers(body)
    return sent | {
        "X-Shazlo-Signature": sign_v1(SECRET.encode(), int(sent["X-Shazlo-Timestamp"]), body)
    }


def bare_hex_headers(body: bytes) -> dict[str, str]:
    old = unsigned_path_headers(body)
    return headers(body) | {
        "X-Shazlo-Timestamp": old["X-Timestamp"],
        "X-Shazlo-Signature": old["X-Signature"],
    }


@pytest.mark.parametrize("old_form", [unsigned_path_headers, v1_headers, bare_hex_headers])
async def test_a_signature_that_leaves_the_path_unsigned_is_refused(
    receiver: Receiver, session: AsyncSession, old_form: Callable[[bytes], dict[str, str]]
) -> None:
    body = body_of(example("order-placed"))
    response = await receiver.post(body, old_form(body))
    assert response.status_code == 401
    assert await nothing_stored(session)


@pytest.mark.parametrize(
    ("method", "target"),
    [
        ("PUT", PATH),
        ("GET", PATH),
        ("POST", "/internal/v1/versions"),
        ("POST", "/internal/v1/orders/11111111-1111-4111-8111-111111111111/cancel"),
        ("POST", PATH + "/"),
        ("POST", PATH + "?replay=1"),
        ("POST", "/internal/v1/%65vents"),
    ],
)
async def test_a_signature_made_for_another_request_is_refused(
    receiver: Receiver, session: AsyncSession, method: str, target: str
) -> None:
    body = body_of(example("order-placed"))
    response = await receiver.post(body, headers(body, method=method, target=target))
    assert response.status_code == 401
    assert await nothing_stored(session)


@pytest.mark.parametrize(
    ("method", "target", "answer"),
    [
        # The app routes these to the events handler, which sees that it is not what was signed.
        ("POST", PATH + "?replay=1", 401),
        ("POST", "/internal/v1/%65vents", 401),
        ("PUT", PATH, 405),
        ("PATCH", PATH, 405),
        ("DELETE", PATH, 405),
        ("POST", "/internal/v1/versions", 404),
    ],
)
async def test_a_captured_request_cannot_be_sent_elsewhere(
    receiver: Receiver, session: AsyncSession, method: str, target: str, answer: int
) -> None:
    body = body_of(example("order-placed"))
    captured = headers(body)
    response = await receiver.http.request(method, target, content=body, headers=captured)
    assert response.status_code == answer
    assert await nothing_stored(session)


async def test_a_captured_request_repeated_as_it_was_changes_nothing(
    receiver: Receiver, session: AsyncSession
) -> None:
    body = body_of(example("order-placed"))
    captured = headers(body)
    assert (await receiver.post(body, captured)).json() == {"status": "accepted"}
    stored = await tables(session)
    assert (await receiver.post(body, captured)).json() == {"status": "duplicate"}
    assert await tables(session) == stored
    assert len(receiver.emails.sent) == 1


async def test_the_configured_key_id_is_the_one_accepted(
    settings: Settings, override: Callable[..., Settings]
) -> None:
    app = create_events_app(
        override(
            settings,
            internal_hmac_secret_inbound=SECRET,
            internal_hmac_key_id_inbound="core-2",
        ),
        readiness_checks={},
    )
    # A body that is no event: 422 means the signature passed, and nothing reaches the database.
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://vendor-events"
    ) as http:
        for key_id, answer in (("core-2", 422), ("k1", 401)):
            sent = headers(b"[]", key_id=key_id)
            response = await http.post(PATH, content=b"[]", headers=sent)
            assert response.status_code == answer, key_id


def test_the_key_id_defaults_to_k1_and_a_bad_one_is_refused(
    settings: Settings, override: Callable[..., Settings]
) -> None:
    for unset in ({}, {"internal_hmac_key_id_inbound": " "}):
        made = override(settings, internal_hmac_secret_inbound=SECRET, **unset)
        assert made.internal_hmac_key_id_inbound == "k1"
    with pytest.raises(ValueError, match="INTERNAL_HMAC_KEY_ID_INBOUND"):
        override(settings, internal_hmac_secret_inbound=SECRET, internal_hmac_key_id_inbound="a b")


async def test_nothing_is_parsed_before_the_signature(receiver: Receiver) -> None:
    response = await receiver.post(b"not json", {})
    assert response.status_code == 401


async def test_a_body_over_the_limit_is_refused(receiver: Receiver) -> None:
    body = b" " * (1024 * 1024 + 1)
    assert (await receiver.post(body, headers(body))).status_code == 413


async def test_every_answer_carries_the_security_headers(receiver: Receiver) -> None:
    large = b" " * (1024 * 1024 + 1)
    for response in (
        await receiver.send(example("order-placed")),
        await receiver.post(b"{}", {}),
        await receiver.post(large, headers(large)),
        await receiver.http.get("/nowhere"),
    ):
        for name, value in security_headers(production=False).items():
            assert response.headers.get_list(name) == [value], (response.status_code, name)


def test_the_public_apps_have_no_receiver(
    settings: Settings, override: Callable[..., Settings]
) -> None:
    both = override(
        settings,
        identity_jwks_url="https://identity.test/.well-known/jwks.json",
        identity_issuer="https://identity.test",
        jwt_issuer="https://vendor-api.test",
        internal_hmac_secret_inbound=SECRET,
    )
    for app in (create_seller_app(both), create_admin_app(both)):
        assert not any(path.startswith("/internal") for path in app.openapi()["paths"])


def test_the_receiver_serves_only_events_and_probes(
    settings: Settings, override: Callable[..., Settings]
) -> None:
    app = create_events_app(override(settings, internal_hmac_secret_inbound=SECRET))
    assert set(app.openapi()["paths"]) == {PATH, "/health", "/ready"}
    assert app.docs_url is None and app.openapi_url is None


def test_the_receiver_refuses_to_start_without_its_secret(settings: Settings) -> None:
    with pytest.raises(RuntimeError, match="INTERNAL_HMAC_SECRET_INBOUND"):
        create_events_app(settings)


def test_a_short_or_published_secret_is_refused(
    settings: Settings, override: Callable[..., Settings]
) -> None:
    with pytest.raises(ValueError, match="at least 32"):
        override(settings, internal_hmac_secret_inbound="short")
    with pytest.raises(ValueError, match="from the repository"):
        override(
            settings,
            env="prod",
            database_url="postgresql://user:pw@db.test:5432/vendor?sslmode=verify-full",
            jwt_issuer="https://vendor-api.test",
            email_backend="smtp",
            smtp_host="smtp.test",
            portal_base_url="https://vendors.test",
            argon2_memory_cost_kib=19_456,
            internal_hmac_secret_inbound="internal-dev-secret-core-to-vendor-change-me",
        )


# --- A new order -----------------------------------------------------------------------------


async def test_a_new_order_is_stored_with_its_items_and_commission(
    receiver: Receiver, session: AsyncSession
) -> None:
    assert await receiver.status_of(example("order-placed")) == "accepted"
    order = await the_order(session)
    assert (order.number, order.status, order.version) == ("SHZ-1001", "placed", 1)
    assert (order.commission_bps, order.commission_paise, order.vendor_net_paise) == (
        1500,
        44970,
        254830,
    )
    assert order.customer_name == "Priya Example"
    assert order.address_snapshot is not None and order.address_snapshot["pincode"] == "411001"
    (item,) = (await session.scalars(select(VendorOrderItem))).all()
    assert (item.title, item.size, item.quantity, item.unit_price_paise) == (
        "Block-print kurta",
        "M",
        2,
        149900,
    )


async def test_the_seller_is_emailed_once_about_a_new_order(receiver: Receiver) -> None:
    event = example("order-placed")
    await receiver.status_of(event)
    await receiver.status_of(event)
    # Core re-sends the same order under a new id (reconciliation).
    await receiver.status_of(changed("order-placed"))
    (email,) = receiver.emails.sent
    assert (email.to, email.template) == ("seller@atelier.test", EmailTemplate.NEW_ORDER)
    assert email.context == {"vendor_name": "Atelier", "order_number": "SHZ-1001"}


async def test_a_re_sent_order_at_the_same_version_is_stale(receiver: Receiver) -> None:
    await receiver.status_of(example("order-placed"))
    assert await receiver.status_of(changed("order-placed")) == "stale"


async def test_the_seller_is_reminded_when_a_confirmation_is_overdue(receiver: Receiver) -> None:
    await receiver.status_of(example("order-placed"))
    await receiver.status_of(example("order-confirmation-overdue"))
    await receiver.status_of(changed("order-confirmation-overdue"))
    assert [e.template for e in receiver.emails.sent] == [
        EmailTemplate.NEW_ORDER,
        EmailTemplate.CONFIRMATION_OVERDUE,
    ]


async def test_an_overdue_that_arrives_first_is_sent_with_the_order(receiver: Receiver) -> None:
    await receiver.status_of(example("order-confirmation-overdue"))
    assert receiver.emails.sent == []
    await receiver.status_of(example("order-placed"))
    assert [e.template for e in receiver.emails.sent] == [
        EmailTemplate.NEW_ORDER,
        EmailTemplate.CONFIRMATION_OVERDUE,
    ]


async def test_no_email_for_an_order_that_is_already_confirmed(receiver: Receiver) -> None:
    await receiver.status_of(example("order-confirmed"))
    await receiver.status_of(example("order-placed"))
    await receiver.status_of(example("order-confirmation-overdue"))
    assert receiver.emails.sent == []


# --- Repeated, late and out of order ----------------------------------------------------------


async def test_the_same_event_twice_changes_nothing(
    receiver: Receiver, session: AsyncSession
) -> None:
    await receiver.status_of(example("order-placed"))
    before = await tables(session)
    assert await receiver.status_of(example("order-placed")) == "duplicate"
    assert await tables(session) == before


async def test_a_reused_event_id_changes_nothing(receiver: Receiver, session: AsyncSession) -> None:
    placed = example("order-placed")
    await receiver.status_of(placed)
    before = await tables(session)
    forged = changed("order-confirmed", event_id=placed["event_id"])
    assert await receiver.status_of(forged) == "duplicate"
    assert await tables(session) == before


async def test_versions_only_move_forward(receiver: Receiver, session: AsyncSession) -> None:
    await receiver.status_of(example("order-placed"))
    assert await receiver.status_of(example("order-shipped")) == "accepted"
    assert await receiver.status_of(example("order-confirmed")) == "stale"
    order = await the_order(session)
    assert (order.status, order.version) == ("shipped", 3)
    # The late event still says when it was confirmed.
    assert order.confirmed_at is not None and order.shipped_at is not None


@pytest.mark.parametrize(("version", "status"), [(2, "stale"), (9, "accepted")])
async def test_a_re_sent_order_keeps_the_cancel_reason(
    receiver: Receiver, session: AsyncSession, version: int, status: str
) -> None:
    await receiver.status_of(example("order-placed-online"))
    await receiver.status_of(example("order-cancelled"))
    # Core's snapshot of the order carries no reason. Its id sorts last among the facts, which is
    # what decides between two of the same version.
    again = changed(
        "order-placed-online",
        event_id="ffffffff-ffff-4fff-bfff-ffffffffffff",
        status="cancelled",
        version=version,
    )
    assert await receiver.status_of(again) == status
    (order,) = (await tables(session))["vendor_orders"]
    assert (order["status"], order["cancel_reason"]) == ("cancelled", "Out of stock")


FIRST_ORDER = [
    "order-placed",
    "order-confirmation-overdue",
    "order-confirmed",
    "order-shipped",
]


async def test_one_order_is_the_same_in_every_order_of_arrival(
    receiver: Receiver, session: AsyncSession
) -> None:
    outcomes = []
    for names in itertools.permutations(FIRST_ORDER):
        for name in names:
            await receiver.status_of(example(name))
        outcomes.append(await tables(session))
        await forget(session)
    assert all(outcome == outcomes[0] for outcome in outcomes)


async def test_replayed_in_any_order_and_any_number_of_times_gives_the_same_tables(
    receiver: Receiver, session: AsyncSession
) -> None:
    for event in examples():
        await receiver.status_of(event)
    expected = await tables(session)
    orders = {row["number"]: row for row in expected["vendor_orders"]}
    assert (orders["SHZ-1001"]["status"], orders["SHZ-1001"]["payment_status"]) == (
        "delivered",
        "paid",
    )
    assert (orders["SHZ-1002"]["status"], orders["SHZ-1002"]["payment_status"]) == (
        "cancelled",
        "refunded",
    )
    assert orders["SHZ-1002"]["cancel_reason"] == "Out of stock"
    shuffled = random.Random(457)  # noqa: S311 (a repeatable shuffle)
    for _ in range(15):
        await forget(session)
        replay = examples() * shuffled.randint(1, 3)
        shuffled.shuffle(replay)
        for event in replay:
            await receiver.status_of(event)
        assert await tables(session) == expected


# --- Account deletion -------------------------------------------------------------------------


@pytest.mark.parametrize("deleted_first", [False, True])
async def test_a_deleted_customers_details_are_removed(
    receiver: Receiver, session: AsyncSession, deleted_first: bool
) -> None:
    names = ["order-placed", "customer-deleted"]
    if deleted_first:
        names.reverse()
    for name in names:
        await receiver.status_of(example(name))
    order = await the_order(session)
    assert (order.customer_name, order.customer_phone, order.address_snapshot) == (None,) * 3
    assert str(order.customer_id) == CUSTOMER_ID
    assert order.total_paise == 304700  # the money stays
    stored = str(await tables(session))
    assert not any(value in stored for value in PERSONAL)


# --- Bad input --------------------------------------------------------------------------------


@pytest.mark.parametrize("name", ["order-placed", "order-confirmed", "order-confirmation-overdue"])
async def test_an_unknown_vendor_is_refused_and_can_be_sent_again(
    receiver: Receiver, session: AsyncSession, name: str
) -> None:
    event = changed(name, vendor_id=str(uuid.uuid4()))
    response = await receiver.send(event)
    assert (response.status_code, response.json()["error"]["code"]) == (422, "unknown_vendor")
    assert await nothing_stored(session)


async def test_an_event_naming_another_vendor_than_the_order_is_refused(
    receiver: Receiver, session: AsyncSession
) -> None:
    other = Vendor(
        name="Other", slug="other-orders", email="o@other.test", phone="+911", contact_name="O"
    )
    session.add(other)
    await session.commit()
    await receiver.status_of(example("order-placed"))
    before = await tables(session)
    response = await receiver.send(changed("order-confirmed", vendor_id=str(other.id)))
    assert response.json()["error"]["code"] == "vendor_mismatch"
    assert await tables(session) == before


async def test_an_unknown_field_is_ignored(receiver: Receiver, session: AsyncSession) -> None:
    event = changed("order-placed", gift_note="hello")
    event["trace"] = {"a": 1}
    event["payload"]["items"][0]["hsn"] = "6104"
    assert await receiver.status_of(event) == "accepted"
    assert "hello" not in str(await tables(session))


async def test_an_unknown_event_type_is_refused(receiver: Receiver, session: AsyncSession) -> None:
    event = changed("order-placed")
    event["type"] = "order.teleported"
    response = await receiver.send(event)
    assert (response.status_code, response.json()["error"]["code"]) == (422, "unknown_event_type")
    assert await nothing_stored(session)


@pytest.mark.parametrize(
    "payload",
    [
        {"total_paise": -1},
        {"total_paise": "1"},
        {"items": []},
        {"customer_name": "Priya\x00Example"},
        {"customer_phone": "+91 98000 00001 and far too long to be a phone number"},
        {"order_id": "Priya Example"},
        {"version": 2**31},
    ],
)
async def test_a_bad_payload_is_refused_without_repeating_it(
    receiver: Receiver, session: AsyncSession, payload: dict[str, Any]
) -> None:
    response = await receiver.send(changed("order-placed", **payload))
    assert (response.status_code, response.json()["error"]["code"]) == (422, "validation_error")
    assert "Priya" not in response.text and "98000" not in response.text
    assert await nothing_stored(session)


async def test_a_payload_version_that_differs_from_the_envelopes_is_refused(
    receiver: Receiver,
) -> None:
    event = changed("order-placed")
    event["version"] = 2
    assert (await receiver.send(event)).status_code == 422


@pytest.mark.parametrize("moment", ["0001-01-01T00:00:00+05:30", "9999-12-31T23:59:59-12:00"])
@pytest.mark.parametrize(
    ("name", "field"),
    [
        ("order-placed", "placed_at"),
        ("order-placed", "confirmation_due_at"),
        ("order-confirmed", "occurred_at"),
        ("order-confirmation-overdue", "due_at"),
    ],
)
async def test_a_time_with_no_utc_equivalent_is_refused(
    receiver: Receiver, session: AsyncSession, name: str, field: str, moment: str
) -> None:
    # Well-formed, but outside the calendar once moved to UTC: a 500 would be retried for good.
    response = await receiver.send(changed(name, **{field: moment}))
    assert (response.status_code, response.json()["error"]["code"]) == (422, "validation_error")
    assert await nothing_stored(session)


@pytest.mark.parametrize("body", [b"", b"[]", b"{", b"null", b"\xff", b"[" * 100_000])
async def test_a_signed_body_that_is_no_event_is_refused(receiver: Receiver, body: bytes) -> None:
    assert (await receiver.post(body, headers(body))).status_code == 422


# --- Logs -------------------------------------------------------------------------------------


async def test_no_personal_details_reach_the_logs(
    receiver: Receiver, session: AsyncSession, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    for event in examples():
        await receiver.status_of(event)
    await receiver.send(changed("order-placed", total_paise=-1))
    # A database refusal carries the row's values in its message: an order number used twice.
    clash = changed("order-placed", order_id=str(uuid.uuid4()))
    assert (await receiver.send(clash)).status_code == 500
    formatter = JsonFormatter()
    logged = "\n".join(formatter.format(record) for record in caplog.records)
    assert logged
    for value in (*PERSONAL, SECRET, "seller@atelier.test"):
        assert value not in logged
