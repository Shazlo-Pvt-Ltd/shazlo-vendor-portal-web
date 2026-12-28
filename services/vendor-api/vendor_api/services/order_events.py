"""Core's events and the read copy of orders they build (docs/05-api-design.md section 8).

Events arrive at least once and in any order, so nothing here depends on either:

- `inbox_events` holds every `event_id` taken: a repeat changes nothing.
- Each event about an order leaves a row in `vendor_order_facts`, also before the order itself has
  arrived. The order's status, version, payment status and times are worked out from all of its
  facts (`_project`), so the order of arrival cannot matter.
- A deleted customer is remembered, so an order that arrives afterwards is stored without their
  details.

The payload models are `contracts/events/schemas`; unknown fields are ignored (events are
add-only). Personal details go into `vendor_orders` and nowhere else, and are never logged.
"""

import uuid
from collections.abc import Iterable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Annotated, Any, Literal

from pydantic import (
    AfterValidator,
    AwareDatetime,
    BaseModel,
    Field,
    StrictInt,
    ValidationError,
    model_validator,
)
from sqlalchemy import func, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from vendor_api.core.errors import MAX_DETAILS
from vendor_api.db.models import (
    InboxEvent,
    OrderStatus,
    PaymentMethod,
    PaymentStatus,
    Vendor,
    VendorDeletedCustomer,
    VendorOrder,
    VendorOrderFact,
    VendorOrderItem,
)
from vendor_api.services.email import EmailTemplate, OutgoingEmail


def _no_nul(value: str) -> str:
    # Postgres refuses it, and its refusal would repeat the value.
    if "\x00" in value:
        raise ValueError("must not contain a NUL character")
    return value


_NO_NUL = AfterValidator(_no_nul)


def _has_utc(value: datetime) -> datetime:
    # The database holds UTC, and a time at either end of the calendar may have no UTC form: it
    # would be a 500, which Core sends again, instead of a refusal.
    try:
        value.astimezone(UTC)
    except OverflowError:
        raise ValueError("is outside the calendar in UTC") from None
    return value


Moment = Annotated[AwareDatetime, AfterValidator(_has_utc)]
Text300 = Annotated[str, Field(min_length=1, max_length=300), _NO_NUL]
Blankable300 = Annotated[str, Field(min_length=0, max_length=300), _NO_NUL]
Text100 = Annotated[str, Field(min_length=1, max_length=100), _NO_NUL]
Text12 = Annotated[str, Field(min_length=1, max_length=12), _NO_NUL]
Blankable40 = Annotated[str, Field(min_length=0, max_length=40), _NO_NUL]
Blankable60 = Annotated[str, Field(min_length=0, max_length=60), _NO_NUL]
Blankable2000 = Annotated[str, Field(min_length=0, max_length=2000), _NO_NUL]
Text40 = Annotated[str, Field(min_length=1, max_length=40), _NO_NUL]
Text200 = Annotated[str, Field(min_length=1, max_length=200), _NO_NUL]
Text32 = Annotated[str, Field(min_length=1, max_length=32), _NO_NUL]
Blankable1000 = Annotated[str, Field(min_length=0, max_length=1000), _NO_NUL]
Paise = Annotated[StrictInt, Field(ge=0, le=1_000_000_000_000)]
Version = Annotated[StrictInt, Field(ge=1, le=2_147_483_647)]


class Address(BaseModel):
    line1: Text300
    line2: Blankable300 | None = None
    landmark: Blankable300 | None = None
    city: Text100
    state: Text100
    pincode: Text12


class Item(BaseModel):
    product_id: uuid.UUID
    variant_id: uuid.UUID
    title: Text300
    size: Blankable40 | None = None
    color: Blankable60 | None = None
    image_url: Blankable2000 | None = None
    unit_price_paise: Paise
    quantity: Annotated[StrictInt, Field(ge=1, le=100_000)]


class OrderPlaced(BaseModel):
    order_id: uuid.UUID
    number: Text40
    vendor_id: uuid.UUID
    customer_id: uuid.UUID
    # Null when Core has already deleted the customer.
    customer_name: Text200 | None
    customer_phone: Text32 | None
    address: Address | None
    items: Annotated[list[Item], Field(min_length=1, max_length=200)]
    subtotal_paise: Paise
    delivery_fee_paise: Paise
    total_paise: Paise
    commission_bps: Annotated[StrictInt, Field(ge=0, le=10_000)]
    commission_paise: Paise
    vendor_net_paise: Paise
    payment_method: PaymentMethod
    payment_status: PaymentStatus
    status: OrderStatus
    placed_at: Moment
    confirmation_due_at: Moment | None = None
    version: Version


