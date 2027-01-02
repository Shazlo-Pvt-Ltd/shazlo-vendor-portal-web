"""Admins' order routes (`/v1/admin/orders`, design 6). Nothing here carries the customer's name,
phone or address, which the admin login cannot read. The admin who acts is the token's `sub`.

Core decides whether an order may change (ADR 0008). The two routes that record money are also
checked here against the copy: the order's total and nothing else is recorded as collected, and a
refund is only for money received, never more than the total. Each is taken once per order: both
need an `Idempotency-Key`, and while one is accepted, or may have been made, another key is
refused (the copy lags behind Core, so the record of actions is what says no).
"""

import uuid
from datetime import datetime, timedelta
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Header, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, JsonValue, StrictInt
from sqlalchemy import exists, func, select
from sqlalchemy.orm import aliased

from vendor_api.api.admin import AdminRequest, Reviewer, reviewer_dependency
from vendor_api.api.common import Db, no_store
from vendor_api.core.errors import ApiError, FieldProblems
from vendor_api.core.validation import MultilineText, Trimmed, VisibleText
from vendor_api.db.models import (
    OrderStatus,
    PaymentMethod,
    PaymentStatus,
    Vendor,
    VendorOrder,
    VendorOrderAction,
    VendorOrderItem,
)
from vendor_api.services.order_actions import (
    Actor,
    OrderState,
    ask_core,
    order_state,
    refund_state,
)
from vendor_api.services.order_page import (
    MoneyCommand,
    OrderHistoryOut,
    courier_of,
    money_commands,
    order_history,
    standing,
)

router = APIRouter(
    prefix="/admin/orders", tags=["admin-orders"], dependencies=[Depends(reviewer_dependency)]
)

ORDER_NOT_FOUND = ApiError.kind(404, "not_found", "This order was not found.")
INVALID_TRANSITION = ApiError.kind(
    409, "invalid_transition", "The order can no longer be changed this way. Reload it."
)
REFUND_SENT = ApiError.kind(409, "refund_already_sent", "A refund was already sent for this order.")
REFUND_UNCONFIRMED = ApiError.kind(
    409,
    "refund_unconfirmed",
    "A refund for this order may already have been made. Reload it, then retry that refund.",
)
REFUND_IN_PROGRESS = ApiError.kind(
    409,
    "refund_in_progress",
    "This refund is still being sent. Wait a minute, then reload the order.",
)
PAYMENT_RECORDED = ApiError.kind(
    409, "payment_already_recorded", "A payment was already recorded for this order. Reload it."
)
PAYMENT_UNCONFIRMED = ApiError.kind(
    409,
    "payment_unconfirmed",
    "A payment for this order may already have been recorded. Reload it, then retry that record.",
)
PAYMENT_IN_PROGRESS = ApiError.kind(
    409,
    "payment_in_progress",
    "This payment is still being recorded. Wait a minute, then reload the order.",
)
KEY_REUSED = ApiError.kind(
    409, "idempotency_conflict", "This request was already used for a different change."
)

# Well past `COMMAND_DEADLINE`: after this, a request with no result is not still on its way.
SENDING = timedelta(seconds=30)

# The states a refund may start from, once the money was received.
REFUNDABLE = (OrderStatus.DELIVERED, OrderStatus.RETURNED, OrderStatus.CANCELLED)

Reason = Annotated[MultilineText, Trimmed]
Name = Annotated[VisibleText, Trimmed]
Amount = Annotated[StrictInt, Field(ge=1, le=1_000_000_000_000)]


def _example(**values: JsonValue) -> ConfigDict:
    return ConfigDict(json_schema_extra={"examples": [values]})


class DeliverOrderRequest(AdminRequest):
    model_config = _example(note="Handed to the customer.")

    note: Reason | None = Field(default=None, min_length=1, max_length=1000)


class AdminCancelOrderRequest(AdminRequest):
    model_config = _example(reason="The customer asked us to.")

    reason: Reason = Field(min_length=1, max_length=1000)


class PaymentCollectedRequest(AdminRequest):
    model_config = _example(amount_paise=105_000, reference="UPI 4021")

    amount_paise: Amount
    reference: Name = Field(min_length=1, max_length=200)


class DeliveryDetailsRequest(AdminRequest):
    model_config = _example(courier_name="Delhivery", tracking_ref="AB123456")

    courier_name: Name = Field(min_length=1, max_length=100)
    tracking_ref: Name = Field(min_length=1, max_length=100)


class RefundOrderRequest(AdminRequest):
    model_config = _example(amount_paise=105_000, reason="Arrived damaged.")

    amount_paise: Amount
    reason: Reason = Field(min_length=1, max_length=1000)