class OrderStatusChanged(BaseModel):
    order_id: uuid.UUID
    number: Text40
    vendor_id: uuid.UUID
    from_status: OrderStatus
    to_status: OrderStatus
    payment_status: PaymentStatus
    reason: Blankable1000 | None = None
    occurred_at: Moment
    version: Version


class PaymentChanged(BaseModel):
    order_ids: Annotated[list[uuid.UUID], Field(min_length=1, max_length=100)]
    amount_paise: Paise
    reference: Text200
    occurred_at: AwareDatetime


class ConfirmationOverdue(BaseModel):
    order_id: uuid.UUID
    vendor_id: uuid.UUID
    due_at: Moment


class CustomerDeleted(BaseModel):
    customer_id: uuid.UUID


class Envelope(BaseModel):
    event_id: uuid.UUID
    version: Version
    occurred_at: AwareDatetime
    producer: Literal["core"]


class OrderPlacedEvent(Envelope):
    type: Literal["order.placed"]
    payload: OrderPlaced

    @model_validator(mode="after")
    def _one_version(self) -> "OrderPlacedEvent":
        if self.payload.version != self.version:
            raise ValueError("the payload's version differs from the envelope's")
        return self


class OrderStatusChangedEvent(Envelope):
    type: Literal["order.status_changed"]
    payload: OrderStatusChanged

    @model_validator(mode="after")
    def _one_version(self) -> "OrderStatusChangedEvent":
        if self.payload.version != self.version:
            raise ValueError("the payload's version differs from the envelope's")
        return self


class PaymentCapturedEvent(Envelope):
    type: Literal["payment.captured"]
    payload: PaymentChanged


class PaymentRefundedEvent(Envelope):
    type: Literal["payment.refunded"]
    payload: PaymentChanged


class ConfirmationOverdueEvent(Envelope):
    type: Literal["order.confirmation_overdue"]
    payload: ConfirmationOverdue


class CustomerDeletedEvent(Envelope):
    type: Literal["customer.deleted"]
    payload: CustomerDeleted


Event = (
    OrderPlacedEvent
    | OrderStatusChangedEvent
    | PaymentCapturedEvent
    | PaymentRefundedEvent
    | ConfirmationOverdueEvent
    | CustomerDeletedEvent
)

EVENT_TYPES: dict[str, type[Event]] = {
    "order.placed": OrderPlacedEvent,
    "order.status_changed": OrderStatusChangedEvent,
    "payment.captured": PaymentCapturedEvent,
    "payment.refunded": PaymentRefundedEvent,
    "order.confirmation_overdue": ConfirmationOverdueEvent,
    "customer.deleted": CustomerDeletedEvent,
}


class _Head(BaseModel):
    type: str


class EventRejected(Exception):
    """An event that is not stored. `details` names fields, never their values."""

    def __init__(self, code: str, details: list[dict[str, Any]] | None = None) -> None:
        super().__init__(code)
        self.code = code
        self.details = details


def parse(body: bytes) -> Event:
    try:
        event_type = _Head.model_validate_json(body).type
        model = EVENT_TYPES.get(event_type)
        if model is None:
            raise EventRejected("unknown_event_type")
        return model.model_validate_json(body)
    except ValidationError as error:
        # Where and what kind only: pydantic's messages and inputs can repeat what was sent.
        details = [
            {"loc": list(found["loc"]), "type": found["type"]}
            for found in error.errors(include_url=False, include_input=False)[:MAX_DETAILS]
        ]
        raise EventRejected("validation_error", details) from None


@dataclass
class Outcome:
    status: Literal["accepted", "duplicate", "stale"] = "accepted"
    # Sent after the commit, so nothing is emailed for work that was rolled back.
    emails: list[OutgoingEmail] = field(default_factory=list)


# How far a payment has got. It only moves forward, whatever order the events arrive in.
_PAYMENT_RANK = {
    PaymentStatus.PENDING: 0,
    PaymentStatus.FAILED: 1,
    PaymentStatus.PAID: 2,
    PaymentStatus.REFUNDED: 3,
}
_STATUS_ORDER = list(OrderStatus)
_REACHED_AT = {
    OrderStatus.CONFIRMED: "confirmed_at",
    OrderStatus.SHIPPED: "shipped_at",
    OrderStatus.DELIVERED: "delivered_at",
    OrderStatus.CANCELLED: "cancelled_at",
}