class AdminOrderOut(BaseModel):
    id: uuid.UUID
    number: str
    vendor_id: uuid.UUID
    vendor_name: str
    status: OrderStatus
    payment_method: PaymentMethod
    payment_status: PaymentStatus
    total_paise: int
    placed_at: datetime
    confirmation_due_at: datetime | None


class AdminOrderItemOut(BaseModel):
    title: str
    size: str | None
    color: str | None
    image_url: str | None
    unit_price_paise: int
    quantity: int


class AdminRefundOut(BaseModel):
    """A refund Core accepted, or one that may have been made."""

    state: Literal["accepted", "unconfirmed"]
    amount_paise: int
    reason: str
    # Send this key, with the same amount and reason, to try an unconfirmed refund again.
    idempotency_key: uuid.UUID | None
    requested_at: datetime


class AdminCollectionOut(BaseModel):
    """A collected payment Core took, or may have."""

    state: Literal["accepted", "unconfirmed"]
    amount_paise: int
    reference: str
    # Send this key, with the same amount and reference, to try an unconfirmed record again.
    idempotency_key: uuid.UUID | None
    requested_at: datetime


class AdminOrderDetailOut(AdminOrderOut):
    subtotal_paise: int
    delivery_fee_paise: int
    commission_bps: int
    commission_paise: int
    vendor_net_paise: int
    items: list[AdminOrderItemOut]
    confirmed_at: datetime | None
    shipped_at: datetime | None
    delivered_at: datetime | None
    cancelled_at: datetime | None
    cancel_reason: str | None
    courier_name: str | None
    tracking_ref: str | None
    refund: AdminRefundOut | None
    collection: AdminCollectionOut | None
    version: int


class AdminOrderPageOut(BaseModel):
    items: list[AdminOrderOut]
    total: int
    limit: int
    offset: int


class RefundAcceptedOut(BaseModel):
    id: uuid.UUID
    # Null when Core only took the refund in and did not report the order.
    order: OrderState | None


# Named columns: the admin login has no right on the customer's.
SUMMARY = (
    VendorOrder.order_id.label("id"),
    VendorOrder.number,
    VendorOrder.vendor_id,
    Vendor.name.label("vendor_name"),
    VendorOrder.status,
    VendorOrder.payment_method,
    VendorOrder.payment_status,
    VendorOrder.total_paise,
    VendorOrder.placed_at,
    VendorOrder.confirmation_due_at,
)
DETAIL = (
    *SUMMARY,
    VendorOrder.subtotal_paise,
    VendorOrder.delivery_fee_paise,
    VendorOrder.commission_bps,
    VendorOrder.commission_paise,
    VendorOrder.vendor_net_paise,
    VendorOrder.confirmed_at,
    VendorOrder.shipped_at,
    VendorOrder.delivered_at,
    VendorOrder.cancelled_at,
    VendorOrder.cancel_reason,
    VendorOrder.version,
)
ITEM = (
    VendorOrderItem.title,
    VendorOrderItem.size,
    VendorOrderItem.color,
    VendorOrderItem.image_url,
    VendorOrderItem.unit_price_paise,
    VendorOrderItem.quantity,
)


@router.get("")
async def list_all_orders(
    response: Response,
    db: Db,
    status: OrderStatus | None = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 25,
    offset: Annotated[int, Query(ge=0, le=100_000)] = 0,
) -> AdminOrderPageOut:
    """Every vendor's orders from the copy, newest first."""
    no_store(response)
    query = select(*SUMMARY).join(Vendor, Vendor.id == VendorOrder.vendor_id)
    count = select(func.count(VendorOrder.order_id))
    if status is not None:
        query = query.where(VendorOrder.status == status)
        count = count.where(VendorOrder.status == status)
    total = await db.scalar(count)
    rows = await db.execute(
        query.order_by(VendorOrder.placed_at.desc(), VendorOrder.order_id)
        .limit(limit)
        .offset(offset)
    )
    items = [AdminOrderOut.model_validate(dict(row)) for row in rows.mappings()]
    return AdminOrderPageOut(items=items, total=total or 0, limit=limit, offset=offset)


def _retry_key(command: MoneyCommand) -> uuid.UUID | None:
    """The admin's part of `{action}:{order}:{key}`, for one that may be sent again."""
    if command.state != "unconfirmed" or command.key is None:
        return None
    return uuid.UUID(command.key.rsplit(":", 1)[-1])


def _refund_out(refund: MoneyCommand | None) -> AdminRefundOut | None:
    if refund is None:
        return None
    return AdminRefundOut(
        state=refund.state,
        amount_paise=refund.detail["amount_paise"],
        reason=refund.detail["reason"],
        idempotency_key=_retry_key(refund),
        requested_at=refund.requested_at,
    )


def _collection_out(payment: MoneyCommand | None) -> AdminCollectionOut | None:
    if payment is None:
        return None
    return AdminCollectionOut(
        state=payment.state,
        amount_paise=payment.detail["amount_paise"],
        reference=payment.detail["reference"],
        idempotency_key=_retry_key(payment),
        requested_at=payment.requested_at,
    )


@router.get("/{order_id}")
async def get_any_order(order_id: uuid.UUID, response: Response, db: Db) -> AdminOrderDetailOut:
    """One order: its items, money, courier and what is known of a payment and a refund."""
    no_store(response)
    found = await db.execute(
        select(*DETAIL)
        .join(Vendor, Vendor.id == VendorOrder.vendor_id)
        .where(VendorOrder.order_id == order_id)
    )
    order = found.mappings().one_or_none()
    if order is None:
        raise ORDER_NOT_FOUND
    items = await db.execute(
        select(*ITEM).where(VendorOrderItem.order_id == order_id).order_by(VendorOrderItem.position)
    )
    courier_name, tracking_ref = await courier_of(db, order_id)
    return AdminOrderDetailOut.model_validate(
        {
            **order,
            "items": [dict(item) for item in items.mappings()],
            "courier_name": courier_name,
            "tracking_ref": tracking_ref,
            "refund": _refund_out(standing(await money_commands(db, order_id, "refund"))),
            "collection": _collection_out(
                standing(await money_commands(db, order_id, "payment-collected"))
            ),
        }
    )


@router.get("/{order_id}/events")
async def get_any_order_history(order_id: uuid.UUID, response: Response, db: Db) -> OrderHistoryOut:
    """The statuses Core has reported for the order, in Core's order."""
    no_store(response)
    placed_at = await db.scalar(
        select(VendorOrder.placed_at).where(VendorOrder.order_id == order_id)
    )
    if placed_at is None:
        raise ORDER_NOT_FOUND
    return await order_history(db, order_id, placed_at)


async def _vendor_of(db: Db, order_id: uuid.UUID) -> uuid.UUID:
    vendor_id = await db.scalar(
        select(VendorOrder.vendor_id).where(VendorOrder.order_id == order_id)
    )
    if vendor_id is None:
        raise ORDER_NOT_FOUND
    return vendor_id


async def _ask(
    request: Request,
    db: Db,
    admin: Reviewer,
    order_id: uuid.UUID,
    action: str,
    body: BaseModel,
) -> OrderState:
    return await ask_core(
        db,
        request.app.state.core,
        order_id=order_id,
        vendor_id=await _vendor_of(db, order_id),
        actor=Actor("admin", admin.id),
        action=action,
        read=order_state,
        detail=body.model_dump(exclude_none=True),
    )


@router.post("/{order_id}/deliver")
async def deliver_order(
    order_id: uuid.UUID,
    request: Request,
    response: Response,
    db: Db,
    admin: Reviewer,
    body: DeliverOrderRequest,
) -> OrderState:
    no_store(response)
    return await _ask(request, db, admin, order_id, "deliver", body)


@router.post("/{order_id}/cancel")
async def admin_cancel_order(
    order_id: uuid.UUID,
    request: Request,
    response: Response,
    db: Db,
    admin: Reviewer,
    body: AdminCancelOrderRequest,
) -> OrderState:
    no_store(response)
    return await _ask(request, db, admin, order_id, "cancel", body)


async def _one_at_a_time(db: Db, action: str, order_id: uuid.UUID) -> None:
    """Two admins at once: the second waits until the first is on record (`ask_core` commits it)."""
    lock = func.hashtextextended(f"vendor-api:{action}:{order_id}", 0)
    await db.execute(select(func.pg_advisory_xact_lock(lock)))