async def apply(db: AsyncSession, event: Event) -> Outcome:
    """Stores one event, in the caller's transaction."""
    payload = event.payload
    if isinstance(payload, PaymentChanged):
        order_ids = sorted(set(payload.order_ids))
    elif isinstance(payload, CustomerDeleted):
        order_ids = []
    else:
        order_ids = [payload.order_id]
    aggregate_id = payload.customer_id if isinstance(payload, CustomerDeleted) else order_ids[0]

    taken = await db.execute(
        insert(InboxEvent)
        .values(
            event_id=event.event_id,
            type=event.type,
            aggregate_id=aggregate_id,
            version=event.version,
        )
        .on_conflict_do_nothing()
        .returning(InboxEvent.event_id)
    )
    if taken.first() is None:
        return Outcome("duplicate")
    # One writer at a time per order, also while the order has no row to lock. Sorted, so two
    # payments over the same orders cannot deadlock.
    for order_id in order_ids:
        await _lock(db, "order", order_id)

    if isinstance(payload, OrderPlaced):
        return await _placed(db, event, payload)
    if isinstance(payload, OrderStatusChanged):
        return await _status_changed(db, event, payload)
    if isinstance(payload, ConfirmationOverdue):
        return await _overdue(db, event, payload)
    if isinstance(payload, CustomerDeleted):
        return await _customer_deleted(db, payload)
    paid = PaymentStatus.PAID if event.type == "payment.captured" else PaymentStatus.REFUNDED
    for order_id in order_ids:
        await _add_fact(db, event, order_id, payment_status=paid)
        order = await _order(db, order_id)
        if order is not None:
            _project(order, await _facts(db, order_id))
    return Outcome()


async def _placed(db: AsyncSession, event: Event, placed: OrderPlaced) -> Outcome:
    vendor = await _vendor(db, placed.vendor_id)
    order = await _order(db, placed.order_id)
    if order is not None and order.vendor_id != placed.vendor_id:
        raise EventRejected("vendor_mismatch")
    await _lock(db, "customer", placed.customer_id)
    await _add_fact(
        db,
        event,
        placed.order_id,
        version=placed.version,
        to_status=placed.status,
        payment_status=placed.payment_status,
    )
    if order is not None:
        # Core sent the order again: what was bought does not change, only how far it got.
        stale = placed.version <= order.version
        _project(order, await _facts(db, placed.order_id))
        return Outcome("stale" if stale else "accepted")

    deleted = await db.get(VendorDeletedCustomer, placed.customer_id, populate_existing=True)
    order = VendorOrder(
        order_id=placed.order_id,
        number=placed.number,
        vendor_id=placed.vendor_id,
        customer_id=placed.customer_id,
        payment_method=placed.payment_method,
        subtotal_paise=placed.subtotal_paise,
        delivery_fee_paise=placed.delivery_fee_paise,
        total_paise=placed.total_paise,
        commission_bps=placed.commission_bps,
        commission_paise=placed.commission_paise,
        vendor_net_paise=placed.vendor_net_paise,
        customer_name=None if deleted else placed.customer_name,
        customer_phone=None if deleted else placed.customer_phone,
        address_snapshot=(
            None if deleted or placed.address is None else placed.address.model_dump()
        ),
        placed_at=placed.placed_at,
        confirmation_due_at=placed.confirmation_due_at,
    )
    facts = await _facts(db, placed.order_id)
    _project(order, facts)
    db.add(order)
    await db.flush()
    db.add_all(
        VendorOrderItem(order_id=placed.order_id, position=position, **item.model_dump())
        for position, item in enumerate(placed.items, 1)
    )
    outcome = Outcome()
    if order.status == OrderStatus.PLACED:
        outcome.emails.append(_email(vendor, EmailTemplate.NEW_ORDER, order))
        if any(fact.overdue_due_at is not None for fact in facts):
            outcome.emails.append(_email(vendor, EmailTemplate.CONFIRMATION_OVERDUE, order))
    return outcome