@router.post("/{order_id}/payment-collected")
async def record_payment_collected(
    order_id: uuid.UUID,
    request: Request,
    response: Response,
    db: Db,
    admin: Reviewer,
    body: PaymentCollectedRequest,
    idempotency_key: Annotated[uuid.UUID, Header(alias="Idempotency-Key")],
) -> OrderState:
    """Cash or UPI collected on delivery: the order's total, once it is delivered. A short or
    over amount is settled with the courier first, not recorded.

    Send one new `Idempotency-Key` per record meant, and the same one to try it again. An order's
    payment is recorded once from here, as a refund is."""
    no_store(response)
    key = f"collected:{order_id}:{idempotency_key}"
    await _one_at_a_time(db, "collected", order_id)
    found = await db.execute(
        select(
            VendorOrder.vendor_id,
            VendorOrder.status,
            VendorOrder.payment_method,
            VendorOrder.payment_status,
            VendorOrder.total_paise,
            VendorOrder.version,
        ).where(VendorOrder.order_id == order_id)
    )
    order = found.one_or_none()
    if order is None:
        raise ORDER_NOT_FOUND
    payments = await money_commands(db, order_id, "payment-collected")
    retried = payments.get(key)
    if retried is not None:
        if retried.detail != body.model_dump():
            raise KEY_REUSED
        if retried.state == "accepted":
            # The copy may not show the money yet; its version stays, so no screen takes this
            # for newer than what it has.
            paid = order.payment_status
            return OrderState(
                id=order_id,
                status=order.status,
                payment_status=PaymentStatus.PAID if paid == PaymentStatus.PENDING else paid,
                version=order.version,
            )
        if await _being_sent(db, order_id, key):
            raise PAYMENT_IN_PROGRESS
    else:
        other = standing(payments)
        if other is not None:
            raise PAYMENT_RECORDED if other.state == "accepted" else PAYMENT_UNCONFIRMED
        # `shipped` passes: the copy may not yet show a delivery Core has just taken, and Core
        # refuses an order that is not delivered.
        if (
            order.status not in (OrderStatus.SHIPPED, OrderStatus.DELIVERED)
            or order.payment_status != PaymentStatus.PENDING
            or order.payment_method == PaymentMethod.ONLINE
        ):
            raise INVALID_TRANSITION
        if body.amount_paise != order.total_paise:
            raise FieldProblems({"amount_paise": "Record the order's total."})
    return await ask_core(
        db,
        request.app.state.core,
        order_id=order_id,
        vendor_id=order.vendor_id,
        actor=Actor("admin", admin.id),
        action="payment-collected",
        read=order_state,
        detail=body.model_dump(),
        idempotency_key=key,
    )


@router.post("/{order_id}/delivery")
async def record_delivery_details(
    order_id: uuid.UUID,
    request: Request,
    response: Response,
    db: Db,
    admin: Reviewer,
    body: DeliveryDetailsRequest,
) -> OrderState:
    no_store(response)
    return await _ask(request, db, admin, order_id, "delivery", body)


async def _being_sent(db: Db, order_id: uuid.UUID, key: str) -> bool:
    """Whether a command under this key was asked for moments ago and has no result yet."""
    result = aliased(VendorOrderAction)
    waiting = exists().where(
        VendorOrderAction.order_id == order_id,
        VendorOrderAction.idempotency_key == key,
        VendorOrderAction.actor_type == "admin",
        VendorOrderAction.result == "requested",
        VendorOrderAction.created_at > func.now() - SENDING,
        ~exists().where(
            result.order_id == order_id,
            result.command_id == VendorOrderAction.command_id,
            result.actor_type == "admin",
            result.result != "requested",
        ),
    )
    return bool(await db.scalar(select(waiting)))


@router.post("/{order_id}/refund", status_code=202)
async def refund_order(
    order_id: uuid.UUID,
    request: Request,
    response: Response,
    db: Db,
    admin: Reviewer,
    body: RefundOrderRequest,
    idempotency_key: Annotated[uuid.UUID, Header(alias="Idempotency-Key")],
) -> RefundAcceptedOut:
    """Send one new `Idempotency-Key` per refund meant, and the same one to try it again: Core
    then pays it once. An order is refunded once from here: while one refund is accepted, or may
    have been made, another key is refused. An accepted one asked for again is answered from the
    record, and one still waiting for Core is not sent a second time."""
    no_store(response)
    key = f"refund:{order_id}:{idempotency_key}"
    await _one_at_a_time(db, "refund", order_id)
    found = await db.execute(
        select(
            VendorOrder.vendor_id,
            VendorOrder.status,
            VendorOrder.payment_status,
            VendorOrder.total_paise,
        ).where(VendorOrder.order_id == order_id)
    )
    order = found.one_or_none()
    if order is None:
        raise ORDER_NOT_FOUND
    refunds = await money_commands(db, order_id, "refund")
    retried = refunds.get(key)
    if retried is not None:
        # Made, or maybe: Core answers the same request under the same key without paying twice.
        if retried.detail != body.model_dump():
            raise KEY_REUSED
        if retried.state == "accepted":
            return RefundAcceptedOut(id=order_id, order=None)
        if await _being_sent(db, order_id, key):
            raise REFUND_IN_PROGRESS
    else:
        other = standing(refunds)
        if other is not None:
            raise REFUND_SENT if other.state == "accepted" else REFUND_UNCONFIRMED
        if order.payment_status != PaymentStatus.PAID or order.status not in REFUNDABLE:
            raise INVALID_TRANSITION
        if body.amount_paise > order.total_paise:
            raise FieldProblems({"amount_paise": "Refund the order's total or less."})
    state = await ask_core(
        db,
        request.app.state.core,
        order_id=order_id,
        vendor_id=order.vendor_id,
        actor=Actor("admin", admin.id),
        action="refund",
        read=refund_state,
        detail=body.model_dump(),
        idempotency_key=key,
    )
    return RefundAcceptedOut(id=order_id, order=state)