async def _status_changed(db: AsyncSession, event: Event, changed: OrderStatusChanged) -> Outcome:
    await _vendor(db, changed.vendor_id)
    order = await _order(db, changed.order_id)
    if order is not None and order.vendor_id != changed.vendor_id:
        raise EventRejected("vendor_mismatch")
    seen = [f.version for f in await _facts(db, changed.order_id) if f.version is not None]
    await _add_fact(
        db,
        event,
        changed.order_id,
        version=changed.version,
        to_status=changed.to_status,
        payment_status=changed.payment_status,
        reason=changed.reason,
        occurred_at=changed.occurred_at,
    )
    if order is not None:
        _project(order, await _facts(db, changed.order_id))
    # A late event does not move the status back, but still says when its step happened.
    return Outcome("stale" if seen and changed.version <= max(seen) else "accepted")


async def _overdue(db: AsyncSession, event: Event, overdue: ConfirmationOverdue) -> Outcome:
    vendor = await _vendor(db, overdue.vendor_id)
    order = await _order(db, overdue.order_id)
    if order is not None and order.vendor_id != overdue.vendor_id:
        raise EventRejected("vendor_mismatch")
    reminded = any(f.overdue_due_at for f in await _facts(db, overdue.order_id))
    await _add_fact(db, event, overdue.order_id, overdue_due_at=overdue.due_at)
    outcome = Outcome()
    if order is not None and order.status == OrderStatus.PLACED and not reminded:
        outcome.emails.append(_email(vendor, EmailTemplate.CONFIRMATION_OVERDUE, order))
    return outcome


async def _customer_deleted(db: AsyncSession, deleted: CustomerDeleted) -> Outcome:
    await _lock(db, "customer", deleted.customer_id)
    await db.execute(
        insert(VendorDeletedCustomer)
        .values(customer_id=deleted.customer_id)
        .on_conflict_do_nothing()
    )
    await db.execute(
        update(VendorOrder)
        .where(VendorOrder.customer_id == deleted.customer_id)
        .values(customer_name=None, customer_phone=None, address_snapshot=None)
    )
    return Outcome()


def _project(order: VendorOrder, facts: Iterable[VendorOrderFact]) -> None:
    """Sets everything that can change on an order from all that is known about it."""
    facts = list(facts)
    steps = sorted(
        (f for f in facts if f.to_status is not None and f.version is not None),
        key=lambda f: (f.version or 0, _STATUS_ORDER.index(OrderStatus(f.to_status or ""))),
    )
    latest = steps[-1]  # an order.placed always left one
    order.status, order.version = str(latest.to_status), int(latest.version or 0)
    order.payment_status = max(
        (PaymentStatus(f.payment_status) for f in facts if f.payment_status is not None),
        key=_PAYMENT_RANK.__getitem__,
    )
    for status, column in _REACHED_AT.items():
        times = [f.occurred_at for f in steps if f.to_status == status and f.occurred_at]
        setattr(order, column, min(times, default=None))
    # Core's snapshot of an order carries no reason: sent again, it must not erase the one given.
    reasons = [f.reason for f in steps if f.to_status == OrderStatus.CANCELLED and f.reason]
    order.cancel_reason = reasons[-1] if reasons else None


def _email(vendor: tuple[str, str], template: EmailTemplate, order: VendorOrder) -> OutgoingEmail:
    name, address = vendor
    return OutgoingEmail(address, template, {"vendor_name": name, "order_number": order.number})


async def _lock(db: AsyncSession, kind: str, key: uuid.UUID) -> None:
    lock = func.hashtextextended(f"vendor-api:{kind}:{key}", 0)
    await db.execute(select(func.pg_advisory_xact_lock(lock)))


async def _vendor(db: AsyncSession, vendor_id: uuid.UUID) -> tuple[str, str]:
    """The seller's name and address: the only columns of `vendors` the receiver may read."""
    found = await db.execute(select(Vendor.name, Vendor.email).where(Vendor.id == vendor_id))
    row = found.first()
    if row is None:
        raise EventRejected("unknown_vendor")
    return row.name, row.email


async def _order(db: AsyncSession, order_id: uuid.UUID) -> VendorOrder | None:
    return await db.get(VendorOrder, order_id, populate_existing=True)


async def _add_fact(db: AsyncSession, event: Event, order_id: uuid.UUID, **values: object) -> None:
    db.add(VendorOrderFact(event_id=event.event_id, order_id=order_id, **values))
    await db.flush()


async def _facts(db: AsyncSession, order_id: uuid.UUID) -> list[VendorOrderFact]:
    query = (
        select(VendorOrderFact)
        .where(VendorOrderFact.order_id == order_id)
        .order_by(VendorOrderFact.event_id)
        .execution_options(populate_existing=True)
    )
    return list(await db.scalars(query))
